ALTER TABLE config
  ADD COLUMN IF NOT EXISTS soul_override TEXT,
  ADD COLUMN IF NOT EXISTS idle_compact_minutes INTEGER DEFAULT 30,
  ADD COLUMN IF NOT EXISTS idle_compact_tokens INTEGER DEFAULT 30000,
  ADD COLUMN IF NOT EXISTS compact_provider_id TEXT,
  ADD COLUMN IF NOT EXISTS compact_model TEXT,
  ADD COLUMN IF NOT EXISTS meta_json JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE session_owners
  ADD COLUMN IF NOT EXISTS scope_kind TEXT NOT NULL DEFAULT 'general',
  ADD COLUMN IF NOT EXISTS scope_id TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS run_id TEXT,
  ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS compacted_from TEXT,
  ADD COLUMN IF NOT EXISTS handoff TEXT,
  ADD COLUMN IF NOT EXISTS last_turn_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS approx_text_bytes INTEGER NOT NULL DEFAULT 0;

UPDATE session_owners
SET scope_kind = 'inbox',
    scope_id = inbox_item_id
WHERE inbox_item_id IS NOT NULL
  AND inbox_item_id <> ''
  AND (scope_kind = 'general' OR scope_id = '');

WITH ranked_active AS (
  SELECT
    session_id,
    ROW_NUMBER() OVER (
      PARTITION BY owner_principal_id, scope_kind, scope_id
      ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, session_id DESC
    ) AS rn
  FROM session_owners
  WHERE superseded_at IS NULL
    AND scope_kind IN ('campaign', 'inbox')
)
UPDATE session_owners AS s
SET superseded_at = COALESCE(s.updated_at, s.created_at, NOW())
FROM ranked_active AS r
WHERE s.session_id = r.session_id
  AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_thermy_active_scope
  ON session_owners (owner_principal_id, scope_kind, scope_id)
  WHERE superseded_at IS NULL AND scope_kind IN ('campaign', 'inbox');

CREATE INDEX IF NOT EXISTS idx_thermy_sessions_owner_scope
  ON session_owners (owner_principal_id, scope_kind, scope_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS skill_overrides (
  owner_principal_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_principal_id, slug)
);
