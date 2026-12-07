export type OrgStatus = 'claimed' | 'active' | 'cold_evicted' | 'suspended';
export type SyncSchedule = 'daily' | '6h' | '12h';
export type SyncMode = 'full' | 'incremental';

export interface OrgSyncConfig {
  objectAllowlist: string[];
  fieldDenylist: Record<string, string[]>;
  customObjectHierarchyOverrides: Record<string, boolean>;
}

export interface OrgRecord {
  orgId: string;
  orgName: string;
  instanceUrl: string;
  isSandbox: boolean;
  status: OrgStatus;
  shardId?: string | null;
  activeGeneration: number;
  lastSyncedAt?: string | null;
  lastQueriedAt?: string | null;
  syncSchedule: SyncSchedule;
  syncHourUtc: number;
  syncMode: SyncMode;
  syncConfig: OrgSyncConfig;
  createdAt: string;
}

export interface OrgCredentialRecord {
  orgId: string;
  authMode: 'packaged_oauth' | 'byo_client_credentials' | 'sf_cli' | 'local_oauth_pkce';
  encryptedSecretBlob: string;
  keyVersion: number;
  preflightStatus: 'pending' | 'passed' | 'failed';
  preflightCheckedAt?: string | null;
}

export interface OrgMemberRecord {
  orgId: string;
  userId: string;
  username: string;
  email?: string | null;
  role: 'admin' | 'member';
  createdAt: string;
}

export interface SyncRunRecord {
  runId: string;
  orgId: string;
  generationId: number;
  mode: SyncMode;
  status: 'running' | 'succeeded' | 'failed';
  startedAt: string;
  finishedAt?: string | null;
  rowCount: number;
  dbSizeBytes: number;
  schemaDiffJson?: string | null;
  warningsJson?: string | null;
  errorJson?: string | null;
}

export interface AuditEventRecord {
  eventId: string;
  orgId: string;
  userId?: string | null;
  eventType: string;
  detailJson: string;
  createdAt: string;
}

export interface CoreStore {
  init(): Promise<void>;
  close(): Promise<void>;

  upsertOrg(org: OrgRecord): Promise<void>;
  getOrg(orgId: string): Promise<OrgRecord | null>;
  listOrgs(): Promise<OrgRecord[]>;
  listOrgsForShard(shardId: string): Promise<OrgRecord[]>;
  updateOrgGeneration(orgId: string, generationId: number, lastSyncedAt: string): Promise<void>;
  updateOrgLastQueried(orgId: string, lastQueriedAt: string): Promise<void>;
  updateOrgStatusAndShard(orgId: string, status: OrgStatus, shardId: string | null): Promise<void>;

  upsertOrgCredentials(creds: OrgCredentialRecord): Promise<void>;
  getOrgCredentials(orgId: string): Promise<OrgCredentialRecord | null>;

  upsertOrgMember(member: OrgMemberRecord): Promise<void>;
  getOrgMember(orgId: string, userId: string): Promise<OrgMemberRecord | null>;
  listOrgMembers(orgId: string): Promise<OrgMemberRecord[]>;
  listOrgsForUser(userId: string): Promise<Array<{ org: OrgRecord; role: 'admin' | 'member' }>>;

  recordSyncRun(run: SyncRunRecord): Promise<void>;
  listSyncRuns(orgId: string, limit: number): Promise<SyncRunRecord[]>;

  appendAuditEvent(event: AuditEventRecord): Promise<void>;
  listAuditEvents(orgId: string, limit: number): Promise<AuditEventRecord[]>;
  purgeOldAuditEvents(cutoffIso: string): Promise<number>;

  purgeOrgData(orgId: string): Promise<void>;
}
