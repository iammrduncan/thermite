ALTER TABLE config
  ADD COLUMN IF NOT EXISTS auto_brief_inbox BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS auto_brief_home BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS auto_brief_effort TEXT NOT NULL DEFAULT 'low'
    CHECK (auto_brief_effort IN ('default', 'low', 'medium', 'high')),
  ADD COLUMN IF NOT EXISTS auto_brief_kinds JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS event_cursors (
  reactor_id TEXT PRIMARY KEY,
  last_seq BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inbox_briefings (
  owner_principal_id TEXT NOT NULL DEFAULT 'owner',
  item_id TEXT NOT NULL,
  need_kind TEXT NOT NULL,
  run_id TEXT NOT NULL,
  event_seq BIGINT,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'investigating', 'ready', 'failed', 'skipped')),
  headline TEXT,
  body_markdown TEXT,
  session_id TEXT,
  turn_id TEXT,
  tool_steps_count INTEGER NOT NULL DEFAULT 0,
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  duration_ms INTEGER,
  model TEXT,
  effort TEXT,
  error TEXT,
  skip_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_principal_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_thermy_inbox_briefings_status
  ON inbox_briefings (owner_principal_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS home_briefings (
  owner_principal_id TEXT PRIMARY KEY DEFAULT 'owner',
  status TEXT NOT NULL DEFAULT 'fallback'
    CHECK (status IN ('updating', 'ready', 'fallback', 'failed')),
  state_fingerprint TEXT,
  headline TEXT,
  narrative TEXT,
  model TEXT,
  effort TEXT,
  duration_ms INTEGER,
  error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
