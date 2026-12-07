import React, { useEffect, useState } from 'react';
import { apiFetch } from '../api';
import type { LocalMePayload } from '../types';

export function LocalObjectsSyncView({ me, onRefresh }: { me: LocalMePayload; onRefresh: () => void }) {
  const org = me.activeOrg;
  const [objectsText, setObjectsText] = useState(org?.syncConfig.objectAllowlist.join(', ') ?? '');
  const [denylistText, setDenylistText] = useState(JSON.stringify(org?.syncConfig.fieldDenylist ?? {}, null, 2));
  const [schedule, setSchedule] = useState(org?.syncSchedule ?? 'daily');
  const [syncMode, setSyncMode] = useState(org?.syncMode ?? 'full');
  const [runs, setRuns] = useState<Array<{ runId: string; status: string; mode: string; rowCount: number; startedAt: string }>>([]);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (!org) return;
    setObjectsText(org.syncConfig.objectAllowlist.join(', '));
    setDenylistText(JSON.stringify(org.syncConfig.fieldDenylist ?? {}, null, 2));
    setSchedule(org.syncSchedule);
    setSyncMode(org.syncMode);
    void apiFetch<{ runs: typeof runs }>(`/api/orgs/${org.orgId}/sync-runs`).then((r) => setRuns(r.runs)).catch(() => {});
  }, [org?.orgId]);

  if (!org) return <div className="card">Connect a local Salesforce organization first.</div>;

  async function saveConfig() {
    if (!org) return;
    const allowlist = objectsText.split(',').map((s) => s.trim()).filter(Boolean);
    await apiFetch(`/api/orgs/${org.orgId}/config`, {
      method: 'PUT',
      body: JSON.stringify({
        syncSchedule: schedule,
        syncMode,
        syncConfig: {
          objectAllowlist: allowlist,
          fieldDenylist: JSON.parse(denylistText || '{}'),
          customObjectHierarchyOverrides: {},
        },
      }),
    });
    setMsg('Sync configuration saved.');
    onRefresh();
  }

  async function syncNow() {
    if (!org) return;
    await apiFetch(`/api/orgs/${org.orgId}/sync-now`, { method: 'POST' });
    setMsg('Sync finished.');
    onRefresh();
  }

  async function purgeOrg() {
    if (!org) return;
    await apiFetch(`/api/orgs/${org.orgId}/purge`, { method: 'POST' });
    onRefresh();
  }

  return (
    <div>
      <div className="card">
        <h2>Objects, PII Denylist & Schedule</h2>
        <label>Object Allowlist (comma-separated)</label>
        <input value={objectsText} onChange={(e) => setObjectsText(e.target.value)} style={{ marginBottom: 10 }} />
        <label>Field Denylist JSON (per-object PII exclusions)</label>
        <textarea rows={3} value={denylistText} onChange={(e) => setDenylistText(e.target.value)} style={{ marginBottom: 10 }} />
        <div className="row" style={{ marginBottom: 10 }}>
          <select value={schedule} onChange={(e) => setSchedule(e.target.value)}>
            <option value="daily">Daily</option>
            <option value="12h">Every 12 hours</option>
            <option value="6h">Every 6 hours</option>
          </select>
          <select value={syncMode} onChange={(e) => setSyncMode(e.target.value)}>
            <option value="full">Full Snapshot (default)</option>
            <option value="incremental">Incremental (SystemModstamp)</option>
          </select>
        </div>
        <div className="row">
          <button className="primary" onClick={saveConfig}>Save Config</button>
          <button className="ghost" onClick={syncNow}>Sync Now</button>
        </div>
        {msg && <p className="badge ok">{msg}</p>}
      </div>

      <div className="card">
        <h3>Recent Sync Runs</h3>
        {runs.map((r) => (
          <div key={r.runId} style={{ marginBottom: 6 }}>
            <code>{r.startedAt}</code> — <strong>{r.status}</strong> ({r.mode}, {r.rowCount} rows)
          </div>
        ))}
      </div>

      <div className="card">
        <h3>Danger Zone</h3>
        <button className="danger" onClick={purgeOrg}>Disconnect & Purge Org Data</button>
      </div>
    </div>
  );
}
