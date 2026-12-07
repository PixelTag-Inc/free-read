import type { DatabaseSync } from 'node:sqlite';
import {
  parseQuery,
  type Condition,
  type FieldFunctionExpression,
  type FieldTypeOf,
  type GroupByClause,
  type HavingClause,
  type OrderByClause,
  type Query,
  type Subquery,
  type ValueCondition,
  type ValueQueryCondition,
  type ValueWithDateLiteralCondition,
  type ValueWithDateNLiteralCondition,
  type WhereClause,
} from '@jetstreamapp/soql-parser-js';
import {
  assertObjectReadable,
  hasFieldReadPermission,
  loadAuthSession,
  type AuthSession,
} from './auth-session.ts';
import { compileFormulaFieldToSql, type FormulaCompileContext } from './formula-compiler.ts';
import {
  FreeReadError,
  type FieldSchema,
  type ObjectSchema,
  type OrgSchema,
  type QueryContext,
  type QueryPaginationOptions,
  type QueryResult,
  type SharingPolicyProvider,
  type SharingPredicateContext,
} from './types.ts';

interface PeriodRow {
  StartDate: string;
  EndDate: string;
  Number: number | null;
  Type: string;
  FiscalYearName: string | null;
}

interface JoinDef {
  sql: string;
  alias: string;
  objSchema: ObjectSchema;
}

type AggregateKind = 'COUNT' | 'COUNT_DISTINCT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';

interface SelectItem {
  sql: string;
  outputPath: string[];
  sourceFieldName?: string;
  isAggregate: boolean;
  aggKind?: AggregateKind;
  aggExprSql?: string;
  aggTargetRaw?: string;
  groupingFieldName?: string;
}

