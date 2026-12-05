CREATE TABLE IF NOT EXISTS stream_overrides (
  stream TEXT PRIMARY KEY CHECK (stream IN ('EVENTS', 'JOBS', 'LIVE')),
  overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS override_audit (
  id BIGSERIAL PRIMARY KEY,
  stream TEXT NOT NULL CHECK (stream IN ('EVENTS', 'JOBS', 'LIVE')),
  action TEXT NOT NULL CHECK (action IN ('update', 'reset')),
  diff JSONB NOT NULL,
  reason TEXT,
  actor_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  grant_id TEXT,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_override_audit_stream_at
  ON override_audit (stream, applied_at DESC);
