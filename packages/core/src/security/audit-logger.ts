import crypto from 'node:crypto';
import pino from 'pino';
import type { CoreStore } from '../control-plane/core-store.ts';

export interface QueryAuditLogEntry {
  timestamp: string;
  requestId: string;
  orgId: string;
  userId: string;
  authType: 'oauth' | 'pat' | 'session' | 'local';
  tool: 'describe' | 'query';
  status: 'ok' | 'error';
  errorCode?: string;
  objects: string[];
  soqlTemplateHash?: string;
  redactedSoqlTemplate?: string;
  rowCount: number;
  executionMs: number;
  generationId: number;
}

export class AuditLogger {
  private readonly logger: pino.Logger;
  private readonly store: CoreStore;
  private readonly onAuditLog?: (entry: Record<string, unknown>) => void;

  constructor(
    store: CoreStore,
    options?: { silentStdout?: boolean; onAuditLog?: (entry: Record<string, unknown>) => void },
  ) {
    this.store = store;
    this.onAuditLog = options?.onAuditLog;
    this.logger = pino({
      level: options?.silentStdout ? 'silent' : 'info',
      base: undefined,
      timestamp: false,
    });
  }

  logQuery(entry: QueryAuditLogEntry): void {
    const payload = { ...entry };
    this.logger.info(payload, 'query_audit');
    if (this.onAuditLog) {
      this.onAuditLog(payload);
    }
  }

  async recordSecurityEvent(
    orgId: string,
    userId: string | null,
    eventType: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.store.appendAuditEvent({
      eventId: `evt_${crypto.randomUUID()}`,
      orgId,
      userId,
      eventType,
      detailJson: JSON.stringify(detail),
      createdAt: new Date().toISOString(),
    });
  }
}
