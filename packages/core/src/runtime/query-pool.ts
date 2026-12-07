import os from 'node:os';
import { Worker } from 'node:worker_threads';
import type { DescribeCatalogResult, DescribeObjectResult } from '../query/describe-engine.ts';
import {
  FreeReadError,
  type ErrorCode,
  type QueryContext,
  type QueryPaginationOptions,
  type QueryResult,
} from '../query/types.ts';

export interface QueryPoolOptions {
  poolSize?: number;
  timeoutMs?: number;
  maxConcurrentPerOrg?: number;
  mmapSizeBytes?: number;
  sharingProviderModule?: string;
}

export interface PooledResponse<T> {
  result: T;
  snapshotSyncedAt: string | null;
  executionMs: number;
}

interface PendingTask {
  id: number;
  orgId: string;
  payload: Record<string, unknown>;
  resolve: (value: PooledResponse<unknown>) => void;
  reject: (reason: unknown) => void;
  timeoutHandle?: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  worker: Worker;
  busy: PendingTask | null;
  pendingEvictions: Array<{
    id: number;
    orgId: string;
    generationId?: number;
    sent: boolean;
    resolve: () => void;
  }>;
  terminated: boolean;
  consecutiveFailures: number;
  respawnTimer?: ReturnType<typeof setTimeout>;
}

const MAX_RESPAWN_FAILURES = 3;

function resolveWorkerUrl(): URL {
  const isTs = import.meta.url.endsWith('.ts');
  return new URL(isTs ? './query-worker.ts' : './query-worker.js', import.meta.url);
}

export class SqliteQueryPool {
  private readonly poolSize: number;
  private readonly timeoutMs: number;
  private readonly maxConcurrentPerOrg: number;
  private readonly mmapSizeBytes: number;
  private readonly sharingProviderModule?: string;
  private readonly slots: WorkerSlot[] = [];
  private readonly queue: PendingTask[] = [];
  private readonly activeByOrg = new Map<string, number>();
  private nextTaskId = 1;
  private closed = false;

  constructor(options?: QueryPoolOptions) {
    this.poolSize = options?.poolSize ?? Math.max(2, os.availableParallelism() * 2);
    this.timeoutMs = options?.timeoutMs ?? 10_000;
    this.maxConcurrentPerOrg = options?.maxConcurrentPerOrg ?? 16;
    this.mmapSizeBytes = options?.mmapSizeBytes ?? 268_435_456;
    this.sharingProviderModule = options?.sharingProviderModule;

    for (let i = 0; i < this.poolSize; i++) {
      this.slots.push(this.spawnSlot());
    }
  }

  getActiveCount(orgId: string): number {
    return this.activeByOrg.get(orgId) ?? 0;
  }

