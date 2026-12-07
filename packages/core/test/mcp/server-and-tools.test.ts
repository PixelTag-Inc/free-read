import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import {
  buildPersonalAuthorizationTables,
  createCoreApp,
  createFreeReadMcpServer,
  FreeReadToolService,
  GenerationManager,
  getClientIp,
  handleRestQuery,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  MetricsRegistry,
  NoopQueryGate,
  SlidingWindowRateLimiter,
  SqliteCoreStore,
  SqliteQueryPool,
  AuditLogger,
  type OrgSchema,
} from '../../src/index.ts';

function createSampleSnapshot(dir: string, orgId: string, genId: number, rowCount = 5): string {
  const snapshotsDir = path.join(dir, 'snapshots');
  fs.mkdirSync(snapshotsDir, { recursive: true });
  const filePath = path.join(snapshotsDir, `org-${orgId}-gen-${genId}.sqlite`);
  const schema: OrgSchema = {
    orgId,
    orgName: 'Server Test Org',
    orgDefaultTimeZone: 'UTC',
    fiscal: { fiscalYearStartMonth: 1, usesStartDateAsFiscalYearName: false, hasCustomFiscalYear: false },
    snapshotScope: 'personal',
    ownerUserId: '005_owner',
    ownerUserMeta: { username: 'owner@test', timeZoneSidKey: 'UTC', profileName: 'Standard User' },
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

  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE Account (Id TEXT PRIMARY KEY, Name TEXT COLLATE NOCASE);
    CREATE TABLE _fr_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO _fr_meta VALUES ('schema_json', '${JSON.stringify(schema).replace(/'/g, "''")}');
    INSERT INTO _fr_meta VALUES ('snapshot_synced_at', '2026-12-07T00:00:00.000Z');
    CREATE TABLE _fr_object_counts (sobject TEXT PRIMARY KEY, row_count INTEGER NOT NULL);
    INSERT INTO _fr_object_counts VALUES ('Account', ${rowCount});
  `);
  const ins = db.prepare('INSERT INTO Account VALUES (?, ?)');
  for (let i = 1; i <= rowCount; i++) {
    ins.run(`001_${i}`, `Acct ${i}`);
  }
  buildPersonalAuthorizationTables(db, schema);
  db.close();
  return filePath;
}

describe('Core HTTP Server, MCP, REST v1 & ToolService', () => {
  it('enforces streaming body limit, global DNS rebinding, metrics auth, REST validation, and error sanitization', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-server-test-'));
    const orgId = '00D000000000001EAA';
    const store = new SqliteCoreStore(path.join(dir, 'core.sqlite'));
    const pool = new SqliteQueryPool({ poolSize: 1 });
    const gm = new GenerationManager(dir, pool);
    const auditLogs: Array<Record<string, unknown>> = [];

    try {
      await store.init();
      await store.upsertOrg({
        orgId,
        orgName: 'Server Test Org',
        instanceUrl: 'https://test.my.salesforce.com',
        isSandbox: false,
        status: 'active',
        shardId: 'local',
        activeGeneration: 1,
        syncSchedule: 'daily',
        syncHourUtc: 4,
        syncMode: 'full',
        syncConfig: { objectAllowlist: ['Account'], fieldDenylist: {}, customObjectHierarchyOverrides: {} },
        createdAt: '2026-12-07T00:00:00.000Z',
      });
      gm.registerInitial(orgId, 1, createSampleSnapshot(dir, orgId, 1, 5));

      const app = createCoreApp({
        modeLabel: 'test',
        publicBaseUrl: 'http://127.0.0.1:8080',
        jwtSecret: crypto.randomBytes(32),
        store,
        pool,
        generationManager: gm,
        allowedHosts: localhostAllowedHostnames(),
        allowedOrigins: localhostAllowedOrigins(),
        enforceGlobalDnsRebinding: true,
        metricsBearerToken: 'secret-metrics-tok',
        onAuditLog: (entry) => auditLogs.push(entry),
        authenticateMcpRequest: async () => ({
          ok: true,
          authInfo: {
            token: 't',
            clientId: 'c',
            scopes: ['mcp:tools'],
            extra: { orgId, userId: '005_owner', authType: 'local' },
          },
        }),
        authenticateRestRequest: async () => ({ ok: true, userId: '005_owner', authType: 'local' }),
        mountExtraRoutes: (hono) => {
          hono.get('/boom', () => {
            throw new Error('sensitive sqlite path /var/data/secret.db');
          });
        },
      });

      const localHeaders = { Host: '127.0.0.1:8080' };

      // Global DNS rebinding protects /healthz and /metrics
      const evilHealth = await app.request('http://evil.attacker.com/healthz', {
        headers: { Host: 'evil.attacker.com' },
      });
      assert.equal(evilHealth.status, 403);

      const goodHealth = await app.request('/healthz', { headers: localHeaders });
      assert.equal(goodHealth.status, 200);

      // /metrics bearer auth
      assert.equal((await app.request('/metrics', { headers: localHeaders })).status, 401);
      assert.equal(
        (
          await app.request('/metrics', {
            headers: { ...localHeaders, Authorization: 'Bearer secret-metrics-tok' },
          })
        ).status,
        200,
      );

      // Chunked > 256 KB body without Content-Length is rejected with 413
      const bigStream = new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(64 * 1024).fill(65);
          for (let i = 0; i < 5; i++) controller.enqueue(chunk);
          controller.close();
        },
      });
      const chunkedReq = new Request('http://127.0.0.1:8080/o/' + orgId + '/v1/query', {
        method: 'POST',
        headers: { ...localHeaders, 'Content-Type': 'application/json' },
        body: bigStream,
        duplex: 'half',
      } as RequestInit);
      const bigRes = await app.request(chunkedReq);
      assert.equal(bigRes.status, 413);

      // REST non-object JSON body (null) and invalid field types return 400 SOQL_SYNTAX_ERROR
      const nullBodyRes = await app.request(`/o/${orgId}/v1/query`, {
        method: 'POST',
        headers: { ...localHeaders, 'Content-Type': 'application/json' },
        body: 'null',
      });
      assert.equal(nullBodyRes.status, 400);

      const badTypeRes = await app.request(`/o/${orgId}/v1/describe`, {
        method: 'POST',
        headers: { ...localHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ object: 123 }),
      });
      assert.equal(badTypeRes.status, 400);

      // Generated x-request-id propagates into audit log (not 'rest-req')
      const queryRes = await app.request(`/o/${orgId}/v1/query`, {
        method: 'POST',
        headers: { ...localHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ soql: 'SELECT Id FROM Account ORDER BY Id', pageSize: 2 }),
      });
      assert.equal(queryRes.status, 200);
      const reqIdHeader = queryRes.headers.get('x-request-id');
      assert.ok(reqIdHeader && reqIdHeader !== 'rest-req');
      assert.equal(auditLogs.at(-1)?.requestId, reqIdHeader);

      // Generated x-request-id propagates into both response header and audit log on MCP
      const mcpRes = await app.request(`/o/${orgId}/mcp`, {
        method: 'POST',
        headers: {
          ...localHeaders,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'query', arguments: { soql: 'SELECT Id FROM Account' } },
        }),
      });
      assert.equal(mcpRes.status, 200);
      await mcpRes.text();
      const mcpReqId = mcpRes.headers.get('x-request-id');
      assert.ok(mcpReqId && mcpReqId !== 'mcp-req');
      assert.equal(auditLogs.at(-1)?.requestId, mcpReqId);

      // Non-FreeReadError exceptions sanitize internal error details on REST & MCP
      const throwingService = {
        query: async () => {
          throw new Error('secret internal sqlite path /tmp/leaked.db');
        },
        describe: async () => {
          throw new Error('secret internal sqlite path /tmp/leaked.db');
        },
      } as unknown as FreeReadToolService;

      const restErrApp = new Hono();
      restErrApp.post('/q', (c) =>
        handleRestQuery(c, orgId, throwingService, new NoopQueryGate(), async () => ({
          ok: true,
          userId: '005_owner',
          authType: 'local',
        })),
      );
      const restErrRes = await restErrApp.request('/q', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ soql: 'SELECT Id FROM Account' }),
      });
      assert.equal(restErrRes.status, 500);
      const restErrJson = (await restErrRes.json()) as { code: string; message: string };
      assert.equal(restErrJson.code, 'INTERNAL_ERROR');
      assert.equal(restErrJson.message, 'Internal server error');
      assert.ok(!JSON.stringify(restErrJson).includes('/tmp/leaked.db'));

      const mcpServer = createFreeReadMcpServer(throwingService, () => ({
        orgId,
        userId: '005_owner',
        authType: 'local',
        requestId: 'r-err',
      }));
      const registeredTools = (mcpServer as unknown as { _registeredTools: Record<string, { handler: (a: unknown) => Promise<{ isError?: boolean; structuredContent?: { message?: string } }> }> })._registeredTools;
      const toolOut = await registeredTools.query.handler({ soql: 'SELECT Id FROM Account' });
      assert.equal(toolOut.isError, true);
      assert.equal(toolOut.structuredContent?.message, 'Internal server error');
    } finally {
      await pool.close();
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates getClientIp rightmost XFF + trustProxy=false and FreeReadToolService pagination & rate limits', async () => {
    const hono = new Hono();
    let ipDefault = '';
    let ipUntrusted = '';
    hono.get('/ip', (c) => {
      ipDefault = getClientIp(c);
      ipUntrusted = getClientIp(c, { trustProxy: false });
      return c.text('ok');
    });
    await hono.request('/ip', {
      headers: { 'x-forwarded-for': 'spoofed.ip, 198.51.100.10, 203.0.113.5' },
    });
    assert.equal(ipDefault, '203.0.113.5');
    assert.equal(ipUntrusted, '127.0.0.1');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-tools-test-'));
    const orgId = '00D000000000001EAA';
    const store = new SqliteCoreStore(path.join(dir, 'core.sqlite'));
    const pool = new SqliteQueryPool({ poolSize: 1 });
    const gm = new GenerationManager(dir, pool);

    try {
      await store.init();
      await store.upsertOrg({
        orgId,
        orgName: 'Tools Org',
        instanceUrl: 'https://test.my.salesforce.com',
        isSandbox: false,
        status: 'active',
        shardId: 'local',
        activeGeneration: 1,
        syncSchedule: 'daily',
        syncHourUtc: 4,
        syncMode: 'full',
        syncConfig: { objectAllowlist: ['Account'], fieldDenylist: {}, customObjectHierarchyOverrides: {} },
        createdAt: '2026-12-07T00:00:00.000Z',
      });
      const gen1 = createSampleSnapshot(dir, orgId, 1, 5);
      const gen2 = createSampleSnapshot(dir, orgId, 2, 5);
      gm.registerInitial(orgId, 1, gen1);

      const svc = new FreeReadToolService({
        jwtSecret: crypto.randomBytes(32),
        store,
        pool,
        generationManager: gm,
        auditLogger: new AuditLogger(store, { silentStdout: true }),
        metrics: new MetricsRegistry(),
        rateLimiter: new SlidingWindowRateLimiter(),
        queryRateLimitPerMin: 2,
      });

      const caller = { orgId, userId: '005_owner', authType: 'local' as const, requestId: 'r1' };
      const p1 = await svc.query(caller, { soql: 'SELECT Id FROM Account ORDER BY Id', pageSize: 2 });
      assert.equal(p1.records.length, 2);
      assert.equal(p1.done, false);
      assert.ok(p1.nextCursor);

      // Next page with cursor works (2 queries used -> hits limit on 3rd)
      const p2 = await svc.query(caller, { cursor: p1.nextCursor, pageSize: 2 });
      assert.equal(p2.records.length, 2);

      await assert.rejects(
        () => svc.query(caller, { cursor: p2.nextCursor }),
        (e: unknown) => e instanceof Error && 'code' in e && (e as { code: string }).code === 'RATE_LIMITED',
      );

      // Rotate generation -> old cursor raises SNAPSHOT_ROTATED
      await gm.activateGeneration(orgId, 2, gen2);
      const svcNoLimit = new FreeReadToolService({
        jwtSecret: (svc as unknown as { jwtSecret: Buffer }).jwtSecret,
        store,
        pool,
        generationManager: gm,
        auditLogger: new AuditLogger(store, { silentStdout: true }),
        metrics: new MetricsRegistry(),
        rateLimiter: new SlidingWindowRateLimiter(),
      });
      await assert.rejects(
        () => svcNoLimit.query(caller, { cursor: p1.nextCursor }),
        (e: unknown) => e instanceof Error && 'code' in e && (e as { code: string }).code === 'SNAPSHOT_ROTATED',
      );
    } finally {
      await pool.close();
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
