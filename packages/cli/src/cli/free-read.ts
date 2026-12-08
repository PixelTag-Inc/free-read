#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { serve } from '@hono/node-server';
import {
  AuditLogger,
  EnvelopeCrypto,
  FreeReadToolService,
  GenerationManager,
  MetricsRegistry,
  NoopQueryGate,
  SalesforcePersonalSnapshotSource,
  SqliteCoreStore,
  SqliteQueryPool,
  SyncCoordinator,
  type OrgRecord,
} from '@free-read/core';
import { loadLocalConfig, rotateLocalBearerToken } from '../local-config.ts';
import { createLocalApp } from '../local-server.ts';
import { resolveLocalOrgAndOwner, startLocalStdioMcpServer } from '../mcp/stdio.ts';
import { LocalSyncScheduler } from '../sync/scheduler.ts';
import {
  buildLocalMcpEntry,
  installMcpConfigFile,
  resolveMcpConfigTarget,
} from './mcp-config-installer.ts';
import {
  connectViaSfCli,
  listSalesforceObjects,
  listSfCliOrgs,
  openBrowserUrl,
  resolveLocalAccessToken,
  startOAuthPkceFlow,
  type LocalConnectionResult,
  type LocalCredentialSecret,
} from '../auth/local-sfdc-auth.ts';

const STARTER_OBJECT_PRESET = ['Account', 'Contact', 'Opportunity', 'Lead', 'Case', 'Task', 'Event'];

function printHelp(): void {
  process.stdout.write(`free-read — Local Salesforce-to-SQLite Snapshot & MCP Service (MIT)

Usage:
  free-read <command> [options]

Quick Start:
  1. free-read init                        (Optional) Create isolated ./.free-read/ in this workspace
  2. free-read login                       Connect Salesforce org (sf CLI or OAuth PKCE)
  3. free-read sync                        Download personal snapshot locally
  4. free-read mcp                         Run stdio MCP server (for Claude, Cursor, etc.)
     free-read serve [--open]              Run localhost Web UI + HTTP MCP on 127.0.0.1

Data Directory Precedence (for workspace segmentation):
  --data-dir <path> > $DATA_DIR > ./.free-read/ (walks up to workspace root) > ~/.free-read/

Commands:
  init        [--dir <path>] [--no-gitignore]
  orgs        [--json]
  login       [--sf-org <alias>] [--sandbox] [--instance-url <url>] [--client-id <id>] [--objects Account,Contact,...]
  objects     <list|set|add|remove> [...]
  sync        [--org <orgIdOrName>] [--mode full|incremental] [--objects Account,Contact,...]
  mcp         [--org <orgIdOrName>]
  install-mcp [--client workspace|claude-code|cursor|cursor-global|claude-desktop|antigravity|copilot|copilot-global|vscode-global|codex|codex-global] [--file <path>] [--org <orgIdOrName>] [--name freeread] [--npx]
  serve       [--port 8080] [--open] [--no-scheduler]
  query       "<SOQL>" [--org <orgIdOrName>] [--page-size 200] [--json]
  describe    [sObject] [--org <orgIdOrName>] [--picklists]
  status      [--json]
  token       [--rotate]
  purge       --org <orgIdOrName> --yes

Global Options:
  --data-dir <path>                        Explicitly isolate snapshots/keys/db to <path>
`);
}

async function openLocalRuntime(options?: { poolSize?: number }) {
  const config = loadLocalConfig(process.env);
  const envelopeCrypto = new EnvelopeCrypto(config.encryptionMasterKeys, config.currentKeyVersion);
  const store = new SqliteCoreStore(path.join(config.dataDir, 'control-plane.sqlite'));
  await store.init();
  const pool = new SqliteQueryPool({
    poolSize: options?.poolSize ?? config.queryPoolSize,
    timeoutMs: config.queryTimeoutMs,
    maxConcurrentPerOrg: config.maxConcurrentQueriesPerOrg,
    mmapSizeBytes: config.mmapSizeBytes,
  });
  const gm = new GenerationManager(config.dataDir, pool, { retainPreviousGenerations: 1 });
  for (const org of await store.listOrgs()) {
    if (org.activeGeneration > 0) {
      gm.registerInitial(org.orgId, org.activeGeneration);
    }
  }
  return { config, envelopeCrypto, store, pool, gm };
}

