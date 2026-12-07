import { execFile as execFileCb } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { promisify } from 'node:util';
import { validateOutboundHttpsUrl, type SsrfLookupFn } from '@free-read/core';

const execFileAsync = promisify(execFileCb);

export type ExecFileFn = (
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface SfCliOrgSummary {
  alias?: string;
  username: string;
  orgId: string;
  instanceUrl: string;
  isSandbox: boolean;
  isDefault?: boolean;
  connectedStatus?: string;
}

export interface LocalOwnerIdentity {
  orgId: string;
  orgName: string;
  userId: string;
  username: string;
  email?: string;
  timeZoneSidKey: string;
  profileName: string;
  instanceUrl: string;
  isSandbox: boolean;
}

export interface LocalCredentialSecret {
  sfTargetOrg?: string;
  refreshToken?: string;
  clientId?: string;
  loginUrl?: string;
  userId: string;
  username: string;
  timeZoneSidKey: string;
  profileName: string;
}

export interface LocalConnectionResult {
  authMode: 'sf_cli' | 'local_oauth_pkce';
  identity: LocalOwnerIdentity;
  accessToken: string;
  secretPayload: LocalCredentialSecret;
}

export interface LocalSfdcAuthDeps {
  execFileFn?: ExecFileFn;
  fetchFn?: typeof fetch;
  ssrfLookupFn?: SsrfLookupFn;
}

const SAFE_WIN32_ARG_RE = /^[A-Za-z0-9._@+:/\\-]+$/;

export function buildExecCommand(
  file: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  comSpec: string | undefined = process.env.ComSpec,
): { file: string; args: string[] } {
  if (platform !== 'win32') {
    return { file, args };
  }
  for (const token of [file, ...args]) {
    if (!SAFE_WIN32_ARG_RE.test(token)) {
      throw new Error(`Unsafe argument passed to Windows CLI execution: '${token}'`);
    }
  }
  return {
    file: comSpec?.trim() || 'cmd.exe',
    args: ['/d', '/c', file, ...args],
  };
}

async function defaultExecFile(
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  const cmd = buildExecCommand(file, args);
  const res = await execFileAsync(cmd.file, cmd.args, {
    timeout: options?.timeout ?? 15_000,
    maxBuffer: options?.maxBuffer ?? 10 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: String(res.stdout), stderr: String(res.stderr) };
}

export async function listSfCliOrgs(execFileFn: ExecFileFn = defaultExecFile): Promise<SfCliOrgSummary[]> {
  try {
    const { stdout } = await execFileFn('sf', ['org', 'list', '--json'], { timeout: 15_000 });
    const parsed = JSON.parse(stdout) as {
      result?: {
        nonScratchOrgs?: Array<Record<string, unknown>>;
        scratchOrgs?: Array<Record<string, unknown>>;
        other?: Array<Record<string, unknown>>;
      };
    };
    const combined = [
      ...(parsed.result?.nonScratchOrgs ?? []),
      ...(parsed.result?.scratchOrgs ?? []),
      ...(parsed.result?.other ?? []),
    ];
    const out: SfCliOrgSummary[] = [];
    for (const item of combined) {
      const orgId = item.orgId ? String(item.orgId) : '';
      const username = item.username ? String(item.username) : '';
      const instanceUrl = item.instanceUrl ? String(item.instanceUrl).replace(/\/+$/, '') : '';
      if (!orgId || !username || !instanceUrl) continue;
      out.push({
        alias: item.alias ? String(item.alias) : undefined,
        username,
        orgId,
        instanceUrl,
        isSandbox: Boolean(item.isSandbox || item.isScratch || instanceUrl.includes('.sandbox.')),
        isDefault: Boolean(item.isDefaultUsername),
        connectedStatus: item.connectedStatus ? String(item.connectedStatus) : undefined,
      });
    }
    return out;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return [];
    }
    return [];
  }
}

export async function fetchSfdcUserIdentity(
  instanceUrl: string,
  accessToken: string,
  options?: {
    fetchFn?: typeof fetch;
    fallbackOrgId?: string;
    fallbackUserId?: string;
    fallbackUsername?: string;
    isSandbox?: boolean;
  },
): Promise<LocalOwnerIdentity> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const base = instanceUrl.replace(/\/+$/, '');

  let ui: {
    user_id?: string;
    organization_id?: string;
    preferred_username?: string;
    email?: string;
    name?: string;
    zoneinfo?: string;
  } = {};

  // /services/oauth2/userinfo requires the `openid` scope; sf CLI tokens often omit `openid`
  // and return 403 Missing_OAuth_Token, so treat userinfo as best-effort and fall back to REST API.
  try {
    const userinfoRes = await fetchFn(`${base}/services/oauth2/userinfo`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (userinfoRes.ok) {
      ui = (await userinfoRes.json()) as typeof ui;
    }
  } catch {
    // Best-effort only
  }

  let orgId = ui.organization_id || options?.fallbackOrgId || '';
  let userId = ui.user_id || options?.fallbackUserId || '';
  let username = ui.preferred_username || options?.fallbackUsername || userId;
  let email = ui.email;
  let timeZoneSidKey = ui.zoneinfo || 'UTC';
  let profileName = 'Standard User';
  let orgName = orgId;
  let isSandbox = Boolean(options?.isSandbox);

  if (userId || username) {
    try {
      const whereClause = userId
        ? `Id = '${userId.replace(/[^A-Za-z0-9]/g, '')}'`
        : `Username = '${username.replace(/'/g, "\\'")}'`;
      const userQ = await fetchFn(
        `${base}/services/data/v62.0/query/?q=${encodeURIComponent(
          `SELECT Id, Username, Email, TimeZoneSidKey, Profile.Name, IsActive, UserType FROM User WHERE ${whereClause} LIMIT 1`,
        )}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      if (userQ.status === 401) {
        throw new Error(
          'Salesforce session expired or invalid (401). Re-run "sf org login web" or "free-read login".',
        );
      }
      if (userQ.ok) {
        const data = (await userQ.json()) as {
          records?: Array<{
            Id?: string;
            Username?: string;
            Email?: string;
            TimeZoneSidKey?: string;
            IsActive?: boolean;
            UserType?: string;
            Profile?: { Name?: string } | null;
          }>;
        };
        const row = data.records?.[0];
        if (row) {
          if (row.IsActive === false) {
            throw new Error(`Salesforce user '${row.Username || username}' is inactive.`);
          }
          if (row.UserType && row.UserType !== 'Standard') {
            throw new Error(`UserType '${row.UserType}' is not supported; only Standard Salesforce users are supported.`);
          }
          userId = row.Id || userId;
          username = row.Username || username;
          email = email || row.Email;
          timeZoneSidKey = row.TimeZoneSidKey || timeZoneSidKey;
          profileName = row.Profile?.Name || profileName;
        }
      }
    } catch (err) {
      if (
        err instanceof Error &&
        (err.message.includes('inactive') ||
          err.message.includes('UserType') ||
          err.message.includes('session expired'))
      ) {
        throw err;
      }
    }
  }

  try {
    const orgQ = await fetchFn(
      `${base}/services/data/v62.0/query/?q=${encodeURIComponent('SELECT Id, Name, IsSandbox FROM Organization LIMIT 1')}`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (orgQ.ok) {
      const data = (await orgQ.json()) as { records?: Array<{ Id?: string; Name?: string; IsSandbox?: boolean }> };
      const orgRow = data.records?.[0];
      if (orgRow) {
        orgId = orgId || orgRow.Id || '';
        orgName = orgRow.Name || orgName || orgId;
        if (orgRow.IsSandbox !== undefined) isSandbox = Boolean(orgRow.IsSandbox);
      }
    }
  } catch {
    // Non-fatal if Organization query is restricted
  }

  if (!orgId || !userId) {
    throw new Error(
      'Unable to resolve Salesforce OrgId and UserId from userinfo or REST API. Re-authenticate with "sf org login web" or "free-read login".',
    );
  }

  return {
    orgId,
    orgName: orgName || orgId,
    userId,
    username: username || userId,
    email,
    timeZoneSidKey,
    profileName,
    instanceUrl: base,
    isSandbox,
  };
}

function isRedactedSfToken(token: string | undefined): boolean {
  if (!token) return true;
  const trimmed = token.trim();
  return !trimmed || trimmed.includes('[REDACTED]') || /\s/.test(trimmed);
}

async function resolveSfCliAccessToken(
  targetOrg: string,
  displayToken: string | undefined,
  execFileFn: ExecFileFn,
): Promise<string> {
  if (!isRedactedSfToken(displayToken)) {
    return displayToken!.trim();
  }
  const { stdout } = await execFileFn(
    'sf',
    ['org', 'auth', 'show-access-token', '--target-org', targetOrg, '--json'],
    { timeout: 15_000 },
  );
  const parsed = JSON.parse(stdout) as { result?: { accessToken?: string } };
  const token = parsed.result?.accessToken?.trim();
  if (isRedactedSfToken(token)) {
    throw new Error(
      `sf CLI session for '${targetOrg}' did not return a usable access token. Re-run "sf org login web" or "free-read login".`,
    );
  }
  return token!;
}

export async function connectViaSfCli(
  targetOrg: string,
  deps?: LocalSfdcAuthDeps,
): Promise<LocalConnectionResult> {
  const execFileFn = deps?.execFileFn ?? defaultExecFile;
  const { stdout } = await execFileFn(
    'sf',
    ['org', 'display', '--target-org', targetOrg, '--json'],
    { timeout: 15_000 },
  );
  const parsed = JSON.parse(stdout) as {
    result?: {
      id?: string;
      accessToken?: string;
      instanceUrl?: string;
      username?: string;
      alias?: string;
      sfdxAuthUrl?: string;
    };
  };
  const r = parsed.result;
  if (!r?.instanceUrl) {
    throw new Error(`sf org display did not return an instanceUrl for '${targetOrg}'.`);
  }

  const accessToken = await resolveSfCliAccessToken(targetOrg, r.accessToken, execFileFn);
  const instanceUrl = r.instanceUrl.replace(/\/+$/, '');
  const identity = await fetchSfdcUserIdentity(instanceUrl, accessToken, {
    fetchFn: deps?.fetchFn,
    fallbackOrgId: r.id,
    fallbackUsername: r.username,
    isSandbox: instanceUrl.includes('.sandbox.') || instanceUrl.includes('test.salesforce.com'),
  });

  return {
    authMode: 'sf_cli',
    identity,
    accessToken,
    secretPayload: {
      sfTargetOrg: targetOrg,
      userId: identity.userId,
      username: identity.username,
      timeZoneSidKey: identity.timeZoneSidKey,
      profileName: identity.profileName,
    },
  };
}

export interface OAuthPkceFlowHandle {
  authorizeUrl: string;
  redirectUri: string;
  waitForCompletion: Promise<LocalConnectionResult>;
  cancel: () => void;
}

export async function startOAuthPkceFlow(options: {
  loginUrl?: string;
  clientId: string;
  port?: number;
  redirectPath?: string;
  deps?: LocalSfdcAuthDeps;
}): Promise<OAuthPkceFlowHandle> {
  const fetchFn = options.deps?.fetchFn ?? globalThis.fetch;
  const validatedLogin = await validateOutboundHttpsUrl(options.loginUrl ?? 'https://login.salesforce.com', {
    lookupFn: options.deps?.ssrfLookupFn,
    requireHttps: true,
  });
  const loginBase = validatedLogin.origin;

  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const state = crypto.randomBytes(16).toString('base64url');

  const desiredPort = options.port ?? (options.clientId === 'PlatformCLI' ? 1717 : 0);
  const redirectPath = options.redirectPath ?? (options.clientId === 'PlatformCLI' ? '/OauthRedirect' : '/callback');

  let resolveFlow!: (res: LocalConnectionResult) => void;
  let rejectFlow!: (err: unknown) => void;
  const waitForCompletion = new Promise<LocalConnectionResult>((resolve, reject) => {
    resolveFlow = resolve;
    rejectFlow = reject;
  });

  let settled = false;
  const server = http.createServer(async (req, res) => {
    if (!req.url) {
      res.writeHead(400).end('Bad Request');
      return;
    }
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (reqUrl.pathname !== redirectPath) {
      res.writeHead(404).end('Not Found');
      return;
    }

    const errorParam = reqUrl.searchParams.get('error');
    if (errorParam) {
      const desc = reqUrl.searchParams.get('error_description') || errorParam;
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        `<html><body><h3>Salesforce authentication failed</h3><p>${escapeHtml(desc)}</p></body></html>`,
      );
      if (!settled) {
        settled = true;
        server.close();
        rejectFlow(new Error(`Salesforce OAuth error: ${desc}`));
      }
      return;
    }

    const code = reqUrl.searchParams.get('code') ?? '';
    const returnedState = reqUrl.searchParams.get('state') ?? '';
    if (!code || returnedState !== state) {
      res.writeHead(400).end('Invalid OAuth state or missing code.');
      if (!settled) {
        settled = true;
        server.close();
        rejectFlow(new Error('OAuth callback state mismatch or missing authorization code.'));
      }
      return;
    }

    try {
      const tokenBody = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: options.clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      });
      const tokenRes = await fetchFn(`${loginBase}/services/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenBody.toString(),
      });
      if (!tokenRes.ok) {
        const errText = await tokenRes.text().catch(() => '');
        throw new Error(`Salesforce token exchange failed (${tokenRes.status}): ${errText}`);
      }
      const tokenJson = (await tokenRes.json()) as {
        id?: string;
        access_token?: string;
        refresh_token?: string;
        instance_url?: string;
      };
      if (!tokenJson.access_token || !tokenJson.instance_url) {
        throw new Error('Salesforce token response missing access_token or instance_url.');
      }

      const idMatch = tokenJson.id ? /\/id\/([A-Za-z0-9]+)\/([A-Za-z0-9]+)/.exec(tokenJson.id) : null;
      const identity = await fetchSfdcUserIdentity(tokenJson.instance_url, tokenJson.access_token, {
        fetchFn,
        fallbackOrgId: idMatch?.[1],
        fallbackUserId: idMatch?.[2],
        isSandbox: loginBase.includes('test.salesforce.com'),
      });

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        '<html><body style="font-family:system-ui;padding:32px"><h2>free-read connected!</h2><p>You may close this browser tab and return to your terminal or local dashboard.</p></body></html>',
      );
      if (!settled) {
        settled = true;
        server.close();
        resolveFlow({
          authMode: 'local_oauth_pkce',
          identity,
          accessToken: tokenJson.access_token,
          secretPayload: {
            refreshToken: tokenJson.refresh_token,
            clientId: options.clientId,
            loginUrl: loginBase,
            userId: identity.userId,
            username: identity.username,
            timeZoneSidKey: identity.timeZoneSidKey,
            profileName: identity.profileName,
          },
        });
      }
    } catch (err) {
      res.writeHead(500).end('Authentication failed. Check terminal for details.');
      if (!settled) {
        settled = true;
        server.close();
        rejectFlow(err);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(desiredPort, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const boundPort = typeof addr === 'object' && addr ? addr.port : desiredPort;
  const hostForRedirect = options.clientId === 'PlatformCLI' ? 'localhost' : '127.0.0.1';
  const redirectUri = `http://${hostForRedirect}:${boundPort}${redirectPath}`;

  const authParams = new URLSearchParams({
    response_type: 'code',
    client_id: options.clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
    scope: 'api refresh_token openid id',
  });
  const authorizeUrl = `${loginBase}/services/oauth2/authorize?${authParams.toString()}`;

  return {
    authorizeUrl,
    redirectUri,
    waitForCompletion,
    cancel: () => {
      if (!settled) {
        settled = true;
        server.close();
        rejectFlow(new Error('OAuth PKCE flow cancelled.'));
      }
    },
  };
}

export async function resolveLocalAccessToken(
  authMode: 'sf_cli' | 'local_oauth_pkce' | string,
  secret: LocalCredentialSecret,
  fallbackInstanceUrl: string,
  deps?: LocalSfdcAuthDeps,
): Promise<{ accessToken: string; instanceUrl: string }> {
  if (authMode === 'sf_cli') {
    const target = secret.sfTargetOrg;
    if (!target) {
      throw new Error('Local sf_cli credential missing sfTargetOrg.');
    }
    const execFileFn = deps?.execFileFn ?? defaultExecFile;
    const { stdout } = await execFileFn('sf', ['org', 'display', '--target-org', target, '--json'], {
      timeout: 15_000,
    });
    const parsed = JSON.parse(stdout) as { result?: { accessToken?: string; instanceUrl?: string } };
    const accessToken = await resolveSfCliAccessToken(target, parsed.result?.accessToken, execFileFn);
    return {
      accessToken,
      instanceUrl: (parsed.result?.instanceUrl || fallbackInstanceUrl).replace(/\/+$/, ''),
    };
  }

  if (authMode === 'local_oauth_pkce') {
    if (!secret.refreshToken || !secret.clientId) {
      throw new Error('Local OAuth PKCE credential missing refreshToken or clientId. Re-run "free-read login".');
    }
    const fetchFn = deps?.fetchFn ?? globalThis.fetch;
    const loginBase = (secret.loginUrl || 'https://login.salesforce.com').replace(/\/+$/, '');
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: secret.clientId,
      refresh_token: secret.refreshToken,
    });
    const res = await fetchFn(`${loginBase}/services/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Failed to refresh local Salesforce token (${res.status}): ${errText}`);
    }
    const json = (await res.json()) as { access_token?: string; instance_url?: string };
    if (!json.access_token) {
      throw new Error('Salesforce refresh response missing access_token.');
    }
    return {
      accessToken: json.access_token,
      instanceUrl: (json.instance_url || fallbackInstanceUrl).replace(/\/+$/, ''),
    };
  }

  throw new Error(`Unsupported local authMode '${authMode}'.`);
}

