import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { buildPersonalAuthorizationTables } from '../../src/query/personal-auth-builder.ts';
import { compileAndExecuteSoql } from '../../src/query/soql-compiler.ts';
import { classifyFormulaField, compileFormulaFieldToSql } from '../../src/query/formula-compiler.ts';
import { registerFormulaUdfs } from '../../src/query/udfs.ts';
import { FreeReadError, type OrgSchema } from '../../src/query/types.ts';

function setupRegressionDb() {
  const schema: OrgSchema = {
    orgId: '00D000000000001EAA',
    orgName: 'Regression Org',
    orgDefaultTimeZone: 'Australia/Sydney',
    fiscal: { fiscalYearStartMonth: 1, usesStartDateAsFiscalYearName: false, hasCustomFiscalYear: false },
    snapshotScope: 'personal',
    ownerUserId: '005_owner',
    ownerUserMeta: { username: 'owner@acme.test', timeZoneSidKey: 'Australia/Sydney', profileName: 'Standard User' },
    activeRestrictionRuleObjects: [],
    keyPrefixMap: { '001': 'Account', '006': 'Opportunity', '00T': 'Task' },
    objects: {
      Account: {
        name: 'Account',
        keyPrefix: '001',
        internalSharingModel: 'Read',
        grantAccessUsingHierarchies: true,
        fields: {
          Id: { name: 'Id', type: 'id', permissionable: false },
          Name: { name: 'Name', type: 'string', permissionable: false },
          Industry: { name: 'Industry', type: 'picklist', permissionable: true },
          OwnerId: { name: 'OwnerId', type: 'reference', permissionable: false },
          CreatedDate: { name: 'CreatedDate', type: 'datetime', permissionable: false },
        },
        childRelationships: {},
      },
      Opportunity: {
        name: 'Opportunity',
        keyPrefix: '006',
        internalSharingModel: 'Read',
        grantAccessUsingHierarchies: true,
        fields: {
          Id: { name: 'Id', type: 'id', permissionable: false },
          Name: { name: 'Name', type: 'string', permissionable: false },
          AccountId: {
            name: 'AccountId',
            type: 'reference',
            permissionable: false,
            relationshipName: 'Account',
            referenceTo: ['Account'],
          },
          StageName: { name: 'StageName', type: 'picklist', permissionable: true },
          Amount: { name: 'Amount', type: 'currency', permissionable: true },
          OwnerId: { name: 'OwnerId', type: 'reference', permissionable: false },
          Stage_Upper__c: {
            name: 'Stage_Upper__c',
            type: 'string',
            permissionable: true,
            calculated: true,
            calculatedFormula: '/* normalize */ UPPER(StageName)',
            formulaReturnType: 'string',
          },
          Acct_Industry_Cross__c: {
            name: 'Acct_Industry_Cross__c',
            type: 'string',
            permissionable: true,
            calculated: true,
            calculatedFormula: 'Account.Industry',
            formulaReturnType: 'string',
          },
          Next_Half_Day__c: {
            name: 'Next_Half_Day__c',
            type: 'datetime',
            permissionable: true,
            calculated: true,
            calculatedFormula: 'NOW() + 0.5',
            formulaReturnType: 'datetime',
          },
          Null_Check_Formula__c: {
            name: 'Null_Check_Formula__c',
            type: 'boolean',
            permissionable: true,
            calculated: true,
            calculatedFormula: 'NULL = Amount',
            formulaReturnType: 'boolean',
          },
          Padded_Name__c: {
            name: 'Padded_Name__c',
            type: 'string',
            permissionable: true,
            calculated: true,
            calculatedFormula: "LPAD(Name, 999999999, 'x')",
            formulaReturnType: 'string',
          },
        },
        childRelationships: {},
      },
      Task: {
        name: 'Task',
        keyPrefix: '00T',
        internalSharingModel: 'Read',
        grantAccessUsingHierarchies: true,
        fields: {
          Id: { name: 'Id', type: 'id', permissionable: false },
          Subject: { name: 'Subject', type: 'string', permissionable: false },
          WhatId: {
            name: 'WhatId',
            type: 'reference',
            permissionable: false,
            relationshipName: 'What',
            referenceTo: ['Account', 'Opportunity'],
            polymorphicForeignKey: true,
          },
        },
        childRelationships: {},
      },
    },
  };

  const db = new DatabaseSync(':memory:');
  registerFormulaUdfs(db);
  db.exec(`
    CREATE TABLE User (Id TEXT PRIMARY KEY, Username TEXT, IsActive INTEGER, UserType TEXT, TimeZoneSidKey TEXT);
    INSERT INTO User VALUES ('005_owner', 'owner@acme.test', 1, 'Standard', 'Australia/Sydney');

    CREATE TABLE Account (Id TEXT PRIMARY KEY, Name TEXT COLLATE NOCASE, Industry TEXT COLLATE NOCASE, OwnerId TEXT, CreatedDate TEXT);
    INSERT INTO Account VALUES ('001_1', 'A', 'Tech', '005_owner', '2026-10-03T14:30:00.000Z');
    INSERT INTO Account VALUES ('001_2', 'B', NULL, '005_other', '2026-10-03T13:30:00.000Z');
    INSERT INTO Account VALUES ('001_3', 'C', 'Finance', '005_other', '2026-10-04T02:00:00.000Z');

    CREATE TABLE Opportunity (Id TEXT PRIMARY KEY, Name TEXT COLLATE NOCASE, AccountId TEXT, StageName TEXT COLLATE NOCASE, Amount REAL, OwnerId TEXT);
    INSERT INTO Opportunity VALUES ('006_1', 'Deal1', '001_1', 'Won', 100, '005_owner');
    INSERT INTO Opportunity VALUES ('006_2', 'Deal2', '001_1', 'Won', 200, '005_owner');
    INSERT INTO Opportunity VALUES ('006_3', 'Deal3', '001_3', 'Lost', NULL, '005_other');

    CREATE TABLE Task (Id TEXT PRIMARY KEY, Subject TEXT, WhatId TEXT);
    INSERT INTO Task VALUES ('00T_1', 'Call', '001_1');

    CREATE TABLE _fr_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO _fr_meta VALUES ('schema_json', '${JSON.stringify(schema).replace(/'/g, "''")}');
    CREATE TABLE _fr_object_counts (sobject TEXT PRIMARY KEY, row_count INTEGER NOT NULL);
  `);
  buildPersonalAuthorizationTables(db, schema);
  return { db, schema };
}

