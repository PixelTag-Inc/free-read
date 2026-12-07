import { FreeReadError, type FieldDataType, type FieldSchema, type ObjectSchema, type OrgSchema } from './types.ts';

export type FormulaNode =
  | { kind: 'number'; value: number }
  | { kind: 'string'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' }
  | { kind: 'ident'; parts: string[] }
  | { kind: 'unary'; op: '!' | '-' | '+'; expr: FormulaNode }
  | { kind: 'binary'; op: string; left: FormulaNode; right: FormulaNode }
  | { kind: 'call'; name: string; args: FormulaNode[] };

interface Token {
  type: 'num' | 'str' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma' | 'eof';
  value: string;
}

const UNSUPPORTED_GLOBALS = new Set(['$Setup', '$Label', '$CustomMetadata', '$Api', '$System']);
const UNSUPPORTED_FUNCTIONS = new Set(['DISTANCE', 'GEOLOCATION', 'VLOOKUP', 'IMAGE', 'PRIORVALUE', 'ISNEW', 'ISCHANGED', 'REGEX']);
const ALLOWED_GLOBALS = new Set([
  '$today',
  '$now',
  '$user.id',
  '$user.username',
  '$user.timezonesidkey',
  '$profile.name',
  '$organization.id',
  '$organization.name',
]);
const MAX_CROSS_OBJECT_HOPS = 10;

function tokenizeFormula(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const endIdx = input.indexOf('*/', i + 2);
      if (endIdx === -1) {
        throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', 'Unterminated block comment in formula.');
      }
      i = endIdx + 2;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen', value: '(' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen', value: ')' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ type: 'comma', value: ',' });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let out = '';
      while (i < input.length && input[i] !== quote) {
        if (input[i] === '\\' && i + 1 < input.length) {
          i++;
          const esc = input[i];
          out += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
        } else {
          out += input[i];
        }
        i++;
      }
      if (i >= input.length) {
        throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', 'Unterminated string literal in formula.');
      }
      i++;
      tokens.push({ type: 'str', value: out });
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(input[i + 1] ?? ''))) {
      let end = i;
      while (end < input.length && /[\d.]/.test(input[end])) end++;
      tokens.push({ type: 'num', value: input.slice(i, end) });
      i = end;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (['==', '!=', '<>', '<=', '>=', '&&', '||'].includes(two)) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('+-*/^&=<>!'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < input.length && /[A-Za-z0-9_.:$]/.test(input[end])) end++;
      tokens.push({ type: 'ident', value: input.slice(i, end) });
      i = end;
      continue;
    }
    throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', `Unexpected character '${ch}' in formula.`);
  }
  tokens.push({ type: 'eof', value: '' });
  return tokens;
}

