import crypto from 'node:crypto';
import fs from 'node:fs';
import type { CoreStore, SyncSchedule } from '../control-plane/core-store.ts';
import { NoopQueryGate, type QueryEntitlementGate } from '../entitlement/gate.ts';
import type { SqliteQueryPool } from '../runtime/query-pool.ts';
import type { GenerationManager } from '../storage/generation-manager.ts';
import type { DescribeCatalogResult, DescribeObjectResult } from '../query/describe-engine.ts';
import { FreeReadError } from '../query/types.ts';
import { AuditLogger } from '../security/audit-logger.ts';
import { MetricsRegistry } from '../security/metrics.ts';
import { SlidingWindowRateLimiter } from '../security/rate-limiter.ts';
import { redactSoqlLiterals } from '../security/soql-redactor.ts';
import { signPaginationCursor, verifyPaginationCursor } from '../auth/jwt.ts';

const MAX_SOQL_BYTES = 32 * 1024;
const DEFAULT_PAGE_SIZE = 200;
const MAX_PAGE_SIZE = 2000;
const DEFAULT_QUERY_RATE_LIMIT_PER_MIN = 600;
const CURSOR_TTL_SECONDS = 86_400;

export interface DescribeParams {
  object?: string;
  includePicklistValues?: boolean;
}

export interface QueryParams {
  soql?: string;
  cursor?: string;
  pageSize?: number;
}

export interface QueryToolOutput {
  totalSize: number;
  done: boolean;
  nextCursor?: string;
  records: Array<Record<string, unknown>>;
  warnings: string[];
  meta: {
    orgId: string;
    snapshotSyncedAt: string | null;
    generationId: number;
    stale: boolean;
    executionMs: number;
  };
}

export class FreeReadToolService {
  private readonly jwtSecret: Buffer;
  private readonly store: CoreStore;
  private readonly pool: SqliteQueryPool;
  private readonly gm: GenerationManager;
  private readonly gate: QueryEntitlementGate;
  private readonly auditLogger: AuditLogger;
  private readonly metrics: MetricsRegistry;
  private readonly rateLimiter: SlidingWindowRateLimiter;
  private readonly queryRateLimitPerMin: number;
  private readonly nowFn: () => Date;
  private readonly ensureHydratedFn?: (orgId: string) => Promise<void>;

  constructor(options: {
    jwtSecret: Buffer;
    store: CoreStore;
    pool: SqliteQueryPool;
    generationManager: GenerationManager;
    gate?: QueryEntitlementGate;
    auditLogger: AuditLogger;
    metrics: MetricsRegistry;
    rateLimiter?: SlidingWindowRateLimiter;
    queryRateLimitPerMin?: number;
    nowFn?: () => Date;
    ensureHydratedFn?: (orgId: string) => Promise<void>;
  }) {
    this.jwtSecret = options.jwtSecret;
    this.store = options.store;
    this.pool = options.pool;
    this.gm = options.generationManager;
    this.gate = options.gate ?? new NoopQueryGate();
    this.auditLogger = options.auditLogger;
    this.metrics = options.metrics;
    this.rateLimiter = options.rateLimiter ?? new SlidingWindowRateLimiter();
    this.queryRateLimitPerMin = options.queryRateLimitPerMin ?? DEFAULT_QUERY_RATE_LIMIT_PER_MIN;
    this.nowFn = options.nowFn ?? (() => new Date());
    this.ensureHydratedFn = options.ensureHydratedFn;
  }

  private async resolveActiveSnapshot(orgId: string) {
    const org = await this.store.getOrg(orgId);
    if (!org) {
      throw new FreeReadError('OBJECT_NOT_SYNCED', `Organization '${orgId}' is not registered or synced.`, {
        httpStatus: 404,
      });
    }
    await this.gate.checkOrgAllowed(orgId, org.isSandbox);

    if (org.status === 'cold_evicted' && this.ensureHydratedFn) {
      await this.ensureHydratedFn(orgId);
    }

    let active = this.gm.getActive(orgId);
    if (org.activeGeneration > 0 && (!active || active.generationId < org.activeGeneration)) {
      const candidatePath = this.gm.getGenerationPath(orgId, org.activeGeneration);
      if (fs.existsSync(candidatePath)) {
        await this.gm.activateGeneration(orgId, org.activeGeneration, candidatePath);
        active = this.gm.getActive(orgId);
      }
    }
    if (!active) {
      throw new FreeReadError('OBJECT_NOT_SYNCED', `No active snapshot loaded for org '${orgId}'.`, {
        httpStatus: 404,
        hint: 'Trigger an initial sync in the Admin UI or run "free-read sync".',
      });
    }
    return { org, active };
  }