function escapeSqlIdent(ident: string): string {
  return ident.replace(/"/g, '""');
}

const UNSUPPORTED_SOQL_FUNCTIONS = new Set(['TOLABEL', 'FORMAT', 'CONVERTCURRENCY', 'DISTANCE', 'GEOLOCATION']);
const MAX_PARENT_JOINS = 55;

export const personalSharingPolicy: SharingPolicyProvider = (ctx, sobjectName) => {
  const meta = ctx.auth.sharingMeta.get(sobjectName);
  if (!meta) return '0 = 1';
  if (meta.blocked_reason) return '0 = 1';
  if (ctx.auth.user.view_all_data === 1) return null;
  const objPerm = ctx.auth.objPerms.get(sobjectName);
  if (objPerm?.view_all_records === 1 || objPerm?.modify_all_records === 1) return null;
  if (meta.internal_sharing_model === 'Read' || meta.internal_sharing_model === 'Edit') return null;
  // Fail closed when no multi-user sharing policy plugin is attached
  return '0 = 1';
};

export function compileAndExecuteSoql(
  db: DatabaseSync,
  schema: OrgSchema,
  soql: string,
  ctx: QueryContext,
  pagination?: QueryPaginationOptions,
  options?: { sharingPolicy?: SharingPolicyProvider },
): QueryResult {
  let ast: Query;
  try {
    ast = parseQuery(soql);
  } catch (err) {
    throw new FreeReadError(
      'SOQL_SYNTAX_ERROR',
      err instanceof Error ? err.message : 'Invalid SOQL syntax.',
      { offending: soql, hint: 'Verify SOQL clause ordering and syntax.' },
    );
  }

  const auth = loadAuthSession(db, ctx.userId);
  const warnings: string[] = [];

  if (schema.hasActiveEtm) {
    warnings.push('Org uses Enterprise Territory Management; territory-only record grants fail closed in V1.');
  }

  const compiler = new SoqlQueryCompiler(
    db,
    schema,
    auth,
    ctx.now ?? new Date(),
    warnings,
    pagination,
    options?.sharingPolicy ?? personalSharingPolicy,
  );
  return compiler.executeRoot(ast);
}

class SoqlQueryCompiler {
  private readonly db: DatabaseSync;
  private readonly schema: OrgSchema;
  private readonly auth: AuthSession;
  private readonly now: Date;
  private readonly warnings: string[];
  private readonly pagination?: QueryPaginationOptions;
  private readonly sharingPolicy: SharingPolicyProvider;
  private readonly sharingCtx: SharingPredicateContext;
  private readonly params: Record<string, string | number | null> = {};
  private paramCounter = 0;
  private aliasCounter = 0;
  private usedUserIdParam = false;

  constructor(
    db: DatabaseSync,
    schema: OrgSchema,
    auth: AuthSession,
    now: Date,
    warnings: string[],
    pagination?: QueryPaginationOptions,
    sharingPolicy: SharingPolicyProvider = personalSharingPolicy,
  ) {
    this.db = db;
    this.schema = schema;
    this.auth = auth;
    this.now = now;
    this.warnings = warnings;
    this.pagination = pagination;
    this.sharingPolicy = sharingPolicy;
    this.sharingCtx = {
      schema,
      auth,
      ensureUserIdParam: () => this.ensureUserIdParam(),
      nextAlias: (prefix) => this.nextAlias(prefix),
    };
  }

  private bindParam(value: string | number | null): string {
    const key = `p${this.paramCounter++}`;
    this.params[key] = value;
    return `:${key}`;
  }

  private ensureUserIdParam(): string {
    if (!this.usedUserIdParam) {
      this.params.ctx_user_id = this.auth.user.user_id;
      this.usedUserIdParam = true;
    }
    return ':ctx_user_id';
  }

  private getGlobalParam(parts: string[]): string {
    const joined = parts.join('.').toLowerCase();
    if (joined === '$today') {
      if (!('ctx_today' in this.params)) {
        this.params.ctx_today = formatDateInTimeZone(this.now, this.auth.user.time_zone_sid_key);
      }
      return ':ctx_today';
    }
    if (joined === '$now') {
      if (!('ctx_now' in this.params)) {
        this.params.ctx_now = this.now.toISOString();
      }
      return ':ctx_now';
    }
    if (joined === '$user.id') return this.ensureUserIdParam();
    if (joined === '$user.username') {
      this.params.ctx_username = this.auth.user.username;
      return ':ctx_username';
    }
    if (joined === '$user.timezonesidkey') {
      this.params.ctx_user_tz = this.auth.user.time_zone_sid_key;
      return ':ctx_user_tz';
    }
    if (joined === '$profile.name') {
      this.params.ctx_profile_name = this.auth.user.profile_name;
      return ':ctx_profile_name';
    }
    if (joined === '$organization.id') {
      this.params.ctx_org_id = this.schema.orgId;
      return ':ctx_org_id';
    }
    if (joined === '$organization.name') {
      this.params.ctx_org_name = this.schema.orgName;
      return ':ctx_org_name';
    }
    throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', `Unsupported global variable '${parts.join('.')}'.`, {
      offending: parts.join('.'),
    });
  }

  private nextAlias(prefix: string): string {
    return `${prefix}${this.aliasCounter++}`;
  }

  executeRoot(ast: Query): QueryResult {
    this.validateTopLevelClauses(ast);
    if (!ast.sObject) {
      throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Missing FROM sObject.');
    }
    const baseObj = assertObjectReadable(this.schema, this.auth, ast.sObject);
    const baseAlias = this.nextAlias('t');

    const fields = ast.fields ?? [];
    if (fields.length === 0) {
      throw new FreeReadError('SOQL_SYNTAX_ERROR', 'SELECT list cannot be empty.');
    }

    if (
      fields.length === 1 &&
      fields[0].type === 'FieldFunctionExpression' &&
      fields[0].functionName.toUpperCase() === 'COUNT' &&
      (!fields[0].parameters || fields[0].parameters.length === 0)
    ) {
      return this.executeCountOnly(ast, baseObj, baseAlias);
    }

    const childSubqueries: Array<{ propKey: string; subquery: Subquery; fkCol: string; childObj: ObjectSchema }> = [];
    const relJoins = new Map<string, JoinDef>();
    const formulaJoins = new Map<string, JoinDef>();
    const typeofBlocks: Array<{
      aliasKey: string;
      fkField: FieldSchema;
      node: FieldTypeOf;
      branchJoins: Array<{ objectType: string; prefix: string; alias: string; fields: FieldSchema[] }>;
    }> = [];

    const selectItems: SelectItem[] = [];
    const nonAggSelectKeys: string[] = [];
    let hasAggregateFn = false;
    let hasGroupingFn = false;
    let hasCountDistinct = false;
    let exprAutoIdx = 0;

    let needsParentIdForSubquery = false;
    let hasExplicitId = false;

    for (const f of fields) {
      if (f.type === 'FieldSubquery') {
        needsParentIdForSubquery = true;
        const childRel = this.resolveChildRelationship(baseObj, f.subquery.relationshipName);
        const childObj = assertObjectReadable(this.schema, this.auth, childRel.childSObject);
        childSubqueries.push({
          propKey: childRel.relationshipName,
          subquery: f.subquery,
          fkCol: childRel.field,
          childObj,
        });
        continue;
      }

      if (f.type === 'FieldTypeof') {
        const compiledTypeOf = this.prepareTypeOf(baseObj, baseAlias, f, relJoins, formulaJoins);
        typeofBlocks.push(compiledTypeOf);
        const typeColAlias = `_typeof_${typeofBlocks.length - 1}_type`;
        const whenClauses = compiledTypeOf.branchJoins
          .map((b) => `WHEN ${this.bindParam(b.prefix)} THEN ${this.bindParam(b.objectType)}`)
          .join(' ');
        selectItems.push({
          sql: `${compiledTypeOf.fkField.name && whenClauses ? `CASE substr(${baseAlias}."${compiledTypeOf.fkField.name}", 1, 3) ${whenClauses} ELSE NULL END` : 'NULL'} AS "${escapeSqlIdent(typeColAlias)}"`,
          outputPath: [typeColAlias],
          isAggregate: false,
        });
        for (const br of compiledTypeOf.branchJoins) {
          for (const bf of br.fields) {
            const colAlias = `_typeof_${typeofBlocks.length - 1}_${br.objectType}_${bf.name}`;
            const expr = this.compileFieldExpr(this.schema.objects[br.objectType], br.alias, bf, formulaJoins, relJoins);
            selectItems.push({
              sql: `${expr} AS "${escapeSqlIdent(colAlias)}"`,
              outputPath: [colAlias],
              isAggregate: false,
            });
          }
        }
        continue;
      }

      if (f.type === 'FieldFunctionExpression') {
        const fnUpper = f.functionName.toUpperCase();
        if (fnUpper === 'FIELDS') {
          const mode = String(f.parameters[0] ?? '').toUpperCase();
          if (!['ALL', 'STANDARD', 'CUSTOM'].includes(mode)) {
            throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Unsupported FIELDS(${mode}) argument.`);
          }
          for (const fld of Object.values(baseObj.fields)) {
            if (fld.denylisted) continue;
            if (mode === 'STANDARD' && fld.name.endsWith('__c')) continue;
            if (mode === 'CUSTOM' && !fld.name.endsWith('__c')) continue;
            if (!hasFieldReadPermission(this.auth, baseObj.name, fld)) continue;
            if (fld.name === 'Id') hasExplicitId = true;
            const expr = this.compileFieldExpr(baseObj, baseAlias, fld, formulaJoins, relJoins);
            selectItems.push({
              sql: `${expr} AS "${escapeSqlIdent(fld.name)}"`,
              outputPath: [fld.name],
              sourceFieldName: fld.name,
              isAggregate: false,
            });
          }
          continue;
        }

        if (UNSUPPORTED_SOQL_FUNCTIONS.has(fnUpper)) {
          throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `SOQL function '${fnUpper}()' is not supported in V1.`, {
            offending: f.rawValue ?? fnUpper,
          });
        }

        if (fnUpper === 'GROUPING') {
          hasGroupingFn = true;
          const argField = String(f.parameters[0] ?? '');
          const resolved = this.assertFieldReadable(baseObj.name, argField);
          const outKey = f.alias ?? `expr${exprAutoIdx++}`;
          selectItems.push({
            sql: `__GRP_${resolved.name} AS "${escapeSqlIdent(outKey)}"`,
            outputPath: [outKey],
            isAggregate: true,
            groupingFieldName: resolved.name,
          });
          continue;
        }

        const isAgg = Boolean(f.isAggregateFn) || ['COUNT', 'COUNT_DISTINCT', 'SUM', 'AVG', 'MIN', 'MAX'].includes(fnUpper);
        if (isAgg) hasAggregateFn = true;
        if (fnUpper === 'COUNT_DISTINCT') hasCountDistinct = true;
        const outKey = f.alias ?? `expr${exprAutoIdx++}`;
        const compiledFn = this.compileSelectFunction(baseObj, baseAlias, f, relJoins, formulaJoins);
        selectItems.push({
          sql: `${compiledFn.sql} AS "${escapeSqlIdent(outKey)}"`,
          outputPath: [outKey],
          isAggregate: isAgg,
          aggKind: compiledFn.kind,
          aggExprSql: compiledFn.innerExprSql,
          aggTargetRaw: compiledFn.targetRaw,
        });
        if (!isAgg) nonAggSelectKeys.push(f.rawValue ?? outKey);
        continue;
      }

      if (f.type === 'FieldRelationship') {
        const resolved = this.resolveRelationshipPath(baseObj, baseAlias, f.relationships, f.field, relJoins, formulaJoins);
        const pathParts = [...resolved.canonicalRels, resolved.field.name];
        const relAlias = 'alias' in f ? f.alias : undefined;
        const outAlias = relAlias ?? pathParts.join('.');
        const expr = resolved.isDotType
          ? resolved.dotTypeSql!
          : this.compileFieldExpr(resolved.targetObj, resolved.targetAlias, resolved.field, formulaJoins, relJoins);
        selectItems.push({
          sql: `${expr} AS "${escapeSqlIdent(outAlias)}"`,
          outputPath: relAlias ? [relAlias] : pathParts,
          isAggregate: false,
        });
        nonAggSelectKeys.push(pathParts.join('.'));
        continue;
      }

      const fieldMeta = this.assertFieldReadable(baseObj.name, f.field);
      if (fieldMeta.name === 'Id') hasExplicitId = true;
      const outKey = f.alias ?? fieldMeta.name;
      const expr = this.compileFieldExpr(baseObj, baseAlias, fieldMeta, formulaJoins, relJoins);
      selectItems.push({
        sql: `${expr} AS "${escapeSqlIdent(outKey)}"`,
        outputPath: [outKey],
        sourceFieldName: fieldMeta.name,
        isAggregate: false,
      });
      nonAggSelectKeys.push(fieldMeta.name);
    }

    if (needsParentIdForSubquery && !hasExplicitId) {
      selectItems.unshift({ sql: `${baseAlias}."Id" AS "__fr_parent_id"`, outputPath: ['__fr_parent_id'], isAggregate: false });
    }

    const groupByList = ast.groupBy ? (Array.isArray(ast.groupBy) ? ast.groupBy : [ast.groupBy]) : [];
    const rollupOrCube = this.extractRollupOrCube(groupByList, baseObj);

    if (groupByList.length > 0 || hasAggregateFn || hasGroupingFn) {
      if (groupByList.length === 0 && hasAggregateFn && nonAggSelectKeys.length > 0) {
        throw new FreeReadError(
          'SOQL_SYNTAX_ERROR',
          `Non-aggregated field(s) [${nonAggSelectKeys.join(', ')}] must appear in GROUP BY.`,
        );
      }
      if (groupByList.length === 0 && hasAggregateFn && ast.limit !== undefined) {
        throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Aggregate query without GROUP BY cannot specify LIMIT in SOQL.');
      }
      if (!rollupOrCube && hasGroupingFn) {
        throw new FreeReadError('SOQL_SYNTAX_ERROR', 'GROUPING() requires GROUP BY ROLLUP(...) or GROUP BY CUBE(...).');
      }
      if (!rollupOrCube && groupByList.length > 0) {
        const groupedNames = new Set(
          groupByList.map((g) => this.resolveGroupByField(baseObj, baseAlias, g, relJoins, formulaJoins).toLowerCase()),
        );
        for (const k of nonAggSelectKeys) {
          if (!groupedNames.has(k.toLowerCase())) {
            throw new FreeReadError('SOQL_SYNTAX_ERROR', `Field '${k}' must be grouped in GROUP BY or aggregated.`);
          }
        }
      }
      if (rollupOrCube) {
        const rcNames = new Set(rollupOrCube.fields.map((rf) => rf.name.toLowerCase()));
        for (const k of nonAggSelectKeys) {
          if (!rcNames.has(k.toLowerCase())) {
            throw new FreeReadError('SOQL_SYNTAX_ERROR', `Field '${k}' must be in ${rollupOrCube.kind}(...) or aggregated.`);
          }
        }
      }
    }

    const whereParts: string[] = [];
    const scopePred = this.compileUsingScopePredicate(ast, baseObj, baseAlias);
    if (scopePred) whereParts.push(scopePred);

    const baseSharing = this.buildSharingPredicate(baseObj.name, baseAlias);
    if (baseSharing) whereParts.push(baseSharing);

    if (ast.where) {
      whereParts.push(this.compileWhereClause(ast.where, baseObj, baseAlias, relJoins, formulaJoins));
    }

    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const orderByList = ast.orderBy ? (Array.isArray(ast.orderBy) ? ast.orderBy : [ast.orderBy]) : [];
    const { effectiveLimit, effectiveOffset } = this.computeEffectiveWindow(ast.limit, ast.offset);

    if (rollupOrCube && !hasCountDistinct) {
      // Single-pass leaf GROUP BY + TS ROLLUP/CUBE post-aggregation (FR-017)
      return this.executeRollupCubeInTs(
        rollupOrCube,
        selectItems,
        baseObj,
        baseAlias,
        relJoins,
        formulaJoins,
        whereSql,
        ast.having,
        orderByList,
        effectiveLimit,
        effectiveOffset,
      );
    }

    const orderBySql = this.compileOrderBy(orderByList, baseObj, baseAlias, relJoins, formulaJoins);

    let fullSql: string;
    if (rollupOrCube) {
      // UNION ALL fallback strictly for COUNT_DISTINCT inside ROLLUP/CUBE
      fullSql = this.compileRollupCubeSql(
        rollupOrCube,
        selectItems,
        baseObj,
        baseAlias,
        relJoins,
        formulaJoins,
        whereSql,
        ast.having,
        orderBySql,
        effectiveLimit,
        effectiveOffset,
      );
    } else {
      const groupSql =
        groupByList.length > 0
          ? `GROUP BY ${groupByList.map((g) => this.compileGroupByExpr(baseObj, baseAlias, g, relJoins, formulaJoins)).join(', ')}`
          : '';
      const havingSql = ast.having
        ? `HAVING ${this.compileWhereClause(ast.having as unknown as WhereClause, baseObj, baseAlias, relJoins, formulaJoins, true)}`
        : '';
      const limitOffsetSql = this.compileLimitOffset(effectiveLimit, effectiveOffset);
      const joinSql = [...relJoins.values(), ...formulaJoins.values()].map((j) => j.sql).join('\n');

      fullSql = [
        `SELECT ${selectItems.map((s) => s.sql).join(', ')}`,
        `FROM "${baseObj.name}" ${baseAlias}`,
        joinSql,
        whereSql,
        groupSql,
        havingSql,
        orderBySql,
        limitOffsetSql,
      ]
        .filter(Boolean)
        .join('\n');
    }

    const rootParams = filterParamsForSql(fullSql, this.params);
    const rawRows = this.db.prepare(fullSql).all(rootParams) as Array<Record<string, unknown>>;
    const records = rawRows.map((row) => this.shapeRow(row, selectItems, typeofBlocks));

    if (childSubqueries.length > 0 && records.length > 0) {
      const parentIds = records.map((r) => String(r.__fr_parent_id ?? r.Id));
      for (const cs of childSubqueries) {
        const childMap = this.hydrateChildSubquery(cs.subquery, cs.childObj, cs.fkCol, parentIds);
        for (let idx = 0; idx < records.length; idx++) {
          const pid = parentIds[idx];
          records[idx][cs.propKey] = childMap.get(pid) ?? { totalSize: 0, done: true, records: [] };
        }
      }
    }

    if (needsParentIdForSubquery && !hasExplicitId) {
      for (const r of records) {
        delete r.__fr_parent_id;
      }
    }

    return {
      totalSize: records.length,
      done: true,
      records,
      warnings: this.warnings,
      compiledSql: fullSql,
      params: rootParams,
    };
  }

  private computeEffectiveWindow(
    soqlLimit?: number,
    soqlOffset?: number,
  ): { effectiveLimit: number | undefined; effectiveOffset: number | undefined } {
    if (!this.pagination) {
      return { effectiveLimit: soqlLimit, effectiveOffset: soqlOffset };
    }
    const pageOffset = this.pagination.offset ?? 0;
    const baseOffset = soqlOffset ?? 0;
    const effectiveOffset = baseOffset + pageOffset > 0 ? baseOffset + pageOffset : undefined;
    let effectiveLimit: number | undefined;
    if (soqlLimit !== undefined) {
      const remaining = Math.max(0, soqlLimit - pageOffset);
      effectiveLimit = this.pagination.limit !== undefined ? Math.min(remaining, this.pagination.limit) : remaining;
    } else {
      effectiveLimit = this.pagination.limit;
    }
    return { effectiveLimit, effectiveOffset };
  }

  private executeRollupCubeInTs(
    rc: { kind: 'ROLLUP' | 'CUBE'; fields: FieldSchema[] },
    selectItems: SelectItem[],
    baseObj: ObjectSchema,
    baseAlias: string,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
    whereSql: string,
    having: HavingClause | undefined,
    orderByList: OrderByClause[],
    limit: number | undefined,
    offset: number | undefined,
  ): QueryResult {
    // 1. Build single-pass leaf GROUP BY query over rc.fields
    const rcExprs = rc.fields.map((f) => this.compileFieldExpr(baseObj, baseAlias, f, formulaJoins, relJoins));
    const leafSelects: string[] = rcExprs.map((expr, idx) => `${expr} AS "__rc_f_${idx}"`);
    for (let j = 0; j < selectItems.length; j++) {
      const item = selectItems[j];
      if (!item.isAggregate || item.groupingFieldName) continue;
      if (item.aggKind === 'AVG') {
        leafSelects.push(`SUM(${item.aggExprSql}) AS "__agg_${j}_sum"`);
        leafSelects.push(`COUNT(${item.aggExprSql}) AS "__agg_${j}_cnt"`);
      } else {
        leafSelects.push(`${item.aggKind}(${item.aggExprSql}) AS "__agg_${j}"`);
      }
    }

    const joinSql = [...relJoins.values(), ...formulaJoins.values()].map((j) => j.sql).join('\n');
    const groupCols = rcExprs.join(', ');
    const leafSql = [
      `SELECT ${leafSelects.join(', ')}`,
      `FROM "${baseObj.name}" ${baseAlias}`,
      joinSql,
      whereSql,
      `GROUP BY ${groupCols}`,
    ]
      .filter(Boolean)
      .join('\n');

    const leafRows = this.db.prepare(leafSql).all(filterParamsForSql(leafSql, this.params)) as Array<Record<string, unknown>>;

    // 2. Build grouping set masks
    const k = rc.fields.length;
    const groupingSets: number[][] = [];
    if (rc.kind === 'ROLLUP') {
      for (let activeCount = k; activeCount >= 0; activeCount--) {
        groupingSets.push(rc.fields.map((_, idx) => (idx < activeCount ? 1 : 0)));
      }
    } else {
      const total = 1 << k;
      for (let mask = total - 1; mask >= 0; mask--) {
        groupingSets.push(rc.fields.map((_, idx) => ((mask >> (k - 1 - idx)) & 1 ? 1 : 0)));
      }
    }

    // 3. Post-aggregate leaf rows in TS
    const allAggregatedRows: Array<Record<string, unknown>> = [];
    for (const activeMask of groupingSets) {
      const isGrandTotal = activeMask.every((m) => m === 0);
      if (leafRows.length === 0 && !isGrandTotal) continue;

      const buckets = new Map<string, Array<Record<string, unknown>>>();
      if (leafRows.length === 0 && isGrandTotal) {
        buckets.set('__grand_total__', []);
      } else {
        for (const lr of leafRows) {
          const tuple = activeMask.map((m, idx) => (m === 1 ? (lr[`__rc_f_${idx}`] ?? null) : '__ROLLED__'));
          const key = JSON.stringify(tuple);
          const arr = buckets.get(key);
          if (arr) arr.push(lr);
          else buckets.set(key, [lr]);
        }
      }

      for (const bucketRows of buckets.values()) {
        const outRow: Record<string, unknown> = {};
        const sample = bucketRows[0];

        for (let j = 0; j < selectItems.length; j++) {
          const item = selectItems[j];
          const outKey = item.outputPath[0];
          if (item.groupingFieldName) {
            const fIdx = rc.fields.findIndex((f) => f.name === item.groupingFieldName);
            outRow[outKey] = fIdx >= 0 && activeMask[fIdx] === 1 ? 0 : 1;
            continue;
          }
          if (!item.isAggregate) {
            const matchName = item.sourceFieldName ?? outKey;
            const fIdx = rc.fields.findIndex((f) => f.name === matchName);
            if (fIdx >= 0) {
              outRow[outKey] = activeMask[fIdx] === 1 && sample ? (sample[`__rc_f_${fIdx}`] ?? null) : null;
            } else {
              outRow[outKey] = null;
            }
            continue;
          }
          // Aggregate accumulation
          if (item.aggKind === 'COUNT') {
            let total = 0;
            for (const r of bucketRows) total += Number(r[`__agg_${j}`] ?? 0);
            outRow[outKey] = total;
          } else if (item.aggKind === 'SUM') {
            let sum = 0;
            let seen = false;
            for (const r of bucketRows) {
              const v = r[`__agg_${j}`];
              if (v !== null && v !== undefined) {
                sum += Number(v);
                seen = true;
              }
            }
            outRow[outKey] = seen ? sum : null;
          } else if (item.aggKind === 'AVG') {
            let sum = 0;
            let cnt = 0;
            for (const r of bucketRows) {
              const s = r[`__agg_${j}_sum`];
              const c = Number(r[`__agg_${j}_cnt`] ?? 0);
              if (s !== null && s !== undefined && c > 0) {
                sum += Number(s);
                cnt += c;
              }
            }
            outRow[outKey] = cnt > 0 ? sum / cnt : null;
          } else if (item.aggKind === 'MIN') {
            let minVal: string | number | null = null;
            for (const r of bucketRows) {
              const v = r[`__agg_${j}`] as string | number | null | undefined;
              if (v !== null && v !== undefined && (minVal === null || v < minVal)) {
                minVal = v;
              }
            }
            outRow[outKey] = minVal;
          } else if (item.aggKind === 'MAX') {
            let maxVal: string | number | null = null;
            for (const r of bucketRows) {
              const v = r[`__agg_${j}`] as string | number | null | undefined;
              if (v !== null && v !== undefined && (maxVal === null || v > maxVal)) {
                maxVal = v;
              }
            }
            outRow[outKey] = maxVal;
          }
        }

        if (!having || this.evalTsHaving(having as unknown as WhereClause, outRow, selectItems)) {
          allAggregatedRows.push(outRow);
        }
      }
    }

    // 4. TS ORDER BY if requested
    if (orderByList.length > 0) {
      allAggregatedRows.sort((a, b) => this.compareRollupRows(a, b, orderByList, selectItems));
    }

    const startIdx = offset ?? 0;
    const sliced = limit !== undefined ? allAggregatedRows.slice(startIdx, startIdx + limit) : allAggregatedRows.slice(startIdx);

    return {
      totalSize: sliced.length,
      done: true,
      records: sliced,
      warnings: this.warnings,
      compiledSql: leafSql,
      params: { ...this.params },
    };
  }

  private evalTsHaving(clause: WhereClause, row: Record<string, unknown>, selectItems: SelectItem[]): boolean {
    type HavingToken =
      | { type: 'lparen' }
      | { type: 'rparen' }
      | { type: 'not' }
      | { type: 'and' }
      | { type: 'or' }
      | { type: 'cond'; cond: Condition };

    const tokens: HavingToken[] = [];
    let parenDepth = 0;
    let cur: WhereClause | undefined = clause;
    while (cur) {
      if ('operator' in cur && cur.operator === 'NOT' && (!('left' in cur) || !cur.left)) {
        if (!cur.right) {
          throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Malformed NOT expression in HAVING clause.');
        }
        tokens.push({ type: 'not' });
        cur = cur.right;
        continue;
      }
      if (cur.left) {
        const cond = cur.left as Condition;
        const parenInfo = cond as { openParen?: number; closeParen?: number };
        for (let i = 0; i < (parenInfo.openParen ?? 0); i++) {
          tokens.push({ type: 'lparen' });
          parenDepth++;
        }
        tokens.push({ type: 'cond', cond });
        for (let i = 0; i < (parenInfo.closeParen ?? 0); i++) {
          parenDepth--;
          if (parenDepth < 0) {
            throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Unbalanced parentheses in HAVING clause.');
          }
          tokens.push({ type: 'rparen' });
        }
      }
      if ('operator' in cur && 'right' in cur && cur.right) {
        const opUpper = String(cur.operator).toUpperCase();
        if (opUpper === 'AND') {
          tokens.push({ type: 'and' });
        } else if (opUpper === 'OR') {
          tokens.push({ type: 'or' });
        } else if (opUpper === 'NOT') {
          tokens.push({ type: 'and' }, { type: 'not' });
        } else {
          throw new FreeReadError('SOQL_SYNTAX_ERROR', `Unsupported boolean operator '${cur.operator}' in HAVING clause.`);
        }
        cur = cur.right;
      } else {
        break;
      }
    }
    if (parenDepth !== 0) {
      throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Unbalanced parentheses in HAVING clause.');
    }
    if (tokens.length === 0) return true;

    let pos = 0;
    const parseOr = (): boolean => {
      let val = parseAnd();
      while (pos < tokens.length && tokens[pos].type === 'or') {
        pos++;
        const rhs = parseAnd();
        val = val || rhs;
      }
      return val;
    };
    const parseAnd = (): boolean => {
      let val = parseNot();
      while (pos < tokens.length && tokens[pos].type === 'and') {
        pos++;
        const rhs = parseNot();
        val = val && rhs;
      }
      return val;
    };
    const parseNot = (): boolean => {
      if (pos < tokens.length && tokens[pos].type === 'not') {
        pos++;
        return !parseNot();
      }
      return parsePrimary();
    };
    const parsePrimary = (): boolean => {
      const tok = tokens[pos];
      if (!tok) return true;
      if (tok.type === 'lparen') {
        pos++;
        const val = parseOr();
        if (tokens[pos]?.type !== 'rparen') {
          throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Expected closing parenthesis in HAVING clause.');
        }
        pos++;
        return val;
      }
      if (tok.type === 'cond') {
        pos++;
        return this.evalTsHavingCond(tok.cond, row, selectItems);
      }
      throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Unexpected token in HAVING clause.');
    };

    return parseOr();
  }

  private evalTsHavingCond(cond: Condition, row: Record<string, unknown>, selectItems: SelectItem[]): boolean {
    let lhs: unknown;
    if ('fn' in cond && cond.fn) {
      const fnUpper = (cond.fn.functionName ?? '').toUpperCase();
      const param = String(cond.fn.parameters?.[0] ?? '');
      const matched = selectItems.find((s) => {
        if (fnUpper === 'GROUPING') return s.groupingFieldName?.toLowerCase() === param.toLowerCase();
        return s.aggKind === fnUpper && s.aggTargetRaw?.toLowerCase() === param.toLowerCase();
      });
      if (!matched) {
        throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `HAVING expression '${cond.fn.rawValue}' must appear in SELECT for ROLLUP/CUBE.`);
      }
      lhs = row[matched.outputPath[0]];
    } else if ('field' in cond && cond.field) {
      const matchKey = Object.keys(row).find((k) => k.toLowerCase() === cond.field.toLowerCase());
      lhs = matchKey ? row[matchKey] : undefined;
    }

    const vc = cond as ValueCondition;
    const rhs = parseLiteralValue(String(vc.value), Array.isArray(vc.literalType) ? vc.literalType[0] : vc.literalType);
    const normLhs = lhs === undefined ? null : lhs;
    const op = (vc.operator as string) === '<>' ? '!=' : vc.operator;
    switch (op) {
      case '=':
        return normLhs === rhs;
      case '!=':
        return normLhs !== rhs;
      case '>':
        return normLhs !== null && rhs !== null && (normLhs as number) > (rhs as number);
      case '>=':
        return normLhs !== null && rhs !== null && (normLhs as number) >= (rhs as number);
      case '<':
        return normLhs !== null && rhs !== null && (normLhs as number) < (rhs as number);
      case '<=':
        return normLhs !== null && rhs !== null && (normLhs as number) <= (rhs as number);
      default:
        throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `HAVING operator '${vc.operator}' is not supported with ROLLUP/CUBE.`);
    }
  }

  private compareRollupRows(
    a: Record<string, unknown>,
    b: Record<string, unknown>,
    orderByList: OrderByClause[],
    selectItems: SelectItem[],
  ): number {
    for (const o of orderByList) {
      let key: string | undefined;
      if ('field' in o) {
        key = Object.keys(a).find((k) => k.toLowerCase() === o.field.toLowerCase());
      } else if ('fn' in o && o.fn) {
        const fnUpper = (o.fn.functionName ?? '').toUpperCase();
        const param = String(o.fn.parameters?.[0] ?? '');
        const matched = selectItems.find((s) =>
          fnUpper === 'GROUPING'
            ? s.groupingFieldName?.toLowerCase() === param.toLowerCase()
            : s.aggKind === fnUpper && s.aggTargetRaw?.toLowerCase() === param.toLowerCase(),
        );
        key = matched?.outputPath[0];
      }
      if (!key) continue;
      const va = a[key];
      const vb = b[key];
      if (va === vb) continue;
      const dir = o.order === 'DESC' ? -1 : 1;
      const nullsFirst = o.nulls ? o.nulls === 'FIRST' : o.order !== 'DESC';
      if (va === null || va === undefined) return nullsFirst ? -1 : 1;
      if (vb === null || vb === undefined) return nullsFirst ? 1 : -1;
      if (typeof va === 'number' && typeof vb === 'number') {
        return va < vb ? -1 * dir : 1 * dir;
      }
      return String(va).localeCompare(String(vb), 'en', { sensitivity: 'base' }) * dir;
    }
    return 0;
  }

  private compileUsingScopePredicate(ast: Query, baseObj: ObjectSchema, baseAlias: string): string | null {
    if (!ast.usingScope) return null;
    const scopeUpper = ast.usingScope.toUpperCase();
    if (scopeUpper === 'MINE') {
      const ownerField = baseObj.fields.OwnerId;
      if (!ownerField) {
        throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Object ${baseObj.name} has no OwnerId for USING SCOPE MINE.`);
      }
      return `${baseAlias}."OwnerId" = ${this.ensureUserIdParam()}`;
    }
    if (scopeUpper !== 'EVERYTHING') {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `USING SCOPE ${scopeUpper} is not supported in V1.`, {
        offending: ast.usingScope,
        hint: 'Use USING SCOPE EVERYTHING or USING SCOPE MINE.',
      });
    }
    return null;
  }

  private executeCountOnly(ast: Query, baseObj: ObjectSchema, baseAlias: string): QueryResult {
    const relJoins = new Map<string, JoinDef>();
    const formulaJoins = new Map<string, JoinDef>();
    const whereParts: string[] = [];
    const scopePred = this.compileUsingScopePredicate(ast, baseObj, baseAlias);
    if (scopePred) whereParts.push(scopePred);
    const baseSharing = this.buildSharingPredicate(baseObj.name, baseAlias);
    if (baseSharing) whereParts.push(baseSharing);
    if (ast.where) {
      whereParts.push(this.compileWhereClause(ast.where, baseObj, baseAlias, relJoins, formulaJoins));
    }
    const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
    const joinSql = [...relJoins.values(), ...formulaJoins.values()].map((j) => j.sql).join('\n');
    const limitSql = ast.limit !== undefined ? `LIMIT ${this.bindParam(ast.limit)}` : '';

    const inner = [`SELECT 1`, `FROM "${baseObj.name}" ${baseAlias}`, joinSql, whereSql, limitSql]
      .filter(Boolean)
      .join('\n');
    const sql = `SELECT COUNT(*) AS totalSize FROM (\n${inner}\n)`;
    const usedParams = filterParamsForSql(sql, this.params);
    const row = this.db.prepare(sql).get(usedParams) as { totalSize: number };
    return {
      totalSize: Number(row.totalSize),
      done: true,
      records: [],
      warnings: this.warnings,
      compiledSql: sql,
      params: usedParams,
    };
  }

  private hydrateChildSubquery(
    sub: Subquery,
    childObj: ObjectSchema,
    fkCol: string,
    parentIds: string[],
  ): Map<string, { totalSize: number; done: boolean; records: Array<Record<string, unknown>> }> {
    const childAlias = this.nextAlias('c');
    const relJoins = new Map<string, JoinDef>();
    const formulaJoins = new Map<string, JoinDef>();

    const selectItems: SelectItem[] = [
      { sql: `${childAlias}."${fkCol}" AS "__fr_fk"`, outputPath: ['__fr_fk'], isAggregate: false },
    ];

    for (const f of sub.fields ?? []) {
      if (f.type === 'Field') {
        const fld = this.assertFieldReadable(childObj.name, f.field);
        const expr = this.compileFieldExpr(childObj, childAlias, fld, formulaJoins, relJoins);
        const out = f.alias ?? fld.name;
        selectItems.push({ sql: `${expr} AS "${escapeSqlIdent(out)}"`, outputPath: [out], sourceFieldName: fld.name, isAggregate: false });
      } else if (f.type === 'FieldRelationship') {
        const res = this.resolveRelationshipPath(childObj, childAlias, f.relationships, f.field, relJoins, formulaJoins);
        const pathParts = [...res.canonicalRels, res.field.name];
        const relAlias = 'alias' in f ? f.alias : undefined;
        const out = relAlias ?? pathParts.join('.');
        const expr = res.isDotType
          ? res.dotTypeSql!
          : this.compileFieldExpr(res.targetObj, res.targetAlias, res.field, formulaJoins, relJoins);
        selectItems.push({
          sql: `${expr} AS "${escapeSqlIdent(out)}"`,
          outputPath: relAlias ? [relAlias] : pathParts,
          isAggregate: false,
        });
      } else {
        throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Unsupported field type '${f.type}' in child subquery.`);
      }
    }

    const uniqueParentIds = [...new Set(parentIds)];
    const fkPlaceholders = uniqueParentIds.map((id) => this.bindParam(id)).join(', ');
    const whereParts: string[] = [`${childAlias}."${fkCol}" IN (${fkPlaceholders})`];
    const childSharing = this.buildSharingPredicate(childObj.name, childAlias);
    if (childSharing) whereParts.push(childSharing);
    if (sub.where) {
      whereParts.push(this.compileWhereClause(sub.where, childObj, childAlias, relJoins, formulaJoins));
    }

    const orderByList = sub.orderBy ? (Array.isArray(sub.orderBy) ? sub.orderBy : [sub.orderBy]) : [];
    const orderExprs = orderByList.map((o) => this.compileOrderByItem(o, childObj, childAlias, relJoins, formulaJoins));
    const orderClause = orderExprs.length > 0 ? orderExprs.join(', ') : `${childAlias}."Id" ASC`;
    const joinSql = [...relJoins.values(), ...formulaJoins.values()].map((j) => j.sql).join('\n');

    let sql: string;
    if (sub.limit !== undefined || sub.offset !== undefined) {
      const startRow = (sub.offset ?? 0) + 1;
      const endRow = sub.limit !== undefined ? startRow + sub.limit - 1 : Number.MAX_SAFE_INTEGER;
      const inner = [
        `SELECT ${selectItems.map((s) => s.sql).join(', ')},`,
        `ROW_NUMBER() OVER (PARTITION BY ${childAlias}."${fkCol}" ORDER BY ${orderClause}) AS "__fr_rn"`,
        `FROM "${childObj.name}" ${childAlias}`,
        joinSql,
        `WHERE ${whereParts.join(' AND ')}`,
      ]
        .filter(Boolean)
        .join('\n');
      sql = `SELECT * FROM (\n${inner}\n) sub WHERE "__fr_rn" >= ${this.bindParam(startRow)}${
        sub.limit !== undefined ? ` AND "__fr_rn" <= ${this.bindParam(endRow)}` : ''
      } ORDER BY "__fr_rn" ASC`;
    } else {
      sql = [
        `SELECT ${selectItems.map((s) => s.sql).join(', ')}`,
        `FROM "${childObj.name}" ${childAlias}`,
        joinSql,
        `WHERE ${whereParts.join(' AND ')}`,
        `ORDER BY ${orderClause}`,
      ]
        .filter(Boolean)
        .join('\n');
    }

    const rows = this.db.prepare(sql).all(filterParamsForSql(sql, this.params)) as Array<Record<string, unknown>>;
    const grouped = new Map<string, { totalSize: number; done: boolean; records: Array<Record<string, unknown>> }>();
    for (const r of rows) {
      const fk = String(r.__fr_fk);
      const shaped = this.shapeRow(r, selectItems, []);
      delete shaped.__fr_fk;
      const bucket = grouped.get(fk) ?? { totalSize: 0, done: true, records: [] };
      bucket.records.push(shaped);
      bucket.totalSize = bucket.records.length;
      grouped.set(fk, bucket);
    }
    return grouped;
  }

  private validateTopLevelClauses(ast: Query): void {
    if (ast.withAccessLevel === 'SYSTEM_MODE') {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', 'WITH SYSTEM_MODE is forbidden fail-closed.', {
        offending: 'WITH SYSTEM_MODE',
        hint: 'Use WITH USER_MODE (default) or omit the WITH clause.',
      });
    }
    if (ast.withSecurityEnforced) {
      this.warnings.push('WITH SECURITY_ENFORCED is deprecated in Salesforce (removed in Apex v67.0); enforced as WITH USER_MODE.');
    }
    if (ast.for) {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `FOR ${ast.for} is not supported in read-only snapshots.`, {
        offending: `FOR ${ast.for}`,
      });
    }
    if (ast.update) {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `UPDATE ${ast.update} is not supported in read-only snapshots.`, {
        offending: `UPDATE ${ast.update}`,
      });
    }
    if (ast.withDataCategory) {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', 'WITH DATA CATEGORY is not supported in V1.', {
        offending: 'WITH DATA CATEGORY',
      });
    }
  }

  private assertFieldReadable(sobjectName: string, fieldName: string): FieldSchema {
    const obj = this.schema.objects[sobjectName];
    const fld = Object.values(obj.fields).find((f) => f.name.toLowerCase() === fieldName.toLowerCase());
    if (!fld) {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Field '${sobjectName}.${fieldName}' does not exist in synced snapshot.`, {
        offending: `${sobjectName}.${fieldName}`,
      });
    }
    if (fld.denylisted) {
      throw new FreeReadError(
        'ACCESS_DENIED_CRUD_FLS',
        `Field '${sobjectName}.${fld.name}' is excluded by the admin field denylist.`,
        { offending: `${sobjectName}.${fld.name}` },
      );
    }
    if (!hasFieldReadPermission(this.auth, sobjectName, fld)) {
      throw new FreeReadError(
        'ACCESS_DENIED_CRUD_FLS',
        `User lacks field-level read access to '${sobjectName}.${fld.name}'.`,
        { offending: `${sobjectName}.${fld.name}` },
      );
    }
    return fld;
  }

  private resolveChildRelationship(baseObj: ObjectSchema, relName: string) {
    const found = Object.values(baseObj.childRelationships).find(
      (cr) => cr.relationshipName.toLowerCase() === relName.toLowerCase(),
    );
    if (!found) {
      throw new FreeReadError(
        'UNSUPPORTED_SOQL_FEATURE',
        `Child relationship '${relName}' on ${baseObj.name} is not synced or unknown.`,
        { offending: relName },
      );
    }
    return found;
  }

  private resolveRelationshipPath(
    baseObj: ObjectSchema,
    baseAlias: string,
    relationships: string[],
    leafFieldName: string,
    relJoins: Map<string, JoinDef>,
    formulaJoins?: Map<string, JoinDef>,
  ): {
    targetObj: ObjectSchema;
    targetAlias: string;
    field: FieldSchema;
    canonicalRels: string[];
    isDotType?: boolean;
    dotTypeSql?: string;
  } {
    let curObj = baseObj;
    let curAlias = baseAlias;
    const canonicalRels: string[] = [];
    let prefixPath = '';

    for (let i = 0; i < relationships.length; i++) {
      const relToken = relationships[i];
      const fkField = Object.values(curObj.fields).find(
        (f) => f.type === 'reference' && f.relationshipName?.toLowerCase() === relToken.toLowerCase(),
      );
      if (!fkField || !fkField.referenceTo || fkField.referenceTo.length === 0) {
        throw new FreeReadError(
          'UNSUPPORTED_SOQL_FEATURE',
          `Relationship '${relToken}' on ${curObj.name} is unknown or unsynced.`,
          { offending: [...relationships, leafFieldName].join('.') },
        );
      }

      if (i === relationships.length - 1 && leafFieldName.toLowerCase() === 'type' && fkField.polymorphicForeignKey) {
        this.assertFieldReadable(curObj.name, fkField.name);
        const cases = fkField.referenceTo
          .map((t) => {
            const obj = this.schema.objects[t];
            return obj ? `WHEN ${this.bindParam(obj.keyPrefix)} THEN ${this.bindParam(obj.name)}` : null;
          })
          .filter(Boolean)
          .join(' ');
        const dotTypeSql = cases ? `CASE substr(${curAlias}."${fkField.name}", 1, 3) ${cases} ELSE NULL END` : 'NULL';
        canonicalRels.push(fkField.relationshipName!);
        return {
          targetObj: curObj,
          targetAlias: curAlias,
          field: { name: 'Type', type: 'string', permissionable: false },
          canonicalRels,
          isDotType: true,
          dotTypeSql,
        };
      }

      if (fkField.referenceTo.length > 1) {
        throw new FreeReadError(
          'UNSUPPORTED_SOQL_FEATURE',
          `Polymorphic traversal '${relToken}.${leafFieldName}' requires TYPEOF in V1.`,
          { offending: [...relationships, leafFieldName].join('.'), hint: `Use TYPEOF ${relToken} WHEN ... END.` },
        );
      }

      this.assertFieldReadable(curObj.name, fkField.name);
      const targetName = fkField.referenceTo[0];
      const targetObj = assertObjectReadable(this.schema, this.auth, targetName);
      canonicalRels.push(fkField.relationshipName!);

      prefixPath = prefixPath ? `${prefixPath}.${fkField.relationshipName}` : fkField.relationshipName!;
      let existing = relJoins.get(prefixPath);
      if (!existing) {
        if (relJoins.size + (formulaJoins?.size ?? 0) >= MAX_PARENT_JOINS) {
          throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Exceeded maximum ${MAX_PARENT_JOINS} parent relationship joins.`);
        }
        const alias = this.nextAlias('rj');
        const parentSharing = this.buildSharingPredicate(targetObj.name, alias);
        const onClause = parentSharing
          ? `${curAlias}."${fkField.name}" = ${alias}."Id" AND ${parentSharing}`
          : `${curAlias}."${fkField.name}" = ${alias}."Id"`;
        existing = {
          alias,
          objSchema: targetObj,
          sql: `LEFT JOIN "${targetObj.name}" ${alias} ON ${onClause}`,
        };
        relJoins.set(prefixPath, existing);
      }
      curObj = existing.objSchema;
      curAlias = existing.alias;
    }

    const leafField = this.assertFieldReadable(curObj.name, leafFieldName);
    return { targetObj: curObj, targetAlias: curAlias, field: leafField, canonicalRels };
  }

  private compileFieldExpr(
    obj: ObjectSchema,
    alias: string,
    fld: FieldSchema,
    formulaJoins: Map<string, JoinDef>,
    relJoins?: Map<string, JoinDef>,
  ): string {
    if (!fld.calculated) {
      return `${alias}."${fld.name}"`;
    }
    const formulaCtx: FormulaCompileContext = {
      orgSchema: this.schema,
      bindParam: (v) => this.bindParam(v),
      getGlobalParam: (parts) => this.getGlobalParam(parts),
      activeFormulaStack: new Set<string>(),
      ensureFormulaJoin: (fromAlias, fkCol, targetTable, polyPrefix) => {
        const meta = this.auth.sharingMeta.get(targetTable);
        if (meta?.blocked_reason) {
          throw new FreeReadError('OBJECT_BLOCKED_RESTRICTION_RULE', meta.blocked_reason, {
            offending: targetTable,
            hint: 'Deactivate the RestrictionRule in Salesforce or remove this formula from the query.',
          });
        }
        const key = `${fromAlias}.${fkCol}->${targetTable}:${polyPrefix ?? ''}`;
        const existing = formulaJoins.get(key);
        if (existing) return existing.alias;
        if ((relJoins?.size ?? 0) + formulaJoins.size >= MAX_PARENT_JOINS) {
          throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Exceeded maximum ${MAX_PARENT_JOINS} parent relationship joins.`);
        }
        const fAlias = this.nextAlias('fj');
        const targetObj = this.schema.objects[targetTable];
        const prefixGuard = polyPrefix
          ? ` AND substr(${fromAlias}."${fkCol}", 1, 3) = ${this.bindParam(polyPrefix)}`
          : '';
        formulaJoins.set(key, {
          alias: fAlias,
          objSchema: targetObj,
          sql: `LEFT JOIN "${targetTable}" ${fAlias} ON ${fromAlias}."${fkCol}" = ${fAlias}."Id"${prefixGuard}`,
        });
        return fAlias;
      },
    };
    return compileFormulaFieldToSql(obj, alias, fld, formulaCtx);
  }

  private buildSharingPredicate(sobjectName: string, alias: string): string | null {
    return this.sharingPolicy(this.sharingCtx, sobjectName, alias);
  }

  private compileWhereClause(
    clause: WhereClause,
    baseObj: ObjectSchema,
    baseAlias: string,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
    allowAggregateFns = false,
  ): string {
    const parts: string[] = [];
    let parenDepth = 0;
    let cur: WhereClause | undefined = clause;

    while (cur) {
      if ('operator' in cur && cur.operator === 'NOT' && (!('left' in cur) || !cur.left)) {
        if (!cur.right) {
          throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Malformed NOT expression in WHERE/HAVING clause.');
        }
        parts.push('NOT');
        cur = cur.right;
        continue;
      }

      if (cur.left) {
        const cond = cur.left as Condition | ValueQueryCondition;
        const parenInfo = cond as { openParen?: number; closeParen?: number };
        const openCount = parenInfo.openParen ?? 0;
        const closeCount = parenInfo.closeParen ?? 0;
        if (openCount > 0) {
          parts.push('('.repeat(openCount));
          parenDepth += openCount;
        }
        parts.push(
          this.compileCondition(
            cond,
            baseObj,
            baseAlias,
            relJoins,
            formulaJoins,
            allowAggregateFns,
            false,
          ),
        );
        if (closeCount > 0) {
          parenDepth -= closeCount;
          if (parenDepth < 0) {
            throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Unbalanced parentheses in WHERE/HAVING clause.');
          }
          parts.push(')'.repeat(closeCount));
        }
      }

      if ('operator' in cur && 'right' in cur && cur.right) {
        const opUpper = String(cur.operator).toUpperCase();
        if (opUpper === 'AND' || opUpper === 'OR') {
          parts.push(opUpper);
        } else if (opUpper === 'NOT') {
          parts.push('AND NOT');
        } else {
          throw new FreeReadError('SOQL_SYNTAX_ERROR', `Unsupported boolean operator '${cur.operator}' in WHERE/HAVING.`);
        }
        cur = cur.right;
      } else {
        break;
      }
    }

    if (parenDepth !== 0) {
      throw new FreeReadError('SOQL_SYNTAX_ERROR', 'Unbalanced parentheses in WHERE/HAVING clause.');
    }
    return parts.length > 0 ? `(${parts.join(' ')})` : '1=1';
  }

  private compileCondition(
    cond: Condition | ValueQueryCondition,
    baseObj: ObjectSchema,
    baseAlias: string,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
    allowAggregateFns = false,
    emitParens = true,
  ): string {
    if (!('field' in cond) && !('fn' in cond)) {
      return '1=1';
    }
    const parenInfo = cond as { openParen?: number; closeParen?: number };
    const openParens = emitParens ? '('.repeat(parenInfo.openParen ?? 0) : '';
    const closeParens = emitParens ? ')'.repeat(parenInfo.closeParen ?? 0) : '';

    let lhsExpr: string;
    let fieldType: string;

    if ('fn' in cond && cond.fn) {
      if (!allowAggregateFns) {
        throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Function condition in WHERE is not supported in V1.`, {
          offending: cond.fn.rawValue,
        });
      }
      const fnUpper = (cond.fn.functionName ?? '').toUpperCase();
      if (fnUpper === 'GROUPING') {
        const argField = String(cond.fn.parameters?.[0] ?? '');
        const resolved = this.assertFieldReadable(baseObj.name, argField);
        lhsExpr = `__GRP_${resolved.name}`;
        fieldType = 'int';
      } else {
        const compiledFn = this.compileSelectFunction(baseObj, baseAlias, cond.fn, relJoins, formulaJoins);
        lhsExpr = compiledFn.sql;
        fieldType = 'number';
      }
    } else if ('field' in cond && cond.field) {
      const resolved = this.resolveFieldPathExpr(baseObj, baseAlias, cond.field, relJoins, formulaJoins);
      lhsExpr = resolved.lhsExpr;
      fieldType = resolved.fieldType;
    } else {
      return '1=1';
    }

    if ('valueQuery' in cond && cond.valueQuery) {
      const subAst = cond.valueQuery;
      const subObj = assertObjectReadable(this.schema, this.auth, subAst.sObject!);
      const subAlias = this.nextAlias('sq');
      const subRelJoins = new Map<string, JoinDef>();
      const subFormulaJoins = new Map<string, JoinDef>();
      const subFieldNode = subAst.fields?.[0];
      if (!subFieldNode || subFieldNode.type !== 'Field') {
        throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', 'Semi/anti-join subquery must select a single field.');
      }
      const subFld = this.assertFieldReadable(subObj.name, subFieldNode.field);
      const subCol = this.compileFieldExpr(subObj, subAlias, subFld, subFormulaJoins, subRelJoins);
      const subWhereParts = [`${subCol} = ${lhsExpr}`];
      const subShare = this.buildSharingPredicate(subObj.name, subAlias);
      if (subShare) subWhereParts.push(subShare);
      if (subAst.where) {
        subWhereParts.push(this.compileWhereClause(subAst.where, subObj, subAlias, subRelJoins, subFormulaJoins));
      }
      const subJoins = [...subRelJoins.values(), ...subFormulaJoins.values()].map((j) => j.sql).join('\n');
      const existsSql = `EXISTS (SELECT 1 FROM "${subObj.name}" ${subAlias} ${subJoins} WHERE ${subWhereParts.join(' AND ')})`;
      if (cond.operator === 'NOT IN') {
        return `${openParens}(${lhsExpr} IS NULL OR NOT ${existsSql})${closeParens}`;
      }
      return `${openParens}${existsSql}${closeParens}`;
    }

    const vc = cond as ValueCondition | ValueWithDateLiteralCondition | ValueWithDateNLiteralCondition;

    if (vc.literalType === 'DATE_LITERAL' || vc.literalType === 'DATE_N_LITERAL') {
      const rawLit = String(vc.value);
      const literalStr =
        vc.literalType === 'DATE_N_LITERAL' && !rawLit.includes(':')
          ? `${rawLit}:${(vc as ValueWithDateNLiteralCondition).dateLiteralVariable}`
          : rawLit;
      const bounds = this.resolveDateLiteralBounds(literalStr, fieldType === 'datetime');
      const pStart = this.bindParam(bounds.start);
      const pEnd = this.bindParam(bounds.end);
      const opNorm = (vc.operator as string) === '<>' ? '!=' : vc.operator;
      let sql: string;
      switch (opNorm) {
        case '=':
          sql = `(${lhsExpr} >= ${pStart} AND ${lhsExpr} < ${pEnd})`;
          break;
        case '!=':
          sql = `(${lhsExpr} < ${pStart} OR ${lhsExpr} >= ${pEnd})`;
          break;
        case '>':
          sql = `(${lhsExpr} >= ${pEnd})`;
          break;
        case '>=':
          sql = `(${lhsExpr} >= ${pStart})`;
          break;
        case '<':
          sql = `(${lhsExpr} < ${pStart})`;
          break;
        case '<=':
          sql = `(${lhsExpr} < ${pEnd})`;
          break;
        default:
          throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Operator '${vc.operator}' unsupported with date literal.`);
      }
      return `${openParens}${sql}${closeParens}`;
    }

    if (vc.operator === 'INCLUDES' || vc.operator === 'EXCLUDES') {
      const items = Array.isArray(vc.value) ? vc.value : [vc.value];
      const orBranches = items.map((raw) => {
        const unquoted = stripSoqlQuotes(String(raw));
        const andTerms = unquoted.split(';').map((item) => {
          const esc = escapeLike(item.trim());
          const p = this.bindParam(`%;${esc};%`);
          return `((';' || COALESCE(${lhsExpr}, '') || ';') LIKE ${p} ESCAPE '\\')`;
        });
        return `(${andTerms.join(' AND ')})`;
      });
      const matchSql = `(${orBranches.join(' OR ')})`;
      if (vc.operator === 'EXCLUDES') {
        return `${openParens}(${lhsExpr} IS NULL OR NOT ${matchSql})${closeParens}`;
      }
      return `${openParens}${matchSql}${closeParens}`;
    }

    if (vc.operator === 'IN' || vc.operator === 'NOT IN') {
      const vals = (Array.isArray(vc.value) ? vc.value : [vc.value]).map((v, idx) => {
        const lt = Array.isArray(vc.literalType) ? vc.literalType[idx] : vc.literalType;
        return this.bindParam(parseLiteralValue(String(v), lt));
      });
      if (vc.operator === 'NOT IN') {
        return `${openParens}(${lhsExpr} IS NULL OR ${lhsExpr} NOT IN (${vals.join(', ')}))${closeParens}`;
      }
      return `${openParens}${lhsExpr} IN (${vals.join(', ')})${closeParens}`;
    }

    if (vc.literalType === 'NULL' || (typeof vc.value === 'string' && vc.value.toUpperCase() === 'NULL')) {
      const opNorm = (vc.operator as string) === '<>' ? '!=' : vc.operator;
      if (opNorm === '=') return `${openParens}${lhsExpr} IS NULL${closeParens}`;
      if (opNorm === '!=') return `${openParens}${lhsExpr} IS NOT NULL${closeParens}`;
    }

    if (vc.operator === 'LIKE') {
      const val = parseLiteralValue(String(vc.value), Array.isArray(vc.literalType) ? vc.literalType[0] : vc.literalType);
      const p = this.bindParam(val);
      return `${openParens}(${lhsExpr} LIKE ${p} ESCAPE '\\')${closeParens}`;
    }

    if ((vc.operator as string) === 'NOT LIKE') {
      const val = parseLiteralValue(String(vc.value), Array.isArray(vc.literalType) ? vc.literalType[0] : vc.literalType);
      const p = this.bindParam(val);
      return `${openParens}(${lhsExpr} IS NULL OR NOT (${lhsExpr} LIKE ${p} ESCAPE '\\'))${closeParens}`;
    }

    const rawOp = String(vc.operator);
    const op = rawOp === '<>' ? '!=' : rawOp;
    if (!['=', '!=', '<', '<=', '>', '>='].includes(op)) {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Operator '${vc.operator}' is not supported.`, {
        offending: vc.operator,
      });
    }

    const boundVal = parseLiteralValue(
      String(vc.value),
      Array.isArray(vc.literalType) ? vc.literalType[0] : vc.literalType,
    );
    if (boundVal === null) {
      if (op === '=') return `${openParens}${lhsExpr} IS NULL${closeParens}`;
      if (op === '!=') return `${openParens}${lhsExpr} IS NOT NULL${closeParens}`;
    }
    const p = this.bindParam(boundVal);
    if (op === '!=') {
      return `${openParens}(${lhsExpr} IS NULL OR ${lhsExpr} != ${p})${closeParens}`;
    }
    return `${openParens}(${lhsExpr} ${op} ${p})${closeParens}`;
  }

  private resolveFieldPathExpr(
    baseObj: ObjectSchema,
    baseAlias: string,
    fieldPath: string,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
  ): { lhsExpr: string; fieldType: string } {
    const parts = fieldPath.split('.');
    if (parts.length === 1) {
      const fld = this.assertFieldReadable(baseObj.name, parts[0]);
      return {
        lhsExpr: this.compileFieldExpr(baseObj, baseAlias, fld, formulaJoins, relJoins),
        fieldType: fld.formulaReturnType ?? fld.type,
      };
    }
    const res = this.resolveRelationshipPath(baseObj, baseAlias, parts.slice(0, -1), parts[parts.length - 1], relJoins, formulaJoins);
    if (res.isDotType) {
      return { lhsExpr: res.dotTypeSql!, fieldType: 'string' };
    }
    return {
      lhsExpr: this.compileFieldExpr(res.targetObj, res.targetAlias, res.field, formulaJoins, relJoins),
      fieldType: res.field.formulaReturnType ?? res.field.type,
    };
  }

  private resolveDateLiteralBounds(literal: string, isDateTime: boolean): { start: string; end: string } {
    const tz = this.auth.user.time_zone_sid_key;
    const todayLocal = formatDateInTimeZone(this.now, tz);
    const [y, m, d] = todayLocal.split('-').map(Number);

    const dayBounds = (startYmd: string, endYmdExclusive: string): { start: string; end: string } => {
      if (!isDateTime) return { start: startYmd, end: endYmdExclusive };
      return {
        start: localMidnightToUtcIso(startYmd, tz),
        end: localMidnightToUtcIso(endYmdExclusive, tz),
      };
    };

    const upper = literal.toUpperCase();
    if (upper === 'TODAY') return dayBounds(todayLocal, addDaysYmd(todayLocal, 1));
    if (upper === 'YESTERDAY') return dayBounds(addDaysYmd(todayLocal, -1), todayLocal);
    if (upper === 'TOMORROW') return dayBounds(addDaysYmd(todayLocal, 1), addDaysYmd(todayLocal, 2));

    const lastNDays = /^LAST_N_DAYS:(\d+)$/.exec(upper);
    if (lastNDays) {
      const n = Number(lastNDays[1]);
      return dayBounds(addDaysYmd(todayLocal, -n), addDaysYmd(todayLocal, 1));
    }
    const nextNDays = /^NEXT_N_DAYS:(\d+)$/.exec(upper);
    if (nextNDays) {
      const n = Number(nextNDays[1]);
      return dayBounds(addDaysYmd(todayLocal, 1), addDaysYmd(todayLocal, n + 1));
    }
    if (upper === 'LAST_90_DAYS') {
      return dayBounds(addDaysYmd(todayLocal, -90), addDaysYmd(todayLocal, 1));
    }
    if (upper === 'NEXT_90_DAYS') {
      return dayBounds(addDaysYmd(todayLocal, 1), addDaysYmd(todayLocal, 91));
    }
    const nDaysAgo = /^N_DAYS_AGO:(\d+)$/.exec(upper);
    if (nDaysAgo) {
      const target = addDaysYmd(todayLocal, -Number(nDaysAgo[1]));
      return dayBounds(target, addDaysYmd(target, 1));
    }

    // Calendar Weeks (Sunday-Saturday in Salesforce SOQL)
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const thisWeekStart = addDaysYmd(todayLocal, -dow);
    if (upper === 'THIS_WEEK') return dayBounds(thisWeekStart, addDaysYmd(thisWeekStart, 7));
    if (upper === 'LAST_WEEK') return dayBounds(addDaysYmd(thisWeekStart, -7), thisWeekStart);
    if (upper === 'NEXT_WEEK') return dayBounds(addDaysYmd(thisWeekStart, 7), addDaysYmd(thisWeekStart, 14));
    const lastNWeeks = /^LAST_N_WEEKS:(\d+)$/.exec(upper);
    if (lastNWeeks) {
      const n = Number(lastNWeeks[1]);
      return dayBounds(addDaysYmd(thisWeekStart, -7 * n), thisWeekStart);
    }
    const nextNWeeks = /^NEXT_N_WEEKS:(\d+)$/.exec(upper);
    if (nextNWeeks) {
      const n = Number(nextNWeeks[1]);
      return dayBounds(addDaysYmd(thisWeekStart, 7), addDaysYmd(thisWeekStart, 7 * (n + 1)));
    }
    const nWeeksAgo = /^N_WEEKS_AGO:(\d+)$/.exec(upper);
    if (nWeeksAgo) {
      const n = Number(nWeeksAgo[1]);
      const ws = addDaysYmd(thisWeekStart, -7 * n);
      return dayBounds(ws, addDaysYmd(ws, 7));
    }

    // Calendar Months
    if (upper === 'THIS_MONTH') return dayBounds(monthStart(y, m), monthStart(y, m + 1));
    if (upper === 'LAST_MONTH') return dayBounds(monthStart(y, m - 1), monthStart(y, m));
    if (upper === 'NEXT_MONTH') return dayBounds(monthStart(y, m + 1), monthStart(y, m + 2));
    const lastNMonths = /^LAST_N_MONTHS:(\d+)$/.exec(upper);
    if (lastNMonths) return dayBounds(monthStart(y, m - Number(lastNMonths[1])), monthStart(y, m));
    const nextNMonths = /^NEXT_N_MONTHS:(\d+)$/.exec(upper);
    if (nextNMonths) return dayBounds(monthStart(y, m + 1), monthStart(y, m + 1 + Number(nextNMonths[1])));
    const nMonthsAgo = /^N_MONTHS_AGO:(\d+)$/.exec(upper);
    if (nMonthsAgo) {
      const off = Number(nMonthsAgo[1]);
      return dayBounds(monthStart(y, m - off), monthStart(y, m - off + 1));
    }

    // Calendar Quarters
    const curQ = Math.floor((m - 1) / 3);
    const curQMonth = curQ * 3 + 1;
    if (upper === 'THIS_QUARTER') return dayBounds(monthStart(y, curQMonth), monthStart(y, curQMonth + 3));
    if (upper === 'LAST_QUARTER') return dayBounds(monthStart(y, curQMonth - 3), monthStart(y, curQMonth));
    if (upper === 'NEXT_QUARTER') return dayBounds(monthStart(y, curQMonth + 3), monthStart(y, curQMonth + 6));
    const lastNQuarters = /^LAST_N_QUARTERS:(\d+)$/.exec(upper);
    if (lastNQuarters) return dayBounds(monthStart(y, curQMonth - 3 * Number(lastNQuarters[1])), monthStart(y, curQMonth));
    const nextNQuarters = /^NEXT_N_QUARTERS:(\d+)$/.exec(upper);
    if (nextNQuarters) return dayBounds(monthStart(y, curQMonth + 3), monthStart(y, curQMonth + 3 * (1 + Number(nextNQuarters[1]))));
    const nQuartersAgo = /^N_QUARTERS_AGO:(\d+)$/.exec(upper);
    if (nQuartersAgo) {
      const off = 3 * Number(nQuartersAgo[1]);
      return dayBounds(monthStart(y, curQMonth - off), monthStart(y, curQMonth - off + 3));
    }

    // Calendar Years
    if (upper === 'THIS_YEAR') return dayBounds(`${y}-01-01`, `${y + 1}-01-01`);
    if (upper === 'LAST_YEAR') return dayBounds(`${y - 1}-01-01`, `${y}-01-01`);
    if (upper === 'NEXT_YEAR') return dayBounds(`${y + 1}-01-01`, `${y + 2}-01-01`);
    const lastNYears = /^LAST_N_YEARS:(\d+)$/.exec(upper);
    if (lastNYears) return dayBounds(`${y - Number(lastNYears[1])}-01-01`, `${y}-01-01`);
    const nextNYears = /^NEXT_N_YEARS:(\d+)$/.exec(upper);
    if (nextNYears) return dayBounds(`${y + 1}-01-01`, `${y + 1 + Number(nextNYears[1])}-01-01`);
    const nYearsAgo = /^N_YEARS_AGO:(\d+)$/.exec(upper);
    if (nYearsAgo) {
      const ty = y - Number(nYearsAgo[1]);
      return dayBounds(`${ty}-01-01`, `${ty + 1}-01-01`);
    }

    // Fiscal Quarters / Years
    if (
      upper === 'THIS_FISCAL_QUARTER' ||
      upper === 'LAST_FISCAL_QUARTER' ||
      upper === 'NEXT_FISCAL_QUARTER' ||
      upper === 'THIS_FISCAL_YEAR' ||
      upper === 'LAST_FISCAL_YEAR' ||
      upper === 'NEXT_FISCAL_YEAR'
    ) {
      if (this.schema.fiscal.hasCustomFiscalYear) {
        const isQuarter = upper.includes('QUARTER');
        const periodType = isQuarter ? 'Quarter' : 'Year';
        const periods = this.db
          .prepare(`SELECT StartDate, EndDate, Number, Type, FiscalYearName FROM Period WHERE Type = ? ORDER BY StartDate ASC`)
          .all(periodType) as unknown as PeriodRow[];
        const curIdx = periods.findIndex((p) => p.StartDate <= todayLocal && p.EndDate >= todayLocal);
        const delta = upper.startsWith('LAST_') ? -1 : upper.startsWith('NEXT_') ? 1 : 0;
        const target = curIdx >= 0 ? periods[curIdx + delta] : undefined;
        if (!target) {
          throw new FreeReadError(
            'UNSUPPORTED_SOQL_FEATURE',
            `Custom Fiscal Period for ${upper} covering ${todayLocal} was not found in synced Period table.`,
          );
        }
        return dayBounds(target.StartDate, addDaysYmd(target.EndDate, 1));
      }
      const startMonth = this.schema.fiscal.fiscalYearStartMonth;
      const fyStartYear = m >= startMonth ? y : y - 1;
      if (upper.includes('YEAR')) {
        const delta = upper.startsWith('LAST_') ? -1 : upper.startsWith('NEXT_') ? 1 : 0;
        const targetYear = fyStartYear + delta;
        return dayBounds(
          `${targetYear}-${String(startMonth).padStart(2, '0')}-01`,
          `${targetYear + 1}-${String(startMonth).padStart(2, '0')}-01`,
        );
      }
      const monthsSinceFyStart = (m - startMonth + 12) % 12;
      const qIdx = Math.floor(monthsSinceFyStart / 3);
      const delta = upper.startsWith('LAST_') ? -1 : upper.startsWith('NEXT_') ? 1 : 0;
      const absQStartMonth = startMonth + (qIdx + delta) * 3;
      return dayBounds(monthStart(fyStartYear, absQStartMonth), monthStart(fyStartYear, absQStartMonth + 3));
    }

    throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `SOQL date literal '${literal}' is not supported in V1.`, {
      offending: literal,
    });
  }

  private compileSelectFunction(
    baseObj: ObjectSchema,
    baseAlias: string,
    f: { functionName?: string; parameters?: unknown[]; rawValue?: string },
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
  ): { sql: string; kind: AggregateKind; innerExprSql: string; targetRaw: string } {
    const fn = (f.functionName ?? '').toUpperCase();
    const paramToken = f.parameters?.[0];
    if (typeof paramToken !== 'string') {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Nested function expressions in ${fn}() not supported.`);
    }
    const { lhsExpr } = this.resolveFieldPathExpr(baseObj, baseAlias, paramToken, relJoins, formulaJoins);
    if (fn === 'COUNT_DISTINCT') {
      return { sql: `COUNT(DISTINCT ${lhsExpr})`, kind: 'COUNT_DISTINCT', innerExprSql: lhsExpr, targetRaw: paramToken };
    }
    if (fn === 'COUNT' || fn === 'SUM' || fn === 'AVG' || fn === 'MIN' || fn === 'MAX') {
      return { sql: `${fn}(${lhsExpr})`, kind: fn, innerExprSql: lhsExpr, targetRaw: paramToken };
    }
    throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `SOQL SELECT function '${fn}()' is not supported in V1.`, {
      offending: f.rawValue ?? fn,
    });
  }

  private prepareTypeOf(
    baseObj: ObjectSchema,
    baseAlias: string,
    node: FieldTypeOf,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
  ) {
    const fkField = Object.values(baseObj.fields).find(
      (f) => f.type === 'reference' && f.relationshipName?.toLowerCase() === node.field.toLowerCase(),
    );
    if (!fkField || !fkField.polymorphicForeignKey) {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `TYPEOF target '${node.field}' is not a polymorphic lookup on ${baseObj.name}.`);
    }
    this.assertFieldReadable(baseObj.name, fkField.name);

    const branchJoins: Array<{ objectType: string; prefix: string; alias: string; fields: FieldSchema[] }> = [];
    for (const cond of node.conditions) {
      if (cond.type === 'ELSE') {
        throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', 'TYPEOF ELSE is not supported in V1.', {
          offending: node.field,
        });
      }
      if (relJoins.size + formulaJoins.size >= MAX_PARENT_JOINS) {
        throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `Exceeded maximum ${MAX_PARENT_JOINS} parent relationship joins.`);
      }
      const targetObj = assertObjectReadable(this.schema, this.auth, cond.objectType!);
      const alias = this.nextAlias('to');
      const targetShare = this.buildSharingPredicate(targetObj.name, alias);
      const onParts = [
        `${baseAlias}."${fkField.name}" = ${alias}."Id"`,
        `substr(${baseAlias}."${fkField.name}", 1, 3) = ${this.bindParam(targetObj.keyPrefix)}`,
      ];
      if (targetShare) onParts.push(targetShare);
      relJoins.set(`__typeof_${fkField.name}_${targetObj.name}_${alias}`, {
        alias,
        objSchema: targetObj,
        sql: `LEFT JOIN "${targetObj.name}" ${alias} ON ${onParts.join(' AND ')}`,
      });
      const fields = cond.fieldList.map((fn) => this.assertFieldReadable(targetObj.name, fn));
      branchJoins.push({ objectType: targetObj.name, prefix: targetObj.keyPrefix, alias, fields });
    }
    return { aliasKey: fkField.relationshipName!, fkField, node, branchJoins };
  }

  private extractRollupOrCube(
    groupByList: GroupByClause[],
    baseObj: ObjectSchema,
  ): { kind: 'ROLLUP' | 'CUBE'; fields: FieldSchema[] } | null {
    for (const g of groupByList) {
      if ('fn' in g && g.fn.functionName) {
        const fnUpper = g.fn.functionName.toUpperCase();
        if (fnUpper === 'ROLLUP' || fnUpper === 'CUBE') {
          if (groupByList.length > 1) {
            throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', 'Mixed GROUP BY and ROLLUP/CUBE is not supported.');
          }
          const params = (g.fn.parameters ?? []).map((p) => this.assertFieldReadable(baseObj.name, String(p)));
          if (params.length === 0 || params.length > 3) {
            throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `GROUP BY ${fnUpper} supports 1 to 3 fields.`);
          }
          return { kind: fnUpper, fields: params };
        }
      }
    }
    return null;
  }

  private compileRollupCubeSql(
    rc: { kind: 'ROLLUP' | 'CUBE'; fields: FieldSchema[] },
    selectItems: SelectItem[],
    baseObj: ObjectSchema,
    baseAlias: string,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
    whereSql: string,
    having: HavingClause | undefined,
    orderBySql: string,
    limit: number | undefined,
    offset: number | undefined,
  ): string {
    const k = rc.fields.length;
    const groupingSets: number[][] = [];
    if (rc.kind === 'ROLLUP') {
      for (let activeCount = k; activeCount >= 0; activeCount--) {
        groupingSets.push(rc.fields.map((_, idx) => (idx < activeCount ? 1 : 0)));
      }
    } else {
      const total = 1 << k;
      for (let mask = total - 1; mask >= 0; mask--) {
        groupingSets.push(rc.fields.map((_, idx) => ((mask >> (k - 1 - idx)) & 1 ? 1 : 0)));
      }
    }

    const rcExprs = rc.fields.map((f) => this.compileFieldExpr(baseObj, baseAlias, f, formulaJoins, relJoins));
    const joinSql = [...relJoins.values(), ...formulaJoins.values()].map((j) => j.sql).join('\n');
    const baseHavingSql = having
      ? `HAVING ${this.compileWhereClause(having as unknown as WhereClause, baseObj, baseAlias, relJoins, formulaJoins, true)}`
      : '';

    const branches = groupingSets.map((activeMask) => {
      const branchSelects = selectItems.map((item) => {
        let sql = item.sql;
        for (let i = 0; i < rc.fields.length; i++) {
          const fld = rc.fields[i];
          const isActive = activeMask[i] === 1;
          sql = sql.replaceAll(`__GRP_${fld.name}`, isActive ? '0' : '1');
          const matchName = item.sourceFieldName ?? (item.outputPath.length === 1 ? item.outputPath[0] : undefined);
          if (!item.isAggregate && matchName === fld.name && !isActive) {
            sql = `NULL AS "${escapeSqlIdent(item.outputPath[0])}"`;
          }
        }
        return sql;
      });
      let branchHavingSql = baseHavingSql;
      if (branchHavingSql) {
        for (let i = 0; i < rc.fields.length; i++) {
          branchHavingSql = branchHavingSql.replaceAll(`__GRP_${rc.fields[i].name}`, activeMask[i] === 1 ? '0' : '1');
        }
      }
      const activeCols = rcExprs.filter((_, i) => activeMask[i] === 1);
      const grpSql = activeCols.length > 0 ? `GROUP BY ${activeCols.join(', ')}` : '';
      return [`SELECT ${branchSelects.join(', ')}`, `FROM "${baseObj.name}" ${baseAlias}`, joinSql, whereSql, grpSql, branchHavingSql]
        .filter(Boolean)
        .join('\n');
    });

    const unionSql = branches.join('\nUNION ALL\n');
    const limitOffset = this.compileLimitOffset(limit, offset);
    return [unionSql, orderBySql, limitOffset].filter(Boolean).join('\n');
  }

  private resolveGroupByField(
    baseObj: ObjectSchema,
    baseAlias: string,
    g: GroupByClause,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
  ): string {
    if ('field' in g) {
      const parts = g.field.split('.');
      if (parts.length === 1) {
        const fld = this.assertFieldReadable(baseObj.name, parts[0]);
        return fld.name;
      }
      const res = this.resolveRelationshipPath(
        baseObj,
        baseAlias,
        parts.slice(0, -1),
        parts[parts.length - 1],
        relJoins,
        formulaJoins,
      );
      return [...res.canonicalRels, res.field.name].join('.');
    }
    throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `GROUP BY function '${g.fn.rawValue}' not supported.`);
  }

  private compileGroupByExpr(
    baseObj: ObjectSchema,
    baseAlias: string,
    g: GroupByClause,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
  ): string {
    if ('field' in g) {
      return this.resolveFieldPathExpr(baseObj, baseAlias, g.field, relJoins, formulaJoins).lhsExpr;
    }
    throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', `GROUP BY function '${g.fn.rawValue}' not supported.`);
  }

  private compileOrderBy(
    orderByList: OrderByClause[],
    baseObj: ObjectSchema,
    baseAlias: string,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
  ): string {
    if (orderByList.length === 0) return '';
    return `ORDER BY ${orderByList.map((o) => this.compileOrderByItem(o, baseObj, baseAlias, relJoins, formulaJoins)).join(', ')}`;
  }

  private compileOrderByItem(
    o: OrderByClause,
    baseObj: ObjectSchema,
    baseAlias: string,
    relJoins: Map<string, JoinDef>,
    formulaJoins: Map<string, JoinDef>,
  ): string {
    if (!('field' in o)) {
      throw new FreeReadError('UNSUPPORTED_SOQL_FEATURE', 'ORDER BY function expressions are not supported in V1.');
    }
    const { lhsExpr } = this.resolveFieldPathExpr(baseObj, baseAlias, o.field, relJoins, formulaJoins);
    const dir = o.order ?? 'ASC';
    const nulls = o.nulls ? ` NULLS ${o.nulls}` : '';
    return `${lhsExpr} ${dir}${nulls}`;
  }

  private compileLimitOffset(limit?: number, offset?: number): string {
    if (limit !== undefined && offset !== undefined) {
      return `LIMIT ${this.bindParam(limit)} OFFSET ${this.bindParam(offset)}`;
    }
    if (limit !== undefined) return `LIMIT ${this.bindParam(limit)}`;
    if (offset !== undefined) return `LIMIT -1 OFFSET ${this.bindParam(offset)}`;
    return '';
  }

  private shapeRow(
    raw: Record<string, unknown>,
    selectItems: SelectItem[],
    typeofBlocks: Array<{
      aliasKey: string;
      fkField: FieldSchema;
      node: FieldTypeOf;
      branchJoins: Array<{ objectType: string; prefix: string; alias: string; fields: FieldSchema[] }>;
    }>,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const typeofInternalKeys = new Set<string>();

    for (let i = 0; i < typeofBlocks.length; i++) {
      const tb = typeofBlocks[i];
      const typeVal = raw[`_typeof_${i}_type`] as string | null;
      typeofInternalKeys.add(`_typeof_${i}_type`);
      if (!typeVal) {
        out[tb.aliasKey] = null;
      } else {
        const nested: Record<string, unknown> = { attributes: { type: typeVal } };
        const br = tb.branchJoins.find((b) => b.objectType === typeVal);
        if (br) {
          for (const bf of br.fields) {
            const key = `_typeof_${i}_${br.objectType}_${bf.name}`;
            typeofInternalKeys.add(key);
            nested[bf.name] = raw[key];
          }
        }
        out[tb.aliasKey] = nested;
      }
      for (const br of tb.branchJoins) {
        for (const bf of br.fields) {
          typeofInternalKeys.add(`_typeof_${i}_${br.objectType}_${bf.name}`);
        }
      }
    }

    for (const item of selectItems) {
      if (item.outputPath.length === 1) {
        const key = item.outputPath[0];
        if (typeofInternalKeys.has(key)) continue;
        out[key] = raw[key];
      } else {
        const aliasKey = item.outputPath.join('.');
        const val = raw[aliasKey];
        let cursor = out;
        for (let i = 0; i < item.outputPath.length - 1; i++) {
          const seg = item.outputPath[i];
          if (cursor[seg] === undefined || cursor[seg] === null || typeof cursor[seg] !== 'object' || Array.isArray(cursor[seg])) {
            cursor[seg] = {};
          }
          cursor = cursor[seg] as Record<string, unknown>;
        }
        cursor[item.outputPath[item.outputPath.length - 1]] = val;
      }
    }

    for (const item of selectItems) {
      if (item.outputPath.length > 1) {
        collapseAllNullBranches(out, item.outputPath[0]);
      }
    }
    return out;
  }
}

