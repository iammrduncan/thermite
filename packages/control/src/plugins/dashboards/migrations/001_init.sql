CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'workspace' CHECK (scope IN ('workspace', 'run', 'campaign')),
  scope_id TEXT,
  scope_run_ids TEXT[],
  scope_campaign_ids TEXT[],
  time_range TEXT NOT NULL DEFAULT '24h',
  version INTEGER NOT NULL DEFAULT 1,
  builtin BOOLEAN NOT NULL DEFAULT FALSE,
  widgets_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (scope = 'workspace' AND scope_id IS NULL)
    OR (scope IN ('run', 'campaign') AND scope_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_dashboards_scope
  ON dashboards (scope, scope_id);

CREATE INDEX IF NOT EXISTS idx_dashboards_updated
  ON dashboards (builtin DESC, updated_at DESC, id ASC);