  private spawnSlot(consecutiveFailures = 0): WorkerSlot {
    const worker = new Worker(resolveWorkerUrl(), {
      workerData: {
        mmapSizeBytes: this.mmapSizeBytes,
        ...(this.sharingProviderModule ? { sharingProviderModule: this.sharingProviderModule } : {}),
      },
    });
    const slot: WorkerSlot = {
      worker,
      busy: null,
      pendingEvictions: [],
      terminated: false,
      consecutiveFailures,
    };

    const handleWorkerFailure = (err: unknown) => {
      if (slot.terminated) return;
      slot.terminated = true;
      const task = slot.busy;
      slot.busy = null;
      if (task) {
        if (task.timeoutHandle) clearTimeout(task.timeoutHandle);
        task.reject(err);
      }
      for (const ev of slot.pendingEvictions.splice(0)) {
        ev.resolve();
      }
      if (this.closed) return;

      const failures = slot.consecutiveFailures + 1;
      const idx = this.slots.indexOf(slot);
      if (idx < 0) return;

      if (failures >= MAX_RESPAWN_FAILURES) {
        if (this.slots.every((s) => s.terminated)) {
          const failureErr = err instanceof Error ? err : new Error(String(err));
          for (const q of this.queue.splice(0)) {
            q.reject(failureErr);
          }
        }
        return;
      }

      slot.respawnTimer = setTimeout(() => {
        slot.respawnTimer = undefined;
        if (this.closed) return;
        const curIdx = this.slots.indexOf(slot);
        if (curIdx >= 0) {
          const fresh = this.spawnSlot(failures);
          this.slots[curIdx] = fresh;
          this.dispatchNext(fresh);
        }
      }, 25 * failures);
    };

    worker.on('message', (msg: {
      id: number;
      ok: boolean;
      type?: string;
      result?: unknown;
      snapshotSyncedAt?: string | null;
      executionMs?: number;
      error?: {
        isFreeReadError?: boolean;
        code?: ErrorCode;
        message?: string;
        offending?: string;
        hint?: string;
        httpStatus?: number;
      };
    }) => {
      slot.consecutiveFailures = 0;
      if (msg.type === 'evicted') {
        const idx = slot.pendingEvictions.findIndex((e) => e.id === msg.id);
        if (idx >= 0) {
          const [ev] = slot.pendingEvictions.splice(idx, 1);
          ev.resolve();
        }
        return;
      }

      const task = slot.busy;
      if (!task || task.id !== msg.id) return;
      if (task.timeoutHandle) clearTimeout(task.timeoutHandle);
      slot.busy = null;

      if (msg.ok) {
        task.resolve({
          result: msg.result,
          snapshotSyncedAt: msg.snapshotSyncedAt ?? null,
          executionMs: msg.executionMs ?? 0,
        });
      } else if (msg.error?.isFreeReadError && msg.error.code) {
        task.reject(
          new FreeReadError(msg.error.code, msg.error.message ?? 'Query error', {
            offending: msg.error.offending,
            hint: msg.error.hint,
            httpStatus: msg.error.httpStatus,
          }),
        );
      } else {
        task.reject(new Error(msg.error?.message ?? 'Worker query failure'));
      }

      this.flushPendingEvictions(slot);
      this.dispatchNext(slot);
    });

    worker.on('error', (err) => {
      handleWorkerFailure(err);
    });

    worker.on('exit', (code) => {
      if (!slot.terminated) {
        handleWorkerFailure(new Error(`Query worker exited unexpectedly with code ${code}.`));
      }
    });

    return slot;
  }

  private flushPendingEvictions(slot: WorkerSlot): void {
    if (slot.busy || slot.terminated) return;
    for (const ev of slot.pendingEvictions) {
      if (ev.sent) continue;
      ev.sent = true;
      slot.worker.postMessage({
        id: ev.id,
        type: 'evict',
        orgId: ev.orgId,
        generationId: ev.generationId,
      });
    }
  }

  private dispatchNext(slot: WorkerSlot): void {
    if (this.closed || slot.terminated || slot.busy) return;
    const next = this.queue.shift();
    if (!next) return;
    this.assignTaskToSlot(slot, next);
  }

  private assignTaskToSlot(slot: WorkerSlot, task: PendingTask): void {
    slot.busy = task;
    task.timeoutHandle = setTimeout(() => {
      if (slot.busy !== task || slot.terminated) return;
      slot.terminated = true;
      slot.busy = null;

      // Immediately kill runaway SQLite scan via worker.terminate() and respawn
      void slot.worker.terminate();
      for (const ev of slot.pendingEvictions.splice(0)) {
        ev.resolve();
      }

      if (!this.closed) {
        const idx = this.slots.indexOf(slot);
        if (idx >= 0) {
          const fresh = this.spawnSlot();
          this.slots[idx] = fresh;
          this.dispatchNext(fresh);
        }
      }

      task.reject(
        new FreeReadError('QUERY_TIMEOUT', `Query exceeded hard ${this.timeoutMs}ms timeout limit.`, {
          hint: 'Add selective indexed filters such as Id, AccountId, Name prefix, or CreatedDate range.',
        }),
      );
    }, this.timeoutMs);

    slot.worker.postMessage({ id: task.id, ...task.payload });
  }

