import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteCoreStore } from '@free-read/core';
import { isNoisySystemSObject, listSalesforceObjects } from '../src/auth/local-sfdc-auth.ts';

describe('Local CLI Onboarding Discovery (orgs, objects, status --json, INSTALL.md)', () => {
  it('filters noisy Salesforce metadata tables and sorts allowlist -> starter -> custom -> standard', async () => {
    assert.equal(isNoisySystemSObject('AccountShare'), true);
    assert.equal(isNoisySystemSObject('AccountHistory'), true);
    assert.equal(isNoisySystemSObject('OpportunityFeed'), true);
    assert.equal(isNoisySystemSObject('Settings__mdt'), true);
    assert.equal(isNoisySystemSObject('Account'), false);
    assert.equal(isNoisySystemSObject('Invoice__c'), false);

    const mockFetch: typeof fetch = async () =>
      Response.json({
        sobjects: [
          { name: 'Account', label: 'Account', custom: false, keyPrefix: '001', queryable: true, retrieveable: true },
          { name: 'AccountShare', label: 'Account Share', custom: false, keyPrefix: '00r', queryable: true, retrieveable: true },
          { name: 'AccountHistory', label: 'Account History', custom: false, keyPrefix: null, queryable: true, retrieveable: true },
          { name: 'ApexClass', label: 'Apex Class', custom: false, keyPrefix: '01p', queryable: true, retrieveable: true },
          { name: 'Config__mdt', label: 'Config', custom: true, keyPrefix: 'm00', queryable: true, retrieveable: true },
          { name: 'Product2', label: 'Product', custom: false, keyPrefix: '01t', queryable: true, retrieveable: true },
          { name: 'Invoice__c', label: 'Invoice', custom: true, keyPrefix: 'a01', queryable: true, retrieveable: true },
          { name: 'HiddenObj__c', label: 'Hidden', custom: true, keyPrefix: 'a02', queryable: false, retrieveable: false },
          { name: 'Quote', label: 'Quote', custom: false, keyPrefix: '0Q0', queryable: true, retrieveable: true },
        ],
      });

    const allFiltered = await listSalesforceObjects('https://acme.my.salesforce.com', 'tok', {
      fetchFn: mockFetch,
      currentAllowlist: ['Account', 'Product2'],
    });
    assert.deepEqual(
      allFiltered.map((o) => o.name),
      ['Account', 'Product2', 'Invoice__c', 'Quote'],
    );
    assert.equal(allFiltered[0].inAllowlist, true);
    assert.equal(allFiltered[2].custom, true);

    const customOnly = await listSalesforceObjects('https://acme.my.salesforce.com', 'tok', {
      fetchFn: mockFetch,
      customOnly: true,
    });
    assert.deepEqual(
      customOnly.map((o) => o.name),
      ['Invoice__c'],
    );

    const searched = await listSalesforceObjects('https://acme.my.salesforce.com', 'tok', {
      fetchFn: mockFetch,
      search: 'quot',
    });
    assert.deepEqual(
      searched.map((o) => o.name),
      ['Quote'],
    );
  });

  it('supports orgs --json, status --json, and objects set/add/remove in workspace store', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-onboard-cli-')));
    const ws = path.join(tmpRoot, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const cliPath = path.resolve('src/cli/free-read.ts');

    try {
      execFileSync(process.execPath, [cliPath, 'init'], { cwd: ws, encoding: 'utf8' });
      const dataDir = path.join(ws, '.free-read');
      const store = new SqliteCoreStore(path.join(dataDir, 'control-plane.sqlite'));
      await store.init();
      await store.upsertOrg({
        orgId: '00D000000000001EAA',
        orgName: 'Pixeltag Main',
        instanceUrl: 'https://pixeltag.my.salesforce.com',
        isSandbox: false,
        status: 'active',
        shardId: 'local',
        activeGeneration: 1,
        syncSchedule: 'daily',
        syncHourUtc: 4,
        syncMode: 'full',
        syncConfig: { objectAllowlist: ['Account', 'Contact'], fieldDenylist: {}, customObjectHierarchyOverrides: {} },
        createdAt: '2026-12-07T00:00:00.000Z',
      });
      await store.upsertOrgMember({
        orgId: '00D000000000001EAA',
        userId: '005OWNER',
        username: 'jp@pixeltag.io',
        role: 'admin',
        createdAt: '2026-12-07T00:00:00.000Z',
      });
      await store.close();

      const orgsJson = JSON.parse(
        execFileSync(process.execPath, [cliPath, 'orgs', '--json'], {
          cwd: ws,
          env: { ...process.env, DATA_DIR: '' },
          encoding: 'utf8',
        }),
      ) as { dataDir: string; connectedOrgs: Array<{ orgId: string; orgName: string }> };
      assert.equal(orgsJson.dataDir, dataDir);
      assert.equal(orgsJson.connectedOrgs[0].orgName, 'Pixeltag Main');

      const setJson = JSON.parse(
        execFileSync(process.execPath, [cliPath, 'objects', 'set', 'Account,Opportunity,Invoice__c', '--json'], {
          cwd: ws,
          env: { ...process.env, DATA_DIR: '' },
          encoding: 'utf8',
        }),
      ) as { objectAllowlist: string[] };
      assert.deepEqual(setJson.objectAllowlist, ['Account', 'Opportunity', 'Invoice__c']);

      const addJson = JSON.parse(
        execFileSync(process.execPath, [cliPath, 'objects', 'add', 'Quote,account', '--json'], {
          cwd: ws,
          env: { ...process.env, DATA_DIR: '' },
          encoding: 'utf8',
        }),
      ) as { objectAllowlist: string[] };
      assert.deepEqual(addJson.objectAllowlist, ['Account', 'Opportunity', 'Invoice__c', 'Quote']);

      const removeJson = JSON.parse(
        execFileSync(process.execPath, [cliPath, 'objects', 'remove', 'opportunity', '--json'], {
          cwd: ws,
          env: { ...process.env, DATA_DIR: '' },
          encoding: 'utf8',
        }),
      ) as { objectAllowlist: string[] };
      assert.deepEqual(removeJson.objectAllowlist, ['Account', 'Invoice__c', 'Quote']);

      const statusJson = JSON.parse(
        execFileSync(process.execPath, [cliPath, 'status', '--json'], {
          cwd: ws,
          env: { ...process.env, DATA_DIR: '' },
          encoding: 'utf8',
        }),
      ) as {
        isWorkspaceCustom: boolean;
        orgs: Array<{ objectAllowlist: string[] }>;
        stdioConfig: { mcpServers: { freeread: { args: string[] } } };
      };
      assert.equal(statusJson.isWorkspaceCustom, true);
      assert.deepEqual(statusJson.orgs[0].objectAllowlist, ['Account', 'Invoice__c', 'Quote']);
      assert.ok(statusJson.stdioConfig.mcpServers.freeread.args.includes('--data-dir'));

      // Verify INSTALL.md contains all key agent onboarding commands
      const installMd = fs.readFileSync(path.resolve('../../INSTALL.md'), 'utf8');
      for (const cmd of [
        'free-read init',
        'free-read orgs --json',
        'free-read login',
        'free-read objects list --json',
        'free-read objects set',
        'free-read sync',
        'free-read install-mcp',
      ]) {
        assert.ok(installMd.includes(cmd), `INSTALL.md must include '${cmd}'`);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
