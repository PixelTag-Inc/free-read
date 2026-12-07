import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { buildPersonalAuthorizationTables } from '../../src/query/personal-auth-builder.ts';
import { compileAndExecuteSoql } from '../../src/query/soql-compiler.ts';
import { describeCatalog, describeObject } from '../../src/query/describe-engine.ts';
import { registerFormulaUdfs } from '../../src/query/udfs.ts';
import { FreeReadError, type OrgSchema, type SharingPolicyProvider } from '../../src/query/types.ts';

function buildPersonalTestDb(): { db: DatabaseSync; schema: OrgSchema } {
  const schema: OrgSchema = {
    orgId: '00D000000000001EAA',
    orgName: 'Personal Test Org',
    orgDefaultTimeZone: 'America/Los_Angeles',
    fiscal: { fiscalYearStartMonth: 2, usesStartDateAsFiscalYearName: false, hasCustomFiscalYear: false },
    snapshotScope: 'personal',
    ownerUserId: '005_owner',
    ownerUserMeta: { username: 'owner@acme.test', timeZoneSidKey: 'America/Los_Angeles', profileName: 'Standard User' },
    activeRestrictionRuleObjects: [],
    keyPrefixMap: { '001': 'Account', '006': 'Opportunity', '005': 'User', '00T': 'Task' },
    objects: {
      User: {
        name: 'User',
        keyPrefix: '005',
        internalSharingModel: 'Read',
        grantAccessUsingHierarchies: true,
        fields: {
          Id: { name: 'Id', type: 'id', permissionable: false },
          Username: { name: 'Username', type: 'string', permissionable: false },
          IsActive: { name: 'IsActive', type: 'boolean', permissionable: false },
          UserType: { name: 'UserType', type: 'picklist', permissionable: false },
          TimeZoneSidKey: { name: 'TimeZoneSidKey', type: 'picklist', permissionable: false },
        },
        childRelationships: {},
      },
      Account: {
        name: 'Account',
        keyPrefix: '001',
        internalSharingModel: 'Read',
        grantAccessUsingHierarchies: true,
        fields: {
          Id: { name: 'Id', type: 'id', permissionable: false },
          Name: { name: 'Name', type: 'string', permissionable: false, caseSensitive: false },
          Industry: { name: 'Industry', type: 'picklist', permissionable: true },
          AnnualRevenue: { name: 'AnnualRevenue', type: 'currency', permissionable: true },
          Tags__c: { name: 'Tags__c', type: 'multipicklist', permissionable: true },
          SSN__c: { name: 'SSN__c', type: 'string', permissionable: true, denylisted: true },
          CreatedDate: { name: 'CreatedDate', type: 'datetime', permissionable: false },
        },
        childRelationships: {
          Opportunities: { relationshipName: 'Opportunities', childSObject: 'Opportunity', field: 'AccountId' },
        },
      },
      Opportunity: {
        name: 'Opportunity',
        keyPrefix: '006',
        internalSharingModel: 'Read',
        grantAccessUsingHierarchies: true,
        fields: {
          Id: { name: 'Id', type: 'id', permissionable: false },
          Name: { name: 'Name', type: 'string', permissionable: false },
          AccountId: { name: 'AccountId', type: 'reference', permissionable: false, relationshipName: 'Account', referenceTo: ['Account'] },
          StageName: {
            name: 'StageName',
            type: 'picklist',
            permissionable: true,
            picklistValues: [
              { value: 'Prospecting', label: 'Prospecting', active: true },
              { value: 'Closed Won', label: 'Closed Won', active: true },
            ],
          },
          Amount: { name: 'Amount', type: 'currency', permissionable: true },
          Probability: { name: 'Probability', type: 'percent', permissionable: true },
          Weighted_Amount__c: {
            name: 'Weighted_Amount__c',
            type: 'currency',
            permissionable: true,
            calculated: true,
            calculatedFormula: 'Amount * (Probability / 100)',
            formulaTreatNullNumberAsZero: true,
            formulaReturnType: 'currency',
          },
          Account_Industry__c: {
            name: 'Account_Industry__c',
            type: 'string',
            permissionable: true,
            calculated: true,
            calculatedFormula: 'Account.Industry',
            formulaReturnType: 'string',
          },
          Bad_Formula__c: {
            name: 'Bad_Formula__c',
            type: 'string',
            permissionable: true,
            calculated: true,
            calculatedFormula: '$Setup.Config__c.Secret__c',
            formulaReturnType: 'string',
          },
          CloseDate: { name: 'CloseDate', type: 'date', permissionable: true },
        },
        childRelationships: {},
      },
      Private_Note__c: {
        name: 'Private_Note__c',
        keyPrefix: 'a01',
        custom: true,
        internalSharingModel: 'None',
        grantAccessUsingHierarchies: false,
        fields: {
          Id: { name: 'Id', type: 'id', permissionable: false },
          Name: { name: 'Name', type: 'string', permissionable: false },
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
          WhatId: { name: 'WhatId', type: 'reference', permissionable: false, relationshipName: 'What', referenceTo: ['Account', 'Opportunity'], polymorphicForeignKey: true },
        },
        childRelationships: {},
      },
    },
  };

  const db = new DatabaseSync(':memory:');
  registerFormulaUdfs(db);
  db.exec(`
    CREATE TABLE User (Id TEXT PRIMARY KEY, Username TEXT, IsActive INTEGER, UserType TEXT, TimeZoneSidKey TEXT);
    INSERT INTO User VALUES ('005_owner', 'owner@acme.test', 1, 'Standard', 'America/Los_Angeles');

    CREATE TABLE Period (Id TEXT PRIMARY KEY, Type TEXT, StartDate TEXT, EndDate TEXT, Number INTEGER, FiscalYearName TEXT);

    CREATE TABLE Account (
      Id TEXT PRIMARY KEY, Name TEXT COLLATE NOCASE, Industry TEXT COLLATE NOCASE,
      AnnualRevenue REAL, Tags__c TEXT COLLATE NOCASE, CreatedDate TEXT
    );
    INSERT INTO Account VALUES ('001_1', 'Acme Corp', 'Tech', 1000000, 'VIP;Enterprise', '2026-12-04T18:00:00.000Z');
    INSERT INTO Account VALUES ('001_2', 'Beta LLC', 'Finance', 500000, 'SMB', '2026-12-01T18:00:00.000Z');

    CREATE TABLE Opportunity (
      Id TEXT PRIMARY KEY, Name TEXT COLLATE NOCASE, AccountId TEXT, StageName TEXT COLLATE NOCASE,
      Amount REAL, Probability REAL, CloseDate TEXT
    );
    INSERT INTO Opportunity VALUES ('006_1', 'Deal One', '001_1', 'Closed Won', 1000, 50, '2026-12-10');
    INSERT INTO Opportunity VALUES ('006_2', 'Deal Two', '001_1', 'Closed Won', 200, 100, '2026-12-15');
    INSERT INTO Opportunity VALUES ('006_3', 'Deal Three', '001_2', 'Prospecting', NULL, 25, '2026-12-20');

    CREATE TABLE Private_Note__c (Id TEXT PRIMARY KEY, Name TEXT);
    INSERT INTO Private_Note__c VALUES ('a01_1', 'Secret');

    CREATE TABLE Task (Id TEXT PRIMARY KEY, Subject TEXT, WhatId TEXT);
    INSERT INTO Task VALUES ('00T_1', 'Call Acme', '001_1');

    CREATE TABLE _fr_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO _fr_meta VALUES ('schema_json', '${JSON.stringify(schema).replace(/'/g, "''")}');
    INSERT INTO _fr_meta VALUES ('snapshot_synced_at', '2026-12-05T19:00:00.000Z');
    CREATE TABLE _fr_object_counts (sobject TEXT PRIMARY KEY, row_count INTEGER NOT NULL);
    INSERT INTO _fr_object_counts VALUES ('Account', 2), ('Opportunity', 3);
  `);

  buildPersonalAuthorizationTables(db, schema);
  return { db, schema };
}