async function persistConnection(
  store: SqliteCoreStore,
  envelopeCrypto: EnvelopeCrypto,
  conn: LocalConnectionResult,
  objectAllowlist?: string[],
): Promise<OrgRecord> {
  const nowIso = new Date().toISOString();
  const existing = await store.getOrg(conn.identity.orgId);
  const allowlist = objectAllowlist?.length
    ? objectAllowlist
    : existing?.syncConfig.objectAllowlist ?? [...STARTER_OBJECT_PRESET];

  const org: OrgRecord = existing
    ? {
        ...existing,
        orgName: conn.identity.orgName,
        instanceUrl: conn.identity.instanceUrl,
        isSandbox: conn.identity.isSandbox,
        syncConfig: { ...existing.syncConfig, objectAllowlist: allowlist },
      }
    : {
        orgId: conn.identity.orgId,
        orgName: conn.identity.orgName,
        instanceUrl: conn.identity.instanceUrl,
        isSandbox: conn.identity.isSandbox,
        status: 'claimed',
        shardId: 'local',
        activeGeneration: 0,
        syncSchedule: 'daily',
        syncHourUtc: 4,
        syncMode: 'full',
        syncConfig: {
          objectAllowlist: allowlist,
          fieldDenylist: {},
          customObjectHierarchyOverrides: {},
        },
        createdAt: nowIso,
      };

  await store.upsertOrg(org);
  await store.upsertOrgMember({
    orgId: conn.identity.orgId,
    userId: conn.identity.userId,
    username: conn.identity.username,
    email: conn.identity.email ?? null,
    role: 'admin',
    createdAt: nowIso,
  });

  const enc = envelopeCrypto.encryptSecret(JSON.stringify(conn.secretPayload), conn.identity.orgId);
  await store.upsertOrgCredentials({
    orgId: conn.identity.orgId,
    authMode: conn.authMode,
    encryptedSecretBlob: enc.blob,
    keyVersion: enc.keyVersion,
    preflightStatus: 'pending',
  });
  return org;
}

async function cmdLogin(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      'sf-org': { type: 'string' },
      sandbox: { type: 'boolean', default: false },
      'instance-url': { type: 'string' },
      'client-id': { type: 'string' },
      objects: { type: 'string' },
    },
  });

  const { config, envelopeCrypto, store, pool } = await openLocalRuntime({ poolSize: 1 });
  try {
    const objectAllowlist = parsed.values.objects
      ?.split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    let conn: LocalConnectionResult;
    const explicitSfOrg = parsed.values['sf-org'];
    if (explicitSfOrg) {
      conn = await connectViaSfCli(explicitSfOrg);
    } else if (!parsed.values.sandbox && !parsed.values['instance-url'] && !parsed.values['client-id']) {
      const sfOrgs = await listSfCliOrgs();
      const preferred = sfOrgs.find((o) => o.isDefault) ?? sfOrgs[0];
      if (preferred && sfOrgs.length === 1) {
        process.stderr.write(
          `[free-read] Found sf CLI org '${preferred.alias || preferred.username}' (${preferred.orgId}). Reusing session...\n`,
        );
        conn = await connectViaSfCli(preferred.alias || preferred.username);
      } else {
        if (sfOrgs.length > 1) {
          process.stderr.write('[free-read] Multiple sf CLI orgs detected; pass --sf-org <alias> to select one directly, or continuing with OAuth PKCE browser login:\n');
          for (const o of sfOrgs) {
            process.stderr.write(`  - ${o.alias ?? o.username} (${o.orgId}) ${o.instanceUrl}\n`);
          }
        }
        const flow = await startOAuthPkceFlow({
          loginUrl: 'https://login.salesforce.com',
          clientId: config.localSfdcClientId,
        });
        process.stderr.write(`[free-read] Open this URL in your browser to authenticate:\n${flow.authorizeUrl}\n`);
        await openBrowserUrl(flow.authorizeUrl);
        conn = await flow.waitForCompletion;
      }
    } else {
      const loginUrl = parsed.values['instance-url']
        ? parsed.values['instance-url']
        : parsed.values.sandbox
          ? 'https://test.salesforce.com'
          : 'https://login.salesforce.com';
      const flow = await startOAuthPkceFlow({
        loginUrl,
        clientId: parsed.values['client-id'] || config.localSfdcClientId,
      });
      process.stderr.write(`[free-read] Open this URL in your browser to authenticate:\n${flow.authorizeUrl}\n`);
      await openBrowserUrl(flow.authorizeUrl);
      conn = await flow.waitForCompletion;
    }

    const org = await persistConnection(store, envelopeCrypto, conn, objectAllowlist);
    const source = new SalesforcePersonalSnapshotSource();
    const preflight = await source.preflight({
      orgId: org.orgId,
      instanceUrl: org.instanceUrl,
      accessToken: conn.accessToken,
      objectAllowlist: org.syncConfig.objectAllowlist,
      syncScope: 'personal',
      ownerUserId: conn.identity.userId,
    });
    const creds = (await store.getOrgCredentials(org.orgId))!;
    await store.upsertOrgCredentials({
      ...creds,
      preflightStatus: preflight.ok ? 'passed' : 'failed',
      preflightCheckedAt: new Date().toISOString(),
    });

    process.stdout.write(
      `Connected ${org.orgName} (${org.orgId}) as ${conn.identity.username} via ${conn.authMode}.\n` +
        `Preflight: ${preflight.ok ? 'PASSED' : 'FAILED'}\n` +
        `Next: run "free-read sync --org ${org.orgId}"\n`,
    );
  } finally {
    await pool.close();
    await store.close();
  }
}

