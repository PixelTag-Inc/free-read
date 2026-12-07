import crypto from 'node:crypto';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { CoreStore } from './control-plane/core-store.ts';
import { NoopQueryGate, type QueryEntitlementGate } from './entitlement/gate.ts';
import type { SqliteQueryPool } from './runtime/query-pool.ts';
import type { GenerationManager } from './storage/generation-manager.ts';
import { AuditLogger } from './security/audit-logger.ts';
import { MetricsRegistry } from './security/metrics.ts';
import { SlidingWindowRateLimiter } from './security/rate-limiter.ts';
import { FreeReadToolService } from './mcp/tools.ts';
import { buildMcpHttpHandler } from './mcp/handler.ts';
import { handleRestDescribe, handleRestQuery, type RestAuthenticateFn } from './mcp/rest-v1.ts';

const MAX_BODY_BYTES = 256 * 1024;

export type CoreMcpAuthenticateFn = (
  c: Context,
  orgId: string,
  resource: string,
) => Promise<
  | { ok: true; authInfo: AuthInfo }
  | { ok: false; status: 401 | 402 | 403 | 404 | 429; headers?: Record<string, string>; body: Record<string, unknown> }
>;

export interface CreateCoreAppOptions {
  modeLabel: string;
  publicBaseUrl: string;
  jwtSecret: Buffer;
  store: CoreStore;
  pool: SqliteQueryPool;
  generationManager: GenerationManager;
  authenticateMcpRequest: CoreMcpAuthenticateFn;
  authenticateRestRequest: RestAuthenticateFn;
  allowedHosts: string[];
  allowedOrigins: string[];
  gate?: QueryEntitlementGate;
  metrics?: MetricsRegistry;
  metricsBearerToken?: string;
  rateLimiter?: SlidingWindowRateLimiter;
  onAuditLog?: (entry: Record<string, unknown>) => void;
  silentAuditStdout?: boolean;
  nowFn?: () => Date;
  enforceGlobalDnsRebinding?: boolean;
  enableSingleOrgMcpAlias?: boolean;
  beforeOrgRoute?: MiddlewareHandler;
  ensureHydratedFn?: (orgId: string) => Promise<void>;
  mountExtraRoutes?: (app: Hono, ctx: { toolService: FreeReadToolService; metrics: MetricsRegistry; rateLimiter: SlidingWindowRateLimiter; auditLogger: AuditLogger }) => void;
  isReadyFn?: () => Promise<{ ready: boolean; reason?: string }>;
}

