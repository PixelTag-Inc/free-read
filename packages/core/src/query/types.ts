import type { DatabaseSync } from 'node:sqlite';
import type { AuthSession } from './auth-session.ts';

export type ErrorCode =
  | 'SOQL_SYNTAX_ERROR'
  | 'UNSUPPORTED_SOQL_FEATURE'
  | 'UNSUPPORTED_FORMULA_FIELD'
  | 'OBJECT_NOT_SYNCED'
  | 'OBJECT_BLOCKED_RESTRICTION_RULE'
  | 'ACCESS_DENIED_CRUD_FLS'
  | 'USER_INACTIVE_OR_UNSUPPORTED'
  | 'SNAPSHOT_ROTATED'
  | 'DAILY_QUOTA_EXCEEDED'
  | 'SUBSCRIPTION_REQUIRED'
  | 'RATE_LIMITED'
  | 'LICENSE_EXPIRED'
  | 'QUERY_TIMEOUT';

const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  SOQL_SYNTAX_ERROR: 400,
  UNSUPPORTED_SOQL_FEATURE: 400,
  UNSUPPORTED_FORMULA_FIELD: 400,
  OBJECT_NOT_SYNCED: 404,
  OBJECT_BLOCKED_RESTRICTION_RULE: 403,
  ACCESS_DENIED_CRUD_FLS: 403,
  USER_INACTIVE_OR_UNSUPPORTED: 403,
  SNAPSHOT_ROTATED: 409,
  DAILY_QUOTA_EXCEEDED: 429,
  SUBSCRIPTION_REQUIRED: 402,
  RATE_LIMITED: 429,
  LICENSE_EXPIRED: 402,
  QUERY_TIMEOUT: 504,
};

export interface FreeReadErrorOptions {
  offending?: string;
  hint?: string;
  httpStatus?: number;
  retryAfterSeconds?: number;
  resetsAt?: string;
  upgradeUrl?: string;
}

export class FreeReadError extends Error {
  readonly code: ErrorCode;
  readonly offending?: string;
  readonly hint?: string;
  readonly httpStatus: number;
  readonly retryAfterSeconds?: number;
  readonly resetsAt?: string;
  readonly upgradeUrl?: string;

  constructor(code: ErrorCode, message: string, options?: FreeReadErrorOptions) {
    super(message);
    this.name = 'FreeReadError';
    this.code = code;
    this.offending = options?.offending;
    this.hint = options?.hint;
    this.httpStatus = options?.httpStatus ?? ERROR_HTTP_STATUS[code];
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.resetsAt = options?.resetsAt;
    this.upgradeUrl = options?.upgradeUrl;
  }

  toJSONPayload(): Record<string, unknown> {
    const out: Record<string, unknown> = {
      code: this.code,
      message: this.message,
    };
    if (this.offending !== undefined) out.offending = this.offending;
    if (this.hint !== undefined) out.hint = this.hint;
    if (this.retryAfterSeconds !== undefined) out.retryAfterSeconds = this.retryAfterSeconds;
    if (this.resetsAt !== undefined) out.resetsAt = this.resetsAt;
    if (this.upgradeUrl !== undefined) out.upgradeUrl = this.upgradeUrl;
    return out;
  }
}

export type FieldDataType =
  | 'id'
  | 'string'
  | 'textarea'
  | 'email'
  | 'phone'
  | 'url'
  | 'picklist'
  | 'multipicklist'
  | 'boolean'
  | 'int'
  | 'double'
  | 'currency'
  | 'percent'
  | 'date'
  | 'datetime'
  | 'reference';

export interface PicklistValueSchema {
  value: string;
  label: string;
  active: boolean;
}

