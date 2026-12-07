import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { buildPersonalAuthorizationTables } from '../query/personal-auth-builder.ts';
import type { AuthTableBuilderFn, OrgSchema } from '../query/types.ts';
import { buildAutoIndexes } from './auto-indexer.ts';
import type { TableSyncSpec } from './snapshot-source.ts';

interface InitData {
  stagingPath: string;
  cloneFromPath?: string;
  schema: OrgSchema;
  generationId: number;
  syncedAtIso: string;
  watermarkIso: string;
  mode: 'full' | 'incremental';
  fullRebuildTables: string[];
  removedTables?: string[];
  authBuilderModule?: string;
}

const init = workerData as InitData;

let buildAuthTables: AuthTableBuilderFn = buildPersonalAuthorizationTables;
if (init.authBuilderModule) {
  const mod = (await import(init.authBuilderModule)) as {
    default?: AuthTableBuilderFn;
    buildAuthorizationTables?: AuthTableBuilderFn;
  };
  const loaded = mod.buildAuthorizationTables ?? mod.default;
  if (typeof loaded !== 'function') {
    throw new Error(
      `Auth builder module '${init.authBuilderModule}' did not export buildAuthorizationTables.`,
    );
  }
  buildAuthTables = loaded;
}

if (init.mode === 'incremental' && init.cloneFromPath) {
  fs.copyFileSync(init.cloneFromPath, init.stagingPath);
} else if (fs.existsSync(init.stagingPath)) {
  fs.unlinkSync(init.stagingPath);
}

const db = new DatabaseSync(init.stagingPath);
db.exec(`
  PRAGMA journal_mode = OFF;
  PRAGMA synchronous = OFF;
  PRAGMA page_size = 8192;
  PRAGMA cache_size = -131072;
`);

const fullRebuildSet = new Set(init.fullRebuildTables);
const currentTableSpecs = new Map<string, TableSyncSpec>();
const rowCounts = new Map<string, number>();

function sqliteAffinity(sfType?: string, colName?: string, caseSensitive?: boolean): string {
  if (colName === 'Id') return 'TEXT PRIMARY KEY';
  if (sfType === 'boolean' || sfType === 'int') return 'INTEGER';
  if (sfType === 'double' || sfType === 'currency' || sfType === 'percent') return 'REAL';
  if (sfType === 'string' || sfType === 'textarea' || sfType === 'email' || sfType === 'picklist' || sfType === 'multipicklist') {
    return caseSensitive ? 'TEXT' : 'TEXT COLLATE NOCASE';
  }
  return 'TEXT';
}

function ensureTable(spec: TableSyncSpec, forceRecreate: boolean): void {
  if (forceRecreate) {
    db.exec(`DROP TABLE IF EXISTS "${spec.tableName}"`);
  }
  const objSchema = init.schema.objects[spec.tableName];
  const colsSql = spec.columns.map((c) => {
    const cs = objSchema?.fields[c]?.caseSensitive;
    return `"${c}" ${sqliteAffinity(spec.fieldTypes[c], c, cs)}`;
  });
  db.exec(`CREATE TABLE IF NOT EXISTS "${spec.tableName}" (${colsSql.join(', ')})`);
}

