import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type McpClientTarget =
  | 'workspace'
  | 'claude-code'
  | 'cursor'
  | 'cursor-global'
  | 'claude-desktop'
  | 'antigravity'
  | 'copilot'
  | 'github-copilot'
  | 'copilot-global'
  | 'vscode-global'
  | 'codex'
  | 'codex-global';

export type McpConfigFormat = 'json-mcpServers' | 'json-servers' | 'json-copilot' | 'toml-codex';

export interface McpServerEntry {
  command: string;
  args: string[];
}

export function resolveMcpConfigTarget(options: {
  client?: string;
  file?: string;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}): { targetPath: string; format: McpConfigFormat } {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const platform = options.platform ?? process.platform;

  if (options.file && options.file.trim()) {
    const resolved = path.resolve(cwd, options.file.trim());
    const normalized = resolved.replace(/\\/g, '/');
    const format: McpConfigFormat = resolved.endsWith('.toml')
      ? 'toml-codex'
      : normalized.endsWith('/.vscode/mcp.json') || /\/Code(?: - Insiders)?\/User\/mcp\.json$/i.test(normalized)
        ? 'json-servers'
        : normalized.endsWith('/mcp-config.json')
          ? 'json-copilot'
          : 'json-mcpServers';
    return { targetPath: resolved, format };
  }

  const client = (options.client ?? 'workspace').trim().toLowerCase();
  switch (client) {
    case 'workspace':
    case 'claude-code':
      return { targetPath: path.join(cwd, '.mcp.json'), format: 'json-mcpServers' };
    case 'cursor':
      return { targetPath: path.join(cwd, '.cursor', 'mcp.json'), format: 'json-mcpServers' };
    case 'cursor-global':
      return { targetPath: path.join(homeDir, '.cursor', 'mcp.json'), format: 'json-mcpServers' };
    case 'claude-desktop': {
      const targetPath =
        platform === 'darwin'
          ? path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
          : platform === 'win32'
            ? path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
            : path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');
      return { targetPath, format: 'json-mcpServers' };
    }
    case 'antigravity':
      return { targetPath: path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'), format: 'json-mcpServers' };
    case 'copilot':
    case 'github-copilot':
      return { targetPath: path.join(cwd, '.vscode', 'mcp.json'), format: 'json-servers' };
    case 'copilot-global': {
      const copilotHome = process.env.COPILOT_HOME?.trim()
        ? path.resolve(process.env.COPILOT_HOME.trim())
        : path.join(homeDir, '.copilot');
      return { targetPath: path.join(copilotHome, 'mcp-config.json'), format: 'json-copilot' };
    }
    case 'vscode-global': {
      const targetPath =
        platform === 'darwin'
          ? path.join(homeDir, 'Library', 'Application Support', 'Code', 'User', 'mcp.json')
          : platform === 'win32'
            ? path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Code', 'User', 'mcp.json')
            : path.join(homeDir, '.config', 'Code', 'User', 'mcp.json');
      return { targetPath, format: 'json-servers' };
    }
    case 'codex':
      return { targetPath: path.join(cwd, '.codex', 'config.toml'), format: 'toml-codex' };
    case 'codex-global':
      return { targetPath: path.join(homeDir, '.codex', 'config.toml'), format: 'toml-codex' };
    default:
      throw new Error(
        `Unknown --client '${client}'. Expected one of: workspace, claude-code, cursor, cursor-global, claude-desktop, antigravity, copilot, copilot-global, vscode-global, codex, codex-global (or pass --file <path>).`,
      );
  }
}

export function resolveMcpConfigTargetPath(options: {
  client?: string;
  file?: string;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
}): string {
  return resolveMcpConfigTarget(options).targetPath;
}

export function buildLocalMcpEntry(options: {
  orgId: string;
  dataDir: string;
  homeDir?: string;
  useNpx?: boolean;
  platform?: NodeJS.Platform;
  cliEntry?: string;
}): McpServerEntry {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const isCustomDataDir = path.resolve(options.dataDir) !== path.resolve(homeDir, '.free-read');
  const mcpArgs = [
    'mcp',
    ...(isCustomDataDir ? ['--data-dir', path.resolve(options.dataDir)] : []),
    '--org',
    options.orgId,
  ];
  const platform = options.platform ?? process.platform;
  const buildNpxEntry = (): McpServerEntry =>
    platform === 'win32'
      ? { command: 'cmd', args: ['/c', 'npx', '-y', '@free-read/cli', ...mcpArgs] }
      : { command: 'npx', args: ['-y', '@free-read/cli', ...mcpArgs] };

  if (options.useNpx) {
    return buildNpxEntry();
  }
  if (platform === 'win32') {
    const currentFile = fileURLToPath(import.meta.url);
    const cliEntry =
      options.cliEntry ??
      path.resolve(path.dirname(currentFile), `free-read${path.extname(currentFile) || '.js'}`);
    if (/[\\/]_npx[\\/]/.test(cliEntry)) {
      return buildNpxEntry();
    }
    return {
      command: 'node',
      args: [cliEntry, ...mcpArgs],
    };
  }
  return {
    command: 'free-read',
    args: mcpArgs,
  };
}

export function installMcpConfigFile(
  targetPath: string,
  serverName: string,
  entry: McpServerEntry,
  format: McpConfigFormat = 'json-mcpServers',
): { targetPath: string; serverName: string; entry: McpServerEntry; format: McpConfigFormat; created: boolean } {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const created = !fs.existsSync(targetPath);

  if (format === 'toml-codex') {
    const existing = created ? '' : fs.readFileSync(targetPath, 'utf8');
    const updated = upsertCodexTomlSection(existing, serverName, entry);
    fs.writeFileSync(targetPath, updated, 'utf8');
    return { targetPath, serverName, entry, format, created };
  }

  let doc: Record<string, unknown> = {};
  if (!created) {
    const raw = fs.readFileSync(targetPath, 'utf8').trim();
    if (raw) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(
          `Existing MCP config '${targetPath}' is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Existing MCP config '${targetPath}' must be a JSON object.`);
      }
      doc = parsed as Record<string, unknown>;
    }
  }

  const rootKey = format === 'json-servers' ? 'servers' : 'mcpServers';
  const existingServers =
    doc[rootKey] && typeof doc[rootKey] === 'object' && !Array.isArray(doc[rootKey])
      ? (doc[rootKey] as Record<string, unknown>)
      : {};

  const formattedEntry =
    format === 'json-servers'
      ? { type: 'stdio', ...entry }
      : format === 'json-copilot'
        ? { type: 'local', ...entry, tools: ['*'] }
        : entry;
  doc[rootKey] = {
    ...existingServers,
    [serverName]: formattedEntry,
  };

  fs.writeFileSync(targetPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return { targetPath, serverName, entry, format, created };
}

function formatTomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function upsertCodexTomlSection(existing: string, serverName: string, entry: McpServerEntry): string {
  const key = formatTomlKey(serverName);
  const headerLine = `[mcp_servers.${key}]`;
  const blockLines = [
    headerLine,
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(', ')}]`,
  ];

  // Also strip any sub-table under [mcp_servers.<key>.*] if replacing, or just replace the section itself
  const bareMatchNames = new Set([headerLine, `[mcp_servers.${JSON.stringify(serverName)}]`, `[mcp_servers.${serverName}]`]);

  if (!existing.trim()) {
    return `${blockLines.join('\n')}\n`;
  }

  const lines = existing.split(/\r?\n/);
  const out: string[] = [];
  let skipping = false;
  let replaced = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('[')) {
      if (skipping) {
        // Stop skipping when a non-subtable section starts
        if (!trimmed.startsWith(`[mcp_servers.${key}.`) && !trimmed.startsWith(`[mcp_servers.${JSON.stringify(serverName)}.`)) {
          skipping = false;
        }
      }
      if (bareMatchNames.has(trimmed)) {
        if (!replaced) {
          out.push(...blockLines);
          replaced = true;
        }
        skipping = true;
        continue;
      }
    }
    if (!skipping) {
      out.push(lines[i]);
    }
  }

  if (!replaced) {
    while (out.length > 0 && out[out.length - 1] === '') {
      out.pop();
    }
    if (out.length > 0) out.push('');
    out.push(...blockLines);
  }

  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }
  return `${out.join('\n')}\n`;
}