  async describe(
    caller: { orgId: string; userId: string; authType: 'oauth' | 'pat' | 'session' | 'local'; requestId: string },
    params: DescribeParams,
  ): Promise<DescribeCatalogResult | DescribeObjectResult> {
    const rate = this.rateLimiter.check(`describe:${caller.orgId}`, 300, 60_000);
    if (!rate.allowed) {
      throw new FreeReadError('RATE_LIMITED', 'Describe rate limit exceeded (300/min/org).', {
        retryAfterSeconds: rate.retryAfterSeconds,
      });
    }

    const { org, active } = await this.resolveActiveSnapshot(caller.orgId);
    const now = this.nowFn();

    const startMs = performance.now();
    try {
      const pooled = await this.pool.describe(
        caller.orgId,
        active.generationId,
        active.filePath,
        { userId: caller.userId },
        params.object,
        params.includePicklistValues,
      );

      this.auditLogger.logQuery({
        timestamp: now.toISOString(),
        requestId: caller.requestId,
        orgId: caller.orgId,
        userId: caller.userId,
        authType: caller.authType,
        tool: 'describe',
        status: 'ok',
        objects: params.object ? [params.object] : [],
        rowCount: 'objects' in pooled.result ? pooled.result.objects.length : pooled.result.fields.length,
        executionMs: pooled.executionMs,
        generationId: active.generationId,
      });
      this.metrics.incCounter('freeread_describe_total', { status: 'ok' });

      if (isStale(org.lastSyncedAt, org.syncSchedule, now)) {
        pooled.result.warnings.push('Snapshot is stale (> 2x sync schedule interval).');
      }
      return pooled.result;
    } catch (err) {
      const execMs = Math.round((performance.now() - startMs) * 100) / 100;
      const code = err instanceof FreeReadError ? err.code : 'INTERNAL_ERROR';
      this.auditLogger.logQuery({
        timestamp: now.toISOString(),
        requestId: caller.requestId,
        orgId: caller.orgId,
        userId: caller.userId,
        authType: caller.authType,
        tool: 'describe',
        status: 'error',
        errorCode: code,
        objects: params.object ? [params.object] : [],
        rowCount: 0,
        executionMs: execMs,
        generationId: active.generationId,
      });
      this.metrics.incCounter('freeread_describe_total', { status: 'error' });
      throw err;
    }
  }

