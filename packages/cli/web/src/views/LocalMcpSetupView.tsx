import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api';
import type { LocalMePayload } from '../types';

export function LocalMcpSetupView({ me }: { me: LocalMePayload }) {
  const [localCfg, setLocalCfg] = useState<{
    localToken: string;
    mcpHttpUrl: string;
    stdioConfig: Record<string, unknown>;
  } | null>(null);

  useEffect(() => {
    void apiFetch<{ localToken: string; mcpHttpUrl: string; stdioConfig: Record<string, unknown> }>('/api/local/mcp-config')
      .then(setLocalCfg)
      .catch(() => {});
  }, [me.activeOrg?.orgId]);

  const httpConfig = localCfg
    ? {
        mcpServers: {
          freeread: {
            url: localCfg.mcpHttpUrl,
            headers: { Authorization: `Bearer ${localCfg.localToken}` },
          },
        },
      }
    : null;

  return (
    <div>
      <div className="card">
        <h2>Local stdio MCP (Recommended for Claude / Cursor / Antigravity)</h2>
        <p>Runs locally over stdin/stdout directly against your on-disk SQLite snapshots (zero network ports):</p>
        <pre>{JSON.stringify(localCfg?.stdioConfig ?? {}, null, 2)}</pre>
      </div>

      <div className="card">
        <h3>Localhost Streamable HTTP MCP</h3>
        <p>Endpoint (loopback only): <code>{localCfg?.mcpHttpUrl ?? 'http://127.0.0.1:8080/mcp'}</code></p>
        <pre>{JSON.stringify(httpConfig ?? {}, null, 2)}</pre>
      </div>
    </div>
  );
}