async function cmdSync(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      org: { type: 'string' },
      mode: { type: 'string' },
      objects: { type: 'string' },
    },
  });

  const { envelopeCrypto, store, pool, gm } = await openLocalRuntime({ poolSize: 2 });
  try {
    const { orgId } = await resolveLocalOrgAndOwner(store, parsed.values.org);
    const org = (await store.getOrg(orgId))!;
    const creds = await store.getOrgCredentials(orgId);
    if (!creds) {
      throw new Error(`No credentials stored for org '${orgId}'. Run "free-read login".`);
    }

    const objectAllowlist = parsed.values.objects
      ? parsed.values.objects.split(',').map((s) => s.trim()).filter(Boolean)
      : org.syncConfig.objectAllowlist;

    if (parsed.values.objects) {
      await store.upsertOrg({
        ...org,
        syncConfig: { ...org.syncConfig, objectAllowlist },
      });
    }

    const secret = JSON.parse(
      envelopeCrypto.decryptSecret(creds.encryptedSecretBlob, orgId, creds.keyVersion),
    ) as LocalCredentialSecret;
    const { accessToken, instanceUrl } = await resolveLocalAccessToken(
      creds.authMode,
      secret,
      org.instanceUrl,
    );

    const modeKind = parsed.values.mode === 'incremental' ? 'incremental' : parsed.values.mode === 'full' ? 'full' : org.syncMode;
    const source = new SalesforcePersonalSnapshotSource();
    const coordinator = new SyncCoordinator({
      source,
      generationManager: gm,
      manualCooldownMs: 0,
    });

    process.stderr.write(`[free-read] Syncing ${org.orgName} (${orgId}) [${modeKind}, personal scope]...\n`);
    const summary = await coordinator.runSync(
      {
        orgId,
        instanceUrl,
        accessToken,
        objectAllowlist,
        fieldDenylist: org.syncConfig.fieldDenylist,
        customObjectHierarchyOverrides: org.syncConfig.customObjectHierarchyOverrides,
        syncScope: 'personal',
        ownerUserId: secret.userId,
        ownerUserMeta: {
          username: secret.username,
          timeZoneSidKey: secret.timeZoneSidKey,
          profileName: secret.profileName,
        },
      },
      { kind: modeKind, trigger: 'manual' },
    );

    await store.recordSyncRun({
      runId: summary.runId,
      orgId: summary.orgId,
      generationId: summary.generationId,
      mode: summary.mode,
      status: summary.status,
      startedAt: summary.startedAt,
      finishedAt: summary.finishedAt,
      rowCount: summary.rowCount,
      dbSizeBytes: summary.dbSizeBytes,
      schemaDiffJson: JSON.stringify(summary.schemaDiff),
      warningsJson: JSON.stringify(summary.warnings),
      errorJson: summary.error ? JSON.stringify({ message: summary.error }) : null,
    });
    if (summary.status === 'succeeded') {
      await store.updateOrgGeneration(orgId, summary.generationId, summary.finishedAt);
      process.stdout.write(
        `Sync succeeded: gen-${summary.generationId}, ${summary.rowCount} rows, ${(summary.dbSizeBytes / (1024 * 1024)).toFixed(2)} MB.\n`,
      );
    } else {
      throw new Error(summary.error || 'Sync failed');
    }
  } finally {
    await pool.close();
    await store.close();
  }
}

