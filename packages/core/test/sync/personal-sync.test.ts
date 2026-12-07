import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SalesforcePersonalSnapshotSource } from '../../src/sync/sfdc-personal-source.ts';
import { SyncCoordinator } from '../../src/sync/coordinator.ts';
import type { SourceConfig } from '../../src/sync/snapshot-source.ts';
import { parseCsvRecords, parseCsvRows } from '../../src/sync/csv-stream.ts';
import { StagingBuilderSession } from '../../src/sync/staging-builder.ts';
import { SqliteQueryPool } from '../../src/runtime/query-pool.ts';
import { GenerationManager } from '../../src/storage/generation-manager.ts';

function createPersonalMockFetch() {
  const bulkJobs = new Map<string, { object: string }>();
  let jobSeq = 1;

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const pathname = url.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (pathname.includes('/tooling/')) {
      return new Response('Forbidden', { status: 403 });
    }
    if (pathname === '/services/data/v62.0/limits') {
      return Response.json({
        DailyBulkV2QueryJobs: { Max: 10000, Remaining: 9990 },
      });
    }
    if (pathname === '/services/data/v62.0/sobjects/') {
      return Response.json({
        sobjects: [
          { name: 'Account', label: 'Account', keyPrefix: '001', custom: false, queryable: true },
          { name: 'User', label: 'User', keyPrefix: '005', custom: false, queryable: true },
        ],
      });
    }
    const describeMatch = /^\/services\/data\/v62\.0\/sobjects\/([^/]+)\/describe\/$/.exec(pathname);
    if (describeMatch) {
      const sobj = describeMatch[1];
      if (sobj === 'Account') {
        return Response.json({
          name: 'Account',
          label: 'Account',
          keyPrefix: '001',
          custom: false,
          fields: [
            { name: 'Id', type: 'id', label: 'Account ID', permissionable: false },
            { name: 'Name', type: 'string', label: 'Account Name', permissionable: false },
            { name: 'SystemModstamp', type: 'datetime', label: 'System Modstamp', permissionable: false },
            { name: 'SSN__c', type: 'string', label: 'SSN', permissionable: true },
          ],
          childRelationships: [],
        });
      }
      if (sobj === 'User') {
        return Response.json({
          name: 'User',
          label: 'User',
          keyPrefix: '005',
          custom: false,
          fields: [
            { name: 'Id', type: 'id', label: 'User ID', permissionable: false },
            { name: 'Username', type: 'string', label: 'Username', permissionable: false },
            { name: 'IsActive', type: 'boolean', label: 'Active', permissionable: false },
            { name: 'UserType', type: 'picklist', label: 'User Type', permissionable: false },
            { name: 'TimeZoneSidKey', type: 'picklist', label: 'TimeZone', permissionable: false },
          ],
          childRelationships: [],
        });
      }
    }
    if (pathname === '/services/data/v62.0/query/') {
      const q = url.searchParams.get('q') ?? '';
      if (q.includes('FROM User')) {
        return Response.json({
          done: true,
          records: [{ Id: '005OWNER0000001AAA', Username: 'solo@acme.test', IsActive: true, UserType: 'Standard', TimeZoneSidKey: 'UTC' }],
        });
      }
      if (q.includes('FROM Organization')) {
        return new Response('INSUFFICIENT_ACCESS', { status: 403 });
      }
      if (q.includes('FROM Period')) {
        return new Response('INSUFFICIENT_ACCESS', { status: 403 });
      }
    }
    if (pathname === '/services/data/v62.0/jobs/query' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { query: string };
      const m = /\bFROM\s+([A-Za-z0-9_]+)/i.exec(body.query);
      const id = `job_${jobSeq++}`;
      bulkJobs.set(id, { object: m ? m[1] : 'Account' });
      return Response.json({ id, state: 'UploadComplete' });
    }
    const jobMatch = /^\/services\/data\/v62\.0\/jobs\/query\/([^/]+)$/.exec(pathname);
    if (jobMatch && method === 'GET') {
      return Response.json({ id: jobMatch[1], state: 'JobComplete' });
    }
    const resMatch = /^\/services\/data\/v62\.0\/jobs\/query\/([^/]+)\/results$/.exec(pathname);
    if (resMatch) {
      return new Response('Id,Name,SystemModstamp\n001_1,Acme Personal,2026-12-01T00:00:00.000Z\n', {
        status: 200,
        headers: { 'Content-Type': 'text/csv', 'Sforce-Locator': 'null' },
      });
    }
    return new Response(`Unhandled: ${pathname}`, { status: 404 });
  };
}

