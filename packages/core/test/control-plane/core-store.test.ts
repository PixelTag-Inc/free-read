import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteCoreStore } from '../../src/control-plane/sqlite-core-store.ts';

describe('SqliteCoreStore Contract', () => {
  it('supports core 5 tables, extraMigrationDirs, listOrgsForUser, and atomic purgeOrgData', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-core-store-'));
    const extraMigDir = path.join(dir, 'extra-mig');
    fs.mkdirSync(extraMigDir, { recursive: true });
    fs.writeFileSync(
      path.join(extraMigDir, '002_custom.sql'),
      'CREATE TABLE IF NOT EXISTS custom_ext (id TEXT PRIMARY KEY);',
    );

    const store = new SqliteCoreStore(path.join(dir, 'core.sqlite'), {
      extraMigrationDirs: [extraMigDir],
    });
    try {
      await store.init();
      const orgId = '00D000000000001EAA';
      const now = '2026-12-07T00:00:00.000Z';

      await store.upsertOrg({
        orgId,
        orgName: 'Core Corp',
        instanceUrl: 'https://core.my.salesforce.com',
        isSandbox: false,
        status: 'claimed',
        shardId: 'local',
        activeGeneration: 0,
        syncSchedule: 'daily',
        syncHourUtc: 4,
        syncMode: 'full',
        syncConfig: {
          objectAllowlist: ['Account'],
          fieldDenylist: {},
          customObjectHierarchyOverrides: {},
        },
        createdAt: now,
      });

      await store.upsertOrgCredentials({
        orgId,
        authMode: 'local_oauth_pkce',
        encryptedSecretBlob: 'enc_blob_1',
        keyVersion: 1,
        preflightStatus: 'passed',
        preflightCheckedAt: now,
      });

      await store.upsertOrgMember({
        orgId,
        userId: '005_owner',
        username: 'owner@core.test',
        role: 'admin',
        createdAt: now,
      });

      await store.recordSyncRun({
        runId: 'run_1',
        orgId,
        generationId: 1,
        mode: 'full',
        status: 'succeeded',
        startedAt: now,
        finishedAt: now,
        rowCount: 10,
        dbSizeBytes: 4096,
      });

      await store.updateOrgGeneration(orgId, 1, now);
      await store.appendAuditEvent({
        eventId: 'evt_1',
        orgId,
        userId: '005_owner',
        eventType: 'QUERY',
        detailJson: '{}',
        createdAt: now,
      });

      const org = await store.getOrg(orgId);
      assert.equal(org?.activeGeneration, 1);
      assert.equal(org?.status, 'active');
      assert.equal((await store.listOrgsForUser('005_owner')).length, 1);
      assert.equal((await store.listSyncRuns(orgId, 10)).length, 1);
      assert.equal((await store.listAuditEvents(orgId, 10)).length, 1);
      assert.equal((await store.getOrgCredentials(orgId))?.preflightStatus, 'passed');

      await store.purgeOrgData(orgId);
      assert.equal(await store.getOrg(orgId), null);
      assert.equal(await store.getOrgCredentials(orgId), null);
      assert.equal((await store.listOrgMembers(orgId)).length, 0);
      assert.equal((await store.listSyncRuns(orgId, 10)).length, 0);
      assert.equal((await store.listAuditEvents(orgId, 10)).length, 0);

      // Verify control-plane lookup indexes exist
      const checkDb = new DatabaseSync(path.join(dir, 'core.sqlite'), { readOnly: true });
      const idxNames = (
        checkDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>
      ).map((r) => r.name);
      checkDb.close();
      assert.ok(idxNames.includes('idx_orgs_shard'));
      assert.ok(idxNames.includes('idx_org_members_user'));
      assert.ok(idxNames.includes('idx_audit_events_created'));

      // Duplicate migration version across extraMigrationDirs throws
      const dupDir = path.join(dir, 'dup-mig');
      fs.mkdirSync(dupDir, { recursive: true });
      fs.writeFileSync(path.join(dupDir, '001_conflict.sql'), 'SELECT 1;');
      const dupStore = new SqliteCoreStore(path.join(dir, 'dup.sqlite'), {
        extraMigrationDirs: [dupDir],
      });
      await assert.rejects(() => dupStore.init(), /Duplicate SQLite migration version 1/);
      await dupStore.close();
    } finally {
      await store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
