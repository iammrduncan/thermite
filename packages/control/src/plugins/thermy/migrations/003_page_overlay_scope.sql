-- Thermy Page-Scoped Overlay Sessions (idempotent additive migration).
-- Deduplicates any active page-scoped rows and enforces at most one active overlay thread
-- per (owner_principal_id, scope_id) where scope_kind = 'page'.

WITH ranked_active_page AS (
  SELECT
    session_id,
    ROW_NUMBER() OVER (
      PARTITION BY owner_principal_id, scope_kind, scope_id
      ORDER BY updated_at DESC NULLS LAST, created_at DESC NULLS LAST, session_id DESC
    ) AS rn
  FROM session_owners
  WHERE superseded_at IS NULL
    AND scope_kind = 'page'
)
UPDATE session_owners AS s
SET superseded_at = COALESCE(s.updated_at, s.created_at, NOW())
FROM ranked_active_page AS r
WHERE s.session_id = r.session_id
  AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_thermy_active_page_scope
  ON session_owners (owner_principal_id, scope_id)
  WHERE superseded_at IS NULL AND scope_kind = 'page';