export function createCoreApp(options: CreateCoreAppOptions): Hono {
  const { store, pool, generationManager } = options;
  const gate = options.gate ?? new NoopQueryGate();
  const metrics = options.metrics ?? new MetricsRegistry();
  const rateLimiter = options.rateLimiter ?? new SlidingWindowRateLimiter();
  const nowFn = options.nowFn ?? (() => new Date());
  const auditLogger = new AuditLogger(store, {
    silentStdout: options.silentAuditStdout ?? true,
    onAuditLog: options.onAuditLog,
  });

  const toolService = new FreeReadToolService({
    jwtSecret: options.jwtSecret,
    store,
    pool,
    generationManager,
    gate,
    auditLogger,
    metrics,
    rateLimiter,
    nowFn,
    ensureHydratedFn: options.ensureHydratedFn,
  });

  const { mcpHandler, validateDnsRebinding } = buildMcpHttpHandler(
    { allowedHosts: options.allowedHosts, allowedOrigins: options.allowedOrigins },
    toolService,
  );
  const app = new Hono();
  const reqIds = new WeakMap<Request, string>();

  // Request ID & 256 KB streaming body size limit before parsing
  app.use('*', async (c, next) => {
    const reqId = c.req.header('x-request-id') ?? crypto.randomUUID();
    reqIds.set(c.req.raw, reqId);
    c.header('x-request-id', reqId);

    const contentLenHeader = c.req.header('content-length');
    if (contentLenHeader !== undefined) {
      const parsedLen = Number(contentLenHeader);
      if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > MAX_BODY_BYTES) {
        return c.json({ error: 'payload_too_large', message: 'Request body exceeds 256 KB limit.' }, 413);
      }
    }

    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.method !== 'DELETE' && c.req.raw.body) {
      const cloned = c.req.raw.clone();
      const reader = cloned.body?.getReader();
      if (reader) {
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_BODY_BYTES) {
              await reader.cancel();
              return c.json({ error: 'payload_too_large', message: 'Request body exceeds 256 KB limit.' }, 413);
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
    }

    await next();
  });

  if (options.enforceGlobalDnsRebinding) {
    app.use('*', async (c, next) => {
      const dnsErr = validateDnsRebinding(c.req.raw);
      if (dnsErr) return dnsErr;
      await next();
    });
  }

  if (options.beforeOrgRoute) {
    app.use('/o/:orgId/*', options.beforeOrgRoute);
  }

  // Health & Metrics
  app.get('/healthz', (c) => c.json({ status: 'ok', mode: options.modeLabel }));
  app.get('/readyz', async (c) => {
    if (options.isReadyFn) {
      const r = await options.isReadyFn();
      return c.json(r, r.ready ? 200 : 503);
    }
    return c.json({ ready: true });
  });

  app.get('/metrics', (c) => {
    if (options.metricsBearerToken) {
      const auth = c.req.header('authorization') ?? '';
      const expected = `Bearer ${options.metricsBearerToken}`;
      const actualHash = crypto.createHash('sha256').update(auth, 'utf8').digest();
      const expectedHash = crypto.createHash('sha256').update(expected, 'utf8').digest();
      if (!crypto.timingSafeEqual(actualHash, expectedHash)) {
        return c.text('Unauthorized', 401);
      }
    }
    return c.text(metrics.renderPrometheus(), 200, {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
    });
  });

  const handleMcpForOrg = async (c: Context, orgId: string): Promise<Response> => {
    const dnsErr = validateDnsRebinding(c.req.raw);
    if (dnsErr) return dnsErr;

    const resource = `${options.publicBaseUrl}/o/${orgId}/mcp`;
    const authRes = await options.authenticateMcpRequest(c, orgId, resource);
    if (!authRes.ok) {
      return c.json(authRes.body, authRes.status as 401, authRes.headers);
    }

    const reqId = reqIds.get(c.req.raw) ?? c.req.header('x-request-id');
    let mcpReq = c.req.raw;
    if (reqId && !c.req.raw.headers.has('x-request-id')) {
      const reqHeaders = new Headers(c.req.raw.headers);
      reqHeaders.set('x-request-id', reqId);
      mcpReq = new Request(c.req.raw.url, {
        method: c.req.raw.method,
        headers: reqHeaders,
        body: c.req.raw.body,
        ...(c.req.raw.body ? { duplex: 'half' } : {}),
      } as RequestInit);
    }

    const mcpResponse = await mcpHandler.fetch(mcpReq, { authInfo: authRes.authInfo });
    const headers = new Headers(mcpResponse.headers);
    if (reqId) headers.set('x-request-id', reqId);
    headers.set('X-Accel-Buffering', 'no');
    for (const [k, v] of Object.entries(gate.getWarningHeaders(orgId, nowFn()))) {
      headers.set(k, v);
    }
    return new Response(mcpResponse.body, {
      status: mcpResponse.status,
      statusText: mcpResponse.statusText,
      headers,
    });
  };

  app.all('/o/:orgId/mcp', (c) => handleMcpForOrg(c, c.req.param('orgId')));

  if (options.enableSingleOrgMcpAlias) {
    app.all('/mcp', async (c) => {
      const orgs = await store.listOrgs();
      const targetOrgId = orgs[0]?.orgId;
      if (!targetOrgId) {
        return c.json({ error: 'not_configured', message: 'No Salesforce org configured.' }, 404);
      }
      return handleMcpForOrg(c, targetOrgId);
    });
  }

  // REST v1 Parity
  app.post('/o/:orgId/v1/describe', (c) =>
    handleRestDescribe(c, c.req.param('orgId'), toolService, gate, options.authenticateRestRequest, {
      nowFn,
      requestId: reqIds.get(c.req.raw),
    }),
  );
  app.post('/o/:orgId/v1/query', (c) =>
    handleRestQuery(c, c.req.param('orgId'), toolService, gate, options.authenticateRestRequest, {
      nowFn,
      requestId: reqIds.get(c.req.raw),
    }),
  );

  if (options.mountExtraRoutes) {
    options.mountExtraRoutes(app, { toolService, metrics, rateLimiter, auditLogger });
  }

  return app;
}
