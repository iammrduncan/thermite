CREATE TABLE IF NOT EXISTS config (
  owner_principal_id TEXT PRIMARY KEY DEFAULT 'owner',
  provider_id TEXT,
  model TEXT,
  effort TEXT NOT NULL DEFAULT 'medium',
  instructions TEXT NOT NULL DEFAULT '',
  daily_spend_cap_usd DOUBLE PRECISION,
  permission_mode TEXT NOT NULL DEFAULT 'ask' CHECK (permission_mode IN ('ask', 'auto', 'yolo')),
  reviewer_provider TEXT,
  reviewer_model TEXT,
  reviewer_effort TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inbox_state (
  item_id TEXT NOT NULL,
  owner_principal_id TEXT NOT NULL DEFAULT 'owner',
  unread BOOLEAN NOT NULL DEFAULT TRUE,
  starred BOOLEAN NOT NULL DEFAULT FALSE,
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  session_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_principal_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_thermy_inbox_owner_updated
  ON inbox_state (owner_principal_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS session_owners (
  session_id TEXT PRIMARY KEY,
  owner_principal_id TEXT NOT NULL DEFAULT 'owner',
  title TEXT NOT NULL DEFAULT 'New conversation',
  inbox_item_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_thermy_sessions_owner_updated
  ON session_owners (owner_principal_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS profile_owners (
  profile_id TEXT PRIMARY KEY,
  owner_principal_id TEXT NOT NULL UNIQUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
