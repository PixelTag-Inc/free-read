import net from 'node:net';
import type { Context } from 'hono';
import { FreeReadError } from '../query/types.ts';
import type { QueryEntitlementGate } from '../entitlement/gate.ts';
import type { FreeReadToolService } from './tools.ts';

export type RestAuthenticateFn = (
  c: Context,
  orgId: string,
) => Promise<
  | { ok: true; userId: string; authType: 'oauth' | 'pat' | 'local' }
  | { ok: false; status: 401 | 402 | 403 | 429; headers?: Record<string, string>; body: Record<string, unknown> }
>;

export interface RestHandlerOptions {
  nowFn?: () => Date;
  requestId?: string;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

export async function handleRestDescribe(
  c: Context,
  orgId: string,
  toolService: FreeReadToolService,
  gate: QueryEntitlementGate,
  authenticateFn: RestAuthenticateFn,
  options?: RestHandlerOptions,
): Promise<Response> {
  const res = await authenticateFn(c, orgId);
  if (!res.ok) return c.json(res.body, res.status, res.headers);

  let body: { object?: string; includePicklistValues?: boolean } = {};
  try {
    const raw = await c.req.text();
    if (raw.trim()) {
      const parsed: unknown = JSON.parse(raw);
      if (!isPlainObject(parsed)) {
        return c.json({ code: 'SOQL_SYNTAX_ERROR', message: 'Request body must be a JSON object.' }, 400);
      }
      if (parsed.object !== undefined && typeof parsed.object !== 'string') {
        return c.json({ code: 'SOQL_SYNTAX_ERROR', message: '"object" must be a string.' }, 400);
      }
      if (parsed.includePicklistValues !== undefined && typeof parsed.includePicklistValues !== 'boolean') {
        return c.json({ code: 'SOQL_SYNTAX_ERROR', message: '"includePicklistValues" must be a boolean.' }, 400);
      }
      body = parsed as typeof body;
    }
  } catch {
    return c.json({ code: 'SOQL_SYNTAX_ERROR', message: 'Invalid JSON request body.' }, 400);
  }

  const requestId = options?.requestId ?? c.req.header('x-request-id') ?? 'rest-req';
  try {
    const out = await toolService.describe(
      {
        orgId,
        userId: res.userId,
        authType: res.authType,
        requestId,
      },
      body,
    );
    const warnHeaders = gate.getWarningHeaders(orgId, options?.nowFn?.());
    return c.json(out, 200, warnHeaders);
  } catch (err) {
    return errorToJsonResponse(c, err);
  }
}

export async function handleRestQuery(
  c: Context,
  orgId: string,
  toolService: FreeReadToolService,
  gate: QueryEntitlementGate,
  authenticateFn: RestAuthenticateFn,
  options?: RestHandlerOptions,
): Promise<Response> {
  const res = await authenticateFn(c, orgId);
  if (!res.ok) return c.json(res.body, res.status, res.headers);

  let body: { soql?: string; cursor?: string; pageSize?: number };
  try {
    const parsed: unknown = await c.req.json();
    if (!isPlainObject(parsed)) {
      return c.json({ code: 'SOQL_SYNTAX_ERROR', message: 'Request body must be a JSON object.' }, 400);
    }
    if (parsed.soql !== undefined && typeof parsed.soql !== 'string') {
      return c.json({ code: 'SOQL_SYNTAX_ERROR', message: '"soql" must be a string.' }, 400);
    }
    if (parsed.cursor !== undefined && typeof parsed.cursor !== 'string') {
      return c.json({ code: 'SOQL_SYNTAX_ERROR', message: '"cursor" must be a string.' }, 400);
    }
    if (
      parsed.pageSize !== undefined &&
      (typeof parsed.pageSize !== 'number' || !Number.isFinite(parsed.pageSize))
    ) {
      return c.json({ code: 'SOQL_SYNTAX_ERROR', message: '"pageSize" must be a finite number.' }, 400);
    }
    body = parsed as typeof body;
  } catch {
    return c.json({ code: 'SOQL_SYNTAX_ERROR', message: 'Invalid JSON request body.' }, 400);
  }

  const requestId = options?.requestId ?? c.req.header('x-request-id') ?? 'rest-req';
  try {
    const out = await toolService.query(
      {
        orgId,
        userId: res.userId,
        authType: res.authType,
        requestId,
      },
      body,
    );
    const warnHeaders = gate.getWarningHeaders(orgId, options?.nowFn?.());
    return c.json(out, 200, warnHeaders);
  } catch (err) {
    return errorToJsonResponse(c, err);
  }
}

function errorToJsonResponse(c: Context, err: unknown): Response {
  if (err instanceof FreeReadError) {
    const headers: Record<string, string> = {};
    if (err.retryAfterSeconds !== undefined) {
      headers['Retry-After'] = String(err.retryAfterSeconds);
    }
    return c.json(err.toJSONPayload(), err.httpStatus as 400, headers);
  }
  return c.json({ code: 'INTERNAL_ERROR', message: 'Internal server error' }, 500);
}

export function getClientIp(c: Context, options?: { trustProxy?: boolean }): string {
  if (options?.trustProxy === false) {
    return '127.0.0.1';
  }
  const flyIp = c.req.header('fly-client-ip');
  if (flyIp) {
    const candidate = flyIp.trim();
    if (net.isIP(candidate) !== 0) return candidate;
  }
  const xff = c.req.header('x-forwarded-for');
  if (xff) {
    const parts = xff.split(',');
    for (let i = parts.length - 1; i >= 0; i--) {
      const candidate = parts[i].trim();
      if (net.isIP(candidate) !== 0) return candidate;
    }
  }
  return '127.0.0.1';
}
