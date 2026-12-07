import crypto from 'node:crypto';
import type { Hono } from 'hono';
import {
  createCoreApp,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  NoopQueryGate,
  type CoreStore,
  type EnvelopeCrypto,
  type GenerationManager,
  type SnapshotSource,
  type SqliteQueryPool,
  type SyncCoordinator,
} from '@free-read/core';
import type { LocalSfdcAuthDeps } from './auth/local-sfdc-auth.ts';
import type { LocalConfig } from './local-config.ts';
import { mountLocalWebRoutes } from './local-web-api.ts';

export interface CreateLocalAppOptions {
  config: LocalConfig;
  store: CoreStore;
  pool: SqliteQueryPool;
  generationManager: GenerationManager;
  envelopeCrypto: EnvelopeCrypto;
  snapshotSource?: SnapshotSource;
  syncCoordinator?: SyncCoordinator;
  localSfdcDeps?: LocalSfdcAuthDeps;
  webDistDir?: string;
  silentAuditStdout?: boolean;
  onAuditLog?: (entry: Record<string, unknown>) => void;
  nowFn?: () => Date;
  isReadyFn?: () => Promise<{ ready: boolean; reason?: string }>;
}

export function createLocalApp(options: CreateLocalAppOptions): Hono {
  const { config, store, pool, generationManager, envelopeCrypto } = options;

  const authenticateLocalHttp = async (
    authHeader: string | undefined,
    orgId: string,
  ): Promise<
    | { ok: true; userId: string; authType: 'local'; token: string }
    | { ok: false; status: 401 | 403 | 404; body: Record<string, unknown> }
  > => {
    const expected = config.localBearerToken;
    if (!expected || !authHeader || !authHeader.startsWith('Bearer ')) {
      return { ok: false, status: 401, body: { error: 'unauthorized', message: 'Missing or invalid local Bearer token.' } };
    }
    const provided = authHeader.slice(7).trim();
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, status: 401, body: { error: 'invalid_token', message: 'Invalid local Bearer token.' } };
    }
    const members = await store.listOrgMembers(orgId);
    const owner = members[0];
    if (!owner) {
      return { ok: false, status: 404, body: { error: 'not_configured', message: `Org '${orgId}' is not connected locally.` } };
    }
    return { ok: true, userId: owner.userId, authType: 'local', token: provided };
  };

  return createCoreApp({
    modeLabel: 'local',
    publicBaseUrl: config.publicBaseUrl,
    jwtSecret: config.jwtSecret,
    store,
    pool,
    generationManager,
    gate: new NoopQueryGate(),
    allowedHosts: Array.from(new Set([...localhostAllowedHostnames()])),
    allowedOrigins: Array.from(new Set([...localhostAllowedOrigins()])),
    enforceGlobalDnsRebinding: true,
    enableSingleOrgMcpAlias: true,
    silentAuditStdout: options.silentAuditStdout ?? true,
    onAuditLog: options.onAuditLog,
    nowFn: options.nowFn,
    isReadyFn: options.isReadyFn,
    authenticateMcpRequest: async (c, orgId, resource) => {
      const localAuth = await authenticateLocalHttp(c.req.header('authorization'), orgId);
      if (!localAuth.ok) {
        return { ok: false, status: localAuth.status, body: localAuth.body };
      }
      return {
        ok: true,
        authInfo: {
          token: localAuth.token,
          clientId: 'local-mcp',
          scopes: ['read'],
          resource: new URL(resource),
          extra: { orgId, userId: localAuth.userId, authType: 'local' },
        },
      };
    },
    authenticateRestRequest: async (c, orgId) => {
      const res = await authenticateLocalHttp(c.req.header('authorization'), orgId);
      if (!res.ok) {
        return { ok: false, status: (res.status === 404 ? 403 : res.status) as 401 | 403, body: res.body };
      }
      return { ok: true, userId: res.userId, authType: res.authType };
    },
    mountExtraRoutes: (honoApp) => {
      mountLocalWebRoutes(honoApp, {
        config,
        store,
        generationManager,
        envelopeCrypto,
        snapshotSource: options.snapshotSource,
        syncCoordinator: options.syncCoordinator,
        localSfdcDeps: options.localSfdcDeps,
        webDistDir: options.webDistDir,
      });
    },
  });
}
