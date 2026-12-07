CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS orgs (
  org_id TEXT PRIMARY KEY,
  org_name TEXT NOT NULL,
  instance_url TEXT NOT NULL,
  is_sandbox INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  shard_id TEXT,
  active_generation INTEGER NOT NULL DEFAULT 0,
  last_synced_at TEXT,
  last_queried_at TEXT,
  sync_schedule TEXT NOT NULL DEFAULT 'daily',
  sync_hour_utc INTEGER NOT NULL DEFAULT 4,
  sync_mode TEXT NOT NULL DEFAULT 'full',
  sync_config_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orgs_shard ON orgs (shard_id);

CREATE TABLE IF NOT EXISTS org_credentials (
  org_id TEXT PRIMARY KEY REFERENCES orgs(org_id) ON DELETE CASCADE,
  auth_mode TEXT NOT NULL,
  encrypted_secret_blob TEXT NOT NULL,
  key_version INTEGER NOT NULL,
  preflight_status TEXT NOT NULL,
  preflight_checked_at TEXT
);

CREATE TABLE IF NOT EXISTS org_members (
  org_id TEXT NOT NULL REFERENCES orgs(org_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  email TEXT,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_org_members_user ON org_members (user_id);

CREATE TABLE IF NOT EXISTS sync_runs (
  run_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(org_id) ON DELETE CASCADE,
  generation_id INTEGER NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  row_count INTEGER NOT NULL DEFAULT 0,
  db_size_bytes INTEGER NOT NULL DEFAULT 0,
  schema_diff_json TEXT,
  warnings_json TEXT,
  error_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_runs_org ON sync_runs (org_id, started_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  user_id TEXT,
  event_type TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_events_org_created ON audit_events (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events (created_at);
