import type { DatabaseSync } from 'node:sqlite';
import { isFieldAutoIndexed } from '../query/describe-engine.ts';
import type { OrgSchema } from '../query/types.ts';

/**
 * Generates metadata-driven indexes from OrgSchema at snapshot build time (FR-010).
 */
export function buildAutoIndexes(db: DatabaseSync, schema: OrgSchema): void {
  const statements: string[] = [];

  for (const obj of Object.values(schema.objects)) {
    const safeObj = obj.name.replace(/[^A-Za-z0-9_]/g, '_');

    for (const fld of Object.values(obj.fields)) {
      if (fld.name === 'Id') continue; // Id is already PRIMARY KEY
      if (!isFieldAutoIndexed(fld)) continue;
      const safeFld = fld.name.replace(/[^A-Za-z0-9_]/g, '_');
      const collate =
        (fld.name === 'Name' || fld.name === 'Email') && !fld.caseSensitive
          ? ' COLLATE NOCASE'
          : '';
      statements.push(
        `CREATE INDEX IF NOT EXISTS "idx_${safeObj}_${safeFld}" ON "${obj.name}" ("${fld.name}"${collate});`,
      );
    }

    // Covering composite indexes on *Share tables
    if (obj.shareTable && obj.parentIdCol && obj.accessLevelCol) {
      const safeShare = obj.shareTable.replace(/[^A-Za-z0-9_]/g, '_');
      statements.push(
        `CREATE INDEX IF NOT EXISTS "idx_${safeShare}_parent_ug" ON "${obj.shareTable}" ("${obj.parentIdCol}", "UserOrGroupId", "${obj.accessLevelCol}");`,
      );
      statements.push(
        `CREATE INDEX IF NOT EXISTS "idx_${safeShare}_ug_parent" ON "${obj.shareTable}" ("UserOrGroupId", "${obj.parentIdCol}");`,
      );
    }
  }

  // System index helpers for Period & PermissionSet lookups
  statements.push(`CREATE INDEX IF NOT EXISTS "idx_Period_type_dates" ON "Period" ("Type", "StartDate", "EndDate");`);

  if (statements.length > 0) {
    db.exec(statements.join('\n'));
  }
}
