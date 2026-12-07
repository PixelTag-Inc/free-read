import type { DatabaseSync } from 'node:sqlite';
import { FreeReadError, type FieldSchema, type ObjectSchema, type OrgSchema } from './types.ts';

export interface UserFlagsRow {
  user_id: string;
  is_active: number;
  user_type: string;
  view_all_data: number;
  modify_all_data: number;
  time_zone_sid_key: string;
  username: string;
  profile_name: string;
}

export interface ObjPermRow {
  can_read: number;
  view_all_records: number;
  modify_all_records: number;
  view_all_fields: number;
}

export interface SharingMetaRow {
  sobject: string;
  internal_sharing_model: string;
  share_table: string | null;
  parent_id_col: string | null;
  access_level_col: string | null;
  grant_access_using_hierarchies: number;
  master_parent_1_obj: string | null;
  master_parent_1_fk: string | null;
  master_parent_2_obj: string | null;
  master_parent_2_fk: string | null;
  blocked_reason: string | null;
}

export interface AuthSession {
  user: UserFlagsRow;
  objPerms: Map<string, ObjPermRow>;
  fieldPerms: Set<string>;
  sharingMeta: Map<string, SharingMetaRow>;
}

export function loadAuthSession(db: DatabaseSync, userId: string): AuthSession {
  const user = db
    .prepare(
      'SELECT user_id, is_active, user_type, view_all_data, modify_all_data, time_zone_sid_key, username, profile_name FROM _fr_user_flags WHERE user_id = ?',
    )
    .get(userId) as unknown as UserFlagsRow | undefined;

  if (!user) {
    throw new FreeReadError('USER_INACTIVE_OR_UNSUPPORTED', `User '${userId}' was not found in snapshot.`, {
      offending: userId,
    });
  }
  if (user.is_active !== 1) {
    throw new FreeReadError('USER_INACTIVE_OR_UNSUPPORTED', `User '${userId}' is inactive in Salesforce.`, {
      offending: userId,
    });
  }
  if (user.user_type !== 'Standard') {
    throw new FreeReadError(
      'USER_INACTIVE_OR_UNSUPPORTED',
      `User '${userId}' has UserType='${user.user_type}'; only Standard Salesforce users are supported in V1.`,
      { offending: userId },
    );
  }

  const objPerms = new Map<string, ObjPermRow>();
  const opRows = db
    .prepare(
      'SELECT sobject, can_read, view_all_records, modify_all_records, view_all_fields FROM _fr_user_object_perms WHERE user_id = ?',
    )
    .all(userId) as unknown as Array<ObjPermRow & { sobject: string }>;
  for (const r of opRows) {
    objPerms.set(r.sobject, r);
  }

  const fieldPerms = new Set<string>();
  const fpRows = db
    .prepare('SELECT sobject, field_name FROM _fr_user_field_perms WHERE user_id = ? AND can_read = 1')
    .all(userId) as unknown as Array<{ sobject: string; field_name: string }>;
  for (const r of fpRows) {
    fieldPerms.add(`${r.sobject}.${r.field_name}`);
  }

  const sharingMeta = new Map<string, SharingMetaRow>();
  const smRows = db.prepare('SELECT * FROM _fr_object_sharing_meta').all() as unknown as SharingMetaRow[];
  for (const r of smRows) {
    sharingMeta.set(r.sobject, r);
  }

  return { user, objPerms, fieldPerms, sharingMeta };
}

export function hasObjectReadPermission(auth: AuthSession, sobjectName: string): boolean {
  if (auth.user.view_all_data === 1) return true;
  const perm = auth.objPerms.get(sobjectName);
  return Boolean(perm && perm.can_read === 1);
}

export function assertObjectReadable(
  schema: OrgSchema,
  auth: AuthSession,
  sobjectName: string,
): ObjectSchema {
  const foundKey = Object.keys(schema.objects).find((k) => k.toLowerCase() === sobjectName.toLowerCase());
  if (!foundKey) {
    throw new FreeReadError('OBJECT_NOT_SYNCED', `Object '${sobjectName}' is not synced in this snapshot.`, {
      offending: sobjectName,
    });
  }
  const obj = schema.objects[foundKey];
  const meta = auth.sharingMeta.get(obj.name);
  if (meta?.blocked_reason) {
    throw new FreeReadError('OBJECT_BLOCKED_RESTRICTION_RULE', meta.blocked_reason, {
      offending: obj.name,
      hint: 'Deactivate the RestrictionRule in Salesforce or remove this object from the query.',
    });
  }
  if (!hasObjectReadPermission(auth, obj.name)) {
    throw new FreeReadError(
      'ACCESS_DENIED_CRUD_FLS',
      `User lacks Read permission on object '${obj.name}'.`,
      { offending: obj.name },
    );
  }
  return obj;
}

export function hasFieldReadPermission(
  auth: AuthSession,
  sobjectName: string,
  fld: FieldSchema,
): boolean {
  if (fld.denylisted) return false;
  if (auth.user.view_all_data === 1) return true;
  const objPerm = auth.objPerms.get(sobjectName);
  if (objPerm?.view_all_fields === 1) return true;
  if (!fld.permissionable) return true;
  return auth.fieldPerms.has(`${sobjectName}.${fld.name}`);
}