async function cmdMcp(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: { org: { type: 'string' } },
  });
  const { config, store, pool, gm } = await openLocalRuntime({ poolSize: 2 });
  const handle = await startLocalStdioMcpServer({
    config,
    store,
    pool,
    generationManager: gm,
    orgSelector: parsed.values.org,
  });

  if (process.stdin.isTTY) {
    const org = await store.getOrg(handle.orgId);
    const activeGen = org?.activeGeneration ?? 0;
    process.stderr.write(
      `[free-read] MCP stdio server running for org ${handle.orgId} (data: ${config.dataDir}, gen: ${activeGen}).\n`,
    );
    if (activeGen === 0) {
      process.stderr.write(
        `[free-read] Warning: no snapshot synced yet — run "free-read sync" first.\n`,
      );
    }
    process.stderr.write(
      `[free-read] Waiting for JSON-RPC on stdin (Ctrl+C to stop). Run "free-read install-mcp" so your AI client auto-starts this server.\n`,
    );
  }

  const shutdown = async () => {
    await handle.close();
    await pool.close();
    await store.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.stdin.on('end', () => void shutdown());
}

async function cmdInstallMcp(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      client: { type: 'string', default: 'workspace' },
      file: { type: 'string' },
      org: { type: 'string' },
      name: { type: 'string', default: 'freeread' },
      npx: { type: 'boolean', default: false },
    },
  });

  const { config, store, pool } = await openLocalRuntime({ poolSize: 1 });
  try {
    const { orgId } = await resolveLocalOrgAndOwner(store, parsed.values.org);
    const { targetPath, format } = resolveMcpConfigTarget({
      client: parsed.values.client,
      file: parsed.values.file,
    });
    const entry = buildLocalMcpEntry({
      orgId,
      dataDir: config.dataDir,
      useNpx: parsed.values.npx,
    });
    const res = installMcpConfigFile(targetPath, parsed.values.name || 'freeread', entry, format);
    process.stdout.write(
      `${res.created ? 'Created' : 'Updated'} MCP config at ${res.targetPath}\n` +
        `Server '${res.serverName}': ${res.entry.command} ${res.entry.args.join(' ')}\n` +
        `Reload or restart your AI client so it auto-starts free-read on demand.\n`,
    );
  } finally {
    await pool.close();
    await store.close();
  }
}

