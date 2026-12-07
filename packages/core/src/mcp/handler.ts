import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  McpServer,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import { FreeReadError } from '../query/types.ts';
import type { FreeReadToolService } from './tools.ts';

export { localhostAllowedHostnames, localhostAllowedOrigins };

export interface McpCallerContext {
  orgId: string;
  userId: string;
  authType: 'oauth' | 'pat' | 'local';
  requestId: string;
}

export function createFreeReadMcpServer(
  toolService: FreeReadToolService,
  getCaller: () => McpCallerContext,
): McpServer {
  const server = new McpServer(
    { name: 'free-read', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.registerTool(
    'describe',
    {
      title: 'Describe Salesforce Schema',
      description:
        'Inspect synced Salesforce objects or a specific object schema filtered strictly by the caller CRUD and FLS permissions.',
      inputSchema: z.object({
        object: z.string().optional().describe('Optional sObject API name (omit for compact catalog).'),
        includePicklistValues: z.boolean().optional().describe('Include picklist values for fields.'),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
      },
    },
    async (args) => {
      try {
        const res = await toolService.describe(getCaller(), args);
        const structured = res as unknown as Record<string, unknown>;
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
          structuredContent: structured,
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'query',
    {
      title: 'Query Salesforce Snapshot (SOQL)',
      description:
        'Execute read-only SOQL queries against the org SQLite snapshot with Salesforce CRUD, FLS, sharing, and query-time formula enforcement.',
      inputSchema: z.object({
        soql: z.string().optional().describe('SOQL query string (provide either soql or cursor).'),
        cursor: z.string().optional().describe('Opaque pagination cursor from prior query response.'),
        pageSize: z.number().int().min(1).max(2000).optional().describe('Page size (default 200, max 2000).'),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
      },
    },
    async (args) => {
      try {
        const res = await toolService.query(getCaller(), args);
        const structured = res as unknown as Record<string, unknown>;
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
          structuredContent: structured,
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  return server;
}

export interface McpHttpHandlerOptions {
  allowedHosts: string[];
  allowedOrigins: string[];
}

export function buildMcpHttpHandler(
  options: McpHttpHandlerOptions,
  toolService: FreeReadToolService,
) {
  const mcpHandler = createMcpHandler(
    ({ authInfo, requestInfo }) => {
      const extra = (authInfo?.extra ?? {}) as {
        orgId?: string;
        userId?: string;
        authType?: 'oauth' | 'pat' | 'local';
      };
      const requestId = requestInfo?.headers.get('x-request-id') ?? 'mcp-req';
      return createFreeReadMcpServer(toolService, () => ({
        orgId: extra.orgId ?? '',
        userId: extra.userId ?? '',
        authType: extra.authType ?? 'oauth',
        requestId,
      }));
    },
    {
      legacy: 'stateless',
      maxRequestBodySize: 256 * 1024,
    },
  );

  const { allowedHosts, allowedOrigins } = options;

  return {
    mcpHandler,
    validateDnsRebinding(request: Request): Response | undefined {
      const hostErr = hostHeaderValidationResponse(request, allowedHosts);
      if (hostErr) return hostErr;
      if (request.headers.has('origin')) {
        const originErr = originValidationResponse(request, allowedOrigins);
        if (originErr) return originErr;
      }
      return undefined;
    },
  };
}

function formatToolError(err: unknown) {
  const payload =
    err instanceof FreeReadError
      ? err.toJSONPayload()
      : {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
        };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}
