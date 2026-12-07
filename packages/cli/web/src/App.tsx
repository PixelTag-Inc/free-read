import React, { useEffect, useState } from 'react';
import { apiFetch, setCsrfToken } from './api';
import type { LocalMePayload } from './types';
import { LocalConnectView } from './views/LocalConnectView';
import { LocalObjectsSyncView } from './views/LocalObjectsSyncView';
import { LocalMcpSetupView } from './views/LocalMcpSetupView';

type TabId = 'local' | 'objects' | 'mcp';

export function App() {
  const [me, setMe] = useState<LocalMePayload>({ authenticated: false, mode: 'local' });
  const [tab, setTab] = useState<TabId>('local');

  async function refresh() {
    const data = await apiFetch<LocalMePayload>('/api/me');
    if (data.csrfToken) setCsrfToken(data.csrfToken);
    setMe(data);
  }

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <div className="shell">
      <header className="row" style={{ justifyContent: 'space-between', marginBottom: 16 }}>
        <h1 style={{ margin: 0 }}>free-read</h1>
        <span className="badge ok">Local (MIT)</span>
      </header>

      <nav className="nav">
        <button className={`tab ${tab === 'local' ? 'active' : ''}`} onClick={() => setTab('local')}>Local Orgs</button>
        <button className={`tab ${tab === 'objects' ? 'active' : ''}`} onClick={() => setTab('objects')}>Objects & Sync</button>
        <button className={`tab ${tab === 'mcp' ? 'active' : ''}`} onClick={() => setTab('mcp')}>MCP Setup</button>
      </nav>

      {tab === 'local' && <LocalConnectView me={me} onRefresh={() => void refresh()} />}
      {tab === 'objects' && <LocalObjectsSyncView me={me} onRefresh={() => void refresh()} />}
      {tab === 'mcp' && <LocalMcpSetupView me={me} />}
    </div>
  );
}