function upsertBatch(spec: TableSyncSpec, rows: Array<Record<string, unknown>>, deletedIds?: string[]): void {
  if (rows.length === 0 && (!deletedIds || deletedIds.length === 0)) return;
  const colsSql = spec.columns.map((c) => `"${c}"`).join(', ');
  const placeholders = spec.columns.map(() => '?').join(', ');
  const insertStmt = db.prepare(
    `INSERT OR REPLACE INTO "${spec.tableName}" (${colsSql}) VALUES (${placeholders})`,
  );
  const deleteStmt =
    deletedIds && deletedIds.length > 0
      ? db.prepare(`DELETE FROM "${spec.tableName}" WHERE "Id" = ?`)
      : null;

  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const vals = spec.columns.map((c) => {
        const v = r[c];
        return v === undefined ? null : (v as string | number | null);
      });
      insertStmt.run(...vals);
    }
    if (deleteStmt && deletedIds) {
      for (const id of deletedIds) {
        deleteStmt.run(id);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

type WorkerCmd =
  | { id: number; type: 'prepareTable'; spec: TableSyncSpec }
  | { id: number; type: 'batch'; tableName: string; rows: Array<Record<string, unknown>>; deletedIds?: string[] }
  | { id: number; type: 'finalize' }
  | { id: number; type: 'abort' };

parentPort?.on('message', (cmd: WorkerCmd) => {
  try {
    if (cmd.type === 'prepareTable') {
      currentTableSpecs.set(cmd.spec.tableName, cmd.spec);
      const shouldRecreate = init.mode === 'full' || fullRebuildSet.has(cmd.spec.tableName);
      ensureTable(cmd.spec, shouldRecreate);
      parentPort?.postMessage({ id: cmd.id, ok: true });
      return;
    }

    if (cmd.type === 'batch') {
      const spec = currentTableSpecs.get(cmd.tableName);
      if (!spec) throw new Error(`Unknown table '${cmd.tableName}' in staging worker.`);
      upsertBatch(spec, cmd.rows, cmd.deletedIds);
      parentPort?.postMessage({ id: cmd.id, ok: true });
      return;
    }

    if (cmd.type === 'finalize') {
      if (init.removedTables && init.removedTables.length > 0) {
        const delCountStmt = db.prepare('DELETE FROM _fr_object_counts WHERE sobject = ?');
        for (const removed of init.removedTables) {
          db.exec(`DROP TABLE IF EXISTS "${removed.replace(/"/g, '""')}"`);
          try {
            delCountStmt.run(removed);
          } catch {
            // _fr_object_counts may not exist yet
          }
        }
      }

      const authResult = buildAuthTables(db, init.schema);
      buildAutoIndexes(db, init.schema);

      db.exec(`
        CREATE TABLE IF NOT EXISTS _fr_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS _fr_object_counts (
          sobject TEXT PRIMARY KEY,
          row_count INTEGER NOT NULL
        ) WITHOUT ROWID;
      `);

      const upsertMeta = db.prepare('INSERT OR REPLACE INTO _fr_meta (key, value) VALUES (?, ?)');
      upsertMeta.run('schema_json', JSON.stringify(init.schema));
      upsertMeta.run('snapshot_synced_at', init.syncedAtIso);
      upsertMeta.run('generation_id', String(init.generationId));
      upsertMeta.run('watermark', init.watermarkIso);
      if (init.mode === 'full') {
        upsertMeta.run('last_full_rebuild_at', init.syncedAtIso);
      }

      const upsertCount = db.prepare('INSERT OR REPLACE INTO _fr_object_counts (sobject, row_count) VALUES (?, ?)');
      let totalBusinessRows = 0;
      for (const obj of Object.values(init.schema.objects)) {
        const cntRow = db.prepare(`SELECT COUNT(*) AS cnt FROM "${obj.name}"`).get() as { cnt: number };
        const cnt = Number(cntRow.cnt);
        rowCounts.set(obj.name, cnt);
        upsertCount.run(obj.name, cnt);
        if (obj.name !== 'User' && obj.name !== 'Group') {
          totalBusinessRows += cnt;
        }
      }

      db.exec('ANALYZE;');
      const integrity = db.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
      if (integrity.integrity_check !== 'ok') {
        throw new Error(`Staging SQLite integrity_check failed: ${integrity.integrity_check}`);
      }

      db.close();
      const stats = fs.statSync(init.stagingPath);
      parentPort?.postMessage({
        id: cmd.id,
        ok: true,
        warnings: authResult.warnings,
        totalBusinessRows,
        dbSizeBytes: stats.size,
      });
      return;
    }

    if (cmd.type === 'abort') {
      try {
        db.close();
      } catch {
        // ignore
      }
      if (fs.existsSync(init.stagingPath)) {
        fs.unlinkSync(init.stagingPath);
      }
      parentPort?.postMessage({ id: cmd.id, ok: true });
    }
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    parentPort?.postMessage({
      id: cmd.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