async function cmdServe(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      port: { type: 'string' },
      open: { type: 'boolean', default: false },
      'no-scheduler': { type: 'boolean', default: false },
    },
  });
  if (parsed.values.port) {
    process.env.PORT = parsed.values.port;
  }
  const { config, envelopeCrypto, store, pool, gm } = await openLocalRuntime();
  gm.sweepOrphans();

  const snapshotSource = new SalesforcePersonalSnapshotSource();
  const syncCoordinator = new SyncCoordinator({
    source: snapshotSource,
    generationManager: gm,
  });
  const scheduler = new LocalSyncScheduler({
    store,
    envelopeCrypto,
    syncCoordinator,
  });
  if (!parsed.values['no-scheduler']) {
    scheduler.start();
  }

  const app = createLocalApp({
    config,
    store,
    pool,
    generationManager: gm,
    envelopeCrypto,
    snapshotSource,
    syncCoordinator,
    silentAuditStdout: true,
    isReadyFn: async () => {
      const orgs = await store.listOrgs();
      const hasSnap = orgs.some((o) => Boolean(gm.getActive(o.orgId)));
      return hasSnap ? { ready: true } : { ready: false, reason: 'no_active_snapshot' };
    },
  });

  const server = serve({
    fetch: app.fetch,
    hostname: config.bindHost,
    port: config.port,
  });

  process.stderr.write(
    `[free-read] Local server listening at ${config.publicBaseUrl}/app (MCP HTTP: ${config.publicBaseUrl}/mcp)\n`,
  );
  if (parsed.values.open) {
    await openBrowserUrl(`${config.publicBaseUrl}/app`);
  }

  const shutdown = async () => {
    scheduler.stop();
    server.close();
    await pool.close();
    await store.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

async function cmdQuery(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      org: { type: 'string' },
      'page-size': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const soql = parsed.positionals[0];
  if (!soql) {
    throw new Error('Usage: free-read query "<SOQL>" [--org <orgIdOrName>] [--page-size 200] [--json]');
  }
  const { config, store, pool, gm } = await openLocalRuntime({ poolSize: 1 });
  try {
    const { orgId, userId } = await resolveLocalOrgAndOwner(store, parsed.values.org);
    const toolService = new FreeReadToolService({
      jwtSecret: config.jwtSecret,
      store,
      pool,
      generationManager: gm,
      gate: new NoopQueryGate(),
      auditLogger: new AuditLogger(store, { silentStdout: true }),
      metrics: new MetricsRegistry(),
    });
    const res = await toolService.query(
      { orgId, userId, authType: 'local', requestId: 'cli_query' },
      { soql, pageSize: parsed.values['page-size'] ? Number(parsed.values['page-size']) : undefined },
    );
    if (parsed.values.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(res.records, null, 2)}\n`);
      process.stderr.write(`(${res.records.length} rows, ${res.meta.executionMs}ms, gen-${res.meta.generationId})\n`);
    }
  } finally {
    await pool.close();
    await store.close();
  }
}

async function cmdDescribe(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    allowPositionals: true,
    options: {
      org: { type: 'string' },
      picklists: { type: 'boolean', default: false },
    },
  });
  const { config, store, pool, gm } = await openLocalRuntime({ poolSize: 1 });
  try {
    const { orgId, userId } = await resolveLocalOrgAndOwner(store, parsed.values.org);
    const toolService = new FreeReadToolService({
      jwtSecret: config.jwtSecret,
      store,
      pool,
      generationManager: gm,
      gate: new NoopQueryGate(),
      auditLogger: new AuditLogger(store, { silentStdout: true }),
      metrics: new MetricsRegistry(),
    });
    const res = await toolService.describe(
      { orgId, userId, authType: 'local', requestId: 'cli_describe' },
      { object: parsed.positionals[0], includePicklistValues: parsed.values.picklists },
    );
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } finally {
    await pool.close();
    await store.close();
  }
}

async function cmdStatus(args: string[] = []): Promise<void> {
  const parsed = parseArgs({
    args,
    options: { json: { type: 'boolean', default: false } },
  });
  const { config, store, pool, gm } = await openLocalRuntime({ poolSize: 1 });
  try {
    const orgs = await store.listOrgs();
    let totalBytes = 0;
    const snapsDir = gm.getSnapshotsDir();
    if (fs.existsSync(snapsDir)) {
      for (const f of fs.readdirSync(snapsDir)) {
        const st = fs.statSync(path.join(snapsDir, f));
        if (st.isFile()) totalBytes += st.size;
      }
    }
    const isWorkspaceCustom = path.resolve(config.dataDir) !== path.resolve(os.homedir(), '.free-read');
    const sampleId = orgs[0]?.orgId ?? '<ORG_ID>';
    const mcpArgs = [
      '-y',
      '@free-read/cli',
      'mcp',
      ...(isWorkspaceCustom ? ['--data-dir', config.dataDir] : []),
      '--org',
      sampleId,
    ];
    const stdioConfig = { mcpServers: { freeread: { command: 'npx', args: mcpArgs } } };

    if (parsed.values.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            dataDir: config.dataDir,
            isWorkspaceCustom,
            diskUsageBytes: totalBytes,
            orgs: orgs.map((o) => ({
              orgId: o.orgId,
              orgName: o.orgName,
              instanceUrl: o.instanceUrl,
              isSandbox: o.isSandbox,
              activeGeneration: o.activeGeneration,
              lastSyncedAt: o.lastSyncedAt ?? null,
              objectAllowlist: o.syncConfig.objectAllowlist,
              fieldDenylist: o.syncConfig.fieldDenylist,
            })),
            stdioConfig,
          },
          null,
          2,
        )}\n`,
      );
      return;
    }

    process.stdout.write(`Data Directory: ${config.dataDir} (${isWorkspaceCustom ? 'workspace/custom' : 'global'})\n`);
    process.stdout.write(`Snapshot Disk Usage: ${(totalBytes / (1024 * 1024)).toFixed(2)} MB\n`);
    process.stdout.write(`Connected Orgs (${orgs.length}):\n`);
    for (const o of orgs) {
      process.stdout.write(
        `  - ${o.orgName} (${o.orgId}) | gen=${o.activeGeneration} | lastSynced=${o.lastSyncedAt ?? 'never'} | objects=${o.syncConfig.objectAllowlist.join(',')}\n`,
      );
    }
    if (orgs.length > 0) {
      process.stdout.write(`\nClaude / Cursor stdio MCP config:\n${JSON.stringify(stdioConfig, null, 2)}\n`);
    }
  } finally {
    await pool.close();
    await store.close();
  }
}

