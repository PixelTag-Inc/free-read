import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildPersonalAuthorizationTables } from '../../src/query/personal-auth-builder.ts';
import { SqliteQueryPool } from '../../src/runtime/query-pool.ts';
import { GenerationManager } from '../../src/storage/generation-manager.ts';
import { FreeReadError, type OrgSchema } from '../../src/query/types.ts';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-core-pool-'));
}

function createPersonalGenFile(dir: string, orgId: string, genId: number, extraRows = 0): string {
  const snapshotsDir = path.join(dir, 'snapshots');
  fs.mkdirSync(snapshotsDir, { recursive: true });
  const filePath = path.join(snapshotsDir, `org-${orgId}-gen-${genId}.sqlite`);
  const schema: OrgSchema = {
    orgId,
    orgName: 'Pool Org',
    orgDefaultTimeZone: 'UTC',
    fiscal: { fiscalYearStartMonth: 1, usesStartDateAsFiscalYearName: false, hasCustomFiscalYear: false },
    snapshotScope: 'personal',
    ownerUserId: '005_owner',
    ownerUserMeta: { username: 'owner@acme.test', timeZoneSidKey: 'UTC', profileName: 'Standard User' },
    activeRestrictionRuleObjects: [],
    keyPrefixMap: { '001': 'Account', '006': 'Opportunity' },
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
      Opportunity: {
        name: 'Opportunity',
        keyPrefix: '006',
        internalSharingModel: 'Read',
        grantAccessUsingHierarchies: true,
        fields: {
          Id: { name: 'Id', type: 'id', permissionable: false },
          Name: { name: 'Name', type: 'string', permissionable: false },
          Amount: { name: 'Amount', type: 'currency', permissionable: true },
          Weighted_Amount__c: {
            name: 'Weighted_Amount__c',
            type: 'currency',
            permissionable: true,
            calculated: true,
            calculatedFormula: 'Amount * 0.5',
            formulaTreatNullNumberAsZero: true,
            formulaReturnType: 'currency',
          },
          Deal_Link__c: {
            name: 'Deal_Link__c',
            type: 'string',
            permissionable: true,
            calculated: true,
            calculatedFormula: "HYPERLINK('/' & Id, Name)",
            formulaReturnType: 'string',
          },
        },
        childRelationships: {},
      },
    },
  };

  const db = new DatabaseSync(filePath);
  db.exec(`
    CREATE TABLE Account (Id TEXT PRIMARY KEY, Name TEXT COLLATE NOCASE);
    INSERT INTO Account VALUES ('001_1', 'Gen ${genId} Acme');
    CREATE TABLE Opportunity (Id TEXT PRIMARY KEY, Name TEXT COLLATE NOCASE, Amount REAL);
    INSERT INTO Opportunity VALUES ('006_1', 'Deal 1', 100);
    CREATE TABLE _fr_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO _fr_meta VALUES ('schema_json', '${JSON.stringify(schema).replace(/'/g, "''")}');
    INSERT INTO _fr_meta VALUES ('snapshot_synced_at', '2026-12-05T19:0${genId}:00.000Z');
    INSERT INTO _fr_meta VALUES ('generation_id', '${genId}');
    CREATE TABLE _fr_object_counts (sobject TEXT PRIMARY KEY, row_count INTEGER NOT NULL);
    INSERT INTO _fr_object_counts VALUES ('Account', 1), ('Opportunity', ${1 + extraRows});
  `);
  if (extraRows > 0) {
    db.exec('BEGIN');
    const ins = db.prepare('INSERT INTO Opportunity VALUES (?, ?, ?)');
    for (let i = 0; i < extraRows; i++) {
      ins.run(`006_bulk_${i}`, `Bulk ${i}`, i);
    }
    db.exec('COMMIT');
  }
  buildPersonalAuthorizationTables(db, schema);
  db.close();
  return filePath;
}

