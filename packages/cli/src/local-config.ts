import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export interface LocalConfig {
  port: number;
  bindHost: string;
  publicBaseUrl: string;
  dataDir: string;
  encryptionMasterKeys: Record<number, Buffer>;
  currentKeyVersion: number;
  localBearerToken: string;
  localDockerBridge: boolean;
  localSfdcClientId: string;
  queryTimeoutMs: number;
  maxConcurrentQueriesPerOrg: number;
  queryPoolSize: number;
  mmapSizeBytes: number;
  jwtSecret: Buffer;
  sessionSecret: Buffer;
}

function readSecretOrFile(
  env: NodeJS.ProcessEnv,
  valueKey: string,
  fileKey: string,
): string | undefined {
  const filePath = env[fileKey];
  if (filePath && filePath.trim()) {
    return fs.readFileSync(filePath.trim(), 'utf8').trim();
  }
  const direct = env[valueKey];
  return direct && direct.trim() ? direct.trim() : undefined;
}

function decodeKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const b64 = Buffer.from(trimmed, 'base64');
  if (b64.length === 32) {
    return b64;
  }
  throw new Error('ENCRYPTION_MASTER_KEY must be 32 bytes (64 hex chars or 32-byte base64).');
}

function parseMasterKeys(raw: string): {
  keys: Record<number, Buffer>;
  currentVersion: number;
} {
  if (raw.includes(':')) {
    const keys: Record<number, Buffer> = {};
    let maxVer = 1;
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const [verRaw, keyRaw] = trimmed.split(':');
      const ver = Number(verRaw.replace(/^v/i, ''));
      if (!Number.isInteger(ver) || ver < 1) {
        throw new Error(`Invalid encryption key version '${verRaw}'.`);
      }
      keys[ver] = decodeKeyMaterial(keyRaw);
      if (ver > maxVer) maxVer = ver;
    }
    return { keys, currentVersion: maxVer };
  }
  return { keys: { 1: decodeKeyMaterial(raw) }, currentVersion: 1 };
}

function ensureLocalSecretFile(
  dataDir: string,
  fileName: string,
  generator: () => string,
): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dataDir, fileName);
  if (fs.existsSync(filePath)) {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Ignore chmod failures on filesystems that don't support POSIX modes
    }
    const existing = fs.readFileSync(filePath, 'utf8').trim();
    if (existing) return existing;
  }
  const value = generator();
  try {
    fs.writeFileSync(filePath, `${value}\n`, { mode: 0o600, flag: 'wx' });
    return value;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return fs.readFileSync(filePath, 'utf8').trim();
    }
    throw err;
  }
}

export function rotateLocalBearerToken(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dataDir, '.local-token');
  const next = `fr_local_${crypto.randomBytes(24).toString('base64url')}`;
  fs.writeFileSync(filePath, `${next}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on non-POSIX filesystems
  }
  return next;
}

export function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return LOOPBACK_HOSTS.has(clean) || clean === '127.0.0.1';
}

export function findWorkspaceDataDir(
  cwd: string = process.cwd(),
  homeDir: string = os.homedir(),
): string | null {
  const resolvedHome = path.resolve(homeDir);
  let cur = path.resolve(cwd);
  while (true) {
    if (cur === resolvedHome) {
      break;
    }
    const candidate = path.join(cur, '.free-read');
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // Ignore unreadable directories while walking up
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }
  return null;
}

export function resolveLocalDataDir(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  homeDir: string = os.homedir(),
): string {
  const explicit = env.DATA_DIR?.trim();
  if (explicit) {
    return path.resolve(cwd, explicit);
  }
  return findWorkspaceDataDir(cwd, homeDir) ?? path.join(path.resolve(homeDir), '.free-read');
}

export function loadLocalConfig(
  env: NodeJS.ProcessEnv = process.env,
  options?: { cwd?: string; homeDir?: string },
): LocalConfig {
  const port = Number(env.PORT ?? '8080');
  const bindHost = (env.BIND_HOST ?? '127.0.0.1').trim();
  const localDockerBridge = env.LOCAL_DOCKER_BRIDGE === '1' || env.LOCAL_DOCKER_BRIDGE === 'true';

  if (!localDockerBridge && !isLoopbackHostname(bindHost)) {
    throw new Error(
      `Local mode must bind strictly to loopback (127.0.0.1, ::1, or localhost); received BIND_HOST='${bindHost}'.`,
    );
  }

  const publicBaseUrl = (env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const dataDir = resolveLocalDataDir(env, options?.cwd, options?.homeDir);

  const rawMaster =
    readSecretOrFile(env, 'ENCRYPTION_MASTER_KEY', 'ENCRYPTION_MASTER_KEY_FILE') ??
    ensureLocalSecretFile(dataDir, '.master-key', () => crypto.randomBytes(32).toString('hex'));
  const { keys: encryptionMasterKeys, currentVersion: currentKeyVersion } = parseMasterKeys(rawMaster);

  const localBearerToken =
    env.LOCAL_BEARER_TOKEN?.trim() ||
    ensureLocalSecretFile(dataDir, '.local-token', () => `fr_local_${crypto.randomBytes(24).toString('base64url')}`);
  const localSfdcClientId = env.LOCAL_SFDC_CLIENT_ID?.trim() || 'PlatformCLI';

  const queryTimeoutMs = Number(env.QUERY_TIMEOUT_MS ?? '10000');
  const maxConcurrentQueriesPerOrg = Number(env.MAX_CONCURRENT_QUERIES_PER_ORG ?? '16');
  const defaultPoolSize = Math.min(4, Math.max(2, os.availableParallelism()));
  const queryPoolSize = Number(env.QUERY_POOL_SIZE ?? String(defaultPoolSize));
  const mmapSizeBytes = Number(env.SQLITE_MMAP_SIZE_BYTES ?? String(268_435_456));

  const jwtSecretRaw = env.JWT_SECRET ?? encryptionMasterKeys[currentKeyVersion].toString('hex');
  const sessionSecretRaw = env.SESSION_SECRET ?? jwtSecretRaw;

  return {
    port,
    bindHost,
    publicBaseUrl,
    dataDir,
    encryptionMasterKeys,
    currentKeyVersion,
    localBearerToken,
    localDockerBridge,
    localSfdcClientId,
    queryTimeoutMs,
    maxConcurrentQueriesPerOrg,
    queryPoolSize,
    mmapSizeBytes,
    jwtSecret: Buffer.from(jwtSecretRaw, 'utf8'),
    sessionSecret: Buffer.from(sessionSecretRaw, 'utf8'),
  };
}
