import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  EnvelopeCrypto,
  GenerationManager,
  SqliteCoreStore,
  SqliteQueryPool,
} from '@free-read/core';
import { findWorkspaceDataDir, loadLocalConfig, resolveLocalDataDir } from '../src/local-config.ts';
import { createLocalApp } from '../src/local-server.ts';

describe('Local Edition Workspace Segmentation (init, auto-discovery, --data-dir)', () => {
  it('resolves DATA_DIR > workspace .free-read/ ancestor > ~/.free-read without treating $HOME/.free-read as a workspace', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-ws-res-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const homeGlobal = path.join(fakeHome, '.free-read');
    const projA = path.join(fakeHome, 'clients', 'client-a');
    const projANested = path.join(projA, 'src', 'lwc');
    const projB = path.join(fakeHome, 'clients', 'client-b');

    fs.mkdirSync(homeGlobal, { recursive: true });
    fs.mkdirSync(path.join(projA, '.free-read'), { recursive: true });
    fs.mkdirSync(projANested, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    try {
      // Nested directory inside client-a finds client-a/.free-read
      assert.equal(findWorkspaceDataDir(projANested, fakeHome), path.join(projA, '.free-read'));
      assert.equal(resolveLocalDataDir({}, projANested, fakeHome), path.join(projA, '.free-read'));

      // Workspace without .free-read skips $HOME/.free-read during workspace walk and falls back to global
      assert.equal(findWorkspaceDataDir(projB, fakeHome), null);
      assert.equal(resolveLocalDataDir({}, projB, fakeHome), homeGlobal);

      // Explicit DATA_DIR overrides workspace discovery
      const customDir = path.join(tmpRoot, 'explicit-dir');
      assert.equal(resolveLocalDataDir({ DATA_DIR: customDir }, projANested, fakeHome), customDir);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('initializes isolated workspaces via free-read init, updates .gitignore idempotently, and respects --data-dir', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-ws-cli-'));
    const wsA = path.join(tmpRoot, 'client-a');
    const wsANested = path.join(wsA, 'force-app', 'main');
    const wsB = path.join(tmpRoot, 'client-b');
    fs.mkdirSync(path.join(wsA, '.git'), { recursive: true });
    fs.mkdirSync(wsANested, { recursive: true });
    fs.mkdirSync(wsB, { recursive: true });
    fs.writeFileSync(path.join(wsB, '.gitignore'), 'node_modules/\n', 'utf8');

    const cliPath = path.resolve('src/cli/free-read.ts');
    try {
      // 1. Initialize workspace A (creates .gitignore with .free-read/)
      execFileSync(process.execPath, [cliPath, 'init'], { cwd: wsA, encoding: 'utf8' });
      const dataA = path.join(wsA, '.free-read');
      assert.ok(fs.existsSync(path.join(dataA, 'control-plane.sqlite')));
      assert.ok(fs.existsSync(path.join(dataA, '.master-key')));
      assert.ok(fs.existsSync(path.join(dataA, '.local-token')));
      assert.equal(fs.readFileSync(path.join(wsA, '.gitignore'), 'utf8'), '.free-read/\n');

      // Re-running init is idempotent on .gitignore
      execFileSync(process.execPath, [cliPath, 'init'], { cwd: wsA, encoding: 'utf8' });
      assert.equal(fs.readFileSync(path.join(wsA, '.gitignore'), 'utf8'), '.free-read/\n');

      // 2. Initialize workspace B (appends .free-read/ to existing .gitignore)
      execFileSync(process.execPath, [cliPath, 'init'], { cwd: wsB, encoding: 'utf8' });
      const dataB = path.join(wsB, '.free-read');
      assert.equal(fs.readFileSync(path.join(wsB, '.gitignore'), 'utf8'), 'node_modules/\n.free-read/\n');

      // Distinct secrets per workspace
      assert.notEqual(
        fs.readFileSync(path.join(dataA, '.master-key'), 'utf8'),
        fs.readFileSync(path.join(dataB, '.master-key'), 'utf8'),
      );

      // 3. Seed distinct orgs into workspace A and workspace B
      const storeA = new SqliteCoreStore(path.join(dataA, 'control-plane.sqlite'));
      await storeA.init();
      await storeA.upsertOrg({
        orgId: '00D00000000000AAAA',
        orgName: 'Client A Org',
        instanceUrl: 'https://client-a.my.salesforce.com',
        isSandbox: false,
        status: 'active',
        shardId: 'local',
        activeGeneration: 1,
        syncSchedule: 'daily',
        syncHourUtc: 4,
        syncMode: 'full',
        syncConfig: { objectAllowlist: ['Account'], fieldDenylist: {}, customObjectHierarchyOverrides: {} },
        createdAt: '2026-12-07T00:00:00.000Z',
      });
      await storeA.close();

      const storeB = new SqliteCoreStore(path.join(dataB, 'control-plane.sqlite'));
      await storeB.init();
      await storeB.upsertOrg({
        orgId: '00D00000000000BBBB',
        orgName: 'Client B Org',
        instanceUrl: 'https://client-b.my.salesforce.com',
        isSandbox: false,
        status: 'active',
        shardId: 'local',
        activeGeneration: 1,
        syncSchedule: 'daily',
        syncHourUtc: 4,
        syncMode: 'full',
        syncConfig: { objectAllowlist: ['Contact'], fieldDenylist: {}, customObjectHierarchyOverrides: {} },
        createdAt: '2026-12-07T00:00:00.000Z',
      });
      await storeB.close();

      // Auto-discovery from nested dir inside workspace A reads Client A Org and includes --data-dir in stdio snippet
      const statusA = execFileSync(process.execPath, [cliPath, 'status'], {
        cwd: wsANested,
        env: { ...process.env, DATA_DIR: '' },
        encoding: 'utf8',
      });
      assert.match(statusA, /Client A Org/);
      assert.ok(!statusA.includes('Client B Org'));
      assert.ok(statusA.includes(dataA));
      assert.match(statusA, /"--data-dir"/);

      // --data-dir overrides workspace discovery even when running inside workspace A
      const statusB = execFileSync(process.execPath, [cliPath, 'status', '--data-dir', dataB], {
        cwd: wsANested,
        env: { ...process.env, DATA_DIR: '' },
        encoding: 'utf8',
      });
      assert.match(statusB, /Client B Org/);
      assert.ok(!statusB.includes('Client A Org'));

      // 4. Web API /api/local/mcp-config also includes --data-dir when using a workspace DATA_DIR
      const cfg = loadLocalConfig({ DATA_DIR: dataA, PORT: '8091' });
      const store = new SqliteCoreStore(path.join(dataA, 'control-plane.sqlite'));
      await store.init();
      const pool = new SqliteQueryPool({ poolSize: 1 });
      const gm = new GenerationManager(dataA, pool, { retainPreviousGenerations: 1 });
      const ec = new EnvelopeCrypto(cfg.encryptionMasterKeys, cfg.currentKeyVersion);
      try {
        const app = createLocalApp({
          config: cfg,
          store,
          pool,
          generationManager: gm,
          envelopeCrypto: ec,
        });
        const res = await app.request('/api/local/mcp-config', { headers: { Host: '127.0.0.1:8091' } });
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          dataDir: string;
          stdioConfig: { mcpServers: { freeread: { args: string[] } } };
        };
        assert.equal(body.dataDir, dataA);
        assert.deepEqual(body.stdioConfig.mcpServers.freeread.args, [
          '-y',
          '@free-read/cli',
          'mcp',
          '--data-dir',
          dataA,
          '--org',
          '00D00000000000AAAA',
        ]);
      } finally {
        await pool.close();
        await store.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