function filterParamsForSql(
  sql: string,
  allParams: Record<string, string | number | null>,
): Record<string, string | number | null> {
  const used: Record<string, string | number | null> = {};
  for (const match of sql.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const key = match[1];
    if (key in allParams) {
      used[key] = allParams[key];
    }
  }
  return used;
}

function collapseAllNullBranches(obj: Record<string, unknown>, rootKey: string): void {
  const val = obj[rootKey];
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const rec = val as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      collapseAllNullBranches(rec, k);
    }
    if (Object.values(rec).every((v) => v === null || v === undefined)) {
      obj[rootKey] = null;
    }
  }
}

function stripSoqlQuotes(s: string): string {
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return s.slice(1, -1).replace(/\\'/g, "'");
  }
  return s;
}

function escapeLike(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function parseLiteralValue(raw: string, literalType?: string): string | number | null {
  if (literalType === 'NULL') return null;
  if (literalType === 'BOOLEAN') return raw.toLowerCase() === 'true' ? 1 : 0;
  if (literalType === 'INTEGER' || literalType === 'DECIMAL') return Number(raw);
  if (literalType === 'STRING') return stripSoqlQuotes(raw);
  return stripSoqlQuotes(raw);
}

function formatDateInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')!.value;
  const m = parts.find((p) => p.type === 'month')!.value;
  const d = parts.find((p) => p.type === 'day')!.value;
  return `${y}-${m}-${d}`;
}

function monthStart(year: number, monthOneBased: number): string {
  const dt = new Date(Date.UTC(year, monthOneBased - 1, 1));
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function getTimeZoneOffsetMinutes(utcMs: number, timeZone: string): number {
  const tzParts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    timeZoneName: 'shortOffset',
  }).formatToParts(new Date(utcMs));
  const offStr = tzParts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const match = /GMT([+-])(\d{1,2})(?::?(\d{2}))?/.exec(offStr);
  if (!match) return 0;
  const sign = match[1] === '+' ? 1 : -1;
  return sign * (Number(match[2]) * 60 + Number(match[3] ?? '0'));
}

function localMidnightToUtcIso(ymd: string, timeZone: string): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const baseUtcMs = Date.UTC(y, m - 1, d, 0, 0, 0);
  const off1 = getTimeZoneOffsetMinutes(baseUtcMs, timeZone);
  const candidateMs = baseUtcMs - off1 * 60_000;
  const off2 = getTimeZoneOffsetMinutes(candidateMs, timeZone);
  const utcMs = baseUtcMs - off2 * 60_000;
  return new Date(utcMs).toISOString();
}
