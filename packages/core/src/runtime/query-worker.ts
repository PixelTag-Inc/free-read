import { parentPort, workerData } from 'node:worker_threads';
import { constants as sqliteConstants, DatabaseSync } from 'node:sqlite';
import { compileAndExecuteSoql } from '../query/soql-compiler.ts';
import { describeCatalog, describeObject } from '../query/describe-engine.ts';
import { registerFormulaUdfs } from '../query/udfs.ts';
import { FreeReadError, type OrgSchema, type QueryPaginationOptions, type SharingPolicyProvider } from '../query/types.ts';

interface CachedHandle {
  key: string;
  db: DatabaseSync;
  schema: OrgSchema;
  snapshotSyncedAt: string | null;
}

const MAX_LRU_HANDLES = 32;
const workerCfg = (workerData as { mmapSizeBytes?: number; sharingProviderModule?: string } | undefined) ?? {};
const rawMmap = Number(workerCfg.mmapSizeBytes ?? 268_435_456);
const mmapSizeBytes: number = Number.isFinite(rawMmap) ? Math.max(0, Math.trunc(rawMmap)) : 268_435_456;
let sharingPolicy: SharingPolicyProvider | undefined;
if (workerCfg.sharingProviderModule) {
  const mod = (await import(workerCfg.sharingProviderModule)) as {
    default?: SharingPolicyProvider;
    salesforceSharingPolicy?: SharingPolicyProvider;
    sharingPolicy?: SharingPolicyProvider;
  };
  sharingPolicy = mod.default ?? mod.salesforceSharingPolicy ?? mod.sharingPolicy;
  if (typeof sharingPolicy !== 'function') {
    throw new Error(
      `Sharing provider module '${workerCfg.sharingProviderModule}' did not export a SharingPolicyProvider function.`,
    );
  }
}
const handleCache = new Map<string, CachedHandle>();

const ALLOWED_AUTHORIZER_ACTIONS = new Set<number>([
  sqliteConstants.SQLITE_SELECT,
  sqliteConstants.SQLITE_READ,
  sqliteConstants.SQLITE_FUNCTION,
  sqliteConstants.SQLITE_RECURSIVE,
]);

function openReadOnlyHandle(orgId: string, generationId: number, filePath: string): CachedHandle {
  const key = `${orgId}:${generationId}`;
  const existing = handleCache.get(key);
  if (existing) {
    // Refresh LRU order
    handleCache.delete(key);
    handleCache.set(key, existing);
    return existing;
  }

  if (handleCache.size >= MAX_LRU_HANDLES) {
    const oldestKey = handleCache.keys().next().value;
    if (oldestKey) {
      const oldest = handleCache.get(oldestKey);
      handleCache.delete(oldestKey);
      try {
        oldest?.db.close();
      } catch {
        // Ignore close errors on eviction
      }
    }
  }

  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.enableDefensive(true);
    db.exec(`
      PRAGMA query_only = ON;
      PRAGMA temp_store = MEMORY;
      PRAGMA busy_timeout = 0;
      PRAGMA cache_size = -8192;
      PRAGMA mmap_size = ${Math.max(0, Math.trunc(mmapSizeBytes))};
    `);
    registerFormulaUdfs(db);

    const schemaRow = db.prepare('SELECT value FROM _fr_meta WHERE key = ?').get('schema_json') as { value: string } | undefined;
    if (!schemaRow) {
      throw new Error(`Snapshot ${filePath} is missing _fr_meta.schema_json.`);
    }
    const schema = JSON.parse(schemaRow.value) as OrgSchema;
    const syncedRow = db.prepare('SELECT value FROM _fr_meta WHERE key = ?').get('snapshot_synced_at') as
      | { value: string }
      | undefined;

    // Install C-level read-only authorizer AFTER pragma setup & metadata load
    db.setAuthorizer((actionCode: number) => {
      return ALLOWED_AUTHORIZER_ACTIONS.has(actionCode)
        ? sqliteConstants.SQLITE_OK
        : sqliteConstants.SQLITE_DENY;
    });

    const entry: CachedHandle = {
      key,
      db,
      schema,
      snapshotSyncedAt: syncedRow?.value ?? null,
    };
    handleCache.set(key, entry);
    return entry;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore
    }
    throw err;
  }
}

function evictHandle(orgId: string, generationId?: number): void {
  const prefix = generationId !== undefined ? `${orgId}:${generationId}` : `${orgId}:`;
  for (const [key, entry] of handleCache.entries()) {
    const match = generationId !== undefined ? key === prefix : key.startsWith(prefix);
    if (match) {
      handleCache.delete(key);
      try {
        entry.db.close();
      } catch {
        // ignore
      }
    }
  }
}

function serializeError(err: unknown) {
  if (err instanceof FreeReadError) {
    return {
      isFreeReadError: true,
      code: err.code,
      message: err.message,
      offending: err.offending,
      hint: err.hint,
      httpStatus: err.httpStatus,
    };
  }
  return {
    isFreeReadError: false,
    message: err instanceof Error ? err.message : String(err),
  };
}

type WorkerRequest =
  | {
      id: number;
      type: 'query';
      orgId: string;
      generationId: number;
      filePath: string;
      soql: string;
      userId: string;
      nowIso?: string;
      pagination?: QueryPaginationOptions;
    }
  | {
      id: number;
      type: 'describe';
      orgId: string;
      generationId: number;
      filePath: string;
      userId: string;
      objectName?: string;
      includePicklistValues?: boolean;
    }
  | {
      id: number;
      type: 'evict';
      orgId: string;
      generationId?: number;
    }
  | {
      id: number;
      type: 'close';
    };

parentPort?.on('message', (msg: WorkerRequest) => {
  if (msg.type === 'close') {
    for (const entry of handleCache.values()) {
      try {
        entry.db.close();
      } catch {
        // ignore
      }
    }
    handleCache.clear();
    parentPort?.postMessage({ id: -1, ok: true, type: 'closed' });
    return;
  }

  if (msg.type === 'evict') {
    evictHandle(msg.orgId, msg.generationId);
    parentPort?.postMessage({ id: msg.id, ok: true, type: 'evicted' });
    return;
  }

  const startMs = performance.now();
  try {
    const handle = openReadOnlyHandle(msg.orgId, msg.generationId, msg.filePath);
    if (msg.type === 'query') {
      const now = msg.nowIso ? new Date(msg.nowIso) : new Date();
      const result = compileAndExecuteSoql(
        handle.db,
        handle.schema,
        msg.soql,
        { userId: msg.userId, now },
        msg.pagination,
        sharingPolicy ? { sharingPolicy } : undefined,
      );
      parentPort?.postMessage({
        id: msg.id,
        ok: true,
        result,
        snapshotSyncedAt: handle.snapshotSyncedAt,
        executionMs: Math.round((performance.now() - startMs) * 100) / 100,
      });
    } else if (msg.type === 'describe') {
      const result = msg.objectName
        ? describeObject(handle.db, handle.schema, msg.objectName, { userId: msg.userId }, {
            includePicklistValues: msg.includePicklistValues,
          })
        : describeCatalog(handle.db, handle.schema, { userId: msg.userId });
      parentPort?.postMessage({
        id: msg.id,
        ok: true,
        result,
        snapshotSyncedAt: handle.snapshotSyncedAt,
        executionMs: Math.round((performance.now() - startMs) * 100) / 100,
      });
    }
  } catch (err) {
    parentPort?.postMessage({
      id: msg.id,
      ok: false,
      error: serializeError(err),
    });
  }
});
