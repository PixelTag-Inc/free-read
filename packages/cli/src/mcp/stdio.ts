import crypto from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import {
  AuditLogger,
  FreeReadToolService,
  MetricsRegistry,
  NoopQueryGate,
  SlidingWindowRateLimiter,
  createFreeReadMcpServer,
  type CoreStore,
  type GenerationManager,
  type SqliteQueryPool,
} from '@free-read/core';
import type { LocalConfig } from '../local-config.ts';

export interface StdioMcpOptions {
  config: LocalConfig;
  store: CoreStore;
  pool: SqliteQueryPool;
  generationManager: GenerationManager;
  orgSelector?: string;
  stdin?: Readable;
  stdout?: Writable;
}

export async function resolveLocalOrgAndOwner(
  store: CoreStore,
  orgSelector?: string,
): Promise<{ orgId: string; userId: string }> {
  const orgs = await store.listOrgs();
  if (orgs.length === 0) {
    throw new Error('No Salesforce org connected locally. Run "free-read login" and "free-read sync" first.');
  }

  let org = orgs[0];
  if (orgSelector) {
    const match = orgs.find(
      (o) =>
        o.orgId === orgSelector ||
        o.orgName.toLowerCase() === orgSelector.toLowerCase(),
    );
    if (!match) {
      throw new Error(`Local org '${orgSelector}' not found. Run "free-read status" to list connected orgs.`);
    }
    org = match;
  }

  const members = await store.listOrgMembers(org.orgId);
  const owner = members[0];
  if (!owner) {
    throw new Error(`No local owner user recorded for org '${org.orgId}'. Re-run "free-read login".`);
  }
  return { orgId: org.orgId, userId: owner.userId };
}

export async function startLocalStdioMcpServer(options: StdioMcpOptions): Promise<{
  close: () => Promise<void>;
  orgId: string;
  userId: string;
}> {
  const { orgId, userId } = await resolveLocalOrgAndOwner(options.store, options.orgSelector);

  const auditLogger = new AuditLogger(options.store, {
    silentStdout: true,
  });
  const toolService = new FreeReadToolService({
    jwtSecret: options.config.jwtSecret,
    store: options.store,
    pool: options.pool,
    generationManager: options.generationManager,
    gate: new NoopQueryGate(),
    auditLogger,
    metrics: new MetricsRegistry(),
    rateLimiter: new SlidingWindowRateLimiter(),
  });

  const server = createFreeReadMcpServer(toolService, () => ({
    orgId,
    userId,
    authType: 'local',
    requestId: `stdio_${crypto.randomUUID()}`,
  }));

  const transport = new StdioServerTransport(options.stdin, options.stdout);
  await server.connect(transport);

  return {
    orgId,
    userId,
    close: async () => {
      await server.close();
    },
  };
}
