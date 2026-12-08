import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteCoreStore } from '@free-read/core';
import {
  buildLocalMcpEntry,
  installMcpConfigFile,
  resolveMcpConfigTarget,
  resolveMcpConfigTargetPath,
} from '../src/cli/mcp-config-installer.ts';

describe('Local CLI install-mcp', () => {
  it('resolves target config paths for workspace, claude-code, cursor, cursor-global, claude-desktop, antigravity, and --file', () => {
    const cwd = '/tmp/ws';
    const home = '/tmp/home';
    assert.equal(resolveMcpConfigTargetPath({ cwd, homeDir: home }), '/tmp/ws/.mcp.json');
    assert.equal(resolveMcpConfigTargetPath({ client: 'claude-code', cwd, homeDir: home }), '/tmp/ws/.mcp.json');
    assert.equal(resolveMcpConfigTargetPath({ client: 'cursor', cwd, homeDir: home }), '/tmp/ws/.cursor/mcp.json');
    assert.equal(resolveMcpConfigTargetPath({ client: 'cursor-global', cwd, homeDir: home }), '/tmp/home/.cursor/mcp.json');
    assert.equal(
      resolveMcpConfigTargetPath({ client: 'claude-desktop', cwd, homeDir: home, platform: 'darwin' }),
      '/tmp/home/Library/Application Support/Claude/claude_desktop_config.json',
    );
    assert.equal(
      resolveMcpConfigTargetPath({ client: 'claude-desktop', cwd, homeDir: home, platform: 'linux' }),
      '/tmp/home/.config/Claude/claude_desktop_config.json',
    );
    assert.equal(
      resolveMcpConfigTargetPath({ client: 'antigravity', cwd, homeDir: home }),
      '/tmp/home/.gemini/antigravity/mcp_config.json',
    );
    assert.equal(
      resolveMcpConfigTargetPath({ file: './custom/mcp.json', cwd, homeDir: home }),
      '/tmp/ws/custom/mcp.json',
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ client: 'copilot', cwd, homeDir: home }),
      { targetPath: '/tmp/ws/.vscode/mcp.json', format: 'json-servers' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ client: 'github-copilot', cwd, homeDir: home }),
      { targetPath: '/tmp/ws/.vscode/mcp.json', format: 'json-servers' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ client: 'copilot-global', cwd, homeDir: home }),
      { targetPath: '/tmp/home/.copilot/mcp-config.json', format: 'json-copilot' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ client: 'vscode-global', cwd, homeDir: home, platform: 'darwin' }),
      { targetPath: '/tmp/home/Library/Application Support/Code/User/mcp.json', format: 'json-servers' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ client: 'vscode-global', cwd, homeDir: home, platform: 'linux' }),
      { targetPath: '/tmp/home/.config/Code/User/mcp.json', format: 'json-servers' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ client: 'vscode-global', cwd, homeDir: home, platform: 'win32' }),
      {
        targetPath: path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Code', 'User', 'mcp.json'),
        format: 'json-servers',
      },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ file: '/tmp/home/.config/Code/User/mcp.json', cwd, homeDir: home }),
      { targetPath: '/tmp/home/.config/Code/User/mcp.json', format: 'json-servers' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ file: '/tmp/home/.config/Code - Insiders/User/mcp.json', cwd, homeDir: home }),
      { targetPath: '/tmp/home/.config/Code - Insiders/User/mcp.json', format: 'json-servers' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ file: '/tmp/home/.copilot/mcp-config.json', cwd, homeDir: home }),
      { targetPath: '/tmp/home/.copilot/mcp-config.json', format: 'json-copilot' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ client: 'codex', cwd, homeDir: home }),
      { targetPath: '/tmp/ws/.codex/config.toml', format: 'toml-codex' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ client: 'codex-global', cwd, homeDir: home }),
      { targetPath: '/tmp/home/.codex/config.toml', format: 'toml-codex' },
    );
    assert.deepEqual(
      resolveMcpConfigTarget({ file: './custom.toml', cwd, homeDir: home }),
      { targetPath: '/tmp/ws/custom.toml', format: 'toml-codex' },
    );
    assert.throws(
      () => resolveMcpConfigTargetPath({ client: 'unknown-client', cwd, homeDir: home }),
      /Unknown --client/,
    );
  });

  it('builds entries with global vs workspace --data-dir and merges cleanly into existing JSON', () => {
    const home = '/tmp/home';
    const globalEntry = buildLocalMcpEntry({
      orgId: '00D000000000001EAA',
      dataDir: '/tmp/home/.free-read',
      homeDir: home,
      platform: 'darwin',
    });
    assert.deepEqual(globalEntry, {
      command: 'free-read',
      args: ['mcp', '--org', '00D000000000001EAA'],
    });

    const wsEntry = buildLocalMcpEntry({
      orgId: '00D000000000001EAA',
      dataDir: '/tmp/ws/.free-read',
      homeDir: home,
      useNpx: true,
      platform: 'darwin',
    });
    assert.deepEqual(wsEntry, {
      command: 'npx',
      args: ['-y', '@free-read/cli', 'mcp', '--data-dir', '/tmp/ws/.free-read', '--org', '00D000000000001EAA'],
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-install-mcp-'));
    try {
      const cfgPath = path.join(dir, '.mcp.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({ extraKey: true, mcpServers: { existing: { command: 'echo', args: ['hi'] } } }, null, 2),
      );
      installMcpConfigFile(cfgPath, 'freeread', globalEntry);
      const written = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      assert.equal(written.extraKey, true);
      const servers = written.mcpServers as Record<string, unknown>;
      assert.deepEqual(servers.existing, { command: 'echo', args: ['hi'] });
      assert.deepEqual(servers.freeread, globalEntry);

      const copilotCfgPath = path.join(dir, 'mcp-config.json');
      fs.writeFileSync(
        copilotCfgPath,
        JSON.stringify({ extraKey: 'keep', mcpServers: { existing: { type: 'local', command: 'echo', args: ['hi'], tools: ['*'] } } }, null, 2),
      );
      installMcpConfigFile(copilotCfgPath, 'freeread', globalEntry, 'json-copilot');
      const copilotWritten = JSON.parse(fs.readFileSync(copilotCfgPath, 'utf8')) as Record<string, unknown>;
      assert.equal(copilotWritten.extraKey, 'keep');
      const copilotServers = copilotWritten.mcpServers as Record<string, unknown>;
      assert.deepEqual(copilotServers.existing, { type: 'local', command: 'echo', args: ['hi'], tools: ['*'] });
      assert.deepEqual(copilotServers.freeread, { type: 'local', ...globalEntry, tools: ['*'] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds Windows-safe MCP entries (node <cliEntry>, cmd /c npx, and _npx cache fallback)', () => {
    const home = '/tmp/home';
    const defaultWinEntry = buildLocalMcpEntry({
      orgId: '00D000000000001EAA',
      dataDir: '/tmp/home/.free-read',
      homeDir: home,
      platform: 'win32',
    });
    assert.equal(defaultWinEntry.command, 'node');
    assert.equal(defaultWinEntry.args[0], path.resolve('src/cli/free-read.ts'));
    assert.deepEqual(defaultWinEntry.args.slice(1), ['mcp', '--org', '00D000000000001EAA']);

    const explicitWinEntry = buildLocalMcpEntry({
      orgId: '00D000000000001EAA',
      dataDir: '/tmp/home/.free-read',
      homeDir: home,
      platform: 'win32',
      cliEntry: 'C:\\tools\\free-read\\dist\\cli\\free-read.js',
    });
    assert.deepEqual(explicitWinEntry, {
      command: 'node',
      args: ['C:\\tools\\free-read\\dist\\cli\\free-read.js', 'mcp', '--org', '00D000000000001EAA'],
    });

    const npxWinEntry = buildLocalMcpEntry({
      orgId: '00D000000000001EAA',
      dataDir: '/tmp/ws/.free-read',
      homeDir: home,
      useNpx: true,
      platform: 'win32',
    });
    assert.deepEqual(npxWinEntry, {
      command: 'cmd',
      args: ['/c', 'npx', '-y', '@free-read/cli', 'mcp', '--data-dir', path.resolve('/tmp/ws/.free-read'), '--org', '00D000000000001EAA'],
    });

    const npxCacheFallback = buildLocalMcpEntry({
      orgId: '00D000000000001EAA',
      dataDir: '/tmp/home/.free-read',
      homeDir: home,
      platform: 'win32',
      cliEntry: 'C:\\Users\\dev\\AppData\\Local\\npm-cache\\_npx\\abc123\\node_modules\\@free-read\\cli\\dist\\cli\\free-read.js',
    });
    assert.deepEqual(npxCacheFallback, {
      command: 'cmd',
      args: ['/c', 'npx', '-y', '@free-read/cli', 'mcp', '--org', '00D000000000001EAA'],
    });
  });

  it('installs workspace MCP config end-to-end via free-read install-mcp CLI', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'freeread-cli-install-mcp-')));
    const ws = path.join(tmpRoot, 'client-ws');
    fs.mkdirSync(ws, { recursive: true });
    const cliPath = path.resolve('src/cli/free-read.ts');

    try {
      execFileSync(process.execPath, [cliPath, 'init'], { cwd: ws, encoding: 'utf8' });
      const dataDir = path.join(ws, '.free-read');
      const store = new SqliteCoreStore(path.join(dataDir, 'control-plane.sqlite'));
      await store.init();
      await store.upsertOrg({
        orgId: '00D00000000000AAAA',
        orgName: 'Client WS',
        instanceUrl: 'https://client-ws.my.salesforce.com',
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
      await store.upsertOrgMember({
        orgId: '00D00000000000AAAA',
        userId: '005OWNER',
        username: 'user@client.test',
        role: 'admin',
        createdAt: '2026-12-07T00:00:00.000Z',
      });
      await store.close();

      const out = execFileSync(process.execPath, [cliPath, 'install-mcp'], {
        cwd: ws,
        env: { ...process.env, DATA_DIR: '' },
        encoding: 'utf8',
      });
      assert.match(out, /Created MCP config/);

      const isWin = process.platform === 'win32';
      const expectedDirectCommand = isWin ? 'node' : 'free-read';
      const expectedDirectArgs = isWin
        ? [cliPath, 'mcp', '--data-dir', dataDir, '--org', '00D00000000000AAAA']
        : ['mcp', '--data-dir', dataDir, '--org', '00D00000000000AAAA'];

      const mcpJson = JSON.parse(fs.readFileSync(path.join(ws, '.mcp.json'), 'utf8')) as {
        mcpServers: { freeread: { command: string; args: string[] } };
      };
      assert.equal(mcpJson.mcpServers.freeread.command, expectedDirectCommand);
      assert.deepEqual(mcpJson.mcpServers.freeread.args, expectedDirectArgs);

      // --client cursor + --name sf-prod + --npx
      execFileSync(
        process.execPath,
        [cliPath, 'install-mcp', '--client', 'cursor', '--name', 'sf-prod', '--npx'],
        {
          cwd: ws,
          env: { ...process.env, DATA_DIR: '' },
          encoding: 'utf8',
        },
      );
      const cursorJson = JSON.parse(fs.readFileSync(path.join(ws, '.cursor', 'mcp.json'), 'utf8')) as {
        mcpServers: { 'sf-prod': { command: string; args: string[] } };
      };
      if (isWin) {
        assert.equal(cursorJson.mcpServers['sf-prod'].command, 'cmd');
        assert.deepEqual(cursorJson.mcpServers['sf-prod'].args.slice(0, 3), ['/c', 'npx', '-y']);
      } else {
        assert.equal(cursorJson.mcpServers['sf-prod'].command, 'npx');
        assert.equal(cursorJson.mcpServers['sf-prod'].args[0], '-y');
      }

      // --client copilot writes .vscode/mcp.json using "servers" + type: "stdio" and preserves existing keys
      fs.mkdirSync(path.join(ws, '.vscode'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, '.vscode', 'mcp.json'),
        JSON.stringify({ inputs: [{ id: 'x', type: 'promptString' }], servers: { other: { command: 'echo', args: [] } } }, null, 2),
      );
      execFileSync(process.execPath, [cliPath, 'install-mcp', '--client', 'copilot'], {
        cwd: ws,
        env: { ...process.env, DATA_DIR: '' },
        encoding: 'utf8',
      });
      const copilotJson = JSON.parse(fs.readFileSync(path.join(ws, '.vscode', 'mcp.json'), 'utf8')) as {
        inputs: unknown[];
        servers: {
          other: unknown;
          freeread: { type: string; command: string; args: string[] };
        };
      };
      assert.equal(copilotJson.inputs.length, 1);
      assert.ok(copilotJson.servers.other);
      assert.equal(copilotJson.servers.freeread.type, 'stdio');
      assert.equal(copilotJson.servers.freeread.command, expectedDirectCommand);
      assert.deepEqual(copilotJson.servers.freeread.args, expectedDirectArgs);

      // --client codex writes/updates .codex/config.toml preserving comments and other TOML tables
      fs.mkdirSync(path.join(ws, '.codex'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, '.codex', 'config.toml'),
        '# Codex workspace config\nmodel = "o3"\n\n[mcp_servers.other]\ncommand = "echo"\nargs = ["hi"]\n',
      );
      execFileSync(process.execPath, [cliPath, 'install-mcp', '--client', 'codex'], {
        cwd: ws,
        env: { ...process.env, DATA_DIR: '' },
        encoding: 'utf8',
      });
      // Re-run with --npx to verify in-place replacement (no duplicate [mcp_servers.freeread] section)
      execFileSync(process.execPath, [cliPath, 'install-mcp', '--client', 'codex', '--npx'], {
        cwd: ws,
        env: { ...process.env, DATA_DIR: '' },
        encoding: 'utf8',
      });
      const codexToml = fs.readFileSync(path.join(ws, '.codex', 'config.toml'), 'utf8');
      assert.match(codexToml, /# Codex workspace config/);
      assert.match(codexToml, /\[mcp_servers\.other\]/);
      assert.equal(codexToml.match(/\[mcp_servers\.freeread\]/g)?.length, 1);
      assert.match(codexToml, isWin ? /command = "cmd"/ : /command = "npx"/);
      if (isWin) {
        assert.ok(codexToml.includes('"/c", "npx"'));
      }
      assert.ok(codexToml.includes(JSON.stringify(dataDir)));

      // --client copilot-global writes $COPILOT_HOME/mcp-config.json with mcpServers + type: "local" + tools: ["*"]
      const copilotHome = path.join(tmpRoot, 'copilot-home');
      execFileSync(process.execPath, [cliPath, 'install-mcp', '--client', 'copilot-global'], {
        cwd: ws,
        env: { ...process.env, DATA_DIR: '', COPILOT_HOME: copilotHome },
        encoding: 'utf8',
      });
      const copilotGlobalJson = JSON.parse(fs.readFileSync(path.join(copilotHome, 'mcp-config.json'), 'utf8')) as {
        mcpServers: {
          freeread: { type: string; command: string; args: string[]; tools: string[] };
        };
      };
      assert.equal(copilotGlobalJson.mcpServers.freeread.type, 'local');
      assert.equal(copilotGlobalJson.mcpServers.freeread.command, expectedDirectCommand);
      assert.deepEqual(copilotGlobalJson.mcpServers.freeread.args, expectedDirectArgs);
      assert.deepEqual(copilotGlobalJson.mcpServers.freeread.tools, ['*']);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
