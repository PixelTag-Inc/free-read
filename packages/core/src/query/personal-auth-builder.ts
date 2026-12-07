import type { DatabaseSync } from 'node:sqlite';
import type { AuthBuildResult, OrgSchema } from './types.ts';

export function createAuthTablesSchema(db: DatabaseSync): void {
  db.exec(`
    DROP TABLE IF EXISTS _fr_effective_principals;
    DROP TABLE IF EXISTS _fr_user_flags;
    DROP TABLE IF EXISTS _fr_user_object_perms;
    DROP TABLE IF EXISTS _fr_user_field_perms;
    DROP TABLE IF EXISTS _fr_object_sharing_meta;

    CREATE TABLE _fr_effective_principals (
      user_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      via_hierarchy INTEGER NOT NULL,
      PRIMARY KEY (user_id, principal_id, via_hierarchy)
    ) WITHOUT ROWID;
    CREATE INDEX _fr_eff_prin_lookup ON _fr_effective_principals (user_id, via_hierarchy, principal_id);

    CREATE TABLE _fr_user_flags (
      user_id TEXT PRIMARY KEY,
      is_active INTEGER NOT NULL,
      user_type TEXT NOT NULL,
      view_all_data INTEGER NOT NULL,
      modify_all_data INTEGER NOT NULL,
      time_zone_sid_key TEXT NOT NULL,
      username TEXT NOT NULL,
      profile_name TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE _fr_user_object_perms (
      user_id TEXT NOT NULL,
      sobject TEXT NOT NULL,
      can_read INTEGER NOT NULL,
      view_all_records INTEGER NOT NULL,
      modify_all_records INTEGER NOT NULL,
      view_all_fields INTEGER NOT NULL,
      PRIMARY KEY (user_id, sobject)
    ) WITHOUT ROWID;

    CREATE TABLE _fr_user_field_perms (
      user_id TEXT NOT NULL,
      sobject TEXT NOT NULL,
      field_name TEXT NOT NULL,
      can_read INTEGER NOT NULL,
      PRIMARY KEY (user_id, sobject, field_name)
    ) WITHOUT ROWID;

    CREATE TABLE _fr_object_sharing_meta (
      sobject TEXT PRIMARY KEY,
      internal_sharing_model TEXT NOT NULL,
      share_table TEXT,
      parent_id_col TEXT,
      access_level_col TEXT,
      grant_access_using_hierarchies INTEGER NOT NULL,
      master_parent_1_obj TEXT,
      master_parent_1_fk TEXT,
      master_parent_2_obj TEXT,
      master_parent_2_fk TEXT,
      blocked_reason TEXT
    ) WITHOUT ROWID;
  `);
}

export function buildPersonalAuthorizationTables(db: DatabaseSync, schema: OrgSchema): AuthBuildResult {
  if (!schema.ownerUserId) {
    throw new Error('Personal snapshot requires ownerUserId in OrgSchema.');
  }
  const ownerId = schema.ownerUserId;

  createAuthTablesSchema(db);

  let userRow: { Username?: string; IsActive?: number; UserType?: string; TimeZoneSidKey?: string } | undefined;
  try {
    userRow = db
      .prepare('SELECT Username, IsActive, UserType, TimeZoneSidKey FROM "User" WHERE Id = ?')
      .get(ownerId) as unknown as typeof userRow;
  } catch {
    // Fallback to schema.ownerUserMeta if User table columns vary
  }

  const username = userRow?.Username ?? schema.ownerUserMeta?.username ?? ownerId;
  const isActive = userRow?.IsActive === undefined ? 1 : Number(userRow.IsActive) ? 1 : 0;
  const userType = userRow?.UserType ?? 'Standard';
  const tz = userRow?.TimeZoneSidKey ?? schema.ownerUserMeta?.timeZoneSidKey ?? schema.orgDefaultTimeZone;
  const profileName = schema.ownerUserMeta?.profileName ?? 'Standard User';

  db.exec('BEGIN');
  try {
    db.prepare(
      'INSERT INTO _fr_user_flags (user_id, is_active, user_type, view_all_data, modify_all_data, time_zone_sid_key, username, profile_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(ownerId, isActive, userType, 0, 0, tz, username, profileName);

    db.prepare(
      'INSERT INTO _fr_effective_principals (user_id, principal_id, via_hierarchy) VALUES (?, ?, ?)',
    ).run(ownerId, ownerId, 0);

    const insertObjPerm = db.prepare(
      'INSERT INTO _fr_user_object_perms (user_id, sobject, can_read, view_all_records, modify_all_records, view_all_fields) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertFieldPerm = db.prepare(
      'INSERT INTO _fr_user_field_perms (user_id, sobject, field_name, can_read) VALUES (?, ?, ?, ?)',
    );
    const insertShareMeta = db.prepare(`
      INSERT INTO _fr_object_sharing_meta (
        sobject, internal_sharing_model, share_table, parent_id_col, access_level_col,
        grant_access_using_hierarchies, master_parent_1_obj, master_parent_1_fk,
        master_parent_2_obj, master_parent_2_fk, blocked_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const obj of Object.values(schema.objects)) {
      insertObjPerm.run(ownerId, obj.name, 1, 1, 0, 0);
      insertShareMeta.run(obj.name, 'Read', null, null, null, 1, null, null, null, null, null);
      for (const fld of Object.values(obj.fields)) {
        if (fld.denylisted) continue;
        insertFieldPerm.run(ownerId, obj.name, fld.name, 1);
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { warnings: [], principalCount: 1 };
}
