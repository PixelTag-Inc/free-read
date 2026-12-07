import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  GenerationManager,
  SqliteCoreStore,
  SqliteQueryPool,
  buildPersonalAuthorizationTables,
  type OrgSchema,
} from '@free-read/core';
import { loadLocalConfig } from '../src/local-config.ts';

function writePersonalSnapshot(filePath: string, orgId: string, userId: string, accountName: string): void {
  const schema: OrgSchema = {
    orgId,
    orgName: 'Stdio Org',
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
  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE Account (Id TEXT PRIMARY KEY, Name TEXT COLLATE NOCASE);
    INSERT INTO Account (Id, Name) VALUES ('001A', '${accountName.replace(/'/g, "''")}');
    CREATE TABLE _fr_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO _fr_meta (key, value) VALUES ('schema_json', '${JSON.stringify(schema).replace(/'/g, "''")}');
    INSERT INTO _fr_meta (key, value) VALUES ('snapshot_synced_at', '2026-12-07T00:00:00.000Z');
  `);
  buildPersonalAuthorizationTables(db, schema);
  db.close();
}

describe('Local stdio MCP Server & Live Generation Rollover', () => {
  it('serves describe & query over stdio JSON-RPC and hot-picks up gen-2 rotated by another process', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-local-stdio-'));
    loadLocalConfig({ DATA_DIR: dir });

    const store = new SqliteCoreStore(path.join(dir, 'control-plane.sqlite'));
    await store.init();
    const pool = new SqliteQueryPool({ poolSize: 1 });
    const gm = new GenerationManager(dir, pool, { retainPreviousGenerations: 1 });

    const orgId = '00D000000000001EAA';
    const userId = '005OWNER0000001AAA';

    await store.upsertOrg({
      orgId,
      orgName: 'Stdio Org',
      instanceUrl: 'https://stdio.my.salesforce.com',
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

    writePersonalSnapshot(gm.getGenerationPath(orgId, 1), orgId, userId, 'Gen1 Account');
    await pool.close();

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('src/cli/free-read.ts'), 'mcp', '--org', orgId],
      env: {
        ...process.env,
        MODE: 'local',
        DATA_DIR: dir,
      },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'test-stdio-client', version: '1.0.0' });

    try {
      await client.connect(transport);
      const listed = await client.listTools();
      assert.deepEqual(
        listed.tools.map((t) => t.name).sort(),
        ['describe', 'query'],
      );

      const descRes = await client.callTool({ name: 'describe', arguments: {} });
      assert.ok(!descRes.isError);

      const q1 = await client.callTool({
        name: 'query',
        arguments: { soql: 'SELECT Id, Name FROM Account' },
      });
      assert.ok(!q1.isError);
      const q1Data = q1.structuredContent as { records: Array<{ Name: string }>; meta: { generationId: number } };
      assert.equal(q1Data.records[0].Name, 'Gen1 Account');
      assert.equal(q1Data.meta.generationId, 1);

      // Simulate another process (free-read sync / serve) writing gen-2 and updating control-plane.sqlite
      writePersonalSnapshot(gm.getGenerationPath(orgId, 2), orgId, userId, 'Gen2 Account');
      await store.updateOrgGeneration(orgId, 2, '2026-12-07T01:00:00.000Z');

      const q2 = await client.callTool({
        name: 'query',
        arguments: { soql: 'SELECT Id, Name FROM Account' },
      });
      assert.ok(!q2.isError);
      const q2Data = q2.structuredContent as { records: Array<{ Name: string }>; meta: { generationId: number } };
      assert.equal(q2Data.records[0].Name, 'Gen2 Account');
      assert.equal(q2Data.meta.generationId, 2);
    } finally {
      await client.close();
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