export async function openBrowserUrl(url: string): Promise<void> {
  const cmd =
    process.platform === 'darwin'
      ? { file: 'open', args: [url] }
      : process.platform === 'win32'
        ? { file: 'cmd', args: ['/c', 'start', '', url] }
        : { file: 'xdg-open', args: [url] };
  try {
    await execFileAsync(cmd.file, cmd.args, { timeout: 5000 });
  } catch {
    // Non-fatal in headless / SSH / Docker environments
  }
}

export interface SalesforceObjectSummary {
  name: string;
  label: string;
  custom: boolean;
  keyPrefix: string | null;
  starter: boolean;
  inAllowlist: boolean;
}

const DEFAULT_STARTER_OBJECTS = new Set([
  'Account',
  'Contact',
  'Opportunity',
  'Lead',
  'Case',
  'Task',
  'Event',
]);

const NOISY_SUFFIXES = [
  'Share',
  'History',
  'Feed',
  'ChangeEvent',
  'Tag',
  'CleanInfo',
  '__e',
  '__mdt',
  '__b',
  '__x',
  '__ka',
  '__kav',
  '__DataCategorySelection',
  '__VoteStat',
  '__ViewStat',
];

const NOISY_PREFIXES = [
  'Setup',
  'Apex',
  'Cron',
  'Async',
  'Auth',
  'Oauth',
  'PlatformStatus',
  'ExternalString',
  'Visualforce',
  'StaticResource',
  'Flow',
];