  private enqueue<T>(orgId: string, payload: Record<string, unknown>): Promise<PooledResponse<T>> {
    if (this.closed) {
      return Promise.reject(new Error('SqliteQueryPool is closed.'));
    }
    if (this.slots.every((s) => s.terminated && !s.respawnTimer)) {
      return Promise.reject(new Error('SqliteQueryPool workers are unavailable.'));
    }
    const active = this.activeByOrg.get(orgId) ?? 0;
    if (active >= this.maxConcurrentPerOrg) {
      return Promise.reject(
        new FreeReadError(
          'RATE_LIMITED',
          `Org '${orgId}' exceeded maximum ${this.maxConcurrentPerOrg} concurrent in-flight queries.`,
          { hint: 'Retry shortly with exponential backoff.' },
        ),
      );
    }
    this.activeByOrg.set(orgId, active + 1);

    const decrement = () => {
      const cur = this.activeByOrg.get(orgId) ?? 1;
      if (cur <= 1) this.activeByOrg.delete(orgId);
      else this.activeByOrg.set(orgId, cur - 1);
    };

    return new Promise<PooledResponse<T>>((resolve, reject) => {
      const task: PendingTask = {
        id: this.nextTaskId++,
        orgId,
        payload,
        resolve: (val) => {
          decrement();
          resolve(val as PooledResponse<T>);
        },
        reject: (err) => {
          decrement();
          reject(err);
        },
      };

      const idleSlot = this.slots.find((s) => !s.terminated && s.busy === null);
      if (idleSlot) {
        this.assignTaskToSlot(idleSlot, task);
      } else {
        this.queue.push(task);
      }
    });
  }

  executeSoql(
    orgId: string,
    generationId: number,
    filePath: string,
    soql: string,
    ctx: QueryContext,
    pagination?: QueryPaginationOptions,
  ): Promise<PooledResponse<QueryResult>> {
    return this.enqueue<QueryResult>(orgId, {
      type: 'query',
      orgId,
      generationId,
      filePath,
      soql,
      userId: ctx.userId,
      nowIso: ctx.now?.toISOString(),
      pagination,
    });
  }

  describe(
    orgId: string,
    generationId: number,
    filePath: string,
    ctx: QueryContext,
    objectName?: string,
    includePicklistValues?: boolean,
  ): Promise<PooledResponse<DescribeCatalogResult | DescribeObjectResult>> {
    return this.enqueue<DescribeCatalogResult | DescribeObjectResult>(orgId, {
      type: 'describe',
      orgId,
      generationId,
      filePath,
      userId: ctx.userId,
      objectName,
      includePicklistValues,
    });
  }

  async evict(orgId: string, generationId?: number): Promise<void> {
    const ceilingMs = this.timeoutMs + 5000;
    const promises = this.slots.map(
      (slot) =>
        new Promise<void>((resolve) => {
          if (slot.terminated || this.closed) {
            resolve();
            return;
          }
          const id = this.nextTaskId++;
          const timer = setTimeout(() => {
            const idx = slot.pendingEvictions.findIndex((e) => e.id === id);
            if (idx >= 0) slot.pendingEvictions.splice(idx, 1);
            resolve();
          }, ceilingMs);

          const done = () => {
            clearTimeout(timer);
            resolve();
          };

          const sent = !slot.busy;
          slot.pendingEvictions.push({ id, orgId, generationId, sent, resolve: done });
          if (sent) {
            slot.worker.postMessage({ id, type: 'evict', orgId, generationId });
          }
        }),
    );
    await Promise.all(promises);
  }

  async close(): Promise<void> {
    this.closed = true;
    const closedErr = new Error('SqliteQueryPool closed.');
    for (const q of this.queue.splice(0)) {
      q.reject(closedErr);
    }
    await Promise.all(
      this.slots.map(async (slot) => {
        if (slot.respawnTimer) {
          clearTimeout(slot.respawnTimer);
          slot.respawnTimer = undefined;
        }
        slot.terminated = true;
        const busy = slot.busy;
        slot.busy = null;
        if (busy) {
          if (busy.timeoutHandle) clearTimeout(busy.timeoutHandle);
          busy.reject(closedErr);
        }
        for (const ev of slot.pendingEvictions.splice(0)) ev.resolve();
        await slot.worker.terminate();
      }),
    );
  }
}
