import fs from 'node:fs';
import path from 'node:path';
import type { SqliteQueryPool } from '../runtime/query-pool.ts';

export interface ActiveGeneration {
  generationId: number;
  filePath: string;
}

const GEN_FILE_REGEX = /^org-([A-Za-z0-9_-]+)-gen-(\d+)\.sqlite$/;
const ORG_ID_REGEX = /^[A-Za-z0-9_-]+$/;

function validateOrgId(orgId: string): void {
  if (!ORG_ID_REGEX.test(orgId)) {
    throw new Error(`Invalid orgId '${orgId}': must match ${ORG_ID_REGEX.source}.`);
  }
}

export class GenerationManager {
  private readonly snapshotsDir: string;
  private readonly pool: SqliteQueryPool;
  private readonly retainPreviousGenerations: number;
  private readonly active = new Map<string, ActiveGeneration>();
  private readonly retired = new Map<string, ActiveGeneration[]>();
  private readonly activationLocks = new Map<string, Promise<void>>();

  constructor(
    dataDir: string,
    pool: SqliteQueryPool,
    options?: { retainPreviousGenerations?: number },
  ) {
    this.snapshotsDir = path.join(dataDir, 'snapshots');
    this.pool = pool;
    this.retainPreviousGenerations = Math.max(0, options?.retainPreviousGenerations ?? 0);
    fs.mkdirSync(this.snapshotsDir, { recursive: true });
  }

  getSnapshotsDir(): string {
    return this.snapshotsDir;
  }

  getGenerationPath(orgId: string, generationId: number): string {
    validateOrgId(orgId);
    return path.join(this.snapshotsDir, `org-${orgId}-gen-${generationId}.sqlite`);
  }

  getStagingPath(orgId: string, generationId: number): string {
    validateOrgId(orgId);
    return path.join(this.snapshotsDir, `org-${orgId}-gen-${generationId}.sqlite.staging`);
  }

  registerInitial(orgId: string, generationId: number, filePath?: string): void {
    validateOrgId(orgId);
    const resolved = filePath ?? this.getGenerationPath(orgId, generationId);
    if (fs.existsSync(resolved)) {
      this.active.set(orgId, { generationId, filePath: resolved });
    }
  }

  getActive(orgId: string): ActiveGeneration | undefined {
    return this.active.get(orgId);
  }

  async activateGeneration(orgId: string, newGenerationId: number, newFilePath: string): Promise<void> {
    validateOrgId(orgId);
    const prevLock = this.activationLocks.get(orgId) ?? Promise.resolve();
    const nextLock = prevLock
      .catch(() => {})
      .then(() => this.doActivateGeneration(orgId, newGenerationId, newFilePath));
    this.activationLocks.set(orgId, nextLock);
    try {
      await nextLock;
    } finally {
      if (this.activationLocks.get(orgId) === nextLock) {
        this.activationLocks.delete(orgId);
      }
    }
  }

  private async doActivateGeneration(orgId: string, newGenerationId: number, newFilePath: string): Promise<void> {
    const previous = this.active.get(orgId);
    if (previous && newGenerationId < previous.generationId) {
      return;
    }
    this.active.set(orgId, { generationId: newGenerationId, filePath: newFilePath });

    if (previous && previous.generationId !== newGenerationId) {
      await this.pool.evict(orgId, previous.generationId);
      if (this.retainPreviousGenerations === 0) {
        unlinkWithWal(previous.filePath);
      } else {
        const list = this.retired.get(orgId) ?? [];
        list.push(previous);
        while (list.length > this.retainPreviousGenerations) {
          const oldest = list.shift();
          if (oldest && oldest.generationId !== newGenerationId) {
            unlinkWithWal(oldest.filePath);
          }
        }
        this.retired.set(orgId, list);
      }
    }
  }

  /**
   * Startup orphan sweep deleting non-active generation files (respecting retainPreviousGenerations) and abandoned `.staging` files.
   */
  sweepOrphans(): string[] {
    const deleted: string[] = [];
    if (!fs.existsSync(this.snapshotsDir)) return deleted;

    for (const name of fs.readdirSync(this.snapshotsDir)) {
      const fullPath = path.join(this.snapshotsDir, name);
      if (
        name.endsWith('.staging') ||
        name.endsWith('.staging-wal') ||
        name.endsWith('.staging-shm') ||
        name.endsWith('.tmp') ||
        name.endsWith('.tmp-wal') ||
        name.endsWith('.tmp-shm')
      ) {
        safeUnlink(fullPath);
        deleted.push(fullPath);
        continue;
      }
      const match = GEN_FILE_REGEX.exec(name);
      if (!match) continue;
      const orgId = match[1];
      const genId = Number(match[2]);
      const cur = this.active.get(orgId);
      const minRetained = cur ? cur.generationId - this.retainPreviousGenerations : -1;
      if (!cur || genId > cur.generationId || genId < minRetained) {
        unlinkWithWal(fullPath);
        deleted.push(fullPath);
      }
    }
    return deleted;
  }

  async purgeOrg(orgId: string): Promise<void> {
    validateOrgId(orgId);
    this.active.delete(orgId);
    this.retired.delete(orgId);
    await this.pool.evict(orgId);
    if (!fs.existsSync(this.snapshotsDir)) return;
    const prefix = `org-${orgId}-gen-`;
    for (const name of fs.readdirSync(this.snapshotsDir)) {
      if (name.startsWith(prefix)) {
        safeUnlink(path.join(this.snapshotsDir, name));
      }
    }
  }
}

function unlinkWithWal(filePath: string): void {
  safeUnlink(filePath);
  safeUnlink(`${filePath}-wal`);
  safeUnlink(`${filePath}-shm`);
}

function safeUnlink(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
}
