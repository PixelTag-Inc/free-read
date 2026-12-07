import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  signJwtAccessToken,
  verifyJwtAccessToken,
  signPaginationCursor,
  verifyPaginationCursor,
  signSessionCookie,
  verifySessionCookie,
} from '../../src/auth/jwt.ts';

describe('JWT & HMAC Token Domain Separation', () => {
  const secret = crypto.randomBytes(32);

  it('signs, verifies, and prevents cross-type token confusion with shared secret', () => {
    const now = 1_700_000_000;
    const accessToken = signJwtAccessToken(
      {
        iss: 'https://auth.test',
        sub: '005_1',
        aud: 'https://mcp.test/o/00D_1/mcp',
        org_id: '00D_1',
        user_id: '005_1',
        scope: 'mcp:tools',
        client_id: 'c1',
        iat: now,
        exp: now + 300,
      },
      secret,
    );
    const cursor = signPaginationCursor(
      {
        soqlHash: 'abc',
        soql: 'SELECT Id FROM Account',
        generationId: 1,
        offset: 10,
        pageSize: 10,
        userId: '005_1',
        orgId: '00D_1',
        exp: now + 300,
      },
      secret,
    );
    const session = signSessionCookie(
      {
        userId: '005_1',
        orgId: '00D_1',
        username: 'u@test',
        role: 'admin',
        csrfToken: 'csrf_1',
        exp: now + 300,
      },
      secret,
    );

    assert.equal(verifyJwtAccessToken(accessToken, secret, now)?.user_id, '005_1');
    assert.equal(verifyPaginationCursor(cursor, secret, now)?.offset, 10);
    assert.equal(verifySessionCookie(session, secret, now)?.username, 'u@test');

    // Cross-type tokens must fail verification
    assert.equal(verifyJwtAccessToken(cursor, secret, now), null);
    assert.equal(verifyJwtAccessToken(session, secret, now), null);
    assert.equal(verifyPaginationCursor(accessToken, secret, now), null);
    assert.equal(verifyPaginationCursor(session, secret, now), null);
    assert.equal(verifySessionCookie(accessToken, secret, now), null);
    assert.equal(verifySessionCookie(cursor, secret, now), null);
  });

  it('rejects expired cursors and invalid offset/pageSize', () => {
    const now = 1_700_000_000;
    const expiredCursor = signPaginationCursor(
      {
        soqlHash: 'abc',
        soql: 'SELECT Id FROM Account',
        generationId: 1,
        offset: 10,
        pageSize: 10,
        userId: '005_1',
        orgId: '00D_1',
        exp: now - 1,
      },
      secret,
    );
    assert.equal(verifyPaginationCursor(expiredCursor, secret, now), null);

    const negOffsetCursor = signPaginationCursor(
      {
        soqlHash: 'abc',
        soql: 'SELECT Id FROM Account',
        generationId: 1,
        offset: -5,
        pageSize: 10,
        userId: '005_1',
        orgId: '00D_1',
      },
      secret,
    );
    assert.equal(verifyPaginationCursor(negOffsetCursor, secret, now), null);
  });
});
