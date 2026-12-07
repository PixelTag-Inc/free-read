import { Worker } from 'node:worker_threads';
import type { OrgSchema } from '../query/types.ts';
import type { TableSyncSpec } from './snapshot-source.ts';

function resolveStagingWorkerUrl(): URL {
  const isTs = import.meta.url.endsWith('.ts');
  return new URL(isTs ? './staging-worker.ts' : './staging-worker.js', import.meta.url);
}

export interface StagingFinalizeResult {
  warnings: string[];
  totalBusinessRows: number;
  dbSizeBytes: number;
}

export class StagingBuilderSession {
  private readonly worker: Worker;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: unknown) => void }>();
  private fatalError: Error | null = null;
  private expectedExit = false;

  constructor(initData: {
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
  }) {
    this.worker = new Worker(resolveStagingWorkerUrl(), { workerData: initData });
    this.worker.on('message', (msg: { id: number; ok: boolean; error?: string } & Record<string, unknown>) => {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg);
      else p.reject(new Error(msg.error ?? 'Staging worker error'));
    });
    this.worker.on('error', (err) => {
      const error = err instanceof Error ? err : new Error(String(err));
      this.fatalError = error;
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
    });
    this.worker.on('exit', (code) => {
      if (this.expectedExit) return;
      const error = this.fatalError ?? new Error(`Staging worker exited unexpectedly with code ${code}.`);
      this.fatalError = error;
      for (const p of this.pending.values()) p.reject(error);
      this.pending.clear();
    });
  }

  private call<T>(payload: Record<string, unknown>): Promise<T> {
    if (this.fatalError) {
      return Promise.reject(this.fatalError);
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      this.worker.postMessage({ id, ...payload });
    });
  }

  async prepareTable(spec: TableSyncSpec): Promise<void> {
    await this.call({ type: 'prepareTable', spec });
  }

  async writeBatch(tableName: string, rows: Array<Record<string, unknown>>, deletedIds?: string[]): Promise<void> {
    await this.call({ type: 'batch', tableName, rows, deletedIds });
  }

  async finalize(): Promise<StagingFinalizeResult> {
    const res = await this.call<StagingFinalizeResult>({ type: 'finalize' });
    this.expectedExit = true;
    await this.worker.terminate();
    return {
      warnings: res.warnings ?? [],
      totalBusinessRows: res.totalBusinessRows ?? 0,
      dbSizeBytes: res.dbSizeBytes ?? 0,
    };
  }

  async abort(): Promise<void> {
    this.expectedExit = true;
    if (!this.fatalError) {
      try {
        await this.call({ type: 'abort' });
      } catch {
        // ignore if already dead
      }
    }
    await this.worker.terminate();
  }
}