const NOISY_EXACT = new Set([
  'FieldPermissions',
  'ObjectPermissions',
  'PermissionSetAssignment',
  'PermissionSetGroupComponent',
  'EntityDefinition',
  'FieldDefinition',
  'UserRecordAccess',
  'LoginHistory',
  'BackgroundOperation',
  'EventRelation',
  'TaskRelation',
]);

export function isNoisySystemSObject(name: string): boolean {
  if (NOISY_EXACT.has(name)) return true;
  if (NOISY_SUFFIXES.some((s) => name.endsWith(s))) return true;
  if (NOISY_PREFIXES.some((p) => name.startsWith(p))) return true;
  return false;
}

export async function listSalesforceObjects(
  instanceUrl: string,
  accessToken: string,
  options?: {
    fetchFn?: typeof fetch;
    includeAll?: boolean;
    customOnly?: boolean;
    search?: string;
    starterPreset?: string[];
    currentAllowlist?: string[];
  },
): Promise<SalesforceObjectSummary[]> {
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const base = instanceUrl.replace(/\/+$/, '');
  const res = await fetchFn(`${base}/services/data/v62.0/sobjects/`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Salesforce /sobjects/ lookup failed (${res.status}): ${text}`);
  }
  const data = (await res.json()) as {
    sobjects?: Array<{
      name: string;
      label?: string;
      custom?: boolean;
      keyPrefix?: string | null;
      queryable?: boolean;
      retrieveable?: boolean;
    }>;
  };

  const starterSet = options?.starterPreset ? new Set(options.starterPreset) : DEFAULT_STARTER_OBJECTS;
  const allowSet = new Set((options?.currentAllowlist ?? []).map((s) => s.toLowerCase()));
  const searchLower = options?.search?.trim().toLowerCase() ?? '';

  const out: SalesforceObjectSummary[] = [];
  for (const s of data.sobjects ?? []) {
    if (s.queryable === false || s.retrieveable === false) continue;
    const isCustom = Boolean(s.custom);
    const inAllowlist = allowSet.has(s.name.toLowerCase());
    if (!options?.includeAll && !inAllowlist && !starterSet.has(s.name) && isNoisySystemSObject(s.name)) {
      continue;
    }
    if (options?.customOnly && !isCustom) continue;
    const label = s.label ?? s.name;
    if (searchLower && !s.name.toLowerCase().includes(searchLower) && !label.toLowerCase().includes(searchLower)) {
      continue;
    }
    out.push({
      name: s.name,
      label,
      custom: isCustom,
      keyPrefix: s.keyPrefix ?? null,
      starter: starterSet.has(s.name),
      inAllowlist,
    });
  }

  out.sort((a, b) => {
    const rank = (x: SalesforceObjectSummary) =>
      x.inAllowlist ? 0 : x.starter ? 1 : x.custom ? 2 : 3;
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });

  return out;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}
