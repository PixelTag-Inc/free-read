import type { FieldSchema, OrgSchema } from '../query/types.ts';

export interface SourceConfig {
  orgId: string;
  instanceUrl: string;
  accessToken: string;
  objectAllowlist: string[];
  fieldDenylist?: Record<string, string[]>;
  customObjectHierarchyOverrides?: Record<string, boolean>;
  syncScope?: 'full_org' | 'personal';
  ownerUserId?: string;
  ownerUserMeta?: {
    username: string;
    timeZoneSidKey: string;
    profileName: string;
  };
}

export interface PreflightCheckItem {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PreflightResult {
  ok: boolean;
  checks: PreflightCheckItem[];
  missingPermissions: string[];
  permissionSetXml: string;
  limits?: {
    dailyBulkV2QueryJobsRemaining?: number;
    dailyBulkV2QueryJobsMax?: number;
    dailyBulkV2StorageMbRemaining?: number;
  };
}

export interface TableSyncSpec {
  tableName: string;
  kind: 'business' | 'user' | 'share' | 'system';
  columns: string[];
  fieldTypes: Record<string, string>;
  /** Omitted formula columns (recalculated at query time) */
  omittedFormulas?: string[];
  /** Custom REST/SOQL override if needed */
  soqlOverride?: string;
  /** Optional table (e.g. Period in personal sync) that yields empty rows if inaccessible */
  optional?: boolean;
}

export interface RecordBatch {
  rows: Array<Record<string, unknown>>;
  deletedIds?: string[];
}

export interface SchemaDiff {
  addedObjects: string[];
  removedObjects: string[];
  changedObjects: string[];
}

export interface SnapshotSource {
  readonly capabilities: {
    supportsIncremental: boolean;
    supportsRowLevelSharing: boolean;
    supportsFormulas: boolean;
    supportsSoql: boolean;
  };
  preflight(config: SourceConfig): Promise<PreflightResult>;
  discoverSchema(config: SourceConfig): Promise<OrgSchema>;
  buildTableSpecs(schema: OrgSchema): TableSyncSpec[];
  streamTable(
    config: SourceConfig,
    table: TableSyncSpec,
    mode: { kind: 'full' } | { kind: 'incremental'; sinceWatermark: string },
  ): AsyncIterable<RecordBatch>;
}

export function diffOrgSchemas(prev: OrgSchema | null, next: OrgSchema): SchemaDiff {
  if (!prev) {
    return {
      addedObjects: Object.keys(next.objects),
      removedObjects: [],
      changedObjects: [],
    };
  }
  const prevNames = new Set(Object.keys(prev.objects));
  const nextNames = new Set(Object.keys(next.objects));
  const addedObjects = [...nextNames].filter((n) => !prevNames.has(n));
  const removedObjects = [...prevNames].filter((n) => !nextNames.has(n));
  const changedObjects: string[] = [];

  for (const name of nextNames) {
    if (!prevNames.has(name)) continue;
    const pObj = prev.objects[name];
    const nObj = next.objects[name];
    if (fieldsChanged(pObj.fields, nObj.fields) || pObj.internalSharingModel !== nObj.internalSharingModel) {
      changedObjects.push(name);
    }
  }
  return { addedObjects, removedObjects, changedObjects };
}

function fieldsChanged(a: Record<string, FieldSchema>, b: Record<string, FieldSchema>): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return true;
  for (let i = 0; i < aKeys.length; i++) {
    if (aKeys[i] !== bKeys[i]) return true;
    const fa = a[aKeys[i]];
    const fb = b[bKeys[i]];
    if (
      fa.type !== fb.type ||
      Boolean(fa.calculated) !== Boolean(fb.calculated) ||
      Boolean(fa.caseSensitive) !== Boolean(fb.caseSensitive) ||
      Boolean(fa.denylisted) !== Boolean(fb.denylisted)
    ) {
      return true;
    }
  }
  return false;
}