const { db, schema } = buildPersonalTestDb();
const NOW = new Date('2026-12-05T20:00:00.000Z');

describe('Core Query & Describe Engine (MIT)', () => {
  it('enforces personal-mode queries, formula recalculation, cross-object formulas, and denylist blocking', () => {
    const res = compileAndExecuteSoql(
      db,
      schema,
      'SELECT Id, Name, Weighted_Amount__c, Account_Industry__c FROM Opportunity ORDER BY Id',
      { userId: '005_owner', now: NOW },
    );
    assert.equal(res.totalSize, 3);
    assert.equal(res.records[0].Weighted_Amount__c, 500);
    assert.equal(res.records[0].Account_Industry__c, 'Tech');

    assert.throws(
      () => compileAndExecuteSoql(db, schema, 'SELECT Id, SSN__c FROM Account', { userId: '005_owner' }),
      (e: unknown) => e instanceof FreeReadError && e.code === 'ACCESS_DENIED_CRUD_FLS',
    );
    assert.throws(
      () => compileAndExecuteSoql(db, schema, 'SELECT Id, Bad_Formula__c FROM Opportunity', { userId: '005_owner' }),
      (e: unknown) => e instanceof FreeReadError && e.code === 'UNSUPPORTED_FORMULA_FIELD',
    );
  });

  it('supports parent-child subqueries, multipicklist INCLUDES/EXCLUDES, TYPEOF, ROLLUP/CUBE, and SQL injection safety', () => {
    const sub = compileAndExecuteSoql(
      db,
      schema,
      "SELECT Id, Name, (SELECT Id, Amount FROM Opportunities WHERE StageName = 'Closed Won' ORDER BY Amount DESC LIMIT 1) FROM Account WHERE Id = '001_1'",
      { userId: '005_owner', now: NOW },
    );
    assert.equal((sub.records[0].Opportunities as { records: unknown[] }).records.length, 1);

    const mp = compileAndExecuteSoql(
      db,
      schema,
      "SELECT Id FROM Account WHERE Tags__c INCLUDES ('VIP;Enterprise')",
      { userId: '005_owner', now: NOW },
    );
    assert.deepEqual(mp.records.map((r) => r.Id), ['001_1']);

    const poly = compileAndExecuteSoql(
      db,
      schema,
      'SELECT Id, TYPEOF What WHEN Account THEN Name END FROM Task',
      { userId: '005_owner', now: NOW },
    );
    assert.equal((poly.records[0].What as { Name: string }).Name, 'Acme Corp');

    const rollup = compileAndExecuteSoql(
      db,
      schema,
      'SELECT StageName, COUNT(Id) cnt, SUM(Amount) totalAmt, AVG(Amount) avgAmt, GROUPING(StageName) grp FROM Opportunity GROUP BY ROLLUP(StageName)',
      { userId: '005_owner', now: NOW },
    );
    const grand = rollup.records.find((r) => r.grp === 1);
    assert.equal(grand?.cnt, 3);
    assert.equal(grand?.totalAmt, 1200);
    assert.equal(grand?.avgAmt, 600);

    const inj = compileAndExecuteSoql(
      db,
      schema,
      "SELECT Id FROM Account WHERE Name = 'Acme\\' OR 1=1 --'",
      { userId: '005_owner', now: NOW },
    );
    assert.equal(inj.totalSize, 0);
  });

  it('fails closed on InternalSharingModel=None when no multi-user sharingPolicy plugin is provided, and accepts an injected sharingPolicy', () => {
    // Force Private_Note__c sharing model to None and view_all_records=0 in _fr_user_object_perms
    db.prepare("UPDATE _fr_object_sharing_meta SET internal_sharing_model = 'None' WHERE sobject = 'Private_Note__c'").run();
    db.prepare("UPDATE _fr_user_object_perms SET view_all_records = 0 WHERE sobject = 'Private_Note__c'").run();

    const defaultRes = compileAndExecuteSoql(db, schema, 'SELECT Id FROM Private_Note__c', { userId: '005_owner' });
    assert.equal(defaultRes.totalSize, 0, 'personalSharingPolicy must fail closed on None sharing model');

    const customPolicy: SharingPolicyProvider = () => null;
    const pluginRes = compileAndExecuteSoql(
      db,
      schema,
      'SELECT Id FROM Private_Note__c',
      { userId: '005_owner' },
      undefined,
      { sharingPolicy: customPolicy },
    );
    assert.equal(pluginRes.totalSize, 1);
  });

  it('describes catalog and object metadata with denylist & formula status', () => {
    const cat = describeCatalog(db, schema, { userId: '005_owner' });
    assert.ok(cat.objects.some((o) => o.name === 'Account'));
    const acct = describeObject(db, schema, 'Account', { userId: '005_owner' });
    assert.ok(!acct.fields.some((f) => f.name === 'SSN__c'));
    const opp = describeObject(db, schema, 'Opportunity', { userId: '005_owner' }, { includePicklistValues: true });
    assert.equal(opp.fields.find((f) => f.name === 'Weighted_Amount__c')?.formulaStatus, 'supported');
    assert.equal(opp.fields.find((f) => f.name === 'Bad_Formula__c')?.formulaStatus, 'unsupported');
    assert.equal(opp.fields.find((f) => f.name === 'StageName')?.picklistValues?.length, 2);
  });
});