async function cmdOrgs(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: { json: { type: 'boolean', default: false } },
  });
  const { config, store, pool } = await openLocalRuntime({ poolSize: 1 });
  try {
    const [connectedOrgs, sfCliOrgs] = await Promise.all([store.listOrgs(), listSfCliOrgs()]);
    if (parsed.values.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            dataDir: config.dataDir,
            connectedOrgs: connectedOrgs.map((o) => ({
              orgId: o.orgId,
              orgName: o.orgName,
              instanceUrl: o.instanceUrl,
              isSandbox: o.isSandbox,
              activeGeneration: o.activeGeneration,
              lastSyncedAt: o.lastSyncedAt ?? null,
              objectAllowlist: o.syncConfig.objectAllowlist,
            })),
            sfCliOrgs,
          },
          null,
          2,
        )}\n`,
      );
      return;
    }

    process.stdout.write(`Data Directory: ${config.dataDir}\n\n`);
    process.stdout.write(`Connected Local Orgs (${connectedOrgs.length}):\n`);
    if (connectedOrgs.length === 0) {
      process.stdout.write('  (none yet)\n');
    } else {
      for (const o of connectedOrgs) {
        process.stdout.write(
          `  - ${o.orgName} (${o.orgId}) | ${o.instanceUrl} | gen=${o.activeGeneration}\n`,
        );
      }
    }

    process.stdout.write(`\nDetected sf CLI Orgs (${sfCliOrgs.length}):\n`);
    if (sfCliOrgs.length === 0) {
      process.stdout.write('  (none detected — use "free-read login" for browser OAuth)\n');
    } else {
      for (const o of sfCliOrgs) {
        process.stdout.write(
          `  - ${o.alias || o.username} (${o.orgId}) | ${o.username} | ${o.instanceUrl}${o.isDefault ? ' [default]' : ''}\n`,
        );
      }
    }
  } finally {
    await pool.close();
    await store.close();
  }
}

async function cmdObjects(args: string[]): Promise<void> {
  const [action, ...rest] = args;
  if (!action || action === '--help' || action === '-h') {
    process.stdout.write(`Usage:
  free-read objects list   [--org <orgIdOrName>] [--custom-only] [--all] [--search <term>] [--json]
  free-read objects set    <Obj1,Obj2,...> [--org <orgIdOrName>] [--include-custom] [--json]
  free-read objects add    <Obj1,Obj2,...> [--org <orgIdOrName>] [--json]
  free-read objects remove <Obj1,Obj2,...> [--org <orgIdOrName>] [--json]
