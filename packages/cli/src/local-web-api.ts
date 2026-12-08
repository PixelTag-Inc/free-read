import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import {
  signSessionCookie,
  verifySessionCookie,
  type CoreStore,
  type EnvelopeCrypto,
  type GenerationManager,
  type OrgRecord,
  type SessionCookiePayload,
  type SnapshotSource,
  type SyncCoordinator,
} from '@free-read/core';
import {
  connectViaSfCli,
  listSfCliOrgs,
  resolveLocalAccessToken,
  startOAuthPkceFlow,
  type LocalConnectionResult,
  type LocalCredentialSecret,
  type LocalSfdcAuthDeps,
} from './auth/local-sfdc-auth.ts';
import type { LocalConfig } from './local-config.ts';

const STARTER_OBJECT_PRESET = ['Account', 'Contact', 'Opportunity', 'Lead', 'Case', 'Task', 'Event'];
const SESSION_TTL_SEC = 24 * 60 * 60;

export interface LocalWebRoutesOptions {
  config: LocalConfig;
  store: CoreStore;
  generationManager: GenerationManager;
  envelopeCrypto: EnvelopeCrypto;
  snapshotSource?: SnapshotSource;
  syncCoordinator?: SyncCoordinator;
  localSfdcDeps?: LocalSfdcAuthDeps;
  webDistDir?: string;
}

