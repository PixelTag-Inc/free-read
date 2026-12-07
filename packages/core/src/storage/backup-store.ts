export interface BackupGenerationMeta {
  orgId: string;
  generationId: number;
  key: string;
  sizeBytes: number;
  uploadedAt?: string;
}

export interface SnapshotBackupStore {
  uploadGeneration(orgId: string, generationId: number, localSqlitePath: string): Promise<void>;
  downloadGeneration(orgId: string, generationId: number, destSqlitePath: string): Promise<void>;
  listGenerations(orgId: string): Promise<BackupGenerationMeta[]>;
  pruneGenerations(orgId: string, keepLatestCount: number): Promise<void>;
  purgeOrg(orgId: string): Promise<void>;
}
