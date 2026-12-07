import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { OrgSchema } from '../query/types.ts';
import type { GenerationManager } from '../storage/generation-manager.ts';
import type { SnapshotBackupStore } from '../storage/backup-store.ts';
import { diffOrgSchemas, type SchemaDiff, type SnapshotSource, type SourceConfig } from './snapshot-source.ts';
import { StagingBuilderSession } from './staging-builder.ts';

export interface SyncRunSummary {
  runId: string;
  orgId: string;
  generationId: number;
  mode: 'full' | 'incremental';
  status: 'succeeded' | 'failed';
  startedAt: string;
  finishedAt: string;
  rowCount: number;
  dbSizeBytes: number;
  schemaDiff: SchemaDiff;
  warnings: string[];
  error?: string;
}

export interface SyncCoordinatorOptions {
  source: SnapshotSource;
  generationManager: GenerationManager;
  backupStore?: SnapshotBackupStore;
  authBuilderModule?: string;
  maxConcurrentBuilds?: number;
  manualCooldownMs?: number;
  weeklyFullRebuildMs?: number;
  watermarkOverlapMs?: number;
  freeSpaceCheckFn?: (dirPath: string) => Promise<number>;
  nowFn?: () => Date;
}

const DEFAULT_MANUAL_COOLDOWN_MS = 15 * 60 * 1000;
const DEFAULT_WEEKLY_REBUILD_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_WATERMARK_OVERLAP_MS = 2 * 60 * 1000;
const MIN_FIRST_SYNC_FREE_BYTES = 1024 * 1024 * 1024;

export class SyncCoordinator {
  private readonly source: SnapshotSource;
  private readonly gm: GenerationManager;
  private readonly backupStore?: SnapshotBackupStore;
  private readonly authBuilderModule?: string;
  private readonly maxConcurrentBuilds: number;
  private readonly manualCooldownMs: number;
  private readonly weeklyFullRebuildMs: number;
  private readonly watermarkOverlapMs: number;
  private readonly freeSpaceCheckFn: (dirPath: string) => Promise<number>;
  private readonly nowFn: () => Date;

  private readonly activeOrgs = new Set<string>();
  private readonly lastManualSyncMs = new Map<string, number>();
  private activeBuilds = 0;
  private readonly buildQueue: Array<() => void> = [];