class FormulaParser {
  private readonly tokens: Token[];
  private pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    return this.tokens[this.pos++];
  }

  parse(): FormulaNode {
    const node = this.parseOr();
    if (this.peek().type !== 'eof') {
      throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', `Unexpected token '${this.peek().value}' in formula.`);
    }
    return node;
  }

  private parseOr(): FormulaNode {
    let left = this.parseAnd();
    while (this.peek().type === 'op' && this.peek().value === '||') {
      this.consume();
      const right = this.parseAnd();
      left = { kind: 'binary', op: '||', left, right };
    }
    return left;
  }

  private parseAnd(): FormulaNode {
    let left = this.parseCmp();
    while (this.peek().type === 'op' && this.peek().value === '&&') {
      this.consume();
      const right = this.parseCmp();
      left = { kind: 'binary', op: '&&', left, right };
    }
    return left;
  }

  private parseCmp(): FormulaNode {
    let left = this.parseConcat();
    while (
      this.peek().type === 'op' &&
      ['=', '==', '!=', '<>', '<', '>', '<=', '>='].includes(this.peek().value)
    ) {
      const op = this.consume().value;
      const right = this.parseConcat();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseConcat(): FormulaNode {
    let left = this.parseAddSub();
    while (this.peek().type === 'op' && this.peek().value === '&') {
      this.consume();
      const right = this.parseAddSub();
      left = { kind: 'binary', op: '&', left, right };
    }
    return left;
  }

  private parseAddSub(): FormulaNode {
    let left = this.parseMulDiv();
    while (this.peek().type === 'op' && (this.peek().value === '+' || this.peek().value === '-')) {
      const op = this.consume().value;
      const right = this.parseMulDiv();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parseMulDiv(): FormulaNode {
    let left = this.parsePow();
    while (this.peek().type === 'op' && (this.peek().value === '*' || this.peek().value === '/')) {
      const op = this.consume().value;
      const right = this.parsePow();
      left = { kind: 'binary', op, left, right };
    }
    return left;
  }

  private parsePow(): FormulaNode {
    let left = this.parseUnary();
    while (this.peek().type === 'op' && this.peek().value === '^') {
      this.consume();
      const right = this.parseUnary();
      left = { kind: 'binary', op: '^', left, right };
    }
    return left;
  }

  private parseUnary(): FormulaNode {
    if (this.peek().type === 'op' && ['!', '-', '+'].includes(this.peek().value)) {
      const op = this.consume().value as '!' | '-' | '+';
      return { kind: 'unary', op, expr: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): FormulaNode {
    const tok = this.peek();
    if (tok.type === 'num') {
      this.consume();
      const n = Number(tok.value);
      if (!Number.isFinite(n)) {
        throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', `Invalid numeric literal '${tok.value}' in formula.`);
      }
      return { kind: 'number', value: n };
    }
    if (tok.type === 'str') {
      this.consume();
      return { kind: 'string', value: tok.value };
    }
    if (tok.type === 'lparen') {
      this.consume();
      const expr = this.parseOr();
      if (this.peek().type !== 'rparen') {
        throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', 'Expected closing parenthesis in formula.');
      }
      this.consume();
      return expr;
    }
    if (tok.type === 'ident') {
      this.consume();
      if (this.peek().type === 'lparen') {
        this.consume();
        const args: FormulaNode[] = [];
        if (this.peek().type !== 'rparen') {
          args.push(this.parseOr());
          while (this.peek().type === 'comma') {
            this.consume();
            args.push(this.parseOr());
          }
        }
        if (this.peek().type !== 'rparen') {
          throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', `Expected ')' after arguments to ${tok.value}.`);
        }
        this.consume();
        return { kind: 'call', name: tok.value.toUpperCase(), args };
      }
      const upper = tok.value.toUpperCase();
      if (upper === 'TRUE') return { kind: 'boolean', value: true };
      if (upper === 'FALSE') return { kind: 'boolean', value: false };
      if (upper === 'NULL') return { kind: 'null' };
      return { kind: 'ident', parts: tok.value.split('.') };
    }
    throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', `Unexpected token '${tok.value}' in formula.`);
  }
}

export function parseFormula(formulaText: string): FormulaNode {
  return new FormulaParser(tokenizeFormula(formulaText)).parse();
}

export interface FormulaCompileContext {
  orgSchema: OrgSchema;
  ensureFormulaJoin: (
    fromAlias: string,
    fkColumn: string,
    targetTable: string,
    polymorphicTarget?: string,
  ) => string;
  bindParam: (value: string | number | null) => string;
  getGlobalParam: (globalParts: string[]) => string;
  activeFormulaStack: Set<string>;
}

interface CompiledExpr {
  sql: string;
  inferredType: 'number' | 'text' | 'date' | 'datetime' | 'boolean' | 'unknown';
}

function isNumericFieldType(t?: FieldDataType): boolean {
  return t === 'int' || t === 'double' || t === 'currency' || t === 'percent';
}

export function classifyFormulaField(
  objectSchema: ObjectSchema,
  fieldSchema: FieldSchema,
  orgSchema: OrgSchema,
): { status: 'supported' | 'unsupported'; reason?: string } {
  if (!fieldSchema.calculated) {
    return { status: 'supported' };
  }
  if (!fieldSchema.calculatedFormula) {
    return { status: 'unsupported', reason: 'Missing calculatedFormula definition.' };
  }
  let joinIdx = 0;
  let paramIdx = 0;
  const dummyCtx: FormulaCompileContext = {
    orgSchema,
    ensureFormulaJoin: (_from, _fk, targetTable) => `${targetTable}_${joinIdx++}`,
    bindParam: () => `:p${paramIdx++}`,
    getGlobalParam: (parts) => {
      const joined = parts.join('.').toLowerCase();
      if (!ALLOWED_GLOBALS.has(joined)) {
        throw new FreeReadError(
          'UNSUPPORTED_FORMULA_FIELD',
          `Unsupported global variable '${parts.join('.')}'.`,
          { offending: parts.join('.') },
        );
      }
      return `:ctx_${joined.replace(/[^a-z0-9_]/g, '_')}`;
    },
    activeFormulaStack: new Set<string>(),
  };

  try {
    compileFormulaFieldToSql(objectSchema, 't0', fieldSchema, dummyCtx);
    return { status: 'supported' };
  } catch (err) {
    return {
      status: 'unsupported',
      reason: err instanceof Error ? err.message : 'Unsupported formula expression.',
    };
  }
}

export function compileFormulaFieldToSql(
  objectSchema: ObjectSchema,
  baseAlias: string,
  fieldSchema: FieldSchema,
  ctx: FormulaCompileContext,
): string {
  if (!fieldSchema.calculated || !fieldSchema.calculatedFormula) {
    throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', `Field ${objectSchema.name}.${fieldSchema.name} is missing calculatedFormula.`);
  }
  const stackKey = `${objectSchema.name}.${fieldSchema.name}`;
  if (ctx.activeFormulaStack.has(stackKey)) {
    throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', `Cyclic formula reference detected at ${stackKey}.`);
  }
  ctx.activeFormulaStack.add(stackKey);
  try {
    const ast = parseFormula(fieldSchema.calculatedFormula);
    const blankAsZero = Boolean(fieldSchema.formulaTreatNullNumberAsZero);
    const compiled = compileNode(ast, objectSchema, baseAlias, blankAsZero, ctx);
    return `(${compiled.sql})`;
  } finally {
    ctx.activeFormulaStack.delete(stackKey);
  }
}

function compileNode(
  node: FormulaNode,
  objSchema: ObjectSchema,
  baseAlias: string,
  blankAsZero: boolean,
  ctx: FormulaCompileContext,
): CompiledExpr {
  switch (node.kind) {
    case 'number':
      return { sql: String(node.value), inferredType: 'number' };
    case 'string':
      return { sql: ctx.bindParam(node.value), inferredType: 'text' };
    case 'boolean':
      return { sql: node.value ? '1' : '0', inferredType: 'boolean' };
    case 'null':
      return { sql: 'NULL', inferredType: 'unknown' };
    case 'ident':
      return compileIdent(node.parts, objSchema, baseAlias, blankAsZero, ctx);
    case 'unary': {
      const inner = compileNode(node.expr, objSchema, baseAlias, blankAsZero, ctx);
      if (node.op === '!') return { sql: `(NOT (${inner.sql}))`, inferredType: 'boolean' };
      if (node.op === '-') return { sql: `(-(${inner.sql}))`, inferredType: 'number' };
      return inner;
    }
    case 'binary':
      return compileBinary(node.op, node.left, node.right, objSchema, baseAlias, blankAsZero, ctx);
    case 'call':
      return compileCall(node.name, node.args, objSchema, baseAlias, blankAsZero, ctx);
  }
}

function compileIdent(
  parts: string[],
  objSchema: ObjectSchema,
  baseAlias: string,
  blankAsZero: boolean,
  ctx: FormulaCompileContext,
): CompiledExpr {
  const root = parts[0];
  if (root.startsWith('$')) {
    for (const unsupported of UNSUPPORTED_GLOBALS) {
      if (root.toLowerCase() === unsupported.toLowerCase()) {
        throw new FreeReadError(
          'UNSUPPORTED_FORMULA_FIELD',
          `Formula uses unsupported global variable '${parts.join('.')}' (${unsupported} is not supported in V1).`,
          { offending: parts.join('.'), hint: 'Avoid $Setup, $Label, or $CustomMetadata in queried formula fields.' },
        );
      }
    }
    const paramName = ctx.getGlobalParam(parts);
    return { sql: paramName, inferredType: 'text' };
  }

  if (parts.length - 1 > MAX_CROSS_OBJECT_HOPS) {
    throw new FreeReadError(
      'UNSUPPORTED_FORMULA_FIELD',
      `Formula cross-object reference '${parts.join('.')}' exceeds maximum ${MAX_CROSS_OBJECT_HOPS} hops.`,
      { offending: parts.join('.') },
    );
  }

  let curObj = objSchema;
  let curAlias = baseAlias;

  for (let i = 0; i < parts.length - 1; i++) {
    const hop = parts[i];
    const colonIdx = hop.indexOf(':');
    const relName = colonIdx >= 0 ? hop.slice(0, colonIdx) : hop;
    const polyTarget = colonIdx >= 0 ? hop.slice(colonIdx + 1) : undefined;

    const fkField = Object.values(curObj.fields).find(
      (f) => f.type === 'reference' && f.relationshipName?.toLowerCase() === relName.toLowerCase(),
    );
    if (!fkField || !fkField.referenceTo || fkField.referenceTo.length === 0) {
      throw new FreeReadError(
        'UNSUPPORTED_FORMULA_FIELD',
        `Formula relationship '${hop}' on ${curObj.name} could not be resolved.`,
        { offending: parts.join('.') },
      );
    }

    const targetObjName = polyTarget
      ? fkField.referenceTo.find((t) => t.toLowerCase() === polyTarget.toLowerCase())
      : fkField.referenceTo.length === 1
        ? fkField.referenceTo[0]
        : undefined;

    if (!targetObjName) {
      throw new FreeReadError(
        'UNSUPPORTED_FORMULA_FIELD',
        `Polymorphic formula relationship '${hop}' on ${curObj.name} requires explicit type disambiguation or valid target.`,
        { offending: parts.join('.') },
      );
    }

    const targetObj = ctx.orgSchema.objects[targetObjName];
    if (!targetObj) {
      throw new FreeReadError(
        'UNSUPPORTED_FORMULA_FIELD',
        `Formula references unsynced parent object '${targetObjName}'.`,
        { offending: parts.join('.'), hint: `Enable '${targetObjName}' in synced objects to evaluate this formula.` },
      );
    }

    curAlias = ctx.ensureFormulaJoin(curAlias, fkField.name, targetObj.name, polyTarget ? targetObj.keyPrefix : undefined);
    curObj = targetObj;
  }

  const leafName = parts[parts.length - 1];
  const leafField = Object.values(curObj.fields).find((f) => f.name.toLowerCase() === leafName.toLowerCase());
  if (!leafField) {
    throw new FreeReadError(
      'UNSUPPORTED_FORMULA_FIELD',
      `Formula references unknown or unsynced field '${curObj.name}.${leafName}'.`,
      { offending: parts.join('.') },
    );
  }
  if (leafField.denylisted) {
    throw new FreeReadError(
      'UNSUPPORTED_FORMULA_FIELD',
      `Formula references denylisted field '${curObj.name}.${leafField.name}' and is blocked fail-closed.`,
      { offending: `${curObj.name}.${leafField.name}` },
    );
  }

  if (leafField.calculated) {
    const expandedSql = compileFormulaFieldToSql(curObj, curAlias, leafField, ctx);
    const fType = mapFieldType(leafField.formulaReturnType ?? leafField.type);
    const finalSql = blankAsZero && fType === 'number' ? `COALESCE(${expandedSql}, 0)` : expandedSql;
    return { sql: finalSql, inferredType: fType };
  }

  const colSql = `${curAlias}."${leafField.name}"`;
  const fType = mapFieldType(leafField.type);
  if (blankAsZero && isNumericFieldType(leafField.type)) {
    return { sql: `COALESCE(${colSql}, 0)`, inferredType: 'number' };
  }
  return { sql: colSql, inferredType: fType };
}

function mapFieldType(t: FieldDataType): CompiledExpr['inferredType'] {
  if (isNumericFieldType(t)) return 'number';
  if (t === 'date') return 'date';
  if (t === 'datetime') return 'datetime';
  if (t === 'boolean') return 'boolean';
  return 'text';
}

function compileBinary(
  op: string,
  leftNode: FormulaNode,
  rightNode: FormulaNode,
  objSchema: ObjectSchema,
  baseAlias: string,
  blankAsZero: boolean,
  ctx: FormulaCompileContext,
): CompiledExpr {
  const left = compileNode(leftNode, objSchema, baseAlias, blankAsZero, ctx);
  const right = compileNode(rightNode, objSchema, baseAlias, blankAsZero, ctx);

  if (op === '&&') return { sql: `((${left.sql}) AND (${right.sql}))`, inferredType: 'boolean' };
  if (op === '||') return { sql: `((${left.sql}) OR (${right.sql}))`, inferredType: 'boolean' };
  if (op === '&') {
    return { sql: `(COALESCE(${left.sql}, '') || COALESCE(${right.sql}, ''))`, inferredType: 'text' };
  }
  if (op === '^') return { sql: `pow(${left.sql}, ${right.sql})`, inferredType: 'number' };

  if (op === '+' || op === '-') {
    if ((left.inferredType === 'date' || left.inferredType === 'datetime') && right.inferredType === 'number') {
      const sign = op === '+' ? '' : '-';
      if (left.inferredType === 'datetime') {
        return {
          sql: `strftime('%Y-%m-%dT%H:%M:%SZ', julianday(${left.sql}) ${op} (${right.sql}))`,
          inferredType: 'datetime',
        };
      }
      return {
        sql: `date(${left.sql}, printf('%+d days', ${sign}CAST((${right.sql}) AS INTEGER)))`,
        inferredType: 'date',
      };
    }
    if (op === '-' && (left.inferredType === 'date' || left.inferredType === 'datetime') && (right.inferredType === 'date' || right.inferredType === 'datetime')) {
      return {
        sql: `(julianday(${left.sql}) - julianday(${right.sql}))`,
        inferredType: 'number',
      };
    }
    if (op === '+' && left.inferredType === 'text' && right.inferredType === 'text') {
      return { sql: `(COALESCE(${left.sql}, '') || COALESCE(${right.sql}, ''))`, inferredType: 'text' };
    }
    return { sql: `((${left.sql}) ${op} (${right.sql}))`, inferredType: 'number' };
  }

  if (op === '*' || op === '/') {
    return { sql: `((${left.sql}) ${op} (${right.sql}))`, inferredType: 'number' };
  }

  const sqlOp = op === '==' ? '=' : op === '<>' ? '!=' : op;
  if (sqlOp === '=' || sqlOp === '!=') {
    if (rightNode.kind === 'null') {
      return { sql: `(${left.sql} IS ${sqlOp === '=' ? '' : 'NOT '}NULL)`, inferredType: 'boolean' };
    }
    if (leftNode.kind === 'null') {
      return { sql: `(${right.sql} IS ${sqlOp === '=' ? '' : 'NOT '}NULL)`, inferredType: 'boolean' };
    }
    return { sql: `((${left.sql}) ${sqlOp} (${right.sql}))`, inferredType: 'boolean' };
  }
  return { sql: `((${left.sql}) ${sqlOp} (${right.sql}))`, inferredType: 'boolean' };
}

function requireArgs(name: string, args: FormulaNode[], min: number, max = min): void {
  if (args.length < min || args.length > max) {
    const expected = min === max ? `${min}` : `${min}..${max}`;
    throw new FreeReadError(
      'UNSUPPORTED_FORMULA_FIELD',
      `Formula function '${name}()' expects ${expected} argument(s), got ${args.length}.`,
      { offending: name },
    );
  }
}

function compileCall(
  name: string,
  args: FormulaNode[],
  objSchema: ObjectSchema,
  baseAlias: string,
  blankAsZero: boolean,
  ctx: FormulaCompileContext,
): CompiledExpr {
  if (UNSUPPORTED_FUNCTIONS.has(name)) {
    throw new FreeReadError(
      'UNSUPPORTED_FORMULA_FIELD',
      `Formula uses unsupported function '${name}()' in V1.`,
      { offending: name },
    );
  }

  const evalArgs = () => args.map((a) => compileNode(a, objSchema, baseAlias, blankAsZero, ctx));

  switch (name) {
    case 'IF': {
      requireArgs(name, args, 3);
      const [c, t, f] = evalArgs();
      return { sql: `IIF(${c.sql}, ${t.sql}, ${f.sql})`, inferredType: t.inferredType };
    }
    case 'CASE': {
      if (args.length < 4 || args.length % 2 !== 0) {
        throw new FreeReadError(
          'UNSUPPORTED_FORMULA_FIELD',
          `Formula function 'CASE()' requires an expression, at least one value/result pair, and an else result.`,
          { offending: name },
        );
      }
      const [expr, ...rest] = evalArgs();
      const elseExpr = rest[rest.length - 1];
      const pairs: string[] = [];
      for (let i = 0; i < rest.length - 1; i += 2) {
        pairs.push(`WHEN (${expr.sql}) = (${rest[i].sql}) THEN ${rest[i + 1].sql}`);
      }
      return { sql: `CASE ${pairs.join(' ')} ELSE ${elseExpr.sql} END`, inferredType: rest[1]?.inferredType ?? elseExpr.inferredType };
    }
    case 'AND': {
      requireArgs(name, args, 1, Infinity);
      const compiled = evalArgs();
      return { sql: `(${compiled.map((x) => `(${x.sql})`).join(' AND ')})`, inferredType: 'boolean' };
    }
    case 'OR': {
      requireArgs(name, args, 1, Infinity);
      const compiled = evalArgs();
      return { sql: `(${compiled.map((x) => `(${x.sql})`).join(' OR ')})`, inferredType: 'boolean' };
    }
    case 'NOT': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `(NOT (${x.sql}))`, inferredType: 'boolean' };
    }
    case 'ISBLANK':
    case 'ISNULL': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `((${x.sql}) IS NULL OR (${x.sql}) = '')`, inferredType: 'boolean' };
    }
    case 'BLANKVALUE':
    case 'NULLVALUE': {
      requireArgs(name, args, 2);
      const [x, fallback] = evalArgs();
      return {
        sql: `IIF((${x.sql}) IS NULL OR (${x.sql}) = '', ${fallback.sql}, ${x.sql})`,
        inferredType: x.inferredType !== 'unknown' ? x.inferredType : fallback.inferredType,
      };
    }
    case 'ABS':
    case 'SQRT':
    case 'EXP':
    case 'LN': {
      requireArgs(name, args, 1);
      const compiled = evalArgs();
      return { sql: `${name.toLowerCase()}(${compiled[0].sql})`, inferredType: 'number' };
    }
    case 'MAX':
    case 'MIN': {
      requireArgs(name, args, 1, Infinity);
      const compiled = evalArgs();
      return { sql: `${name.toLowerCase()}(${compiled.map((c) => c.sql).join(', ')})`, inferredType: 'number' };
    }
    case 'MOD': {
      requireArgs(name, args, 2);
      const compiled = evalArgs();
      return { sql: `((${compiled[0].sql}) % (${compiled[1].sql}))`, inferredType: 'number' };
    }
    case 'LOG': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `log10(${x.sql})`, inferredType: 'number' };
    }
    case 'ROUND': {
      requireArgs(name, args, 1, 2);
      const [x, d] = evalArgs();
      return { sql: `SF_ROUND(${x.sql}, ${d ? d.sql : '0'})`, inferredType: 'number' };
    }
    case 'CEILING': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `IIF((${x.sql}) < 0, floor(${x.sql}), ceil(${x.sql}))`, inferredType: 'number' };
    }
    case 'FLOOR': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `IIF((${x.sql}) < 0, ceil(${x.sql}), floor(${x.sql}))`, inferredType: 'number' };
    }
    case 'MCEILING': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `ceil(${x.sql})`, inferredType: 'number' };
    }
    case 'MFLOOR': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `floor(${x.sql})`, inferredType: 'number' };
    }
    case 'TEXT': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      if (x.inferredType === 'datetime') {
        return { sql: `strftime('%Y-%m-%d %H:%M:%SZ', ${x.sql})`, inferredType: 'text' };
      }
      return { sql: `CAST(${x.sql} AS TEXT)`, inferredType: 'text' };
    }
    case 'VALUE': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `SF_VALUE(${x.sql})`, inferredType: 'number' };
    }
    case 'LEN': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `length(COALESCE(${x.sql}, ''))`, inferredType: 'number' };
    }
    case 'LEFT': {
      requireArgs(name, args, 2);
      const [x, n] = evalArgs();
      return { sql: `IIF((${n.sql}) <= 0, '', substr(COALESCE(${x.sql}, ''), 1, ${n.sql}))`, inferredType: 'text' };
    }
    case 'RIGHT': {
      requireArgs(name, args, 2);
      const [x, n] = evalArgs();
      return { sql: `IIF((${n.sql}) <= 0, '', substr(COALESCE(${x.sql}, ''), -(${n.sql})))`, inferredType: 'text' };
    }
    case 'MID': {
      requireArgs(name, args, 3);
      const [x, s, l] = evalArgs();
      return { sql: `IIF((${l.sql}) <= 0, '', substr(COALESCE(${x.sql}, ''), MAX(1, ${s.sql}), ${l.sql}))`, inferredType: 'text' };
    }
    case 'LPAD': {
      requireArgs(name, args, 2, 3);
      const [x, len, pad] = evalArgs();
      const padExpr = pad ? pad.sql : "' '";
      const cappedLen = `MIN(MAX(0, CAST((${len.sql}) AS INTEGER)), 10000)`;
      return {
        sql: `IIF(length(COALESCE(${x.sql}, '')) >= (${cappedLen}), substr(COALESCE(${x.sql}, ''), 1, (${cappedLen})), substr(replace(hex(zeroblob(${cappedLen})), '00', COALESCE(${padExpr}, ' ')), 1, (${cappedLen}) - length(COALESCE(${x.sql}, ''))) || COALESCE(${x.sql}, ''))`,
        inferredType: 'text',
      };
    }
    case 'RPAD': {
      requireArgs(name, args, 2, 3);
      const [x, len, pad] = evalArgs();
      const padExpr = pad ? pad.sql : "' '";
      const cappedLen = `MIN(MAX(0, CAST((${len.sql}) AS INTEGER)), 10000)`;
      return {
        sql: `IIF(length(COALESCE(${x.sql}, '')) >= (${cappedLen}), substr(COALESCE(${x.sql}, ''), 1, (${cappedLen})), COALESCE(${x.sql}, '') || substr(replace(hex(zeroblob(${cappedLen})), '00', COALESCE(${padExpr}, ' ')), 1, (${cappedLen}) - length(COALESCE(${x.sql}, ''))))`,
        inferredType: 'text',
      };
    }
    case 'TRIM':
    case 'LOWER':
    case 'UPPER': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `${name.toLowerCase()}(${x.sql})`, inferredType: 'text' };
    }
    case 'CONTAINS': {
      requireArgs(name, args, 2);
      const [t, sub] = evalArgs();
      return {
        sql: `CASE WHEN COALESCE(${sub.sql}, '') = '' THEN 1 ELSE instr(COALESCE(${t.sql}, ''), ${sub.sql}) > 0 END`,
        inferredType: 'boolean',
      };
    }
    case 'BEGINS': {
      requireArgs(name, args, 2);
      const [t, prefix] = evalArgs();
      return {
        sql: `CASE WHEN COALESCE(${prefix.sql}, '') = '' THEN 1 ELSE substr(COALESCE(${t.sql}, ''), 1, length(${prefix.sql})) = (${prefix.sql}) END`,
        inferredType: 'boolean',
      };
    }
    case 'FIND': {
      requireArgs(name, args, 2, 3);
      const [search, t, start] = evalArgs();
      if (!start) {
        return { sql: `instr(COALESCE(${t.sql}, ''), ${search.sql})`, inferredType: 'number' };
      }
      return {
        sql: `IIF(instr(substr(COALESCE(${t.sql}, ''), MAX(1, ${start.sql})), ${search.sql}) > 0, instr(substr(COALESCE(${t.sql}, ''), MAX(1, ${start.sql})), ${search.sql}) + MAX(1, ${start.sql}) - 1, 0)`,
        inferredType: 'number',
      };
    }
    case 'SUBSTITUTE': {
      requireArgs(name, args, 3);
      const [t, oldS, newS] = evalArgs();
      return { sql: `replace(${t.sql}, ${oldS.sql}, ${newS.sql})`, inferredType: 'text' };
    }
    case 'BR':
      requireArgs(name, args, 0);
      return { sql: `char(10)`, inferredType: 'text' };
    case 'ISPICKVAL': {
      requireArgs(name, args, 2);
      const [p, lit] = evalArgs();
      return { sql: `(COALESCE(${p.sql}, '') = COALESCE(${lit.sql}, ''))`, inferredType: 'boolean' };
    }
    case 'INCLUDES': {
      requireArgs(name, args, 2);
      const [msp, lit] = evalArgs();
      return {
        sql: `(instr(';' || COALESCE(${msp.sql}, '') || ';', ';' || COALESCE(${lit.sql}, '') || ';') > 0)`,
        inferredType: 'boolean',
      };
    }
    case 'HYPERLINK': {
      requireArgs(name, args, 2, 3);
      const [url, label] = evalArgs();
      return {
        sql: `('<a href="' || COALESCE(${url.sql}, '') || '">' || COALESCE(${label.sql}, '') || '</a>')`,
        inferredType: 'text',
      };
    }
    case 'TODAY':
      requireArgs(name, args, 0);
      return { sql: ctx.getGlobalParam(['$TODAY']), inferredType: 'date' };
    case 'NOW':
      requireArgs(name, args, 0);
      return { sql: ctx.getGlobalParam(['$NOW']), inferredType: 'datetime' };
    case 'DATE': {
      requireArgs(name, args, 3);
      const [y, m, d] = evalArgs();
      return {
        sql: `printf('%04d-%02d-%02d', CAST(${y.sql} AS INTEGER), CAST(${m.sql} AS INTEGER), CAST(${d.sql} AS INTEGER))`,
        inferredType: 'date',
      };
    }
    case 'DATEVALUE': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `date(${x.sql})`, inferredType: 'date' };
    }
    case 'DATETIMEVALUE': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `strftime('%Y-%m-%dT%H:%M:%SZ', ${x.sql})`, inferredType: 'datetime' };
    }
    case 'YEAR': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `CAST(strftime('%Y', ${x.sql}) AS INTEGER)`, inferredType: 'number' };
    }
    case 'MONTH': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `CAST(strftime('%m', ${x.sql}) AS INTEGER)`, inferredType: 'number' };
    }
    case 'DAY': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `CAST(strftime('%d', ${x.sql}) AS INTEGER)`, inferredType: 'number' };
    }
    case 'WEEKDAY': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `(CAST(strftime('%w', ${x.sql}) AS INTEGER) + 1)`, inferredType: 'number' };
    }
    case 'ADDMONTHS': {
      requireArgs(name, args, 2);
      const [d, n] = evalArgs();
      return { sql: `SF_ADDMONTHS(${d.sql}, ${n.sql})`, inferredType: 'date' };
    }
    case 'HOUR': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `CAST(strftime('%H', ${x.sql}) AS INTEGER)`, inferredType: 'number' };
    }
    case 'MINUTE': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `CAST(strftime('%M', ${x.sql}) AS INTEGER)`, inferredType: 'number' };
    }
    case 'SECOND': {
      requireArgs(name, args, 1);
      const [x] = evalArgs();
      return { sql: `CAST(strftime('%S', ${x.sql}) AS INTEGER)`, inferredType: 'number' };
    }
    default:
      throw new FreeReadError('UNSUPPORTED_FORMULA_FIELD', `Unsupported formula function '${name}()' in V1.`, {
        offending: name,
      });
  }
}