  async query(
    caller: { orgId: string; userId: string; authType: 'oauth' | 'pat' | 'session' | 'local'; requestId: string },
    params: QueryParams,
  ): Promise<QueryToolOutput> {
    const hasSoql = typeof params.soql === 'string' && params.soql.trim().length > 0;
    const hasCursor = typeof params.cursor === 'string' && params.cursor.trim().length > 0;
    if (hasSoql === hasCursor) {
      throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Provide exactly one of "soql" or "cursor".');
    }

    if (hasSoql && Buffer.byteLength(params.soql!, 'utf8') > MAX_SOQL_BYTES) {
      throw new FreeReadError('SOQL_SYNTAX_ERROR', 'SOQL query exceeds 32 KB limit.', {
        httpStatus: 413,
      });
    }

    const rate = this.rateLimiter.check(`query:${caller.orgId}`, this.queryRateLimitPerMin, 60_000);
    if (!rate.allowed) {
      throw new FreeReadError(
        'RATE_LIMITED',
        `Query rate limit exceeded (${this.queryRateLimitPerMin}/min/org).`,
        { retryAfterSeconds: rate.retryAfterSeconds },
      );
    }

    const { org, active } = await this.resolveActiveSnapshot(caller.orgId);
    const now = this.nowFn();
    const nowSec = Math.floor(now.getTime() / 1000);

    let soql: string;
    let offset = 0;
    let pageSize = clampPageSize(params.pageSize);

    if (hasCursor) {
      const decoded = verifyPaginationCursor(params.cursor!, this.jwtSecret, nowSec);
      if (!decoded) {
        throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Invalid, expired, or tampered pagination cursor.');
      }
      if (decoded.orgId !== caller.orgId || decoded.userId !== caller.userId) {
        throw new FreeReadError('ACCESS_DENIED_CRUD_FLS', 'Cursor does not belong to current user/org.');
      }
      if (decoded.soqlHash && decoded.soqlHash !== redactSoqlLiterals(decoded.soql).templateHash) {
        throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Invalid or tampered pagination cursor.');
      }
      if (decoded.generationId !== active.generationId) {
        throw new FreeReadError(
          'SNAPSHOT_ROTATED',
          `Snapshot rotated from generation ${decoded.generationId} to ${active.generationId}; re-run query from start.`,
        );
      }
      soql = decoded.soql;
      offset = decoded.offset;
      pageSize = params.pageSize !== undefined ? clampPageSize(params.pageSize) : decoded.pageSize;
    } else {
      soql = params.soql!.trim();
    }

    const redacted = redactSoqlLiterals(soql);

    // Check daily quota / license before executing query
    await this.gate.checkQueryAllowed(caller.orgId, now);

    const startMs = performance.now();
    try {
      const pooled = await this.pool.executeSoql(
        caller.orgId,
        active.generationId,
        active.filePath,
        soql,
        { userId: caller.userId, now },
        { offset, limit: pageSize + 1 },
      );

      // Query executed cleanly without pre-exec syntax/CRUD/FLS error -> record metered read!
      await this.gate.recordExecutedQuery(caller.orgId, now);
      void this.store.updateOrgLastQueried(caller.orgId, now.toISOString()).catch(() => {});

      const allRecords = pooled.result.records;
      const hasMore = allRecords.length > pageSize;
      const pageRecords = hasMore ? allRecords.slice(0, pageSize) : allRecords;
      const nextCursor = hasMore
        ? signPaginationCursor(
            {
              soqlHash: redacted.templateHash,
              soql,
              generationId: active.generationId,
              offset: offset + pageSize,
              pageSize,
              userId: caller.userId,
              orgId: caller.orgId,
              exp: nowSec + CURSOR_TTL_SECONDS,
            },
            this.jwtSecret,
          )
        : undefined;

      const stale = isStale(pooled.snapshotSyncedAt ?? org.lastSyncedAt ?? null, org.syncSchedule, now);
      const warnings = [...pooled.result.warnings];
      if (stale) {
        warnings.push('Snapshot is stale (> 2x sync schedule interval).');
      }

      this.auditLogger.logQuery({
        timestamp: now.toISOString(),
        requestId: caller.requestId,
        orgId: caller.orgId,
        userId: caller.userId,
        authType: caller.authType,
        tool: 'query',
        status: 'ok',
        objects: extractFromObject(soql),
        soqlTemplateHash: redacted.templateHash,
        redactedSoqlTemplate: redacted.redactedTemplate,
        rowCount: pageRecords.length,
        executionMs: pooled.executionMs,
        generationId: active.generationId,
      });
      this.metrics.incCounter('freeread_queries_total', { status: 'ok' });

      return {
        totalSize: pageRecords.length === 0 && !hasMore ? pooled.result.totalSize : pageRecords.length,
        done: !hasMore,
        ...(nextCursor ? { nextCursor } : {}),
        records: pageRecords,
        warnings,
        meta: {
          orgId: caller.orgId,
          snapshotSyncedAt: pooled.snapshotSyncedAt ?? org.lastSyncedAt ?? null,
          generationId: active.generationId,
          stale,
          executionMs: pooled.executionMs,
        },
      };
    } catch (err) {
      const execMs = Math.round((performance.now() - startMs) * 100) / 100;
      const code = err instanceof FreeReadError ? err.code : 'INTERNAL_ERROR';
      this.auditLogger.logQuery({
        timestamp: now.toISOString(),
        requestId: caller.requestId,
        orgId: caller.orgId,
        userId: caller.userId,
        authType: caller.authType,
        tool: 'query',
        status: 'error',
        errorCode: code,
        objects: extractFromObject(soql),
        soqlTemplateHash: redacted.templateHash,
        redactedSoqlTemplate: redacted.redactedTemplate,
        rowCount: 0,
        executionMs: execMs,
        generationId: active.generationId,
      });
      this.metrics.incCounter('freeread_queries_total', { status: 'error', code });

      if (
        err instanceof FreeReadError &&
        (err.code === 'ACCESS_DENIED_CRUD_FLS' || err.code === 'OBJECT_BLOCKED_RESTRICTION_RULE')
      ) {
        void this.auditLogger
          .recordSecurityEvent(caller.orgId, caller.userId, err.code, {
            offending: err.offending,
            soqlTemplateHash: redacted.templateHash,
          })
          .catch(() => {});
      }
      throw err;
    }
  }
}

function clampPageSize(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_PAGE_SIZE;
  return Math.max(1, Math.min(MAX_PAGE_SIZE, Math.trunc(requested)));
}

function isStale(lastSyncedAt: string | null | undefined, schedule: SyncSchedule, now: Date): boolean {
  if (!lastSyncedAt) return false;
  const syncedMs = Date.parse(lastSyncedAt);
  if (!Number.isFinite(syncedMs)) return false;
  const intervalHours = schedule === '6h' ? 6 : schedule === '12h' ? 12 : 24;
  return now.getTime() - syncedMs > 2 * intervalHours * 3600 * 1000;
}

function extractFromObject(soql: string): string[] {
  const m = /\bFROM\s+([A-Za-z0-9_]+)/i.exec(soql);
  return m ? [m[1]] : [];
}
