import type { BackupGenerationMeta, SnapshotBackupStore } from './backup-store.ts';

export class NoopLocalBackupStore implements SnapshotBackupStore {
  async uploadGeneration(_orgId: string, _generationId: number, _localSqlitePath: string): Promise<void> {}
  async downloadGeneration(_orgId: string, _generationId: number, _destSqlitePath: string): Promise<void> {
    throw new Error('NoopLocalBackupStore does not support remote download.');
  }
  async listGenerations(_orgId: string): Promise<BackupGenerationMeta[]> {
    return [];
  }
  async pruneGenerations(_orgId: string, _keepLatestCount: number): Promise<void> {}
  async purgeOrg(_orgId: string): Promise<void> {}
}
