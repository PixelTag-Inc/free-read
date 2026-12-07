import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api';
import type { LocalMePayload } from '../types';

interface SfCliOrg {
  alias?: string;
  username: string;
  orgId: string;
  instanceUrl: string;
  isSandbox: boolean;
  isDefault?: boolean;
}

export function LocalConnectView({ me, onRefresh }: { me: LocalMePayload; onRefresh: () => void }) {
  const [sfOrgs, setSfOrgs] = useState<SfCliOrg[]>([]);
  const [loadingOrgs, setLoadingOrgs] = useState(true);
  const [env, setEnv] = useState<'prod' | 'sandbox' | 'custom'>('prod');
  const [customUrl, setCustomUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [errMsg, setErrMsg] = useState('');
  const [localInfo, setLocalInfo] = useState<{ dataDir: string; diskUsageBytes: number } | null>(null);

  useEffect(() => {
    setLoadingOrgs(true);
    void apiFetch<{ orgs: SfCliOrg[] }>('/api/local/sf-orgs')
      .then((r) => setSfOrgs(r.orgs))
      .catch(() => setSfOrgs([]))
      .finally(() => setLoadingOrgs(false));

    void apiFetch<{ dataDir: string; diskUsageBytes: number }>('/api/local/mcp-config')
      .then((r) => setLocalInfo({ dataDir: r.dataDir, diskUsageBytes: r.diskUsageBytes }))
      .catch(() => {});
  }, [me.activeOrg?.orgId]);

  async function connectSfCli(targetOrg: string) {
    setErrMsg('');
    setStatusMsg(`Connecting ${targetOrg} via sf CLI...`);
    try {
      const res = await apiFetch<{ org: { orgName: string; orgId: string } }>('/api/local/connect/sf-cli', {
        method: 'POST',
        body: JSON.stringify({ targetOrg }),
      });
      setStatusMsg(`Connected ${res.org.orgName} (${res.org.orgId}). Go to Objects & Sync to download your snapshot.`);
      onRefresh();
    } catch (e) {
      setStatusMsg('');
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function startPkceLogin() {
    setErrMsg('');
    setStatusMsg('Opening Salesforce login...');
    try {
      const res = await apiFetch<{ flowId: string; authorizeUrl: string }>('/api/local/connect/oauth-pkce', {
        method: 'POST',
        body: JSON.stringify({
          environment: env,
          instanceUrl: env === 'custom' ? customUrl : undefined,
          clientId: clientId.trim() || undefined,
        }),
      });
      window.open(res.authorizeUrl, '_blank', 'noopener,noreferrer');
      setStatusMsg('Waiting for browser Salesforce login callback...');

      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        const poll = await apiFetch<{ status: string; orgId?: string; error?: string }>(
          `/api/local/connect/oauth-pkce/${res.flowId}`,
        );
        if (poll.status === 'succeeded') {
          setStatusMsg(`Connected org ${poll.orgId}.`);
          onRefresh();
          return;
        }
        if (poll.status === 'failed') {
          throw new Error(poll.error || 'OAuth login failed.');
        }
      }
      throw new Error('Timed out waiting for Salesforce browser callback.');
    } catch (e) {
      setStatusMsg('');
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  }

  async function switchOrg(orgId: string) {
    await apiFetch('/api/auth/switch-org', { method: 'POST', body: JSON.stringify({ orgId }) });
    onRefresh();
  }

  return (
    <div>
      <div className="card">
        <h2>Local Salesforce Storage</h2>
        <p>
          All snapshots and credentials stay on this machine under{' '}
          <code>{localInfo?.dataDir ?? '~/.free-read'}</code>
          {localInfo ? ` (${(localInfo.diskUsageBytes / (1024 * 1024)).toFixed(2)} MB used)` : ''}.
          Salesforce enforces your personal CRUD, FLS, and sharing permissions at sync time.
        </p>
        {statusMsg && <p className="badge ok">{statusMsg}</p>}
        {errMsg && <p className="badge danger">{errMsg}</p>}
      </div>

      {me.orgs && me.orgs.length > 0 && (
        <div className="card">
          <h3>Connected Local Orgs</h3>
          {me.orgs.map((o) => (
            <div key={o.orgId} className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <span>
                <strong>{o.orgName}</strong> (<code>{o.orgId}</code>)
                {me.activeOrg?.orgId === o.orgId ? ' [ACTIVE]' : ''}
              </span>
              {me.activeOrg?.orgId !== o.orgId && (
                <button className="ghost" onClick={() => switchOrg(o.orgId)}>Select</button>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <h3>Option 1: Reuse Salesforce CLI (sf) Orgs</h3>
        {loadingOrgs ? (
          <p>Scanning local sf CLI sessions...</p>
        ) : sfOrgs.length === 0 ? (
          <p>No active <code>sf</code> CLI sessions detected. Authenticate via Browser OAuth below or run <code>sf org login web</code>.</p>
        ) : (
          sfOrgs.map((o) => (
            <div key={`${o.orgId}-${o.username}`} className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <span>
                <strong>{o.alias || o.username}</strong> ({o.username} — <code>{o.orgId}</code>)
              </span>
              <button className="primary" onClick={() => connectSfCli(o.alias || o.username)}>Connect</button>
            </div>
          ))
        )}
      </div>

      <div className="card">
        <h3>Option 2: Browser Login (OAuth PKCE)</h3>
        <div className="row" style={{ marginBottom: 10 }}>
          <select value={env} onChange={(e) => setEnv(e.target.value as 'prod' | 'sandbox' | 'custom')}>
            <option value="prod">Production (login.salesforce.com)</option>
            <option value="sandbox">Sandbox (test.salesforce.com)</option>
            <option value="custom">Custom My Domain</option>
          </select>
          {env === 'custom' && (
            <input placeholder="https://acme.my.salesforce.com" value={customUrl} onChange={(e) => setCustomUrl(e.target.value)} />
          )}
          <input placeholder="Optional Client ID (default: PlatformCLI)" value={clientId} onChange={(e) => setClientId(e.target.value)} />
          <button className="primary" onClick={startPkceLogin}>Sign in with Salesforce</button>
        </div>
      </div>
    </div>
  );
}
