import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  FreeReadError,
  GenerationManager,
  SalesforcePersonalSnapshotSource,
  SqliteQueryPool,
  SyncCoordinator,
  type SourceConfig,
} from '@free-read/core';
import { buildExecCommand, connectViaSfCli, resolveLocalAccessToken } from '../src/auth/local-sfdc-auth.ts';

function createPersonalMockFetch() {
  const bulkJobs = new Map<string, { object: string }>();
  let jobSeq = 1;

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlStr);
    const pathname = url.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();

    // Reject all admin / sharing / tooling endpoints with 403 to prove personal sync needs zero admin perms
    if (pathname.includes('/tooling/')) {
      return new Response('Forbidden: Tooling API disabled', { status: 403 });
    }
    if (pathname === '/services/data/v62.0/limits') {
      return Response.json({
        DailyBulkV2QueryJobs: { Max: 10000, Remaining: 9990 },
        DailyBulkV2QueryFileStorageMB: { Max: 100000, Remaining: 99900 },
      });
    }
    if (pathname === '/services/data/v62.0/sobjects/') {
      return Response.json({
        sobjects: [
          { name: 'Account', label: 'Account', keyPrefix: '001', custom: false, queryable: true },
          { name: 'AccountShare', label: 'Account Share', keyPrefix: '00r', custom: false, queryable: true },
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
            { name: 'Id', type: 'id', label: 'Account ID', permissionable: false, nillable: false, idLookup: true },
            { name: 'Name', type: 'string', label: 'Account Name', permissionable: false, nillable: false, filterable: true },
            { name: 'OwnerId', type: 'reference', label: 'Owner ID', permissionable: false, relationshipName: 'Owner', referenceTo: ['User'] },
            { name: 'AnnualRevenue', type: 'currency', label: 'Annual Revenue', permissionable: true },
            { name: 'SSN__c', type: 'string', label: 'SSN', permissionable: true },
            {
              name: 'DoubleRev__c',
              type: 'currency',
              label: 'Double Rev',
              permissionable: true,
              calculated: true,
              calculatedFormula: 'AnnualRevenue * 2',
              formulaTreatNullNumberAsZero: true,
            },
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
      if (
        q.includes('ObjectPermissions') ||
        q.includes('FieldPermissions') ||
        q.includes('PermissionSetAssignment') ||
        q.includes('UserRole') ||
        q.includes('Group') ||
        q.includes('Period')
      ) {
        return new Response('INSUFFICIENT_ACCESS', { status: 403 });
      }
      if (q.includes('FROM Organization')) {
        return new Response('INSUFFICIENT_ACCESS', { status: 403 });
      }
      if (q.includes('FROM User')) {
        return Response.json({
          done: true,
          records: [
            {
              Id: '005OWNER0000001AAA',
              Username: 'solo@acme.test',
              IsActive: true,
              UserType: 'Standard',
              TimeZoneSidKey: 'America/Los_Angeles',
            },
          ],
        });
      }
    }

    if (pathname === '/services/data/v62.0/jobs/query' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { query: string };
      if (body.query.includes('Share')) {
        return new Response('Share tables must not be queried in personal mode', { status: 403 });
      }
      const id = `job_${jobSeq++}`;
      const match = /\bFROM\s+([A-Za-z0-9_]+)/i.exec(body.query);
      bulkJobs.set(id, { object: match?.[1] ?? 'Account' });
      return Response.json({ id, state: 'JobComplete' });
    }
    const jobResMatch = /^\/services\/data\/v62\.0\/jobs\/query\/([^/]+)\/results$/.exec(pathname);
    if (jobResMatch) {
      const job = bulkJobs.get(jobResMatch[1]);
      if (job?.object === 'Account') {
        const csv = 'Id,Name,OwnerId,AnnualRevenue\n001ACC000000001AAA,Acme Corp,005OWNER0000001AAA,500\n001ACC000000002AAA,Other Rep Acct,005OTHER0000002AAA,1000\n';
        return new Response(csv, { status: 200, headers: { 'Sforce-Locator': 'null' } });
      }
    }

    return new Response(`Unhandled mock request ${method} ${pathname}`, { status: 404 });
  };
}

describe('Local Edition Personal Single-User Sync & Auth Builder', () => {
  it('syncs without admin perms or *Share tables, evaluates formulas/denylist, and locks queries to ownerUserId', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-local-personal-'));
    const pool = new SqliteQueryPool({ poolSize: 2 });
    const gm = new GenerationManager(dir, pool, { retainPreviousGenerations: 1 });
    const source = new SalesforcePersonalSnapshotSource(createPersonalMockFetch(), { pollIntervalMs: 1 });
    const coordinator = new SyncCoordinator({ source, generationManager: gm });

    const cfg: SourceConfig = {
      orgId: '00D000000000001EAA',
      instanceUrl: 'https://acme.my.salesforce.com',
      accessToken: 'tok_local',
      objectAllowlist: ['Account'],
      fieldDenylist: { Account: ['SSN__c'] },
      syncScope: 'personal',
      ownerUserId: '005OWNER0000001AAA',
      ownerUserMeta: {
        username: 'solo@acme.test',
        timeZoneSidKey: 'America/Los_Angeles',
        profileName: 'Standard User',
      },
    };

    try {
      const pre = await source.preflight(cfg);
      assert.equal(pre.ok, true);
      assert.equal(pre.permissionSetXml, '');

      const summary = await coordinator.runSync(cfg, { kind: 'full', trigger: 'manual' });
      assert.equal(summary.status, 'succeeded');
      assert.equal(summary.rowCount, 2);

      const active = gm.getActive(cfg.orgId)!;
      assert.ok(active);

      // Verify no AccountShare table exists in personal snapshot
      const db = new DatabaseSync(active.filePath, { readOnly: true });
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.ok(!tables.includes('AccountShare'));
      assert.ok(tables.includes('Period')); // empty optional table created cleanly
      db.close();

      // Describe & Query + Formula + USING SCOPE MINE work for ownerUserId
      const desc = await pool.describe(cfg.orgId, active.generationId, active.filePath, { userId: '005OWNER0000001AAA' }, 'Account');
      assert.ok('fields' in desc.result);
      assert.ok(!desc.result.fields.some((f) => f.name === 'SSN__c'), 'Denylisted field must remain hidden');
      assert.ok(desc.result.fields.some((f) => f.name === 'DoubleRev__c'));

      const qRes = await pool.executeSoql(
        cfg.orgId,
        active.generationId,
        active.filePath,
        'SELECT Id, Name, DoubleRev__c FROM Account USING SCOPE MINE ORDER BY Name',
        { userId: '005OWNER0000001AAA' },
      );
      assert.equal(qRes.result.records.length, 1);
      assert.equal(qRes.result.records[0].Name, 'Acme Corp');
      assert.equal(qRes.result.records[0].DoubleRev__c, 1000);

      // Denylisted field still fails closed
      await assert.rejects(
        () =>
          pool.executeSoql(
            cfg.orgId,
            active.generationId,
            active.filePath,
            'SELECT Id, SSN__c FROM Account',
            { userId: '005OWNER0000001AAA' },
          ),
        (err: unknown) => err instanceof FreeReadError && err.code === 'ACCESS_DENIED_CRUD_FLS',
      );

      // Any other userId fails closed
      await assert.rejects(
        () =>
          pool.executeSoql(
            cfg.orgId,
            active.generationId,
            active.filePath,
            'SELECT Id, Name FROM Account',
            { userId: '005OTHER0000002AAA' },
          ),
        (err: unknown) => err instanceof FreeReadError && err.code === 'USER_INACTIVE_OR_UNSUPPORTED',
      );
    } finally {
      await pool.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('connectViaSfCli falls back to REST User/Organization query when /services/oauth2/userinfo returns 403 Missing_OAuth_Token', async () => {
    const conn = await connectViaSfCli('pixeltag-main', {
      execFileFn: async () => ({
        stdout: JSON.stringify({
          result: {
            id: '00D000000000001EAA',
            accessToken: '00D_api_only_token',
            instanceUrl: 'https://pixeltag.my.salesforce.com',
            username: 'jp@pixeltag.io',
          },
        }),
        stderr: '',
      }),
      fetchFn: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/services/oauth2/userinfo') {
          return new Response('Missing_OAuth_Token', { status: 403 });
        }
        if (url.pathname === '/services/data/v62.0/query/') {
          const q = url.searchParams.get('q') ?? '';
          if (q.includes('FROM User')) {
            return Response.json({
              done: true,
              records: [
                {
                  Id: '005OWNER0000001AAA',
                  Username: 'jp@pixeltag.io',
                  Email: 'jp@pixeltag.io',
                  TimeZoneSidKey: 'America/Los_Angeles',
                  IsActive: true,
                  UserType: 'Standard',
                  Profile: { Name: 'System Administrator' },
                },
              ],
            });
          }
          if (q.includes('FROM Organization')) {
            return Response.json({
              done: true,
              records: [{ Id: '00D000000000001EAA', Name: 'Pixeltag', IsSandbox: false }],
            });
          }
        }
        return new Response('Not found', { status: 404 });
      },
    });

    assert.equal(conn.authMode, 'sf_cli');
    assert.equal(conn.identity.orgId, '00D000000000001EAA');
    assert.equal(conn.identity.orgName, 'Pixeltag');
    assert.equal(conn.identity.userId, '005OWNER0000001AAA');
    assert.equal(conn.identity.username, 'jp@pixeltag.io');
    assert.equal(conn.identity.timeZoneSidKey, 'America/Los_Angeles');
    assert.equal(conn.identity.profileName, 'System Administrator');
  });

  it('automatically unredacts sf CLI access token via sf org auth show-access-token when org display redacts it', async () => {
    const calls: string[] = [];
    const execFileFn = async (_file: string, args: string[]) => {
      calls.push(args.join(' '));
      if (args[0] === 'org' && args[1] === 'display') {
        return {
          stdout: JSON.stringify({
            result: {
              id: '00D50000000JV0yEAG',
              accessToken: "[REDACTED] Use 'sf org auth show-access-token' to view",
              instanceUrl: 'https://pixeltag.my.salesforce.com',
              username: 'jp@pixeltag.io',
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'org' && args[1] === 'auth' && args[2] === 'show-access-token') {
        return {
          stdout: JSON.stringify({ result: { accessToken: '00D50000000JV0y!real_unredacted_token' } }),
          stderr: '',
        };
      }
      throw new Error(`Unexpected sf args: ${args.join(' ')}`);
    };

    const conn = await connectViaSfCli('pixeltag-main', {
      execFileFn,
      fetchFn: async (input, init) => {
        const auth = new Headers(init?.headers).get('authorization');
        assert.equal(auth, 'Bearer 00D50000000JV0y!real_unredacted_token');
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === '/services/oauth2/userinfo') {
          return new Response('Missing_OAuth_Token', { status: 403 });
        }
        if (url.pathname === '/services/data/v62.0/query/') {
          const q = url.searchParams.get('q') ?? '';
          if (q.includes('FROM User')) {
            return Response.json({
              done: true,
              records: [{ Id: '005USER1', Username: 'jp@pixeltag.io', IsActive: true, UserType: 'Standard' }],
            });
          }
          if (q.includes('FROM Organization')) {
            return Response.json({ done: true, records: [{ Id: '00D50000000JV0yEAG', Name: 'Pixeltag', IsSandbox: false }] });
          }
        }
        return new Response('Not found', { status: 404 });
      },
    });

    assert.equal(conn.accessToken, '00D50000000JV0y!real_unredacted_token');
    assert.ok(calls.some((c) => c.includes('org auth show-access-token')));

    const resolved = await resolveLocalAccessToken('sf_cli', conn.secretPayload, 'https://pixeltag.my.salesforce.com', {
      execFileFn,
    });
    assert.equal(resolved.accessToken, '00D50000000JV0y!real_unredacted_token');
  });

  it('buildExecCommand returns command unchanged on non-Windows platforms', () => {
    const darwinCmd = buildExecCommand('sf', ['org', 'display', '--target-org', 'jp+dev@pixeltag.io'], 'darwin', 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(darwinCmd, {
      file: 'sf',
      args: ['org', 'display', '--target-org', 'jp+dev@pixeltag.io'],
    });

    const linuxCmd = buildExecCommand('sf', ['org', 'list', '--json'], 'linux', undefined);
    assert.deepEqual(linuxCmd, {
      file: 'sf',
      args: ['org', 'list', '--json'],
    });
  });

  it('buildExecCommand wraps valid sf commands with cmd.exe/ComSpec on win32', () => {
    const withComSpec = buildExecCommand(
      'sf',
      ['org', 'display', '--target-org', 'jp+dev@pixeltag.io', '--json'],
      'win32',
      'C:\\Windows\\System32\\cmd.exe',
    );
    assert.deepEqual(withComSpec, {
      file: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/c', 'sf', 'org', 'display', '--target-org', 'jp+dev@pixeltag.io', '--json'],
    });

    const withoutComSpec = buildExecCommand('sf', ['org', 'list', '--target-org', 'pixeltag-main'], 'win32', undefined);
    assert.deepEqual(withoutComSpec, {
      file: 'cmd.exe',
      args: ['/d', '/c', 'sf', 'org', 'list', '--target-org', 'pixeltag-main'],
    });

    const emptyComSpec = buildExecCommand('sf', ['org', 'list'], 'win32', '   ');
    assert.deepEqual(emptyComSpec, {
      file: 'cmd.exe',
      args: ['/d', '/c', 'sf', 'org', 'list'],
    });
  });

  it('buildExecCommand rejects unsafe win32 arguments and executable names', () => {
    const unsafeArgs = [
      'foo&calc.exe',
      'foo|whoami',
      'foo^&bar',
      '%TEMP%',
      'foo"bar',
      'foo bar',
      'foo\ncalc',
      'foo\rcalc',
      'foo>out.txt',
      'foo<in.txt',
      '(calc)',
      '!VAR!',
      '',
    ];

    for (const badArg of unsafeArgs) {
      assert.throws(
        () => buildExecCommand('sf', ['org', 'display', '--target-org', badArg], 'win32', 'cmd.exe'),
        /Unsafe argument passed to Windows CLI execution/,
      );
    }

    assert.throws(
      () => buildExecCommand('sf&calc.exe', ['org', 'list'], 'win32', 'cmd.exe'),
      /Unsafe argument passed to Windows CLI execution/,
    );
  });
});