  constructor(options: SyncCoordinatorOptions) {
    this.source = options.source;
    this.gm = options.generationManager;
    this.backupStore = options.backupStore;
    this.authBuilderModule = options.authBuilderModule;
    this.maxConcurrentBuilds = options.maxConcurrentBuilds ?? 2;
    this.manualCooldownMs = options.manualCooldownMs ?? DEFAULT_MANUAL_COOLDOWN_MS;
    this.weeklyFullRebuildMs = options.weeklyFullRebuildMs ?? DEFAULT_WEEKLY_REBUILD_MS;
    this.watermarkOverlapMs = options.watermarkOverlapMs ?? DEFAULT_WATERMARK_OVERLAP_MS;
    this.freeSpaceCheckFn = options.freeSpaceCheckFn ?? defaultFreeSpaceBytes;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  private async acquireBuildSlot(): Promise<void> {
    if (this.activeBuilds < this.maxConcurrentBuilds) {
      this.activeBuilds++;
      return;
    }
    await new Promise<void>((resolve) => this.buildQueue.push(resolve));
  }

  private releaseBuildSlot(): void {
    const next = this.buildQueue.shift();
    if (next) {
      next();
    } else {
      this.activeBuilds = Math.max(0, this.activeBuilds - 1);
    }
  }

  async runSync(
    config: SourceConfig,
    options: { kind: 'full' | 'incremental'; trigger: 'manual' | 'scheduled' },
  ): Promise<SyncRunSummary> {
    const now = this.nowFn();
    const startedAt = now.toISOString();
    const runId = `sync_${config.orgId}_${now.getTime()}`;

    if (this.activeOrgs.has(config.orgId)) {
      throw new Error(`Sync already in progress for org '${config.orgId}'.`);
    }

    if (options.trigger === 'manual' && this.manualCooldownMs > 0) {
      const last = this.lastManualSyncMs.get(config.orgId);
      if (last !== undefined && now.getTime() - last < this.manualCooldownMs) {
        const remainingSec = Math.ceil((this.manualCooldownMs - (now.getTime() - last)) / 1000);
        throw new Error(`Manual sync cooldown active; retry in ${remainingSec}s.`);
      }
    }

    this.activeOrgs.add(config.orgId);
    let slotAcquired = false;

    const activeGen = this.gm.getActive(config.orgId);
    const nextGenId = (activeGen?.generationId ?? 0) + 1;
    const stagingPath = this.gm.getStagingPath(config.orgId, nextGenId);
    const finalPath = this.gm.getGenerationPath(config.orgId, nextGenId);

    let effectiveMode: 'full' | 'incremental' = options.kind;
    let prevSchema: OrgSchema | null = null;
    let watermark: string | undefined;
    let schemaDiff: SchemaDiff = { addedObjects: [], removedObjects: [], changedObjects: [] };
    const warnings: string[] = [];

    let session: StagingBuilderSession | null = null;
    let activated = false;

    try {
      await this.acquireBuildSlot();
      slotAcquired = true;

      // 1. Check disk headroom (>= 2.2x active DB or min 1 GB initial)
      const activeSize = activeGen && fs.existsSync(activeGen.filePath) ? fs.statSync(activeGen.filePath).size : 0;
      const requiredBytes = activeSize > 0 ? Math.ceil(activeSize * 2.2) : MIN_FIRST_SYNC_FREE_BYTES;
      const freeBytes = await this.freeSpaceCheckFn(this.gm.getSnapshotsDir());
      if (freeBytes < requiredBytes) {
        throw new Error(`Insufficient disk space for snapshot build: free=${freeBytes}, required=${requiredBytes}.`);
      }

      // 2. Preflight gate
      const pre = await this.source.preflight(config);
      if (!pre.ok) {
        throw new Error(`Sync preflight failed: missing [${pre.missingPermissions.join(', ')}]`);
      }

      if (options.trigger === 'manual' && this.manualCooldownMs > 0) {
        this.lastManualSyncMs.set(config.orgId, now.getTime());
      }

      // 3. Read prior schema/watermark/weekly rebuild check if active gen exists
      if (activeGen && fs.existsSync(activeGen.filePath)) {
        const prevInfo = readPreviousSnapshotMeta(activeGen.filePath);
        prevSchema = prevInfo.schema;
        watermark = prevInfo.watermark;
        if (effectiveMode === 'incremental') {
          if (!this.source.capabilities.supportsIncremental || !watermark) {
            effectiveMode = 'full';
          } else if (
            prevInfo.lastFullRebuildAt &&
            now.getTime() - Date.parse(prevInfo.lastFullRebuildAt) >= this.weeklyFullRebuildMs
          ) {
            effectiveMode = 'full';
            warnings.push('Triggered mandatory weekly full rebuild.');
          }
        }
      } else {
        effectiveMode = 'full';
      }

      // 4. Discover schema & diff
      const nextSchema = await this.source.discoverSchema(config);
      schemaDiff = diffOrgSchemas(prevSchema, nextSchema);
      for (const rrObj of nextSchema.activeRestrictionRuleObjects) {
        warnings.push(`Active RestrictionRule detected on '${rrObj}'; object is blocked fail-closed in V1.`);
      }
      if (nextSchema.hasActiveEtm) {
        warnings.push('Enterprise Territory Management detected; territory-only record grants fail closed.');
      }

      const specs = this.source.buildTableSpecs(nextSchema);
      // In incremental mode: always full-rebuild system, user, share, and any schema-drifted objects!
      const driftedSet = new Set([...schemaDiff.addedObjects, ...schemaDiff.changedObjects]);
      const fullRebuildTables = specs
        .filter((s) => effectiveMode === 'full' || s.kind !== 'business' || driftedSet.has(s.tableName))
        .map((s) => s.tableName);
      const fullRebuildSet = new Set(fullRebuildTables);
      const watermarkIso = new Date(now.getTime() - this.watermarkOverlapMs).toISOString();

      session = new StagingBuilderSession({
        stagingPath,
        cloneFromPath: effectiveMode === 'incremental' ? activeGen?.filePath : undefined,
        schema: nextSchema,
        generationId: nextGenId,
        syncedAtIso: startedAt,
        watermarkIso,
        mode: effectiveMode,
        fullRebuildTables,
        removedTables: schemaDiff.removedObjects,
        ...(this.authBuilderModule ? { authBuilderModule: this.authBuilderModule } : {}),
      });

      for (const spec of specs) {
        await session.prepareTable(spec);
        const tableMode =
          effectiveMode === 'incremental' && !fullRebuildSet.has(spec.tableName) && watermark
            ? ({ kind: 'incremental', sinceWatermark: watermark } as const)
            : ({ kind: 'full' } as const);

        for await (const batch of this.source.streamTable(config, spec, tableMode)) {
          await session.writeBatch(spec.tableName, batch.rows, batch.deletedIds);
        }
      }

      const finalized = await session.finalize();
      session = null;
      warnings.push(...finalized.warnings);

      // Atomic rename, backup upload, then generation swap
      fs.renameSync(stagingPath, finalPath);
      if (this.backupStore) {
        await this.backupStore.uploadGeneration(config.orgId, nextGenId, finalPath);
        await this.backupStore.pruneGenerations(config.orgId, 3);
      }
      await this.gm.activateGeneration(config.orgId, nextGenId, finalPath);
      activated = true;

      return {
        runId,
        orgId: config.orgId,
        generationId: nextGenId,
        mode: effectiveMode,
        status: 'succeeded',
        startedAt,
        finishedAt: this.nowFn().toISOString(),
        rowCount: finalized.totalBusinessRows,
        dbSizeBytes: finalized.dbSizeBytes,
        schemaDiff,
        warnings,
      };
    } catch (err) {
      if (session) {
        await session.abort();
      }
      safeUnlink(stagingPath);
      if (!activated) {
        safeUnlink(finalPath);
      }
      return {
        runId,
        orgId: config.orgId,
        generationId: nextGenId,
        mode: effectiveMode,
        status: 'failed',
        startedAt,
        finishedAt: this.nowFn().toISOString(),
        rowCount: 0,
        dbSizeBytes: 0,
        schemaDiff,
        warnings,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (slotAcquired) {
        this.releaseBuildSlot();
      }
      this.activeOrgs.delete(config.orgId);
    }
  }
}

function readPreviousSnapshotMeta(filePath: string): {
  schema: OrgSchema | null;
  watermark?: string;
  lastFullRebuildAt?: string;
} {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    const getMeta = (k: string) =>
      (db.prepare('SELECT value FROM _fr_meta WHERE key = ?').get(k) as { value: string } | undefined)?.value;
    const schemaStr = getMeta('schema_json');
    return {
      schema: schemaStr ? (JSON.parse(schemaStr) as OrgSchema) : null,
      watermark: getMeta('watermark'),
      lastFullRebuildAt: getMeta('last_full_rebuild_at'),
    };
  } finally {
    db.close();
  }
}

async function defaultFreeSpaceBytes(dirPath: string): Promise<number> {
  const stats = await fs.promises.statfs(dirPath);
  return Number(stats.bavail) * Number(stats.bsize);
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}
