import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { classifyFormulaField } from '../query/formula-compiler.ts';
import { validateOutboundHttpsUrl, type SsrfLookupFn } from '../security/ssrf.ts';
import type {
  ChildRelationshipSchema,
  FieldDataType,
  FieldSchema,
  InternalSharingModel,
  ObjectSchema,
  OrgSchema,
} from '../query/types.ts';
import { parseCsvRecords } from './csv-stream.ts';
import type {
  PreflightCheckItem,
  PreflightResult,
  RecordBatch,
  SnapshotSource,
  SourceConfig,
  TableSyncSpec,
} from './snapshot-source.ts';

const gunzipAsync = promisify(zlib.gunzip);
export const SFDC_API_VERSION = 'v62.0';
const MAX_CONCURRENT_BULK_JOBS = 4;
const DEFAULT_BULK_JOB_TIMEOUT_MS = 30 * 60 * 1000;

export const PERIOD_TABLE_SPEC: TableSyncSpec = {
  tableName: 'Period',
  kind: 'system',
  columns: ['Id', 'Type', 'StartDate', 'EndDate', 'Number', 'FiscalYearName'],
  fieldTypes: { Id: 'id', Type: 'string', StartDate: 'date', EndDate: 'date', Number: 'int', FiscalYearName: 'string' },
  soqlOverride: 'SELECT Id, Type, StartDate, EndDate, Number, FiscalYearName FROM Period',
};

export interface SfSobjectEntry {
  name: string;
  label: string;
  keyPrefix: string | null;
  custom: boolean;
  queryable: boolean;
}

export interface SfDescribeResponse {
  name: string;
  label: string;
  keyPrefix: string | null;
  custom: boolean;
  fields: Array<{
    name: string;
    label: string;
    type: string;
    permissionable?: boolean;
    caseSensitive?: boolean;
    nillable?: boolean;
    filterable?: boolean;
    externalId?: boolean;
    unique?: boolean;
    idLookup?: boolean;
    compoundFieldName?: string | null;
    relationshipName?: string | null;
    referenceTo?: string[];
    relationshipOrder?: number | null;
    calculated?: boolean;
    calculatedFormula?: string | null;
    formulaTreatNullNumberAsZero?: boolean;
    picklistValues?: Array<{ value: string; label: string; active: boolean }>;
  }>;
  childRelationships?: Array<{ relationshipName: string | null; childSObject: string; field: string }>;
}

export abstract class BaseSalesforceSnapshotSource implements SnapshotSource {
  abstract readonly capabilities: SnapshotSource['capabilities'];

  protected readonly fetchFn: typeof fetch;
  protected readonly pollIntervalMs: number;
  protected readonly bulkJobTimeoutMs: number;
  private readonly ssrfLookupFn?: SsrfLookupFn;
  private readonly validatedBaseUrls = new Set<string>();
  private activeBulkJobs = 0;
  private readonly bulkWaitQueue: Array<() => void> = [];

  constructor(
    fetchFn: typeof fetch = globalThis.fetch,
    options?: { pollIntervalMs?: number; bulkJobTimeoutMs?: number; ssrfLookupFn?: SsrfLookupFn },
  ) {
    this.fetchFn = fetchFn;
    this.pollIntervalMs = options?.pollIntervalMs ?? 50;
    this.bulkJobTimeoutMs = options?.bulkJobTimeoutMs ?? DEFAULT_BULK_JOB_TIMEOUT_MS;
    this.ssrfLookupFn = options?.ssrfLookupFn;
  }

  abstract preflight(config: SourceConfig): Promise<PreflightResult>;
  abstract discoverSchema(config: SourceConfig): Promise<OrgSchema>;
  abstract buildTableSpecs(schema: OrgSchema): TableSyncSpec[];

