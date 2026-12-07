import type { ObjectSchema, OrgSchema } from '../query/types.ts';
import {
  BaseSalesforceSnapshotSource,
  PERIOD_TABLE_SPEC,
  SFDC_API_VERSION,
  type SfDescribeResponse,
} from './sfdc-base-source.ts';
import type {
  PreflightCheckItem,
  PreflightResult,
  SourceConfig,
  TableSyncSpec,
} from './snapshot-source.ts';

export class SalesforcePersonalSnapshotSource extends BaseSalesforceSnapshotSource {
  readonly capabilities = {
    supportsIncremental: true,
    supportsRowLevelSharing: false,
    supportsFormulas: true,
    supportsSoql: true,
  };

  async preflight(config: SourceConfig): Promise<PreflightResult> {
    const checks: PreflightCheckItem[] = [];
    const missingPermissions: string[] = [];
    const limits = await this.checkBulkLimits(config, checks, missingPermissions);

    try {
      let userRow: Record<string, unknown> | undefined;
      if (config.ownerUserId) {
        const safeId = config.ownerUserId.replace(/[^A-Za-z0-9]/g, '');
        const rows = await this.queryRestAll(
          config,
          `SELECT Id, Username, IsActive, UserType, TimeZoneSidKey FROM User WHERE Id = '${safeId}' LIMIT 1`,
        );
        userRow = rows[0];
      } else {
        const ui = await this.sfJson<{ user_id?: string; preferred_username?: string }>(
          config,
          '/services/oauth2/userinfo',
        );
        if (ui.user_id) {
          userRow = { Id: ui.user_id, Username: ui.preferred_username ?? '', IsActive: true, UserType: 'Standard' };
        }
      }
      const isActive = userRow?.IsActive === undefined ? true : Boolean(userRow.IsActive);
      const userType = String(userRow?.UserType ?? 'Standard');
      const ok = Boolean(userRow) && isActive && userType === 'Standard';
      checks.push({
        name: 'Personal User Identity',
        ok,
        detail: ok
          ? `Verified active Standard user (${String(userRow?.Username ?? userRow?.Id)})`
          : 'User must be an active Standard Salesforce user',
      });
      if (!ok) missingPermissions.push('Active Standard User');
    } catch (err) {
      checks.push({
        name: 'Personal User Identity',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
      missingPermissions.push('API Enabled');
    }

    return {
      ok: missingPermissions.length === 0 && checks.every((c) => c.ok),
      checks,
      missingPermissions,
      permissionSetXml: '',
      limits,
    };
  }

  async discoverSchema(config: SourceConfig): Promise<OrgSchema> {
    const sobjects = await this.fetchSobjectsList(config);
    const sobjectSet = new Set(
      sobjects.filter((s) => s.queryable !== false).map((s) => s.name),
    );
    const keyPrefixMap: Record<string, string> = {};
    for (const s of sobjects) {
      if (s.keyPrefix) keyPrefixMap[s.keyPrefix] = s.name;
    }

    let orgRow: Record<string, unknown> = {};
    try {
      const orgRows = await this.queryRestAll(
        config,
        'SELECT Id, Name, TimeZoneSidKey, FiscalYearStartMonth, UsesStartDateAsFiscalYearName, IsSandbox FROM Organization LIMIT 1',
      );
      orgRow = orgRows[0] ?? {};
    } catch {
      // Personal users without View Setup may not read Organization; fall back to metadata/defaults
    }

    const toDescribe = new Set<string>(['User', ...config.objectAllowlist]);
    const describedRaw = new Map<string, SfDescribeResponse>();
    for (const objName of toDescribe) {
      if (describedRaw.has(objName) || !sobjectSet.has(objName)) continue;
      const desc = await this.sfJson<SfDescribeResponse>(
        config,
        `/services/data/${SFDC_API_VERSION}/sobjects/${encodeURIComponent(objName)}/describe/`,
      );
      describedRaw.set(objName, desc);
    }

    const objects: Record<string, ObjectSchema> = {};
    for (const [objName, desc] of describedRaw.entries()) {
      const { fields, childRelationships } = this.buildObjectFieldsAndChildren(
        objName,
        desc,
        config.fieldDenylist,
      );
      objects[objName] = {
        name: objName,
        label: desc.label,
        keyPrefix: desc.keyPrefix ?? '',
        custom: Boolean(desc.custom),
        internalSharingModel: 'Read',
        grantAccessUsingHierarchies: true,
        fields,
        childRelationships,
      };
    }

    return {
      orgId: String(orgRow.Id ?? config.orgId),
      orgName: String(orgRow.Name ?? config.orgId),
      orgDefaultTimeZone: String(orgRow.TimeZoneSidKey ?? config.ownerUserMeta?.timeZoneSidKey ?? 'UTC'),
      fiscal: {
        fiscalYearStartMonth: Number(orgRow.FiscalYearStartMonth ?? 1),
        usesStartDateAsFiscalYearName: Boolean(orgRow.UsesStartDateAsFiscalYearName ?? false),
        hasCustomFiscalYear: false,
      },
      objects,
      keyPrefixMap,
      activeRestrictionRuleObjects: [],
      hasActiveEtm: false,
      snapshotScope: 'personal',
      ownerUserId: config.ownerUserId,
      ownerUserMeta: config.ownerUserMeta,
    };
  }

  buildTableSpecs(schema: OrgSchema): TableSyncSpec[] {
    const specs: TableSyncSpec[] = [{ ...PERIOD_TABLE_SPEC, optional: true }];
    for (const obj of Object.values(schema.objects)) {
      specs.push(this.buildBusinessTableSpec(obj, schema));
    }
    return specs;
  }
}
