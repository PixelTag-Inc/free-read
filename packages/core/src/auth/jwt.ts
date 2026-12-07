import crypto from 'node:crypto';

export interface AccessTokenClaims {
  iss: string;
  sub: string; // userId
  aud: string; // canonical resource URL
  org_id: string;
  user_id: string;
  scope: string;
  client_id: string;
  iat: number;
  exp: number;
}

export interface PaginationCursorPayload {
  soqlHash: string;
  soql: string;
  generationId: number;
  offset: number;
  pageSize: number;
  userId: string;
  orgId: string;
  exp?: number;
}

export interface SessionCookiePayload {
  userId: string;
  orgId: string;
  username: string;
  role: 'admin' | 'member';
  csrfToken: string;
  exp: number;
}

function signHmacToken(payload: unknown, secret: Buffer, typ: string): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ }), 'utf8').toString('base64url');
  const bodyB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`${headerB64}.${bodyB64}`).digest('base64url');
  return `${headerB64}.${bodyB64}.${sig}`;
}

function verifyHmacToken<T>(token: string, secret: Buffer, expectedTyp: string): T | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, bodyB64, sigB64] = parts;
  const expected = crypto.createHmac('sha256', secret).update(`${headerB64}.${bodyB64}`).digest();
  const actual = Buffer.from(sigB64, 'base64url');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return null;
  }
  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
      alg?: string;
      typ?: string;
    };
    if (header.alg !== 'HS256' || header.typ !== expectedTyp) {
      return null;
    }
    return JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8')) as T;
  } catch {
    return null;
  }
}

export function signJwtAccessToken(claims: AccessTokenClaims, secret: Buffer): string {
  return signHmacToken(claims, secret, 'at+jwt');
}

export function verifyJwtAccessToken(
  token: string,
  secret: Buffer,
  nowSec = Math.floor(Date.now() / 1000),
): AccessTokenClaims | null {
  const claims = verifyHmacToken<AccessTokenClaims>(token, secret, 'at+jwt');
  if (!claims) return null;
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec) return null;
  if (!claims.org_id || !claims.user_id || !claims.aud) return null;
  return claims;
}

export function signPaginationCursor(payload: PaginationCursorPayload, secret: Buffer): string {
  return signHmacToken(payload, secret, 'cursor+jwt');
}

export function verifyPaginationCursor(
  token: string,
  secret: Buffer,
  nowSec = Math.floor(Date.now() / 1000),
): PaginationCursorPayload | null {
  const payload = verifyHmacToken<PaginationCursorPayload>(token, secret, 'cursor+jwt');
  if (!payload) return null;
  if (
    typeof payload.generationId !== 'number' ||
    !Number.isInteger(payload.offset) ||
    payload.offset < 0 ||
    !Number.isInteger(payload.pageSize) ||
    payload.pageSize <= 0 ||
    !payload.orgId ||
    !payload.userId ||
    !payload.soql
  ) {
    return null;
  }
  if (payload.exp !== undefined && (typeof payload.exp !== 'number' || payload.exp <= nowSec)) {
    return null;
  }
  return payload;
}

export function signSessionCookie(payload: SessionCookiePayload, secret: Buffer): string {
  return signHmacToken(payload, secret, 'session+jwt');
}

export function verifySessionCookie(
  token: string,
  secret: Buffer,
  nowSec = Math.floor(Date.now() / 1000),
): SessionCookiePayload | null {
  const payload = verifyHmacToken<SessionCookiePayload>(token, secret, 'session+jwt');
  if (!payload || typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (
    typeof payload.userId !== 'string' ||
    !payload.userId ||
    typeof payload.orgId !== 'string' ||
    !payload.orgId ||
    (payload.role !== 'admin' && payload.role !== 'member') ||
    typeof payload.csrfToken !== 'string'
  ) {
    return null;
  }
  return payload;
}
