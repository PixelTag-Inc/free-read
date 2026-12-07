import type {
  AuditEventRecord,
  OrgCredentialRecord,
  OrgMemberRecord,
  OrgRecord,
  OrgStatus,
  OrgSyncConfig,
  SyncMode,
  SyncRunRecord,
  SyncSchedule,
} from './core-store.ts';

export function mapOrgRow(r: Record<string, unknown>): OrgRecord {
  return {
    orgId: String(r.org_id),
    orgName: String(r.org_name),
    instanceUrl: String(r.instance_url),
    isSandbox: Boolean(r.is_sandbox === 1 || r.is_sandbox === true),
    status: String(r.status) as OrgStatus,
    shardId: r.shard_id ? String(r.shard_id) : null,
    activeGeneration: Number(r.active_generation ?? 0),
    lastSyncedAt: r.last_synced_at ? String(r.last_synced_at) : null,
    lastQueriedAt: r.last_queried_at ? String(r.last_queried_at) : null,
    syncSchedule: String(r.sync_schedule) as SyncSchedule,
    syncHourUtc: Number(r.sync_hour_utc ?? 4),
    syncMode: String(r.sync_mode) as SyncMode,
    syncConfig: JSON.parse(String(r.sync_config_json)) as OrgSyncConfig,
    createdAt: String(r.created_at),
  };
}

export function mapCredRow(r: Record<string, unknown>): OrgCredentialRecord {
  return {
    orgId: String(r.org_id),
    authMode: String(r.auth_mode) as OrgCredentialRecord['authMode'],
    encryptedSecretBlob: String(r.encrypted_secret_blob),
    keyVersion: Number(r.key_version),
    preflightStatus: String(r.preflight_status) as OrgCredentialRecord['preflightStatus'],
    preflightCheckedAt: r.preflight_checked_at ? String(r.preflight_checked_at) : null,
  };
}

export function mapMemberRow(r: Record<string, unknown>): OrgMemberRecord {
  return {
    orgId: String(r.org_id),
    userId: String(r.user_id),
    username: String(r.username),
    email: r.email ? String(r.email) : null,
    role: String(r.role) as OrgMemberRecord['role'],
    createdAt: String(r.created_at),
  };
}

export function mapSyncRunRow(r: Record<string, unknown>): SyncRunRecord {
  return {
    runId: String(r.run_id),
    orgId: String(r.org_id),
    generationId: Number(r.generation_id),
    mode: String(r.mode) as SyncMode,
    status: String(r.status) as SyncRunRecord['status'],
    startedAt: String(r.started_at),
    finishedAt: r.finished_at ? String(r.finished_at) : null,
    rowCount: Number(r.row_count ?? 0),
    dbSizeBytes: Number(r.db_size_bytes ?? 0),
    schemaDiffJson: r.schema_diff_json ? String(r.schema_diff_json) : null,
    warningsJson: r.warnings_json ? String(r.warnings_json) : null,
    errorJson: r.error_json ? String(r.error_json) : null,
  };
}

export function mapAuditEventRow(r: Record<string, unknown>): AuditEventRecord {
  return {
    eventId: String(r.event_id),
    orgId: String(r.org_id),
    userId: r.user_id ? String(r.user_id) : null,
    eventType: String(r.event_type),
    detailJson: String(r.detail_json),
    createdAt: String(r.created_at),
  };
}