describe('SOQL & Formula Compiler Regressions', () => {
  it('preserves boolean operator precedence and parentheses in WHERE', () => {
    const { db, schema } = setupRegressionDb();
    try {
      // A AND B OR C => (A AND B) OR C -> 001_2 (Name='B')
      const r1 = compileAndExecuteSoql(
        db,
        schema,
        "SELECT Id FROM Account WHERE Name = 'A' AND Industry = 'Finance' OR Name = 'B'",
        { userId: '005_owner' },
      );
      assert.deepEqual(r1.records.map((r) => r.Id), ['001_2']);

      // (A OR B) AND (Finance OR C) -> none
      const r2 = compileAndExecuteSoql(
        db,
        schema,
        "SELECT Id FROM Account WHERE (Name = 'A' OR Name = 'B') AND (Industry = 'Finance' OR Name = 'C')",
        { userId: '005_owner' },
      );
      assert.equal(r2.totalSize, 0);

      // (A OR B) AND (Tech OR Finance) -> 001_1
      const r3 = compileAndExecuteSoql(
        db,
        schema,
        "SELECT Id FROM Account WHERE (Name = 'A' OR Name = 'B') AND (Industry = 'Tech' OR Industry = 'Finance')",
        { userId: '005_owner' },
      );
      assert.deepEqual(r3.records.map((r) => r.Id), ['001_1']);

      // NOT A AND Tech -> none (only A has Tech)
      const r4 = compileAndExecuteSoql(
        db,
        schema,
        "SELECT Id FROM Account WHERE NOT Name = 'A' AND Industry = 'Tech'",
        { userId: '005_owner' },
      );
      assert.equal(r4.totalSize, 0);

      // NOT (A OR B) -> 001_3
      const r5 = compileAndExecuteSoql(
        db,
        schema,
        "SELECT Id FROM Account WHERE NOT (Name = 'A' OR Name = 'B')",
        { userId: '005_owner' },
      );
      assert.deepEqual(r5.records.map((r) => r.Id), ['001_3']);
    } finally {
      db.close();
    }
  });

  it('includes NULL rows on != comparisons and supports HAVING, COUNT() USING SCOPE MINE, and GROUP BY relationship', () => {
    const { db, schema } = setupRegressionDb();
    try {
      const neq = compileAndExecuteSoql(
        db,
        schema,
        "SELECT Id FROM Account WHERE Industry != 'Tech' ORDER BY Id",
        { userId: '005_owner' },
      );
      assert.deepEqual(neq.records.map((r) => r.Id), ['001_2', '001_3']);

      const having = compileAndExecuteSoql(
        db,
        schema,
        'SELECT StageName, COUNT(Id) cnt FROM Opportunity GROUP BY StageName HAVING COUNT(Id) >= 2',
        { userId: '005_owner' },
      );
      assert.equal(having.totalSize, 1);
      assert.equal(having.records[0].StageName, 'Won');

      const countMine = compileAndExecuteSoql(
        db,
        schema,
        'SELECT COUNT() FROM Account USING SCOPE MINE',
        { userId: '005_owner' },
      );
      assert.equal(countMine.totalSize, 1);

      assert.throws(
        () => compileAndExecuteSoql(db, schema, 'SELECT COUNT() FROM Account USING SCOPE TEAM', { userId: '005_owner' }),
        (e: unknown) => e instanceof FreeReadError && e.code === 'UNSUPPORTED_SOQL_FEATURE',
      );

      const grpRel = compileAndExecuteSoql(
        db,
        schema,
        'SELECT Account.Name acctName, COUNT(Id) cnt FROM Opportunity GROUP BY Account.Name ORDER BY Account.Name',
        { userId: '005_owner' },
      );
      assert.deepEqual(
        grpRel.records.map((r) => [r.acctName, r.cnt]),
        [['A', 2], ['C', 1]],
      );
    } finally {
      db.close();
    }
  });

  it('supports aliased fields, formulas, and HAVING precedence in ROLLUP/CUBE and blocks cross-object RestrictionRules & TYPEOF ELSE', () => {
    const { db, schema } = setupRegressionDb();
    try {
      const aliasedRollup = compileAndExecuteSoql(
        db,
        schema,
        'SELECT StageName stg, COUNT(Id) cnt, GROUPING(StageName) grp FROM Opportunity GROUP BY ROLLUP(StageName) HAVING (COUNT(Id) >= 2 OR GROUPING(StageName) = 1)',
        { userId: '005_owner' },
      );
      assert.equal(aliasedRollup.records.find((r) => r.grp === 0)?.stg, 'Won');
      assert.equal(aliasedRollup.records.find((r) => r.grp === 1)?.cnt, 3);

      const formulaRollup = compileAndExecuteSoql(
        db,
        schema,
        'SELECT Stage_Upper__c, COUNT(Id) cnt FROM Opportunity GROUP BY ROLLUP(Stage_Upper__c)',
        { userId: '005_owner' },
      );
      assert.ok(formulaRollup.records.some((r) => r.Stage_Upper__c === 'WON' && r.cnt === 2));

      assert.throws(
        () =>
          compileAndExecuteSoql(db, schema, 'SELECT Id, TYPEOF What WHEN Account THEN Name ELSE Id END FROM Task', {
            userId: '005_owner',
          }),
        (e: unknown) => e instanceof FreeReadError && e.code === 'UNSUPPORTED_SOQL_FEATURE',
      );

      db.prepare("UPDATE _fr_object_sharing_meta SET blocked_reason = 'Restricted' WHERE sobject = 'Account'").run();
      assert.throws(
        () =>
          compileAndExecuteSoql(db, schema, 'SELECT Id, Acct_Industry_Cross__c FROM Opportunity', {
            userId: '005_owner',
          }),
        (e: unknown) => e instanceof FreeReadError && e.code === 'OBJECT_BLOCKED_RESTRICTION_RULE',
      );
    } finally {
      db.close();
    }
  });

  it('computes local midnight accurately across DST transitions and validates formula edge cases & UDFs', () => {
    const { db, schema } = setupRegressionDb();
    try {
      // 2026-10-04 is DST spring-forward in Australia/Sydney (UTC+10 -> UTC+11 at 02:00 local).
      // Midnight local on 2026-10-04 is 2026-10-03T14:00:00.000Z.
      const dstRes = compileAndExecuteSoql(
        db,
        schema,
        'SELECT Id FROM Account WHERE CreatedDate = TODAY ORDER BY Id',
        { userId: '005_owner', now: new Date('2026-10-04T05:00:00.000Z') },
      );
      // 001_1 (14:30Z) and 001_3 (Oct 4 02:00Z) are TODAY; 001_2 (13:30Z = Oct 3 23:30 Sydney) is excluded
      assert.deepEqual(dstRes.records.map((r) => r.Id), ['001_1', '001_3']);

      const formulaRes = compileAndExecuteSoql(
        db,
        schema,
        'SELECT Next_Half_Day__c, Null_Check_Formula__c, Padded_Name__c FROM Opportunity WHERE Id = \'006_3\'',
        { userId: '005_owner', now: new Date('2026-12-01T00:00:00.000Z') },
      );
      assert.equal(formulaRes.records[0].Next_Half_Day__c, '2026-12-01T12:00:00Z');
      assert.equal(formulaRes.records[0].Null_Check_Formula__c, 1);
      assert.equal(String(formulaRes.records[0].Padded_Name__c).length, 10000);

      // Formula arity errors and malformed numbers return UNSUPPORTED_FORMULA_FIELD instead of TypeError
      for (const badFormula of ['IF(Amount > 0, 1)', 'CASE(Amount, 1)', 'MID(Name, 1)', '1.2.3', '/* unclosed']) {
        const cls = classifyFormulaField(
          schema.objects.Opportunity,
          { name: 'Bad__c', type: 'string', permissionable: true, calculated: true, calculatedFormula: badFormula },
          schema,
        );
        assert.equal(cls.status, 'unsupported', `Expected ${badFormula} to be classified unsupported`);
        assert.throws(
          () =>
            compileFormulaFieldToSql(
              schema.objects.Opportunity,
              't0',
              { name: 'Bad__c', type: 'string', permissionable: true, calculated: true, calculatedFormula: badFormula },
              {
                orgSchema: schema,
                ensureFormulaJoin: () => 'fj0',
                bindParam: () => ':p0',
                getGlobalParam: () => ':g0',
                activeFormulaStack: new Set(),
              },
            ),
          (e: unknown) => e instanceof FreeReadError && e.code === 'UNSUPPORTED_FORMULA_FIELD',
        );
      }

      // Direct UDF checks
      const udfRow = db
        .prepare(
          "SELECT SF_ADDMONTHS('2026-01-31', 1) AS eom, SF_ADDMONTHS('2026-13-01', 1) AS badDate, SF_VALUE('abc') AS badNum, SF_VALUE(' -42.5 ') AS goodNum, SF_ROUND(2.5, 0) AS halfUp, SF_ROUND(-2.5, 0) AS negHalfUp, SF_ROUND(12.34, 500) AS bigDigits",
        )
        .get() as Record<string, unknown>;
      assert.equal(udfRow.eom, '2026-02-28');
      assert.equal(udfRow.badDate, null);
      assert.equal(udfRow.badNum, null);
      assert.equal(udfRow.goodNum, -42.5);
      assert.equal(udfRow.halfUp, 3);
      assert.equal(udfRow.negHalfUp, -3);
      assert.equal(udfRow.bigDigits, 12.34);
    } finally {
      db.close();
    }
  });
});