describe('SalesforcePersonalSnapshotSource & SyncCoordinator (Core)', () => {
  it('runs personal preflight + full sync + incremental sync without admin permissions', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-core-sync-'));
    const pool = new SqliteQueryPool({ poolSize: 1 });
    const gm = new GenerationManager(dir, pool, { retainPreviousGenerations: 1 });
    const source = new SalesforcePersonalSnapshotSource(createPersonalMockFetch(), { pollIntervalMs: 5 });
    const coordinator = new SyncCoordinator({
      source,
      generationManager: gm,
      manualCooldownMs: 0,
      freeSpaceCheckFn: async () => 10 * 1024 * 1024 * 1024,
    });

    const cfg: SourceConfig = {
      orgId: '00D000000000001EAA',
      instanceUrl: 'https://solo.my.salesforce.com',
      accessToken: 'tok',
      objectAllowlist: ['Account'],
      fieldDenylist: { Account: ['SSN__c'] },
      syncScope: 'personal',
      ownerUserId: '005OWNER0000001AAA',
      ownerUserMeta: { username: 'solo@acme.test', timeZoneSidKey: 'UTC', profileName: 'Standard User' },
    };

    try {
      const pre = await source.preflight(cfg);
      assert.equal(pre.ok, true);

      const s1 = await coordinator.runSync(cfg, { kind: 'full', trigger: 'manual' });
      assert.equal(s1.status, 'succeeded');
      assert.equal(s1.generationId, 1);
      assert.equal(s1.rowCount, 1);

      const q1 = await pool.executeSoql(cfg.orgId, 1, gm.getActive(cfg.orgId)!.filePath, 'SELECT Id, Name FROM Account', {
        userId: '005OWNER0000001AAA',
      });
      assert.equal(q1.result.records[0].Name, 'Acme Personal');

      // Verify SSN__c was omitted from table
      const snapDb = new DatabaseSync(gm.getActive(cfg.orgId)!.filePath, { readOnly: true });
      const cols = snapDb.prepare('PRAGMA table_info(Account)').all() as Array<{ name: string }>;
      snapDb.close();
      assert.ok(!cols.some((c) => c.name === 'SSN__c'));

      const s2 = await coordinator.runSync(cfg, { kind: 'incremental', trigger: 'manual' });
      assert.equal(s2.status, 'succeeded');
      assert.equal(s2.mode, 'incremental');
      assert.equal(s2.generationId, 2);
    } finally {
      await pool.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes maxRecords=50000 on first Bulk page, preserves IsDeleted column, drops removed tables, and guards cross-origin pagination', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-core-sync-reg-'));
    const pool = new SqliteQueryPool({ poolSize: 1 });
    const gm = new GenerationManager(dir, pool, { retainPreviousGenerations: 0 });

    const seenResultUrls: string[] = [];
    let includeLead = true;
    let incStep = false;

    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr);
      const pathname = url.pathname;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (pathname === '/services/data/v62.0/limits') {
        return Response.json({ DailyBulkV2QueryJobs: { Max: 1000, Remaining: 999 } });
      }
      if (pathname === '/services/data/v62.0/sobjects/') {
        return Response.json({
          sobjects: [
            { name: 'Account', label: 'Account', keyPrefix: '001', custom: false, queryable: true },
            { name: 'Lead', label: 'Lead', keyPrefix: '00Q', custom: false, queryable: true },
            { name: 'User', label: 'User', keyPrefix: '005', custom: false, queryable: true },
          ],
        });
      }
      if (pathname === '/services/data/v62.0/sobjects/Account/describe/') {
        return Response.json({
          name: 'Account',
          label: 'Account',
          keyPrefix: '001',
          custom: false,
          fields: [
            { name: 'Id', type: 'id', label: 'Id', permissionable: false },
            { name: 'Name', type: 'string', label: 'Name', permissionable: false },
            { name: 'IsDeleted', type: 'boolean', label: 'Deleted', permissionable: false },
            { name: 'SystemModstamp', type: 'datetime', label: 'SystemModstamp', permissionable: false },
          ],
          childRelationships: [],
        });
      }
      if (pathname === '/services/data/v62.0/sobjects/Lead/describe/') {
        return Response.json({
          name: 'Lead',
          label: 'Lead',
          keyPrefix: '00Q',
          custom: false,
          fields: [
            { name: 'Id', type: 'id', label: 'Id', permissionable: false },
            { name: 'Name', type: 'string', label: 'Name', permissionable: false },
          ],
          childRelationships: [],
        });
      }
      if (pathname === '/services/data/v62.0/sobjects/User/describe/') {
        return Response.json({
          name: 'User',
          label: 'User',
          keyPrefix: '005',
          custom: false,
          fields: [
            { name: 'Id', type: 'id', label: 'Id', permissionable: false },
            { name: 'Username', type: 'string', label: 'Username', permissionable: false },
          ],
          childRelationships: [],
        });
      }
      if (pathname === '/services/data/v62.0/query/') {
        const q = url.searchParams.get('q') ?? '';
        if (q.includes('FROM User')) {
          return Response.json({
            done: true,
            records: [{ Id: '005OWNER', Username: 'u@test', IsActive: true, UserType: 'Standard', TimeZoneSidKey: 'UTC' }],
          });
        }
        return new Response('Forbidden', { status: 403 });
      }
      if (pathname === '/services/data/v62.0/jobs/query' && method === 'POST') {
        return Response.json({ id: 'job_1', state: 'UploadComplete' });
      }
      if (pathname === '/services/data/v62.0/jobs/query/job_1' && method === 'GET') {
        return Response.json({ id: 'job_1', state: 'JobComplete' });
      }
      if (pathname === '/services/data/v62.0/jobs/query/job_1/results') {
        seenResultUrls.push(urlStr);
        const csv = incStep
          ? 'Id,Name,IsDeleted,SystemModstamp\n001_1,Acme Updated,false,2026-12-07T00:00:00.000Z\n'
          : 'Id,Name,IsDeleted,SystemModstamp\n001_1,Acme Init,false,2026-12-01T00:00:00.000Z\n';
        return new Response(csv, {
          status: 200,
          headers: { 'Content-Type': 'text/csv', 'Sforce-Locator': 'null' },
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const source = new SalesforcePersonalSnapshotSource(mockFetch, { pollIntervalMs: 1 });
    const coordinator = new SyncCoordinator({
      source,
      generationManager: gm,
      manualCooldownMs: 0,
      freeSpaceCheckFn: async () => 10 * 1024 * 1024 * 1024,
    });

    const baseCfg: SourceConfig = {
      orgId: '00D000000000002EAA',
      instanceUrl: 'https://solo.my.salesforce.com',
      accessToken: 'tok',
      objectAllowlist: ['Account', 'Lead'],
      syncScope: 'personal',
      ownerUserId: '005OWNER',
      ownerUserMeta: { username: 'u@test', timeZoneSidKey: 'UTC', profileName: 'Standard User' },
    };

    try {
      const s1 = await coordinator.runSync(baseCfg, { kind: 'full', trigger: 'manual' });
      assert.equal(s1.status, 'succeeded');
      assert.ok(seenResultUrls.some((u) => u.includes('maxRecords=50000')));

      // Incremental sync without Lead -> Lead table dropped, Account.IsDeleted preserved as 0
      includeLead = false;
      incStep = true;
      const s2 = await coordinator.runSync(
        { ...baseCfg, objectAllowlist: includeLead ? ['Account', 'Lead'] : ['Account'] },
        { kind: 'incremental', trigger: 'manual' },
      );
      assert.equal(s2.status, 'succeeded');
      assert.deepEqual(s2.schemaDiff.removedObjects, ['Lead']);

      const db = new DatabaseSync(gm.getActive(baseCfg.orgId)!.filePath, { readOnly: true });
      const acct = db.prepare('SELECT Name, IsDeleted FROM Account WHERE Id = ?').get('001_1') as {
        Name: string;
        IsDeleted: number;
      };
      const leadTable = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='Lead'")
        .get();
      const acctIndexes = db.prepare('PRAGMA index_list(Account)').all() as Array<{ name: string }>;
      db.close();

      assert.equal(acct.Name, 'Acme Updated');
      assert.equal(acct.IsDeleted, 0);
      assert.equal(leadTable, undefined);
      assert.ok(acctIndexes.some((i) => i.name.includes('idx_Account_Name')));

      // Cross-origin nextRecordsUrl is blocked
      const crossOriginSource = new SalesforcePersonalSnapshotSource(
        async () =>
          Response.json({
            done: false,
            records: [],
            nextRecordsUrl: 'https://evil.attacker.com/steal-token',
          }),
        { pollIntervalMs: 1 },
      );
      await assert.rejects(
        () =>
          (crossOriginSource as unknown as { queryRestAll: (c: SourceConfig, q: string) => Promise<unknown> }).queryRestAll(
            baseCfg,
            'SELECT Id FROM Account',
          ),
        /Blocked cross-origin Salesforce request/,
      );

      // CSV BOM, embedded quotes, CRLF, and embedded newlines
      const parsedCsv = parseCsvRecords(
        '\uFEFFId,Name,Flag,Count,Amount\r\n001_1,"Acme, ""Inc""\nHQ",true,42,12.5\r\n',
        { Id: 'id', Name: 'string', Flag: 'boolean', Count: 'int', Amount: 'currency' },
      );
      assert.deepEqual(parsedCsv, [
        { Id: '001_1', Name: 'Acme, "Inc"\nHQ', Flag: 1, Count: 42, Amount: 12.5 },
      ]);
      assert.equal(parseCsvRows('\uFEFFA,B\n1,2')[0][0], 'A');

      // StagingBuilderSession fails fast if worker crashes at startup
      const badSession = new StagingBuilderSession({
        stagingPath: path.join(dir, 'bad.sqlite.staging'),
        schema: {
          orgId: baseCfg.orgId,
          orgName: 'X',
          orgDefaultTimeZone: 'UTC',
          fiscal: { fiscalYearStartMonth: 1, usesStartDateAsFiscalYearName: false, hasCustomFiscalYear: false },
          objects: {},
          keyPrefixMap: {},
          activeRestrictionRuleObjects: [],
        },
        generationId: 1,
        syncedAtIso: '2026-12-07T00:00:00.000Z',
        watermarkIso: '2026-12-07T00:00:00.000Z',
        mode: 'full',
        fullRebuildTables: [],
        authBuilderModule: 'file:///nonexistent/bad-auth-builder.mjs',
      });
      await assert.rejects(() =>
        badSession.prepareTable({
          tableName: 'Account',
          kind: 'business',
          columns: ['Id'],
          fieldTypes: { Id: 'id' },
        }),
      );
    } finally {
      await pool.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