export function mountLocalWebRoutes(app: Hono, opts: LocalWebRoutesOptions): void {
  const { config, store, generationManager, envelopeCrypto } = opts;
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const webDistDir =
    opts.webDistDir ??
    (fs.existsSync(path.join(moduleDir, 'web'))
      ? path.join(moduleDir, 'web')
      : path.resolve(moduleDir, '..', 'dist', 'web'));
  const publicOrigin = new URL(config.publicBaseUrl).origin;
  const isHttps = config.publicBaseUrl.startsWith('https://');

  const setSessionCookie = (c: Context, payload: Omit<SessionCookiePayload, 'exp'>) => {
    const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
    const token = signSessionCookie({ ...payload, exp }, config.sessionSecret);
    const flags = ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${SESSION_TTL_SEC}`];
    if (isHttps) flags.push('Secure');
    c.header('Set-Cookie', `fr_session=${token}; ${flags.join('; ')}`);
    c.header('X-CSRF-Token', payload.csrfToken);
  };

  const clearSessionCookie = (c: Context) => {
    c.header('Set-Cookie', 'fr_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  };

  const readSession = (c: Context): SessionCookiePayload | null => {
    const cookieHeader = c.req.header('cookie') ?? '';
    const match = /(?:^|;\s*)fr_session=([^;]+)/.exec(cookieHeader);
    if (!match) return null;
    const session = verifySessionCookie(match[1], config.sessionSecret);
    if (!session) return null;
    const active = generationManager.getActive(session.orgId);
    if (active && fs.existsSync(active.filePath)) {
      try {
        const db = new DatabaseSync(active.filePath, { readOnly: true });
        try {
          const row = db
            .prepare('SELECT is_active, user_type FROM _fr_user_flags WHERE user_id = ?')
            .get(session.userId) as { is_active: number; user_type: string } | undefined;
          if (!row || row.is_active !== 1 || row.user_type !== 'Standard') {
            clearSessionCookie(c);
            return null;
          }
        } finally {
          db.close();
        }
      } catch {
        // Ignore if snapshot lacks _fr_user_flags during pre-sync tests
      }
    }
    return session;
  };

  // CSRF check for all state-changing /api/* routes
  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') {
      await next();
      return;
    }
    const origin = c.req.header('origin');
    if (origin && origin !== publicOrigin) {
      return c.json({ error: 'csrf_origin_mismatch', message: 'Invalid Origin header.' }, 403);
    }
    const session = readSession(c);
    if (!session) {
      return c.json({ error: 'unauthorized', message: 'Authentication required.' }, 401);
    }
    const csrf = c.req.header('x-csrf-token');
    if (!csrf || csrf !== session.csrfToken) {
      return c.json({ error: 'csrf_token_invalid', message: 'Missing or invalid X-CSRF-Token.' }, 403);
    }
    setSessionCookie(c, {
      userId: session.userId,
      orgId: session.orgId,
      username: session.username,
      role: session.role,
      csrfToken: session.csrfToken,
    });
    await next();
  });

  app.get('/api/me', async (c) => {
    let session = readSession(c);
    if (!session) {
      const allOrgs = await store.listOrgs();
      const firstOrg = allOrgs[0];
      const members = firstOrg ? await store.listOrgMembers(firstOrg.orgId) : [];
      const owner = members[0];
      const csrfToken = crypto.randomBytes(24).toString('base64url');
      const localSession: Omit<SessionCookiePayload, 'exp'> = {
        userId: owner?.userId ?? 'local_owner',
        orgId: firstOrg?.orgId ?? 'local_unclaimed',
        username: owner?.username ?? 'local',
        role: 'admin',
        csrfToken,
      };
      setSessionCookie(c, localSession);
      session = { ...localSession, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC };
    }

    const orgs = (await store.listOrgs()).map((o) => ({ org: o, role: 'admin' as const }));
    const activeOrg = session.orgId === 'local_unclaimed' ? null : await store.getOrg(session.orgId);
    const creds = activeOrg ? await store.getOrgCredentials(activeOrg.orgId) : null;

    return c.json({
      authenticated: true,
      mode: 'local',
      csrfToken: session.csrfToken,
      user: {
        userId: session.userId,
        username: session.username,
        orgId: session.orgId,
        role: 'admin',
      },
      activeOrg,
      preflightStatus: creds?.preflightStatus ?? 'pending',
      orgs: orgs.map((o) => ({ orgId: o.org.orgId, orgName: o.org.orgName, role: o.role, status: o.org.status })),
    });
  });

  app.post('/api/auth/switch-org', async (c) => {
    const session = readSession(c)!;
    const { orgId } = (await c.req.json()) as { orgId: string };
    const org = await store.getOrg(orgId);
    if (!org) {
      return c.json({ error: 'not_found', message: 'Local org not found.' }, 404);
    }
    const members = await store.listOrgMembers(orgId);
    const owner = members[0];
    setSessionCookie(c, {
      userId: owner?.userId ?? session.userId,
      orgId,
      username: owner?.username ?? session.username,
      role: 'admin',
      csrfToken: session.csrfToken,
    });
    return c.json({ ok: true, orgId, role: 'admin' });
  });

  const pkceFlows = new Map<string, { status: 'pending' | 'succeeded' | 'failed'; orgId?: string; error?: string }>();

  const persistLocalConnection = async (
    conn: LocalConnectionResult,
    objectAllowlist?: string[],
  ) => {
    const nowIso = new Date().toISOString();
    const existing = await store.getOrg(conn.identity.orgId);
    const orgRecord: OrgRecord = existing ?? {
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
        objectAllowlist: objectAllowlist?.length ? objectAllowlist : [...STARTER_OBJECT_PRESET],
        fieldDenylist: {},
        customObjectHierarchyOverrides: {},
      },
      createdAt: nowIso,
    };
    await store.upsertOrg(orgRecord);
    await store.upsertOrgMember({
      orgId: conn.identity.orgId,
      userId: conn.identity.userId,
      username: conn.identity.username,
      email: conn.identity.email ?? null,
      role: 'admin',
      createdAt: nowIso,
    });
    const encrypted = envelopeCrypto.encryptSecret(JSON.stringify(conn.secretPayload), conn.identity.orgId);
    const preflight = opts.snapshotSource
      ? await opts.snapshotSource.preflight({
          orgId: conn.identity.orgId,
          instanceUrl: conn.identity.instanceUrl,
          accessToken: conn.accessToken,
          objectAllowlist: orgRecord.syncConfig.objectAllowlist,
          syncScope: 'personal',
          ownerUserId: conn.identity.userId,
        })
      : { ok: true, checks: [], missingPermissions: [], permissionSetXml: '' };

    await store.upsertOrgCredentials({
      orgId: conn.identity.orgId,
      authMode: conn.authMode,
      encryptedSecretBlob: encrypted.blob,
      keyVersion: encrypted.keyVersion,
      preflightStatus: preflight.ok ? 'passed' : 'failed',
      preflightCheckedAt: nowIso,
    });
    return { org: orgRecord, preflight };
  };

  app.get('/api/local/sf-orgs', async (c) => {
    const sfOrgs = await listSfCliOrgs(opts.localSfdcDeps?.execFileFn);
    return c.json({ orgs: sfOrgs });
  });

  app.post('/api/local/connect/sf-cli', async (c) => {
    const body = (await c.req.json()) as { targetOrg: string; objectAllowlist?: string[] };
    if (!body.targetOrg) {
      return c.json({ error: 'invalid_request', message: 'targetOrg is required.' }, 400);
    }
    const conn = await connectViaSfCli(body.targetOrg, opts.localSfdcDeps);
    const saved = await persistLocalConnection(conn, body.objectAllowlist);
    const session = readSession(c);
    setSessionCookie(c, {
      userId: conn.identity.userId,
      orgId: conn.identity.orgId,
      username: conn.identity.username,
      role: 'admin',
      csrfToken: session?.csrfToken ?? crypto.randomBytes(24).toString('base64url'),
    });
    return c.json({ ok: true, ...saved });
  });

  app.post('/api/local/connect/oauth-pkce', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      environment?: 'prod' | 'sandbox' | 'custom';
      instanceUrl?: string;
      clientId?: string;
      objectAllowlist?: string[];
    };
    const loginUrl =
      body.environment === 'sandbox'
        ? 'https://test.salesforce.com'
        : body.environment === 'custom' && body.instanceUrl
          ? body.instanceUrl
          : 'https://login.salesforce.com';

    const flowId = `pkce_${crypto.randomUUID()}`;
    pkceFlows.set(flowId, { status: 'pending' });
    const flow = await startOAuthPkceFlow({
      loginUrl,
      clientId: body.clientId?.trim() || config.localSfdcClientId,
      deps: opts.localSfdcDeps,
    });

    void flow.waitForCompletion
      .then(async (conn) => {
        await persistLocalConnection(conn, body.objectAllowlist);
        pkceFlows.set(flowId, { status: 'succeeded', orgId: conn.identity.orgId });
      })
      .catch((err) => {
        pkceFlows.set(flowId, {
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
        });
      });

    return c.json({ flowId, authorizeUrl: flow.authorizeUrl, redirectUri: flow.redirectUri });
  });

  app.get('/api/local/connect/oauth-pkce/:flowId', async (c) => {
    const st = pkceFlows.get(c.req.param('flowId'));
    if (!st) return c.json({ error: 'not_found' }, 404);
    if (st.status === 'succeeded' && st.orgId) {
      const members = await store.listOrgMembers(st.orgId);
      const owner = members[0];
      const session = readSession(c);
      if (owner) {
        setSessionCookie(c, {
          userId: owner.userId,
          orgId: st.orgId,
          username: owner.username,
          role: 'admin',
          csrfToken: session?.csrfToken ?? crypto.randomBytes(24).toString('base64url'),
        });
      }
    }
    return c.json(st);
  });

  app.get('/api/local/mcp-config', async (c) => {
    const session = readSession(c);
    const orgs = await store.listOrgs();
    const targetOrgId =
      session?.orgId && session.orgId !== 'local_unclaimed' ? session.orgId : orgs[0]?.orgId ?? '<ORG_ID>';
    const snapsDir = generationManager.getSnapshotsDir();
    let diskUsageBytes = 0;
    if (fs.existsSync(snapsDir)) {
      for (const f of fs.readdirSync(snapsDir)) {
        try {
          const st = fs.statSync(path.join(snapsDir, f));
          if (st.isFile()) diskUsageBytes += st.size;
        } catch {
          // ignore transient files
        }
      }
    }
    const isCustomDataDir = path.resolve(config.dataDir) !== path.resolve(os.homedir(), '.free-read');
    const stdioArgs = [
      '-y',
      '@free-read/cli',
      'mcp',
      ...(isCustomDataDir ? ['--data-dir', config.dataDir] : []),
      '--org',
      targetOrgId,
    ];
    return c.json({
      orgId: targetOrgId,
      dataDir: config.dataDir,
      diskUsageBytes,
      localToken: config.localBearerToken,
      mcpHttpUrl: `${config.publicBaseUrl}/mcp`,
      stdioConfig: {
        mcpServers: {
          freeread: {
            command: 'npx',
            args: stdioArgs,
          },
        },
      },
    });
  });

  const requireLocalOrg = async (c: Context, orgId: string): Promise<SessionCookiePayload | Response> => {
    const session = readSession(c);
    if (!session) return c.json({ error: 'unauthorized' }, 401);
    if (session.orgId !== orgId) return c.json({ error: 'forbidden' }, 403);
    return session;
  };

  app.post('/api/orgs/:orgId/preflight', async (c) => {
    const orgId = c.req.param('orgId');
    const authOrErr = await requireLocalOrg(c, orgId);
    if (authOrErr instanceof Response) return authOrErr;

    const org = await store.getOrg(orgId);
    const creds = await store.getOrgCredentials(orgId);
    if (!org || !creds) {
      return c.json({ error: 'not_configured', message: 'Save sync credentials before running preflight.' }, 400);
    }
    if (!opts.snapshotSource) {
      return c.json({ ok: true, checks: [], missingPermissions: [], permissionSetXml: '' });
    }

    const secretJson = JSON.parse(
      envelopeCrypto.decryptSecret(creds.encryptedSecretBlob, orgId, creds.keyVersion),
    ) as LocalCredentialSecret;
    const resolved = await resolveLocalAccessToken(creds.authMode, secretJson, org.instanceUrl, opts.localSfdcDeps);

    const result = await opts.snapshotSource.preflight({
      orgId,
      instanceUrl: resolved.instanceUrl,
      accessToken: resolved.accessToken,
      objectAllowlist: org.syncConfig.objectAllowlist,
      syncScope: 'personal',
      ownerUserId: secretJson.userId,
    });

    await store.upsertOrgCredentials({
      ...creds,
      preflightStatus: result.ok ? 'passed' : 'failed',
      preflightCheckedAt: new Date().toISOString(),
    });
    return c.json(result);
  });

  app.get('/api/orgs/:orgId/config', async (c) => {
    const orgId = c.req.param('orgId');
    const authOrErr = await requireLocalOrg(c, orgId);
    if (authOrErr instanceof Response) return authOrErr;
    const org = await store.getOrg(orgId);
    if (!org) return c.json({ error: 'not_found' }, 404);
    return c.json({ org, starterPreset: STARTER_OBJECT_PRESET });
  });

  app.put('/api/orgs/:orgId/config', async (c) => {
    const orgId = c.req.param('orgId');
    const authOrErr = await requireLocalOrg(c, orgId);
    if (authOrErr instanceof Response) return authOrErr;
    const org = await store.getOrg(orgId);
    if (!org) return c.json({ error: 'not_found' }, 404);

    const body = (await c.req.json()) as Partial<Pick<OrgRecord, 'syncSchedule' | 'syncHourUtc' | 'syncMode' | 'syncConfig'>>;
    const updated: OrgRecord = {
      ...org,
      syncSchedule: body.syncSchedule ?? org.syncSchedule,
      syncHourUtc: body.syncHourUtc ?? org.syncHourUtc,
      syncMode: body.syncMode ?? org.syncMode,
      syncConfig: body.syncConfig ?? org.syncConfig,
    };
    await store.upsertOrg(updated);
    return c.json({ ok: true, org: updated });
  });

  app.post('/api/orgs/:orgId/sync-now', async (c) => {
    const orgId = c.req.param('orgId');
    const authOrErr = await requireLocalOrg(c, orgId);
    if (authOrErr instanceof Response) return authOrErr;
    const org = await store.getOrg(orgId);
    const creds = await store.getOrgCredentials(orgId);
    if (!org || !creds || !opts.syncCoordinator) {
      return c.json({ error: 'not_configured', message: 'Sync coordinator or credentials missing.' }, 400);
    }

    const secretJson = JSON.parse(
      envelopeCrypto.decryptSecret(creds.encryptedSecretBlob, orgId, creds.keyVersion),
    ) as LocalCredentialSecret;
    const resolved = await resolveLocalAccessToken(creds.authMode, secretJson, org.instanceUrl, opts.localSfdcDeps);

    const summary = await opts.syncCoordinator.runSync(
      {
        orgId,
        instanceUrl: resolved.instanceUrl,
        accessToken: resolved.accessToken,
        objectAllowlist: org.syncConfig.objectAllowlist,
        fieldDenylist: org.syncConfig.fieldDenylist,
        customObjectHierarchyOverrides: org.syncConfig.customObjectHierarchyOverrides,
        syncScope: 'personal',
        ownerUserId: secretJson.userId,
        ownerUserMeta: {
          username: secretJson.username,
          timeZoneSidKey: secretJson.timeZoneSidKey,
          profileName: secretJson.profileName,
        },
      },
      { kind: org.syncMode, trigger: 'manual' },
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
    }
    return c.json(summary);
  });

  app.get('/api/orgs/:orgId/sync-runs', async (c) => {
    const orgId = c.req.param('orgId');
    const authOrErr = await requireLocalOrg(c, orgId);
    if (authOrErr instanceof Response) return authOrErr;
    const runs = await store.listSyncRuns(orgId, 20);
    return c.json({ runs });
  });

  app.post('/api/orgs/:orgId/purge', async (c) => {
    const orgId = c.req.param('orgId');
    const authOrErr = await requireLocalOrg(c, orgId);
    if (authOrErr instanceof Response) return authOrErr;

    await generationManager.purgeOrg(orgId);
    await store.purgeOrgData(orgId);
    clearSessionCookie(c);
    return c.json({ ok: true, purgedOrgId: orgId });
  });

  app.use('/app/*', async (c, next) => {
    await next();
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'",
    );
    if (isHttps) {
      c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    c.header('X-Content-Type-Options', 'nosniff');
  });

  app.get('/app', (c) => c.redirect('/app/', 302));

  app.get('/app/*', (c) => {
    const relPath = c.req.path.replace(/^\/app\/?/, '') || 'index.html';
    const candidate = path.resolve(webDistDir, relPath);
    if (!candidate.startsWith(path.resolve(webDistDir))) {
      return c.text('Forbidden', 403);
    }
    const targetFile = fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate
      : path.join(webDistDir, 'index.html');
    if (!fs.existsSync(targetFile)) {
      return c.text('SPA bundle not built. Run npm run build:web.', 404);
    }
    const ext = path.extname(targetFile);
    const contentType =
      ext === '.html'
        ? 'text/html; charset=utf-8'
        : ext === '.js'
          ? 'application/javascript; charset=utf-8'
          : ext === '.css'
            ? 'text/css; charset=utf-8'
            : ext === '.svg'
              ? 'image/svg+xml'
              : 'application/octet-stream';
    return new Response(fs.readFileSync(targetFile), {
      status: 200,
      headers: { 'Content-Type': contentType },
    });
  });
}
