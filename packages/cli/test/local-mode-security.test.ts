import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  EnvelopeCrypto,
  GenerationManager,
  SqliteCoreStore,
  SqliteQueryPool,
  buildPersonalAuthorizationTables,
  type OrgSchema,
} from '@free-read/core';
import { loadLocalConfig, rotateLocalBearerToken } from '../src/local-config.ts';
import { createLocalApp } from '../src/local-server.ts';

describe('Local Mode Security Boundaries & Secrets', () => {
  it('enforces loopback bindHost, auto-manages 0600 secrets, disables OAuth/PATs, and protects localhost MCP HTTP', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-local-sec-'));

    // Non-loopback bindHost is rejected in local mode unless LOCAL_DOCKER_BRIDGE=1
    assert.throws(
      () => loadLocalConfig({ DATA_DIR: dir, BIND_HOST: '0.0.0.0' }),
      /loopback/i,
    );
    const bridgeCfg = loadLocalConfig({ DATA_DIR: dir, BIND_HOST: '0.0.0.0', LOCAL_DOCKER_BRIDGE: '1' });
    assert.equal(bridgeCfg.localDockerBridge, true);

    const config = loadLocalConfig({ DATA_DIR: dir, PORT: '8089' });
    assert.equal(config.bindHost, '127.0.0.1');
    assert.equal(config.publicBaseUrl, 'http://127.0.0.1:8089');
    assert.ok(config.localBearerToken?.startsWith('fr_local_'));
    assert.ok(fs.existsSync(path.join(dir, '.master-key')));
    assert.ok(fs.existsSync(path.join(dir, '.local-token')));

    const keyMode = fs.statSync(path.join(dir, '.master-key')).mode & 0o777;
    const tokMode = fs.statSync(path.join(dir, '.local-token')).mode & 0o777;
    assert.equal(keyMode, 0o600);
    assert.equal(tokMode, 0o600);

    const rotated = rotateLocalBearerToken(dir);
    assert.notEqual(rotated, config.localBearerToken);
    assert.equal(fs.readFileSync(path.join(dir, '.local-token'), 'utf8').trim(), rotated);

    // Reload config so it picks up the rotated token
    const activeCfg = loadLocalConfig({ DATA_DIR: dir, PORT: '8089' });
    const store = new SqliteCoreStore(path.join(dir, 'cp.sqlite'));
    await store.init();
    const pool = new SqliteQueryPool({ poolSize: 1 });
    const gm = new GenerationManager(dir, pool, { retainPreviousGenerations: 1 });
    const ec = new EnvelopeCrypto(activeCfg.encryptionMasterKeys, activeCfg.currentKeyVersion);

    const orgId = '00D000000000001EAA';
    const userId = '005OWNER0000001AAA';

    try {
      await store.upsertOrg({
        orgId,
        orgName: 'Local Solo Org',
        instanceUrl: 'https://solo.my.salesforce.com',
        isSandbox: false,
        status: 'active',
        shardId: 'local',
        activeGeneration: 1,
        syncSchedule: 'daily',
        syncHourUtc: 4,
        syncMode: 'full',
        syncConfig: { objectAllowlist: ['Account'], fieldDenylist: {}, customObjectHierarchyOverrides: {} },
        createdAt: '2026-12-01T00:00:00.000Z',
      });
      await store.upsertOrgMember({
        orgId,
        userId,
        username: 'solo@acme.test',
        role: 'admin',
        createdAt: '2026-12-01T00:00:00.000Z',
      });

      const snapPath = gm.getGenerationPath(orgId, 1);
      const db = new DatabaseSync(snapPath);
      const schema: OrgSchema = {
        orgId,
        orgName: 'Local Solo Org',
        orgDefaultTimeZone: 'UTC',
        fiscal: { fiscalYearStartMonth: 1, usesStartDateAsFiscalYearName: false, hasCustomFiscalYear: false },
        snapshotScope: 'personal',
        ownerUserId: userId,
        ownerUserMeta: { username: 'solo@acme.test', timeZoneSidKey: 'UTC', profileName: 'Standard User' },
        activeRestrictionRuleObjects: [],
        keyPrefixMap: { '001': 'Account' },
        objects: {
          Account: {
            name: 'Account',
            keyPrefix: '001',
            internalSharingModel: 'Read',
            grantAccessUsingHierarchies: true,
            fields: {
              Id: { name: 'Id', type: 'id', permissionable: false },
              Name: { name: 'Name', type: 'string', permissionable: false },
            },
            childRelationships: {},
          },
        },
      };
      db.exec(`
        CREATE TABLE Account (Id TEXT PRIMARY KEY, Name TEXT COLLATE NOCASE);
        INSERT INTO Account (Id, Name) VALUES ('001A', 'Local Widget Co');
        CREATE TABLE _fr_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO _fr_meta (key, value) VALUES ('schema_json', '${JSON.stringify(schema).replace(/'/g, "''")}');
        INSERT INTO _fr_meta (key, value) VALUES ('snapshot_synced_at', '2026-12-07T00:00:00.000Z');
      `);
      buildPersonalAuthorizationTables(db, schema);
      db.close();
      gm.registerInitial(orgId, 1, snapPath);

      const app = createLocalApp({
        config: activeCfg,
        store,
        pool,
        generationManager: gm,
        envelopeCrypto: ec,
        webDistDir: path.resolve('dist/web'),
      });

      const localHeaders = { Host: '127.0.0.1:8089' };

      // Multi-user OAuth AS & PAT routes return 404 in local mode
      assert.equal((await app.request('/.well-known/oauth-authorization-server', { headers: localHeaders })).status, 404);
      assert.equal((await app.request('/oauth/register', { method: 'POST', headers: localHeaders })).status, 404);
      assert.equal((await app.request(`/api/orgs/${orgId}/pats`, { headers: localHeaders })).status, 404);
      assert.equal((await app.request('/api/license', { headers: localHeaders })).status, 404);

      // Plain HTTP /app/* omits Strict-Transport-Security
      const meRes = await app.request('/api/me', { headers: localHeaders });
      assert.equal(meRes.status, 200);
      const meJson = (await meRes.json()) as { authenticated: boolean; mode: string; csrfToken?: string };
      assert.equal(meJson.authenticated, true);
      assert.equal(meJson.mode, 'local');
      assert.ok(meJson.csrfToken);

      const appHtmlRes = await app.request('/app/', { headers: localHeaders });
      if (appHtmlRes.status === 200) {
        assert.equal(appHtmlRes.headers.get('strict-transport-security'), null);
      }

      // External Host header rejected by DNS rebinding guard
      const evilHostRes = await app.request('http://evil.attacker.com/mcp', {
        method: 'POST',
        headers: { Host: 'evil.attacker.com', Authorization: `Bearer ${rotated}` },
        body: '{}',
      });
      assert.equal(evilHostRes.status, 403);

      // Missing/bad bearer token rejected 401; valid .local-token succeeds on /o/:orgId/v1/query
      const unauthQuery = await app.request(`/o/${orgId}/v1/query`, {
        method: 'POST',
        headers: { ...localHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ soql: 'SELECT Id, Name FROM Account' }),
      });
      assert.equal(unauthQuery.status, 401);

      const authQuery = await app.request(`/o/${orgId}/v1/query`, {
        method: 'POST',
        headers: {
          ...localHeaders,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rotated}`,
        },
        body: JSON.stringify({ soql: 'SELECT Id, Name FROM Account' }),
      });
      assert.equal(authQuery.status, 200);
      const qData = (await authQuery.json()) as { records: Array<{ Name: string }> };
      assert.equal(qData.records[0].Name, 'Local Widget Co');
    } finally {
      await pool.close();
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
