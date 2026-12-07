import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  mapAuditEventRow,
  mapCredRow,
  mapMemberRow,
  mapOrgRow,
  mapSyncRunRow,
} from './core-mappers.ts';
import type {
  AuditEventRecord,
  CoreStore,
  OrgCredentialRecord,
  OrgMemberRecord,
  OrgRecord,
  OrgStatus,
  SyncRunRecord,
} from './core-store.ts';

export interface SqliteCoreStoreOptions {
  extraMigrationDirs?: string[];
}

export class SqliteCoreStore implements CoreStore {
  private readonly dbPath: string;
  private readonly extraMigrationDirs: string[];
  private db: DatabaseSync | null = null;

  constructor(dbPath: string, options?: SqliteCoreStoreOptions) {
    this.dbPath = dbPath;
    this.extraMigrationDirs = options?.extraMigrationDirs ?? [];
  }

  protected getDb(): DatabaseSync {
    if (!this.db) throw new Error('SqliteCoreStore not initialized.');
    return this.db;
  }

  async init(): Promise<void> {
    if (this.dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db = db;

    const coreMigDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations', 'sqlite');
    const dirs = [coreMigDir, ...this.extraMigrationDirs];
    const migrations: Array<{ ver: number; filePath: string }> = [];
    const seenVersions = new Map<number, string>();
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.sql')) continue;
        const ver = Number.parseInt(f.split('_')[0], 10);
        if (!Number.isFinite(ver)) continue;
        const fullPath = path.join(dir, f);
        const existingPath = seenVersions.get(ver);
        if (existingPath) {
          throw new Error(`Duplicate SQLite migration version ${ver}: '${existingPath}' and '${fullPath}'.`);
        }
        seenVersions.set(ver, fullPath);
        migrations.push({ ver, filePath: fullPath });
      }
    }
    migrations.sort((a, b) => a.ver - b.ver);

    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);');
    const applied = new Set(
      (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>).map((r) => Number(r.version)),
    );

    for (const m of migrations) {
      if (applied.has(m.ver)) continue;
      const sql = fs.readFileSync(m.filePath, 'utf8');
      db.exec('BEGIN');
      try {
        db.exec(sql);
        db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(
          m.ver,
          new Date().toISOString(),
        );
        db.exec('COMMIT');
        applied.add(m.ver);
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore rollback errors so original failure surfaces
        }
        throw err;
      }
    }

    // Idempotently ensure core lookup indexes exist even on databases created before 001_core.sql added them
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_orgs_shard ON orgs (shard_id);
      CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_members (user_id);
      CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events (created_at);
    `);
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  async upsertOrg(org: OrgRecord): Promise<void> {
    this.getDb()
      .prepare(
        `INSERT INTO orgs (
          org_id, org_name, instance_url, is_sandbox, status, shard_id, active_generation,
          last_synced_at, last_queried_at, sync_schedule, sync_hour_utc, sync_mode, sync_config_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(org_id) DO UPDATE SET
          org_name = excluded.org_name,
          instance_url = excluded.instance_url,
          is_sandbox = excluded.is_sandbox,
          status = excluded.status,
          shard_id = excluded.shard_id,
          active_generation = excluded.active_generation,
          last_synced_at = excluded.last_synced_at,
          last_queried_at = excluded.last_queried_at,
          sync_schedule = excluded.sync_schedule,
          sync_hour_utc = excluded.sync_hour_utc,
          sync_mode = excluded.sync_mode,
          sync_config_json = excluded.sync_config_json`,
      )
      .run(
        org.orgId,
        org.orgName,
        org.instanceUrl,
        org.isSandbox ? 1 : 0,
        org.status,
        org.shardId ?? null,
        org.activeGeneration,
        org.lastSyncedAt ?? null,
        org.lastQueriedAt ?? null,
        org.syncSchedule,
        org.syncHourUtc,
        org.syncMode,
        JSON.stringify(org.syncConfig),
        org.createdAt,
      );
  }

  async getOrg(orgId: string): Promise<OrgRecord | null> {
    const row = this.getDb().prepare('SELECT * FROM orgs WHERE org_id = ?').get(orgId) as Record<string, unknown> | undefined;
    return row ? mapOrgRow(row) : null;
  }

  async listOrgs(): Promise<OrgRecord[]> {
    const rows = this.getDb().prepare('SELECT * FROM orgs ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map(mapOrgRow);
  }

  async listOrgsForShard(shardId: string): Promise<OrgRecord[]> {
    const rows = this.getDb()
      .prepare('SELECT * FROM orgs WHERE shard_id = ? ORDER BY created_at DESC')
      .all(shardId) as Array<Record<string, unknown>>;
    return rows.map(mapOrgRow);
  }

  async updateOrgGeneration(orgId: string, generationId: number, lastSyncedAt: string): Promise<void> {
    this.getDb()
      .prepare('UPDATE orgs SET active_generation = ?, last_synced_at = ?, status = ? WHERE org_id = ?')
      .run(generationId, lastSyncedAt, 'active', orgId);
  }

  async updateOrgLastQueried(orgId: string, lastQueriedAt: string): Promise<void> {
    this.getDb().prepare('UPDATE orgs SET last_queried_at = ? WHERE org_id = ?').run(lastQueriedAt, orgId);
  }

  async updateOrgStatusAndShard(orgId: string, status: OrgStatus, shardId: string | null): Promise<void> {
    this.getDb().prepare('UPDATE orgs SET status = ?, shard_id = ? WHERE org_id = ?').run(status, shardId, orgId);
  }

  async upsertOrgCredentials(creds: OrgCredentialRecord): Promise<void> {
    this.getDb()
      .prepare(
        `INSERT INTO org_credentials (org_id, auth_mode, encrypted_secret_blob, key_version, preflight_status, preflight_checked_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET
           auth_mode = excluded.auth_mode,
           encrypted_secret_blob = excluded.encrypted_secret_blob,
           key_version = excluded.key_version,
           preflight_status = excluded.preflight_status,
           preflight_checked_at = excluded.preflight_checked_at`,
      )
      .run(
        creds.orgId,
        creds.authMode,
        creds.encryptedSecretBlob,
        creds.keyVersion,
        creds.preflightStatus,
        creds.preflightCheckedAt ?? null,
      );
  }

  async getOrgCredentials(orgId: string): Promise<OrgCredentialRecord | null> {
    const row = this.getDb()
      .prepare('SELECT * FROM org_credentials WHERE org_id = ?')
      .get(orgId) as Record<string, unknown> | undefined;
    return row ? mapCredRow(row) : null;
  }

  async upsertOrgMember(member: OrgMemberRecord): Promise<void> {
    this.getDb()
      .prepare(
        `INSERT INTO org_members (org_id, user_id, username, email, role, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id, user_id) DO UPDATE SET
           username = excluded.username,
           email = excluded.email,
           role = excluded.role`,
      )
      .run(member.orgId, member.userId, member.username, member.email ?? null, member.role, member.createdAt);
  }

  async getOrgMember(orgId: string, userId: string): Promise<OrgMemberRecord | null> {
    const row = this.getDb()
      .prepare('SELECT * FROM org_members WHERE org_id = ? AND user_id = ?')
      .get(orgId, userId) as Record<string, unknown> | undefined;
    return row ? mapMemberRow(row) : null;
  }

  async listOrgMembers(orgId: string): Promise<OrgMemberRecord[]> {
    const rows = this.getDb()
      .prepare('SELECT * FROM org_members WHERE org_id = ? ORDER BY created_at ASC')
      .all(orgId) as Array<Record<string, unknown>>;
    return rows.map(mapMemberRow);
  }

  async listOrgsForUser(userId: string): Promise<Array<{ org: OrgRecord; role: 'admin' | 'member' }>> {
    const rows = this.getDb()
      .prepare(
        `SELECT o.*, m.role AS member_role FROM orgs o
         JOIN org_members m ON o.org_id = m.org_id
         WHERE m.user_id = ?
         ORDER BY o.org_name ASC`,
      )
      .all(userId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      org: mapOrgRow(r),
      role: String(r.member_role) as 'admin' | 'member',
    }));
  }

  async recordSyncRun(run: SyncRunRecord): Promise<void> {
    this.getDb()
      .prepare(
        `INSERT INTO sync_runs (
          run_id, org_id, generation_id, mode, status, started_at, finished_at,
          row_count, db_size_bytes, schema_diff_json, warnings_json, error_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          status = excluded.status,
          finished_at = excluded.finished_at,
          row_count = excluded.row_count,
          db_size_bytes = excluded.db_size_bytes,
          schema_diff_json = excluded.schema_diff_json,
          warnings_json = excluded.warnings_json,
          error_json = excluded.error_json`,
      )
      .run(
        run.runId,
        run.orgId,
        run.generationId,
        run.mode,
        run.status,
        run.startedAt,
        run.finishedAt ?? null,
        run.rowCount,
        run.dbSizeBytes,
        run.schemaDiffJson ?? null,
        run.warningsJson ?? null,
        run.errorJson ?? null,
      );
  }

  async listSyncRuns(orgId: string, limit: number): Promise<SyncRunRecord[]> {
    const rows = this.getDb()
      .prepare('SELECT * FROM sync_runs WHERE org_id = ? ORDER BY started_at DESC LIMIT ?')
      .all(orgId, limit) as Array<Record<string, unknown>>;
    return rows.map(mapSyncRunRow);
  }

  async appendAuditEvent(event: AuditEventRecord): Promise<void> {
    this.getDb()
      .prepare(
        'INSERT INTO audit_events (event_id, org_id, user_id, event_type, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(event.eventId, event.orgId, event.userId ?? null, event.eventType, event.detailJson, event.createdAt);
  }

  async listAuditEvents(orgId: string, limit: number): Promise<AuditEventRecord[]> {
    const rows = this.getDb()
      .prepare('SELECT * FROM audit_events WHERE org_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(orgId, limit) as Array<Record<string, unknown>>;
    return rows.map(mapAuditEventRow);
  }

  async purgeOldAuditEvents(cutoffIso: string): Promise<number> {
    const res = this.getDb().prepare('DELETE FROM audit_events WHERE created_at < ?').run(cutoffIso);
    return Number(res.changes);
  }

  protected purgeExtraOrgTables(_db: DatabaseSync, _orgId: string): void {}

  async purgeOrgData(orgId: string): Promise<void> {
    const db = this.getDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      this.purgeExtraOrgTables(db, orgId);
      db.prepare('DELETE FROM sync_runs WHERE org_id = ?').run(orgId);
      db.prepare('DELETE FROM org_members WHERE org_id = ?').run(orgId);
      db.prepare('DELETE FROM org_credentials WHERE org_id = ?').run(orgId);
      db.prepare('DELETE FROM audit_events WHERE org_id = ?').run(orgId);
      db.prepare('DELETE FROM orgs WHERE org_id = ?').run(orgId);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback errors so original failure surfaces
      }
      throw err;
    }
  }
}