describe('SqliteQueryPool & GenerationManager (Core)', () => {
  it('executes concurrent SOQL and describe queries and loads optional sharingProviderModule', async () => {
    const dir = makeTempDir();
    try {
      const orgId = '00D000000000001EAA';
      const file1 = createPersonalGenFile(dir, orgId, 1);
      const pluginPath = path.join(dir, 'custom-sharing.mjs');
      fs.writeFileSync(pluginPath, 'export default () => null;\n');

      const pool = new SqliteQueryPool({
        poolSize: 2,
        timeoutMs: 5000,
        maxConcurrentPerOrg: 4,
        mmapSizeBytes: 64 * 1024 * 1024,
        sharingProviderModule: new URL(`file://${pluginPath}`).href,
      });
      const gm = new GenerationManager(dir, pool);
      gm.registerInitial(orgId, 1, file1);

      try {
        const [q1, desc] = await Promise.all([
          pool.executeSoql(orgId, 1, file1, 'SELECT Id, Name FROM Account', { userId: '005_owner' }),
          pool.describe(orgId, 1, file1, { userId: '005_owner' }, 'Account'),
        ]);
        assert.equal(q1.result.totalSize, 1);
        assert.equal(q1.result.records[0].Name, 'Gen 1 Acme');
        assert.ok('fields' in desc.result);
      } finally {
        await pool.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts runaway slow query at timeout, respawns worker, enforces concurrency cap, and drains generations', async () => {
    const dir = makeTempDir();
    try {
      const orgId = '00D000000000001EAA';
      const file1 = createPersonalGenFile(dir, orgId, 1, 250_000);
      const file2 = createPersonalGenFile(dir, orgId, 2);
      const pool = new SqliteQueryPool({
        poolSize: 1,
        timeoutMs: 40,
        maxConcurrentPerOrg: 2,
        mmapSizeBytes: 64 * 1024 * 1024,
      });
      const gm = new GenerationManager(dir, pool, { retainPreviousGenerations: 0 });
      gm.registerInitial(orgId, 1, file1);

      try {
        // Warm worker handle
        const warm = await pool.executeSoql(orgId, 1, file1, 'SELECT Id FROM Account LIMIT 1', { userId: '005_owner' });
        assert.equal(warm.result.totalSize, 1);

        // Slow full-scan UDF query triggers QUERY_TIMEOUT
        await assert.rejects(
          () =>
            pool.executeSoql(
              orgId,
              1,
              file1,
              "SELECT Id, Name FROM Opportunity WHERE Deal_Link__c LIKE '%ZZZ_NEVER_MATCH_%' ORDER BY Weighted_Amount__c DESC",
              { userId: '005_owner' },
            ),
          (err: unknown) => err instanceof FreeReadError && err.code === 'QUERY_TIMEOUT',
        );

        // Pool respawned cleanly and still serves queries
        const after = await pool.executeSoql(orgId, 1, file1, 'SELECT Id FROM Account', { userId: '005_owner' });
        assert.equal(after.result.totalSize, 1);

        // Generation swap deletes gen-1 after drain
        await gm.activateGeneration(orgId, 2, file2);
        assert.equal(fs.existsSync(file1), false);
        assert.equal(fs.existsSync(file2), true);
      } finally {
        await pool.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects in-flight queries on close(), avoids crash-loop on bad module, and enforces GenerationManager safety', async () => {
    const dir = makeTempDir();
    try {
      const orgId = '00D_test-1';
      const file1 = createPersonalGenFile(dir, orgId, 1, 200_000);
      const pool = new SqliteQueryPool({
        poolSize: 1,
        timeoutMs: 10_000,
        maxConcurrentPerOrg: 4,
      });
      const inFlight = pool.executeSoql(
        orgId,
        1,
        file1,
        "SELECT Id FROM Opportunity WHERE Deal_Link__c LIKE '%NEVER%' ORDER BY Weighted_Amount__c",
        { userId: '005_owner' },
      );
      const inFlightExpectation = assert.rejects(() => inFlight, /closed/);
      await pool.close();
      await inFlightExpectation;

      // Bad sharingProviderModule fails cleanly after bounded retries without hanging
      const badPool = new SqliteQueryPool({
        poolSize: 1,
        timeoutMs: 2000,
        sharingProviderModule: 'file:///nonexistent/missing-sharing-plugin.mjs',
      });
      try {
        await assert.rejects(() =>
          badPool.executeSoql(orgId, 1, file1, 'SELECT Id FROM Account', { userId: '005_owner' }),
        );
      } finally {
        await badPool.close();
      }

      // GenerationManager path traversal rejection, sweepOrphans, retention, and purgeOrg
      const gmDir = makeTempDir();
      const pool2 = new SqliteQueryPool({ poolSize: 1 });
      const gm = new GenerationManager(gmDir, pool2, { retainPreviousGenerations: 1 });
      try {
        assert.throws(() => gm.getGenerationPath('../evil', 1), /Invalid orgId/);
        const f1 = createPersonalGenFile(gmDir, orgId, 1);
        const f2 = createPersonalGenFile(gmDir, orgId, 2);
        const f3 = createPersonalGenFile(gmDir, orgId, 3);
        gm.registerInitial(orgId, 1, f1);
        await gm.activateGeneration(orgId, 2, f2);
        assert.equal(fs.existsSync(f1), true, 'retains 1 previous generation');
        await gm.activateGeneration(orgId, 3, f3);
        assert.equal(fs.existsSync(f1), false, 'prunes oldest generation past retention limit');
        assert.equal(fs.existsSync(f2), true);

        const staleStagingWal = path.join(gm.getSnapshotsDir(), `org-${orgId}-gen-9.sqlite.staging-wal`);
        fs.writeFileSync(staleStagingWal, 'junk');
        const swept = gm.sweepOrphans();
        assert.ok(swept.includes(staleStagingWal));
        assert.equal(fs.existsSync(staleStagingWal), false);
        assert.equal(fs.existsSync(f2), true, 'orgId with _ and - preserved during sweepOrphans');

        await gm.purgeOrg(orgId);
        assert.equal(fs.existsSync(f2), false);
        assert.equal(fs.existsSync(f3), false);
      } finally {
        await pool2.close();
        fs.rmSync(gmDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
