import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EnvelopeCrypto,
  GenerationManager,
  SqliteCoreStore,
  SqliteQueryPool,
} from '@free-read/core';
import { loadLocalConfig } from '../src/local-config.ts';
import { createLocalApp } from '../src/local-server.ts';

describe('Local Web API & React SPA', () => {
  it('builds offline-safe 3-tab Local SPA without external CDNs and serves /app/* with strict CSP + CSRF', async () => {
    execFileSync('npm', ['run', 'build:web'], { cwd: process.cwd(), stdio: 'pipe' });
    const distWeb = path.resolve('dist/web');
    const html = fs.readFileSync(path.join(distWeb, 'index.html'), 'utf8');
    assert.ok(!html.includes('https://'), 'SPA index.html must not contain external CDN links');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-local-web-'));
    const cfg = loadLocalConfig({ DATA_DIR: dir, PORT: '8092' });
    const store = new SqliteCoreStore(path.join(dir, 'control-plane.sqlite'));
    await store.init();
    const pool = new SqliteQueryPool({ poolSize: 1 });
    const gm = new GenerationManager(dir, pool, { retainPreviousGenerations: 1 });
    const ec = new EnvelopeCrypto(cfg.encryptionMasterKeys, cfg.currentKeyVersion);

    try {
      const orgId = '00D000000000001EAA';
      await store.upsertOrg({
        orgId,
        orgName: 'Local Web Org',
        instanceUrl: 'https://local.my.salesforce.com',
        isSandbox: false,
        status: 'active',
        shardId: 'local',
        activeGeneration: 0,
        syncSchedule: 'daily',
        syncHourUtc: 4,
        syncMode: 'full',
        syncConfig: { objectAllowlist: ['Account'], fieldDenylist: {}, customObjectHierarchyOverrides: {} },
        createdAt: '2026-12-07T00:00:00.000Z',
      });
      await store.upsertOrgMember({
        orgId,
        userId: '005OWNER',
        username: 'owner@local.test',
        role: 'admin',
        createdAt: '2026-12-07T00:00:00.000Z',
      });

      const app = createLocalApp({
        config: cfg,
        store,
        pool,
        generationManager: gm,
        envelopeCrypto: ec,
        webDistDir: distWeb,
      });

      const localHeaders = { Host: '127.0.0.1:8092' };
      const appRes = await app.request('/app/', { headers: localHeaders });
      assert.equal(appRes.status, 200);
      assert.match(appRes.headers.get('content-security-policy') ?? '', /default-src 'self'/);

      const meRes = await app.request('/api/me', { headers: localHeaders });
      assert.equal(meRes.status, 200);
      const cookie = (meRes.headers.get('set-cookie') ?? '').split(';')[0];
      const meJson = (await meRes.json()) as { csrfToken: string; mode: string; activeOrg: { orgId: string } };
      assert.equal(meJson.mode, 'local');
      assert.equal(meJson.activeOrg.orgId, orgId);

      // Missing CSRF token rejected
      const badCsrf = await app.request(`/api/orgs/${orgId}/purge`, {
        method: 'POST',
        headers: { ...localHeaders, Cookie: cookie },
      });
      assert.equal(badCsrf.status, 403);

      // Valid CSRF purges org cleanly
      const goodPurge = await app.request(`/api/orgs/${orgId}/purge`, {
        method: 'POST',
        headers: { ...localHeaders, Cookie: cookie, 'X-CSRF-Token': meJson.csrfToken },
      });
      assert.equal(goodPurge.status, 200);
      assert.equal(await store.getOrg(orgId), null);
    } finally {
      await pool.close();
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
