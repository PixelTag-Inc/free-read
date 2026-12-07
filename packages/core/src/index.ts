// Auth / JWT helpers
export {
  signJwtAccessToken,
  verifyJwtAccessToken,
  signPaginationCursor,
  verifyPaginationCursor,
  signSessionCookie,
  verifySessionCookie,
  type AccessTokenClaims,
  type PaginationCursorPayload,
  type SessionCookiePayload,
} from './auth/jwt.ts';

// Control plane core store
export {
  type OrgStatus,
  type SyncSchedule,
  type SyncMode,
  type OrgSyncConfig,
  type OrgRecord,
  type OrgCredentialRecord,
  type OrgMemberRecord,
  type SyncRunRecord,
  type AuditEventRecord,
  type CoreStore,
} from './control-plane/core-store.ts';
export {
  mapOrgRow,
  mapCredRow,
  mapMemberRow,
  mapSyncRunRow,
  mapAuditEventRow,
} from './control-plane/core-mappers.ts';
export {
  SqliteCoreStore,
  type SqliteCoreStoreOptions,
} from './control-plane/sqlite-core-store.ts';

// Entitlement gate seam
export {
  NoopQueryGate,
  NoopBillingGate,
  type QueryEntitlementGate,
  type BillingAndLicenseGate,
} from './entitlement/gate.ts';

// Query & Auth Engine
export {
  FreeReadError,
  type ErrorCode,
  type FreeReadErrorOptions,
  type FieldDataType,
  type PicklistValueSchema,
  type FieldSchema,
  type ChildRelationshipSchema,
  type InternalSharingModel,
  type ObjectSchema,
  type FiscalSettings,
  type OrgSchema,
  type QueryContext,
  type QueryPaginationOptions,
  type CompiledQuery,
  type QueryResult,
  type SharingPredicateContext,
  type SharingPolicyProvider,
  type AuthBuildResult,
  type AuthTableBuilderFn,
} from './query/types.ts';
export {
  loadAuthSession,
  hasObjectReadPermission,
  assertObjectReadable,
  hasFieldReadPermission,
  type UserFlagsRow,
  type ObjPermRow,
  type SharingMetaRow,
  type AuthSession,
} from './query/auth-session.ts';
export {
  createAuthTablesSchema,
  buildPersonalAuthorizationTables,
} from './query/personal-auth-builder.ts';
export {
  describeCatalog,
  describeObject,
  isFieldAutoIndexed,
  type DescribeCatalogResult,
  type DescribeObjectResult,
} from './query/describe-engine.ts';
export {
  parseFormula,
  classifyFormulaField,
  compileFormulaFieldToSql,
  type FormulaNode,
  type FormulaCompileContext,
} from './query/formula-compiler.ts';
export { registerFormulaUdfs } from './query/udfs.ts';
export {
  compileAndExecuteSoql,
  personalSharingPolicy,
} from './query/soql-compiler.ts';

// Worker Runtime & Storage
export {
  SqliteQueryPool,
  type QueryPoolOptions,
  type PooledResponse,
} from './runtime/query-pool.ts';
export {
  GenerationManager,
  type ActiveGeneration,
} from './storage/generation-manager.ts';
export {
  type BackupGenerationMeta,
  type SnapshotBackupStore,
} from './storage/backup-store.ts';
export { NoopLocalBackupStore } from './storage/noop-backup-store.ts';

// Security
export { AuditLogger, type QueryAuditLogEntry } from './security/audit-logger.ts';
export { EnvelopeCrypto } from './security/envelope-crypto.ts';
export { MetricsRegistry } from './security/metrics.ts';
export { SlidingWindowRateLimiter, type RateLimitResult } from './security/rate-limiter.ts';
export { redactSoqlLiterals, type RedactedSoql } from './security/soql-redactor.ts';
export { validateOutboundHttpsUrl, type SsrfLookupFn } from './security/ssrf.ts';

// Sync Pipeline
export {
  diffOrgSchemas,
  type SourceConfig,
  type PreflightCheckItem,
  type PreflightResult,
  type TableSyncSpec,
  type RecordBatch,
  type SchemaDiff,
  type SnapshotSource,
} from './sync/snapshot-source.ts';
export { parseCsvRecords, coerceCsvValue, parseCsvRows } from './sync/csv-stream.ts';
export { buildAutoIndexes } from './sync/auto-indexer.ts';
export { StagingBuilderSession, type StagingFinalizeResult } from './sync/staging-builder.ts';
export { SyncCoordinator, type SyncRunSummary, type SyncCoordinatorOptions } from './sync/coordinator.ts';
export {
  BaseSalesforceSnapshotSource,
  SFDC_API_VERSION,
  PERIOD_TABLE_SPEC,
  normalizeSharingModel,
  normalizeFieldType,
  coerceRestRecord,
  type SfSobjectEntry,
  type SfDescribeResponse,
} from './sync/sfdc-base-source.ts';
export { SalesforcePersonalSnapshotSource } from './sync/sfdc-personal-source.ts';

// MCP & Core Hono Server
export {
  FreeReadToolService,
  type DescribeParams,
  type QueryParams,
  type QueryToolOutput,
} from './mcp/tools.ts';
export {
  createFreeReadMcpServer,
  buildMcpHttpHandler,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  type McpCallerContext,
  type McpHttpHandlerOptions,
} from './mcp/handler.ts';
export {
  handleRestDescribe,
  handleRestQuery,
  getClientIp,
  type RestAuthenticateFn,
  type RestHandlerOptions,
} from './mcp/rest-v1.ts';
export {
  createCoreApp,
  type CoreMcpAuthenticateFn,
  type CreateCoreAppOptions,
} from './server.ts';