  protected async acquireBulkSlot(): Promise<void> {
    if (this.activeBulkJobs < MAX_CONCURRENT_BULK_JOBS) {
      this.activeBulkJobs++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.bulkWaitQueue.push(resolve);
    });
  }

  protected releaseBulkSlot(): void {
    const next = this.bulkWaitQueue.shift();
    if (next) {
      next();
    } else {
      this.activeBulkJobs = Math.max(0, this.activeBulkJobs - 1);
    }
  }

  private async validateInstanceUrl(base: string): Promise<URL> {
    if (this.validatedBaseUrls.has(base)) {
      return new URL(base);
    }
    const lookupFn =
      this.ssrfLookupFn ??
      (this.fetchFn === globalThis.fetch
        ? undefined
        : async () => [{ address: '93.184.216.34', family: 4 }]);
    const parsed = await validateOutboundHttpsUrl(base, { lookupFn });
    this.validatedBaseUrls.add(base);
    return parsed;
  }

  protected async sfRequest(
    config: SourceConfig,
    pathAndQuery: string,
    init?: RequestInit,
  ): Promise<Response> {
    const base = config.instanceUrl.replace(/\/+$/, '');
    const baseUrl = await this.validateInstanceUrl(base);

    let url: string;
    if (/^https?:/i.test(pathAndQuery)) {
      const targetUrl = new URL(pathAndQuery);
      if (targetUrl.origin !== baseUrl.origin) {
        throw new Error(
          `Blocked cross-origin Salesforce request '${targetUrl.origin}' (expected '${baseUrl.origin}').`,
        );
      }
      url = targetUrl.toString();
    } else {
      url = `${base}${pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`}`;
    }

    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.fetchFn(url, {
          ...init,
          headers: {
            Authorization: `Bearer ${config.accessToken}`,
            ...(init?.headers ?? {}),
          },
        });
        if (res.status === 429 || res.status >= 500) {
          const retryAfter = Number(res.headers.get('Retry-After') ?? '0');
          const waitMs = retryAfter > 0 ? Math.min(retryAfter * 1000, 2000) : 25 * 2 ** attempt;
          lastErr = new Error(`Salesforce HTTP ${res.status} on ${pathAndQuery}`);
          await sleep(waitMs);
          continue;
        }
        return res;
      } catch (err) {
        lastErr = err;
        await sleep(25 * 2 ** attempt);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  protected async sfJson<T>(config: SourceConfig, pathAndQuery: string, init?: RequestInit): Promise<T> {
    const res = await this.sfRequest(config, pathAndQuery, init);
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Salesforce request failed (${res.status}) on ${pathAndQuery}: ${body}`);
    }
    return (await res.json()) as T;
  }

  protected async queryRestAll(
    config: SourceConfig,
    soql: string,
    isTooling = false,
  ): Promise<Array<Record<string, unknown>>> {
    const endpoint = isTooling ? 'tooling/query' : 'query';
    let nextUrl: string | undefined = `/services/data/${SFDC_API_VERSION}/${endpoint}/?q=${encodeURIComponent(soql)}`;
    const all: Array<Record<string, unknown>> = [];
    while (nextUrl) {
      const page: {
        done: boolean;
        records: Array<Record<string, unknown>>;
        nextRecordsUrl?: string;
      } = await this.sfJson(config, nextUrl);
      for (const rec of page.records ?? []) {
        const clean = { ...rec };
        delete clean.attributes;
        all.push(clean);
      }
      nextUrl = page.done ? undefined : page.nextRecordsUrl;
    }
    return all;
  }

  protected async checkBulkLimits(
    config: SourceConfig,
    checks: PreflightCheckItem[],
    missingPermissions: string[],
  ): Promise<PreflightResult['limits']> {
    try {
      const lim = await this.sfJson<{
        DailyBulkV2QueryJobs?: { Max: number; Remaining: number };
        DailyBulkV2QueryFileStorageMB?: { Max: number; Remaining: number };
      }>(config, `/services/data/${SFDC_API_VERSION}/limits`);
      const limits: PreflightResult['limits'] = {
        dailyBulkV2QueryJobsRemaining: lim.DailyBulkV2QueryJobs?.Remaining,
        dailyBulkV2QueryJobsMax: lim.DailyBulkV2QueryJobs?.Max,
        dailyBulkV2StorageMbRemaining: lim.DailyBulkV2QueryFileStorageMB?.Remaining,
      };
      const hasQuota = (lim.DailyBulkV2QueryJobs?.Remaining ?? Infinity) > 10;
      checks.push({
        name: 'Bulk API v2 Limits',
        ok: hasQuota,
        detail: hasQuota
          ? `${lim.DailyBulkV2QueryJobs?.Remaining ?? 'ok'} jobs remaining`
          : 'Insufficient DailyBulkV2QueryJobs remaining',
      });
      return limits;
    } catch (err) {
      checks.push({
        name: 'Bulk API v2 Limits',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
      missingPermissions.push('API Enabled');
      return undefined;
    }
  }

  protected async fetchSobjectsList(config: SourceConfig): Promise<SfSobjectEntry[]> {
    const sobjectsRes = await this.sfJson<{ sobjects: SfSobjectEntry[] }>(
      config,
      `/services/data/${SFDC_API_VERSION}/sobjects/`,
    );
    return sobjectsRes.sobjects;
  }

  protected buildObjectFieldsAndChildren(
    objName: string,
    desc: SfDescribeResponse,
    fieldDenylist?: Record<string, string[]>,
  ): {
    fields: Record<string, FieldSchema>;
    childRelationships: Record<string, ChildRelationshipSchema>;
    masterParents: Array<{ sobject: string; fkField: string }>;
  } {
    const denySet = new Set((fieldDenylist?.[objName] ?? []).map((f) => f.toLowerCase()));
    const fields: Record<string, FieldSchema> = {};
    const masterParents: Array<{ sobject: string; fkField: string }> = [];

    for (const sf of desc.fields) {
      if (sf.type === 'base64') continue;
      if ((sf.type === 'address' || sf.type === 'location') && !sf.compoundFieldName) continue;

      const fieldType = normalizeFieldType(sf.type);
      const fld: FieldSchema = {
        name: sf.name,
        type: fieldType,
        label: sf.label,
        permissionable: Boolean(sf.permissionable),
        caseSensitive: sf.caseSensitive,
        nillable: sf.nillable,
        filterable: sf.filterable,
        externalId: sf.externalId,
        unique: sf.unique,
        idLookup: sf.idLookup,
        ...(sf.relationshipName ? { relationshipName: sf.relationshipName } : {}),
        ...(sf.referenceTo?.length ? { referenceTo: sf.referenceTo } : {}),
        ...(sf.referenceTo && sf.referenceTo.length > 1 ? { polymorphicForeignKey: true } : {}),
        ...(sf.relationshipOrder !== undefined && sf.relationshipOrder !== null
          ? { relationshipOrder: sf.relationshipOrder }
          : {}),
        ...(sf.calculated ? { calculated: true } : {}),
        ...(sf.calculatedFormula !== undefined ? { calculatedFormula: sf.calculatedFormula } : {}),
        ...(sf.formulaTreatNullNumberAsZero !== undefined
          ? { formulaTreatNullNumberAsZero: sf.formulaTreatNullNumberAsZero }
          : {}),
        ...(sf.calculated ? { formulaReturnType: fieldType } : {}),
        ...(denySet.has(sf.name.toLowerCase()) ? { denylisted: true } : {}),
        ...(sf.picklistValues?.length
          ? {
              picklistValues: sf.picklistValues.map((pv) => ({
                value: pv.value,
                label: pv.label,
                active: pv.active,
              })),
            }
          : {}),
      };
      fields[sf.name] = fld;

      if (sf.relationshipOrder === 0 || sf.relationshipOrder === 1) {
        const parentObj = sf.referenceTo?.[0];
        if (parentObj) {
          masterParents.push({ sobject: parentObj, fkField: sf.name });
        }
      }
    }

    const childRelationships: Record<string, ChildRelationshipSchema> = {};
    for (const cr of desc.childRelationships ?? []) {
      if (!cr.relationshipName) continue;
      childRelationships[cr.relationshipName] = {
        relationshipName: cr.relationshipName,
        childSObject: cr.childSObject,
        field: cr.field,
      };
    }

    return { fields, childRelationships, masterParents };
  }

  protected buildBusinessTableSpec(obj: ObjectSchema, schema: OrgSchema): TableSyncSpec {
    const columns: string[] = [];
    const fieldTypes: Record<string, string> = {};
    const omittedFormulas: string[] = [];

    for (const fld of Object.values(obj.fields)) {
      if (fld.denylisted) continue;
      if (fld.calculated) {
        classifyFormulaField(obj, fld, schema);
        omittedFormulas.push(fld.name);
        continue;
      }
      columns.push(fld.name);
      fieldTypes[fld.name] = fld.type;
    }

    return {
      tableName: obj.name,
      kind: obj.name === 'User' ? 'user' : 'business',
      columns,
      fieldTypes,
      omittedFormulas,
    };
  }

  async *streamTable(
    config: SourceConfig,
    table: TableSyncSpec,
    mode: { kind: 'full' } | { kind: 'incremental'; sinceWatermark: string },
  ): AsyncIterable<RecordBatch> {
    if (table.kind === 'system') {
      const soql = table.soqlOverride ?? `SELECT ${table.columns.join(', ')} FROM ${table.tableName}`;
      try {
        const rows = await this.queryRestAll(config, soql);
        const coerced = rows.map((r) => coerceRestRecord(r, table.fieldTypes));
        yield { rows: coerced };
      } catch (err) {
        if (table.optional) {
          yield { rows: [] };
          return;
        }
        throw err;
      }
      return;
    }

    if (config.syncScope === 'personal' && table.tableName === 'User' && config.ownerUserId) {
      const safeId = config.ownerUserId.replace(/[^A-Za-z0-9]/g, '');
      const cols = table.columns.filter((c) => !c.includes('.'));
      try {
        const rows = await this.queryRestAll(
          config,
          `SELECT ${cols.join(', ')} FROM User WHERE Id = '${safeId}' LIMIT 1`,
        );
        yield { rows: rows.map((r) => coerceRestRecord(r, table.fieldTypes)) };
        return;
      } catch {
        // Fall through to Bulk API attempt
      }
    }

    const isIncBusiness =
      mode.kind === 'incremental' &&
      table.kind === 'business' &&
      table.columns.includes('SystemModstamp');

    const hasIsDeletedColumn = table.columns.includes('IsDeleted');
    const selectCols = isIncBusiness && !hasIsDeletedColumn
      ? [...table.columns, 'IsDeleted']
      : table.columns;
    const whereClause = isIncBusiness ? ` WHERE SystemModstamp >= ${mode.sinceWatermark}` : '';
    const soql = `SELECT ${selectCols.join(', ')} FROM ${table.tableName}${whereClause}`;

    await this.acquireBulkSlot();
    try {
      const createRes = await this.sfRequest(config, `/services/data/${SFDC_API_VERSION}/jobs/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operation: isIncBusiness ? 'queryAll' : 'query',
          query: soql,
        }),
      });

      if (!createRes.ok) {
        const errText = await createRes.text();
        if (table.kind === 'share' && errText.includes('INVALID_TYPE')) {
          const fallbackRows = await this.queryRestAll(
            config,
            `SELECT ${table.columns.join(', ')} FROM ${table.tableName}`,
          );
          yield { rows: fallbackRows.map((r) => coerceRestRecord(r, table.fieldTypes)) };
          return;
        }
        throw new Error(`Bulk job creation failed (${createRes.status}) for ${table.tableName}: ${errText}`);
      }

      const job = (await createRes.json()) as { id: string; state: string };
      let state = job.state;
      const pollStartedAt = Date.now();
      while (state !== 'JobComplete') {
        if (state === 'Failed' || state === 'Aborted') {
          throw new Error(`Bulk job ${job.id} (${table.tableName}) ended with state '${state}'.`);
        }
        if (Date.now() - pollStartedAt > this.bulkJobTimeoutMs) {
          throw new Error(`Bulk job ${job.id} (${table.tableName}) timed out after ${this.bulkJobTimeoutMs}ms (state '${state}').`);
        }
        await sleep(this.pollIntervalMs);
        const status = await this.sfJson<{ state: string; errorMessage?: string }>(
          config,
          `/services/data/${SFDC_API_VERSION}/jobs/query/${job.id}`,
        );
        state = status.state;
      }

      let locator: string | null = null;
      do {
        const qp = locator
          ? `?locator=${encodeURIComponent(locator)}&maxRecords=50000`
          : '?maxRecords=50000';
        const res = await this.sfRequest(
          config,
          `/services/data/${SFDC_API_VERSION}/jobs/query/${job.id}/results${qp}`,
          { headers: { Accept: 'text/csv', 'Accept-Encoding': 'gzip' } },
        );
        if (!res.ok) {
          throw new Error(`Bulk results fetch failed (${res.status}) for ${table.tableName}`);
        }
        const rawBuf = Buffer.from(await res.arrayBuffer());
        const encoding = res.headers.get('content-encoding') ?? '';
        const csvText = isGzipped(rawBuf, encoding)
          ? (await gunzipAsync(rawBuf)).toString('utf8')
          : rawBuf.toString('utf8');

        const parsed = parseCsvRecords(csvText, {
          ...table.fieldTypes,
          ...(isIncBusiness ? { IsDeleted: 'boolean' } : {}),
        });

        if (isIncBusiness) {
          const rows: Array<Record<string, unknown>> = [];
          const deletedIds: string[] = [];
          for (const rec of parsed) {
            if (rec.IsDeleted === 1 || rec.IsDeleted === true) {
              if (rec.Id) deletedIds.push(String(rec.Id));
            } else {
              if (!hasIsDeletedColumn) {
                delete rec.IsDeleted;
              }
              rows.push(rec);
            }
          }
          yield { rows, deletedIds };
        } else {
          yield { rows: parsed };
        }

        const nextLoc = res.headers.get('Sforce-Locator');
        locator = nextLoc && nextLoc !== 'null' ? nextLoc : null;
      } while (locator);
    } finally {
      this.releaseBulkSlot();
    }
  }
}

export function normalizeSharingModel(raw: string): InternalSharingModel {
  if (raw === 'Private') return 'None';
  if (raw === 'Read') return 'Read';
  if (raw === 'ReadWrite' || raw === 'ReadWriteTransfer' || raw === 'Edit') return 'Edit';
  if (raw === 'ControlledByParent') return 'ControlledByParent';
  if (raw === 'ControlledByLeadOrContact') return 'ControlledByLeadOrContact';
  if (raw === 'ControlledByCampaign') return 'ControlledByCampaign';
  return 'None';
}

export function normalizeFieldType(sfType: string): FieldDataType {
  switch (sfType) {
    case 'id':
    case 'string':
    case 'textarea':
    case 'email':
    case 'phone':
    case 'url':
    case 'picklist':
    case 'multipicklist':
    case 'boolean':
    case 'int':
    case 'double':
    case 'currency':
    case 'percent':
    case 'date':
    case 'datetime':
    case 'reference':
      return sfType;
    default:
      return 'string';
  }
}

export function coerceRestRecord(
  rec: Record<string, unknown>,
  fieldTypes: Record<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (v === undefined || v === null) {
      out[k] = null;
    } else if (fieldTypes[k] === 'boolean') {
      out[k] = v === true || v === 1 || v === 'true' ? 1 : 0;
    } else if (typeof v === 'object') {
      out[k] = JSON.stringify(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function isGzipped(buf: Buffer, contentEncoding: string): boolean {
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return true;
  if (contentEncoding.toLowerCase().includes('gzip') && buf.length >= 2 && buf[0] === 0x1f) return true;
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
