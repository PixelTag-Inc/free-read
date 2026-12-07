import type {
  CoreStore,
  EnvelopeCrypto,
  SyncCoordinator,
  SyncSchedule,
} from '@free-read/core';
import {
  resolveLocalAccessToken,
  type LocalCredentialSecret,
  type LocalSfdcAuthDeps,
} from '../auth/local-sfdc-auth.ts';

const DEFAULT_TICK_MS = 5 * 60 * 1000;

export function scheduleIntervalMs(schedule: SyncSchedule): number {
  if (schedule === '6h') return 6 * 3600 * 1000;
  if (schedule === '12h') return 12 * 3600 * 1000;
  return 24 * 3600 * 1000;
}

export class LocalSyncScheduler {
  private readonly store: CoreStore;
  private readonly envelopeCrypto: EnvelopeCrypto;
  private readonly syncCoordinator: SyncCoordinator;
  private readonly localSfdcDeps?: LocalSfdcAuthDeps;
  private readonly nowFn: () => Date;
  private readonly tickMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(options: {
    store: CoreStore;
    envelopeCrypto: EnvelopeCrypto;
    syncCoordinator: SyncCoordinator;
    localSfdcDeps?: LocalSfdcAuthDeps;
    nowFn?: () => Date;
    tickMs?: number;
  }) {
    this.store = options.store;
    this.envelopeCrypto = options.envelopeCrypto;
    this.syncCoordinator = options.syncCoordinator;
    this.localSfdcDeps = options.localSfdcDeps;
    this.nowFn = options.nowFn ?? (() => new Date());
    this.tickMs = options.tickMs ?? DEFAULT_TICK_MS;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runDueSyncs();
    }, this.tickMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runDueSyncs(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    let ran = 0;
    try {
      const now = this.nowFn();
      const orgs = await this.store.listOrgs();
      for (const org of orgs) {
        if (org.status === 'suspended') continue;
        const interval = scheduleIntervalMs(org.syncSchedule);
        const lastMs = org.lastSyncedAt ? Date.parse(org.lastSyncedAt) : 0;
        if (lastMs > 0 && now.getTime() - lastMs < interval) {
          continue;
        }
        const creds = await this.store.getOrgCredentials(org.orgId);
        if (!creds) continue;

        try {
          const secret = JSON.parse(
            this.envelopeCrypto.decryptSecret(creds.encryptedSecretBlob, org.orgId, creds.keyVersion),
          ) as LocalCredentialSecret;
          const { accessToken, instanceUrl } = await resolveLocalAccessToken(
            creds.authMode,
            secret,
            org.instanceUrl,
            this.localSfdcDeps,
          );
          const summary = await this.syncCoordinator.runSync(
            {
              orgId: org.orgId,
              instanceUrl,
              accessToken,
              objectAllowlist: org.syncConfig.objectAllowlist,
              fieldDenylist: org.syncConfig.fieldDenylist,
              customObjectHierarchyOverrides: org.syncConfig.customObjectHierarchyOverrides,
              syncScope: 'personal',
              ownerUserId: secret.userId,
              ownerUserMeta: {
                username: secret.username,
                timeZoneSidKey: secret.timeZoneSidKey,
                profileName: secret.profileName,
              },
            },
            { kind: org.syncMode, trigger: 'scheduled' },
          );
          await this.store.recordSyncRun({
            runId: summary.runId,
            orgId: summary.orgId,
            generationId: summary.generationId,
            mode: summary.mode,
            status: summary.status,
            startedAt: summary.startedAt,
            finishedAt: summary.finishedAt,
            rowCount: summary.rowCount,
            dbSizeBytes: summary.dbSizeBytes,
            schemaDiffJson: JSON.stringify(summary.schemaDiff),
            warningsJson: JSON.stringify(summary.warnings),
            errorJson: summary.error ? JSON.stringify({ message: summary.error }) : null,
          });
          if (summary.status === 'succeeded') {
            await this.store.updateOrgGeneration(org.orgId, summary.generationId, summary.finishedAt);
          }
          ran++;
        } catch (err) {
          console.error(
            `[free-read] Scheduled sync error for org ${org.orgId}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    } finally {
      this.ticking = false;
    }
    return ran;
  }
}