`);
    return;
  }

  const parsed = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      org: { type: 'string' },
      'custom-only': { type: 'boolean', default: false },
      'include-custom': { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      search: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const { envelopeCrypto, store, pool } = await openLocalRuntime({ poolSize: 1 });
  try {
    const { orgId } = await resolveLocalOrgAndOwner(store, parsed.values.org);
    const org = (await store.getOrg(orgId))!;

    if (action === 'list') {
      const creds = await store.getOrgCredentials(orgId);
      if (!creds) {
        throw new Error(`No credentials stored for org '${orgId}'. Run "free-read login".`);
      }
      const secret = JSON.parse(
        envelopeCrypto.decryptSecret(creds.encryptedSecretBlob, orgId, creds.keyVersion),
      ) as LocalCredentialSecret;
      const { accessToken, instanceUrl } = await resolveLocalAccessToken(
        creds.authMode,
        secret,
        org.instanceUrl,
      );
      const objects = await listSalesforceObjects(instanceUrl, accessToken, {
        includeAll: parsed.values.all,
        customOnly: parsed.values['custom-only'],
        search: parsed.values.search,
        starterPreset: STARTER_OBJECT_PRESET,
        currentAllowlist: org.syncConfig.objectAllowlist,
      });

      if (parsed.values.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              orgId: org.orgId,
              orgName: org.orgName,
              currentAllowlist: org.syncConfig.objectAllowlist,
              objects,
            },
            null,
            2,
          )}\n`,
        );
        return;
      }

      process.stdout.write(`Objects for ${org.orgName} (${org.orgId}) — ${objects.length} shown:\n`);
      process.stdout.write(`Current Allowlist: ${org.syncConfig.objectAllowlist.join(', ')}\n\n`);
      for (const o of objects) {
        const mark = o.inAllowlist ? '[x]' : '[ ]';
        const kind = o.custom ? 'custom' : o.starter ? 'starter' : 'standard';
        process.stdout.write(`  ${mark} ${o.name} (${o.label}) [${kind}]\n`);
      }
      return;
    }

    const parseObjectList = (rawArgs: string[]): string[] =>
      rawArgs
        .join(',')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    if (action === 'set') {
      let nextList = parseObjectList(parsed.positionals);
      if (parsed.values['include-custom']) {
        const creds = await store.getOrgCredentials(orgId);
        if (!creds) {
          throw new Error(`No credentials stored for org '${orgId}'. Run "free-read login".`);
        }
        const secret = JSON.parse(
          envelopeCrypto.decryptSecret(creds.encryptedSecretBlob, orgId, creds.keyVersion),
        ) as LocalCredentialSecret;
        const { accessToken, instanceUrl } = await resolveLocalAccessToken(
          creds.authMode,
          secret,
          org.instanceUrl,
        );
        const customObjs = await listSalesforceObjects(instanceUrl, accessToken, {
          customOnly: true,
          currentAllowlist: org.syncConfig.objectAllowlist,
        });
        const base = nextList.length > 0 ? nextList : org.syncConfig.objectAllowlist;
        nextList = [...base, ...customObjs.map((o) => o.name)];
      }
      if (nextList.length === 0) {
        throw new Error('Provide at least one object name (e.g. Account,Contact) or pass --include-custom.');
      }
      const deduped = Array.from(new Set(nextList));
      await store.upsertOrg({
        ...org,
        syncConfig: { ...org.syncConfig, objectAllowlist: deduped },
      });
      if (parsed.values.json) {
        process.stdout.write(`${JSON.stringify({ orgId, objectAllowlist: deduped }, null, 2)}\n`);
      } else {
        process.stdout.write(`Updated object allowlist for ${org.orgName} (${orgId}): ${deduped.join(', ')}\n`);
      }
      return;
    }

    if (action === 'add') {
      const additions = parseObjectList(parsed.positionals);
      if (additions.length === 0) {
        throw new Error('Usage: free-read objects add <Obj1,Obj2,...>');
      }
      const existingLower = new Set(org.syncConfig.objectAllowlist.map((s) => s.toLowerCase()));
      const updated = [...org.syncConfig.objectAllowlist];
      for (const item of additions) {
        if (!existingLower.has(item.toLowerCase())) {
          existingLower.add(item.toLowerCase());
          updated.push(item);
        }
      }
      await store.upsertOrg({
        ...org,
        syncConfig: { ...org.syncConfig, objectAllowlist: updated },
      });
      if (parsed.values.json) {
        process.stdout.write(`${JSON.stringify({ orgId, objectAllowlist: updated }, null, 2)}\n`);
      } else {
        process.stdout.write(`Updated object allowlist for ${org.orgName} (${orgId}): ${updated.join(', ')}\n`);
      }
      return;
    }

    if (action === 'remove') {
      const removals = new Set(parseObjectList(parsed.positionals).map((s) => s.toLowerCase()));
      if (removals.size === 0) {
        throw new Error('Usage: free-read objects remove <Obj1,Obj2,...>');
      }
      const updated = org.syncConfig.objectAllowlist.filter((s) => !removals.has(s.toLowerCase()));
      if (updated.length === 0) {
        throw new Error('Cannot leave object allowlist empty.');
      }
      await store.upsertOrg({
        ...org,
        syncConfig: { ...org.syncConfig, objectAllowlist: updated },
      });
      if (parsed.values.json) {
        process.stdout.write(`${JSON.stringify({ orgId, objectAllowlist: updated }, null, 2)}\n`);
      } else {
        process.stdout.write(`Updated object allowlist for ${org.orgName} (${orgId}): ${updated.join(', ')}\n`);
      }
      return;
    }

    throw new Error(`Unknown objects subcommand '${action}'. Expected list, set, add, or remove.`);
  } finally {
    await pool.close();
    await store.close();
  }
}

async function cmdToken(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: { rotate: { type: 'boolean', default: false } },
  });
  const config = loadLocalConfig(process.env);
  const token = parsed.values.rotate ? rotateLocalBearerToken(config.dataDir) : config.localBearerToken;
  process.stdout.write(`${token}\n`);
}