export interface FieldSchema {
  name: string;
  type: FieldDataType;
  label?: string;
  permissionable: boolean;
  caseSensitive?: boolean;
  nillable?: boolean;
  filterable?: boolean;
  externalId?: boolean;
  unique?: boolean;
  idLookup?: boolean;
  /** Parent relationship token for reference fields (e.g., "Account", "Owner", "Project__r"). */
  relationshipName?: string;
  /** Target sObject names (1 for standard lookup/M-D, >1 for polymorphic). */
  referenceTo?: string[];
  polymorphicForeignKey?: boolean;
  /** 0 = primary Master-Detail, 1 = secondary Master-Detail, null/undefined = lookup. */
  relationshipOrder?: number | null;
  /** Formula definition */
  calculated?: boolean;
  calculatedFormula?: string | null;
  formulaTreatNullNumberAsZero?: boolean;
  formulaReturnType?: FieldDataType;
  /** Admin PII field denylist */
  denylisted?: boolean;
  picklistValues?: PicklistValueSchema[];
}

export interface ChildRelationshipSchema {
  relationshipName: string;
  childSObject: string;
  field: string;
}

export type InternalSharingModel =
  | 'None'
  | 'Read'
  | 'Edit'
  | 'ControlledByParent'
  | 'ControlledByLeadOrContact'
  | 'ControlledByCampaign';

export interface ObjectSchema {
  name: string;
  label?: string;
  keyPrefix: string;
  custom?: boolean;
  internalSharingModel: InternalSharingModel;
  shareTable?: string;
  parentIdCol?: string;
  accessLevelCol?: string;
  /** Standard objects: always true. Custom objects: admin toggle defaulting false (fail-closed). */
  grantAccessUsingHierarchies: boolean;
  masterParents?: Array<{ sobject: string; fkField: string }>;
  fields: Record<string, FieldSchema>;
  childRelationships: Record<string, ChildRelationshipSchema>;
}

export interface FiscalSettings {
  fiscalYearStartMonth: number; // 1-12
  usesStartDateAsFiscalYearName: boolean;
  hasCustomFiscalYear: boolean;
}

export interface OrgSchema {
  orgId: string;
  orgName: string;
  orgDefaultTimeZone: string;
  fiscal: FiscalSettings;
  objects: Record<string, ObjectSchema>;
  keyPrefixMap: Record<string, string>;
  /** Active restriction rules detected via Tooling API */
  activeRestrictionRuleObjects: string[];
  /** Active ETM detected */
  hasActiveEtm?: boolean;
  /** 'full_org' (SaaS/Self-Host multi-user) or 'personal' (Local Edition single-user) */
  snapshotScope?: 'full_org' | 'personal';
  /** Single Salesforce UserId owning a personal snapshot */
  ownerUserId?: string;
  /** Fallback metadata for personal snapshot owner if User table row is minimal */
  ownerUserMeta?: {
    username: string;
    timeZoneSidKey: string;
    profileName: string;
  };
}

export interface QueryContext {
  userId: string;
  /** Optional deterministic clock override for repeatable tests. */
  now?: Date;
}

export interface QueryPaginationOptions {
  /** 0-based row offset applied within the SOQL result set. */
  offset?: number;
  /** Maximum rows to fetch in this slice (caller passes pageSize + 1 to detect hasMore). */
  limit?: number;
}

export interface CompiledQuery {
  sql: string;
  params: Record<string, string | number | null>;
  warnings: string[];
}

export interface QueryResult {
  totalSize: number;
  done: boolean;
  records: Array<Record<string, unknown>>;
  warnings: string[];
  compiledSql: string;
  params: Record<string, string | number | null>;
}

export interface SharingPredicateContext {
  schema: OrgSchema;
  auth: AuthSession;
  ensureUserIdParam: () => string;
  nextAlias: (prefix: string) => string;
}

export type SharingPolicyProvider = (
  ctx: SharingPredicateContext,
  sobjectName: string,
  alias: string,
) => string | null;

export interface AuthBuildResult {
  warnings: string[];
  principalCount: number;
}

export type AuthTableBuilderFn = (db: DatabaseSync, schema: OrgSchema) => AuthBuildResult;
