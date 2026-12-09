CREATE TABLE IF NOT EXISTS notebooks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'workspace' CHECK (scope IN ('workspace', 'run', 'campaign')),
  scope_id TEXT,
  scope_run_ids TEXT[],
  scope_campaign_ids TEXT[],
  default_target_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  doc_json JSONB NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  html_trusted BOOLEAN NOT NULL DEFAULT FALSE,
  workspace_volume TEXT NOT NULL,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (scope = 'workspace' AND scope_id IS NULL)
    OR (scope IN ('run', 'campaign') AND scope_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_notebooks_scope
  ON notebooks (scope, scope_id);

CREATE INDEX IF NOT EXISTS idx_notebooks_updated
  ON notebooks (updated_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS notebook_revisions (
  notebook_id TEXT NOT NULL REFERENCES notebooks(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  doc_json JSONB NOT NULL,
  saved_by TEXT,
  saved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (notebook_id, revision)
);

CREATE INDEX IF NOT EXISTS idx_notebook_revisions_nb_rev
  ON notebook_revisions (notebook_id, revision DESC);

CREATE TABLE IF NOT EXISTS output_blobs (
  sha256 TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kernel_sessions (
  session_id TEXT PRIMARY KEY,
  notebook_id TEXT REFERENCES notebooks(id) ON DELETE SET NULL,
  machine_id TEXT NOT NULL,
  runner_boot_id TEXT,
  device_ids TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
  milli_share INTEGER NOT NULL DEFAULT 0,
  wall_id TEXT,
  image TEXT,
  network_mode TEXT NOT NULL DEFAULT 'offline' CHECK (network_mode IN ('offline', 'egress')),
  attach_run_id TEXT,
  attach_commit_ref TEXT,
  mounts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  client_kind TEXT NOT NULL DEFAULT 'web',
  state TEXT NOT NULL DEFAULT 'starting' CHECK (
    state IN ('starting', 'idle', 'busy', 'restarting', 'disconnected', 'stopped')
  ),
  idle_timeout_sec INTEGER NOT NULL DEFAULT 1800,
  started_by TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  stopped_at TIMESTAMPTZ,
  stop_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_kernel_sessions_machine_state
  ON kernel_sessions (machine_id, state);

CREATE INDEX IF NOT EXISTS idx_kernel_sessions_notebook
  ON kernel_sessions (notebook_id, started_at DESC);

CREATE TABLE IF NOT EXISTS user_settings (
  principal_id TEXT NOT NULL,
  plugin_id TEXT NOT NULL,
  settings_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (principal_id, plugin_id)
);