async function cmdPurge(args: string[]): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      org: { type: 'string' },
      yes: { type: 'boolean', default: false },
    },
  });
  if (!parsed.values.yes) {
    throw new Error('Refusing to purge without --yes flag.');
  }
  const { store, pool, gm } = await openLocalRuntime({ poolSize: 1 });
  try {
    const { orgId } = await resolveLocalOrgAndOwner(store, parsed.values.org);
    await gm.purgeOrg(orgId);
    await store.purgeOrgData(orgId);
    process.stdout.write(`Purged all local snapshots, credentials, and control-plane data for ${orgId}.\n`);
  } finally {
    await pool.close();
    await store.close();
  }
}

async function cmdInit(args: string[], explicitDataDir?: string): Promise<void> {
  const parsed = parseArgs({
    args,
    options: {
      dir: { type: 'string' },
      'no-gitignore': { type: 'boolean', default: false },
    },
  });

  const baseDir = path.resolve(parsed.values.dir ?? process.cwd());
  const targetDataDir = explicitDataDir
    ? path.resolve(explicitDataDir)
    : path.join(baseDir, '.free-read');

  process.env.DATA_DIR = targetDataDir;
  const { store, pool } = await openLocalRuntime({ poolSize: 1 });
  await pool.close();
  await store.close();

  let gitignoreStatus = 'skipped';
  if (!parsed.values['no-gitignore']) {
    const rel = path.relative(baseDir, targetDataDir);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const entry = `${rel.replace(/\\/g, '/').replace(/\/+$/, '')}/`;
      const gitignorePath = path.join(baseDir, '.gitignore');
      if (fs.existsSync(gitignorePath)) {
        const raw = fs.readFileSync(gitignorePath, 'utf8');
        const lines = raw.split(/\r?\n/).map((l) => l.trim());
        const bare = entry.slice(0, -1);
        if (lines.includes(entry) || lines.includes(bare) || lines.includes(`/${entry}`) || lines.includes(`/${bare}`)) {
          gitignoreStatus = 'already present in .gitignore';
        } else {
          const prefix = raw.length > 0 && !raw.endsWith('\n') ? '\n' : '';
          fs.appendFileSync(gitignorePath, `${prefix}${entry}\n`, 'utf8');
          gitignoreStatus = `added '${entry}' to .gitignore`;
        }
      } else if (fs.existsSync(path.join(baseDir, '.git'))) {
        fs.writeFileSync(gitignorePath, `${entry}\n`, 'utf8');
        gitignoreStatus = `created .gitignore with '${entry}'`;
      }
    }
  }

  process.stdout.write(
    `Initialized isolated local workspace store at ${targetDataDir}\n` +
      `.gitignore: ${gitignoreStatus}\n` +
      `Next: run "free-read login" and "free-read sync" inside this workspace.\n`,
  );
}

function extractGlobalDataDir(argv: string[]): { dataDir?: string; remaining: string[] } {
  const remaining: string[] = [];
  let dataDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('--')) {
        throw new Error('Option --data-dir requires a directory path.');
      }
      dataDir = path.resolve(val);
      i++;
      continue;
    }
    if (a.startsWith('--data-dir=')) {
      const val = a.slice('--data-dir='.length);
      if (!val) {
        throw new Error('Option --data-dir requires a directory path.');
      }
      dataDir = path.resolve(val);
      continue;
    }
    remaining.push(a);
  }
  return { dataDir, remaining };
}

async function run(): Promise<void> {
  const extracted = extractGlobalDataDir(process.argv.slice(2));
  if (extracted.dataDir) {
    process.env.DATA_DIR = extracted.dataDir;
  }
  const [sub, ...rest] = extracted.remaining;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    printHelp();
    return;
  }
  switch (sub) {
    case 'init':
      await cmdInit(rest, extracted.dataDir);
      return;
    case 'orgs':
      await cmdOrgs(rest);
      return;
    case 'login':
      await cmdLogin(rest);
      return;
    case 'objects':
      await cmdObjects(rest);
      return;
    case 'sync':
      await cmdSync(rest);
      return;
    case 'mcp':
      await cmdMcp(rest);
      return;
    case 'install-mcp':
      await cmdInstallMcp(rest);
      return;
    case 'serve':
      await cmdServe(rest);
      return;
    case 'query':
      await cmdQuery(rest);
      return;
    case 'describe':
      await cmdDescribe(rest);
      return;
    case 'status':
      await cmdStatus(rest);
      return;
    case 'token':
      await cmdToken(rest);
      return;
    case 'purge':
      await cmdPurge(rest);
      return;
    default:
      process.stderr.write(`Unknown command: ${sub}\n`);
      printHelp();
      process.exitCode = 1;
  }
}

run().catch((err) => {
  process.stderr.write(`[free-read] Error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
