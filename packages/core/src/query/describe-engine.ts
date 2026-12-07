import type { DatabaseSync } from 'node:sqlite';
import {
  assertObjectReadable,
  hasFieldReadPermission,
  hasObjectReadPermission,
  loadAuthSession,
} from './auth-session.ts';
import { classifyFormulaField } from './formula-compiler.ts';
import type { FieldSchema, OrgSchema, PicklistValueSchema, QueryContext } from './types.ts';

export interface DescribeCatalogEntry {
  name: string;
  label: string;
  custom: boolean;
  sharingModel: string;
  blockedReason?: string;
  rowCount: number;
  snapshotSyncedAt: string | null;
}

export interface DescribeCatalogResult {
  objects: DescribeCatalogEntry[];
  snapshotSyncedAt: string | null;
  warnings: string[];
}

export interface DescribeFieldEntry {
  name: string;
  label: string;
  type: string;
  referenceTo?: string[];
  relationshipName?: string;
  polymorphicForeignKey?: boolean;
  calculated: boolean;
  formulaStatus: 'supported' | 'unsupported';
  unsupportedReason?: string;
  filterable: boolean;
  indexed: boolean;
  picklistValues?: PicklistValueSchema[];
}

export interface DescribeObjectResult {
  name: string;
  label: string;
  custom: boolean;
  sharingModel: string;
  blockedReason?: string;
  rowCount: number;
  snapshotSyncedAt: string | null;
  fields: DescribeFieldEntry[];
  childRelationships: Array<{ relationshipName: string; childSObject: string; field: string }>;
  warnings: string[];
}

const INDEXED_STANDARD_FIELDS = new Set([
  'Id',
  'Name',
  'CreatedDate',
  'LastModifiedDate',
  'SystemModstamp',
  'RecordTypeId',
  'Email',
]);

export function isFieldAutoIndexed(fld: FieldSchema): boolean {
  if (fld.calculated) return false;
  if (INDEXED_STANDARD_FIELDS.has(fld.name)) return true;
  if (fld.type === 'reference') return true;
  return Boolean(fld.externalId || fld.unique || fld.idLookup);
}

function readMetaValue(db: DatabaseSync, key: string): string | null {
  try {
    const row = db.prepare('SELECT value FROM _fr_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

function readRowCount(db: DatabaseSync, sobjectName: string): number {
  try {
    const cached = db
      .prepare('SELECT row_count FROM _fr_object_counts WHERE sobject = ?')
      .get(sobjectName) as { row_count: number } | undefined;
    if (cached !== undefined) return Number(cached.row_count);
  } catch {
    // Fallback when _fr_object_counts is absent
  }
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM "${sobjectName}"`).get() as { cnt: number };
  return Number(row.cnt);
}

export function describeCatalog(
  db: DatabaseSync,
  schema: OrgSchema,
  ctx: QueryContext,
): DescribeCatalogResult {
  const auth = loadAuthSession(db, ctx.userId);
  const snapshotSyncedAt = readMetaValue(db, 'snapshot_synced_at');
  const warnings: string[] = [];
  if (schema.hasActiveEtm) {
    warnings.push('Org uses Enterprise Territory Management; territory-only record grants fail closed in V1.');
  }

  const objects: DescribeCatalogEntry[] = [];
  for (const obj of Object.values(schema.objects)) {
    if (!hasObjectReadPermission(auth, obj.name)) continue;
    const meta = auth.sharingMeta.get(obj.name);
    objects.push({
      name: obj.name,
      label: obj.label ?? obj.name,
      custom: Boolean(obj.custom),
      sharingModel: obj.internalSharingModel,
      ...(meta?.blocked_reason ? { blockedReason: meta.blocked_reason } : {}),
      rowCount: readRowCount(db, obj.name),
      snapshotSyncedAt,
    });
  }

  return { objects, snapshotSyncedAt, warnings };
}

export function describeObject(
  db: DatabaseSync,
  schema: OrgSchema,
  objectName: string,
  ctx: QueryContext,
  options?: { includePicklistValues?: boolean },
): DescribeObjectResult {
  const auth = loadAuthSession(db, ctx.userId);
  const obj = assertObjectReadable(schema, auth, objectName);
  const snapshotSyncedAt = readMetaValue(db, 'snapshot_synced_at');
  const warnings: string[] = [];
  if (schema.hasActiveEtm) {
    warnings.push('Org uses Enterprise Territory Management; territory-only record grants fail closed in V1.');
  }

  const fields: DescribeFieldEntry[] = [];
  for (const fld of Object.values(obj.fields)) {
    if (fld.denylisted) continue;
    if (!hasFieldReadPermission(auth, obj.name, fld)) continue;

    const formulaClass = classifyFormulaField(obj, fld, schema);
    if (formulaClass.status === 'unsupported') {
      warnings.push(`Formula field '${obj.name}.${fld.name}' is unsupported in V1: ${formulaClass.reason}`);
    }

    const entry: DescribeFieldEntry = {
      name: fld.name,
      label: fld.label ?? fld.name,
      type: fld.type,
      ...(fld.referenceTo ? { referenceTo: fld.referenceTo } : {}),
      ...(fld.relationshipName ? { relationshipName: fld.relationshipName } : {}),
      ...(fld.polymorphicForeignKey ? { polymorphicForeignKey: true } : {}),
      calculated: Boolean(fld.calculated),
      formulaStatus: formulaClass.status,
      ...(formulaClass.reason ? { unsupportedReason: formulaClass.reason } : {}),
      filterable: fld.filterable !== false,
      indexed: isFieldAutoIndexed(fld),
    };
    if (options?.includePicklistValues && fld.picklistValues) {
      entry.picklistValues = fld.picklistValues;
    }
    fields.push(entry);
  }

  const childRelationships = Object.values(obj.childRelationships)
    .filter((cr) => {
      const childObj = schema.objects[cr.childSObject];
      if (!childObj) return false;
      const childMeta = auth.sharingMeta.get(childObj.name);
      if (childMeta?.blocked_reason) return false;
      return hasObjectReadPermission(auth, childObj.name);
    })
    .map((cr) => ({
      relationshipName: cr.relationshipName,
      childSObject: cr.childSObject,
      field: cr.field,
    }));

  return {
    name: obj.name,
    label: obj.label ?? obj.name,
    custom: Boolean(obj.custom),
    sharingModel: obj.internalSharingModel,
    rowCount: readRowCount(db, obj.name),
    snapshotSyncedAt,
    fields,
    childRelationships,
    warnings,
  };
}
