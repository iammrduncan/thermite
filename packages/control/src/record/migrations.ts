import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";

export type ControlMigration = Readonly<{
  id: string;
  table: string;
  statements: readonly string[];
}>;

export const CONTROL_TABLES = [
  "thermite_schema_migrations",
  "thermite_events",
  "thermite_projections",
  "thermite_owners",
  "thermite_sessions",
  "thermite_grants",
  "thermite_join_tokens",
  "thermite_machines",
  "thermite_secrets",
  "thermite_audit",
  "thermite_campaigns",
  "thermite_settings",
  "thermite_plugins",
  "thermite_harness_journal",
  "thermite_harness_checkpoints",
  "thermite_providers",
  "kb_collections",
  "kb_blobs",
  "kb_items",
  "kb_versions",
  "kb_chunks",
  "kb_links",
  "kb_grants",
  "kb_run_scopes",
  "thermite_git_credentials",
  "thermite_log_streams",
  "thermite_log_chunks",
  "thermite_llm_requests",
  "thermite_explorer_views",
  "thermite_metric_samples",
  "thermite_attempt_artifacts",
  "thermite_campaign_drafts",
] as const;

export type ControlTableName = (typeof CONTROL_TABLES)[number];

const mig = (id: string, table: string, statements: readonly string[]): ControlMigration => ({
  id,
  table,
  statements,
});

/** Idempotent PostgreSQL 18 DDL for Control Plane tables (one statement per entry). */
export const MIGRATIONS: readonly ControlMigration[] = [
  mig("001_events", "thermite_events", [
    "CREATE TABLE IF NOT EXISTS thermite_events (seq BIGINT PRIMARY KEY, at BIGINT NOT NULL, type TEXT NOT NULL, run_id TEXT, machine_id TEXT, payload JSONB NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_thermite_events_run ON thermite_events (run_id, seq)",
    "CREATE INDEX IF NOT EXISTS idx_thermite_events_machine ON thermite_events (machine_id, seq)",
  ]),
  mig("002_projections", "thermite_projections", [
    "CREATE TABLE IF NOT EXISTS thermite_projections (table_name TEXT NOT NULL, id TEXT NOT NULL, run_id TEXT, data JSONB NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (table_name, id))",
    "CREATE INDEX IF NOT EXISTS idx_thermite_projections_run ON thermite_projections (table_name, run_id)",
  ]),
  mig("003_owners_sessions", "thermite_owners", [
    "CREATE TABLE IF NOT EXISTS thermite_owners (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE TABLE IF NOT EXISTS thermite_sessions (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES thermite_owners(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL)",
  ]),
  mig("004_grants_join_tokens", "thermite_grants", [
    "CREATE TABLE IF NOT EXISTS thermite_grants (id TEXT PRIMARY KEY, label TEXT NOT NULL, principal_kind TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, grant_json JSONB NOT NULL, granted_by TEXT NOT NULL, expires_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE TABLE IF NOT EXISTS thermite_join_tokens (id TEXT PRIMARY KEY, label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_by TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, consumed_at TIMESTAMPTZ, consumed_by_machine_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
  ]),
  mig("005_machines", "thermite_machines", [
    "CREATE TABLE IF NOT EXISTS thermite_machines (machine_id TEXT PRIMARY KEY, name TEXT NOT NULL, public_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'online', wall_plugin TEXT NOT NULL, wall_version TEXT NOT NULL, wall_passed BOOLEAN NOT NULL DEFAULT FALSE, devices JSONB NOT NULL DEFAULT '[]'::jsonb, enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
  ]),
  mig("006_secrets_audit", "thermite_secrets", [
    "CREATE TABLE IF NOT EXISTS thermite_secrets (scope TEXT NOT NULL, key TEXT NOT NULL, ciphertext TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (scope, key))",
    "CREATE TABLE IF NOT EXISTS thermite_audit (id BIGSERIAL PRIMARY KEY, at TIMESTAMPTZ NOT NULL DEFAULT NOW(), action TEXT NOT NULL, capability TEXT NOT NULL, principal_id TEXT NOT NULL, principal_kind TEXT NOT NULL, grant_id TEXT, ok BOOLEAN NOT NULL, error_code TEXT, scope JSONB)",
  ]),
  mig("007_campaigns_settings_plugins", "thermite_campaigns", [
    "CREATE TABLE IF NOT EXISTS thermite_campaigns (campaign_id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL, yaml TEXT NOT NULL, repo_url TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE TABLE IF NOT EXISTS thermite_settings (section TEXT PRIMARY KEY, value JSONB NOT NULL DEFAULT '{}'::jsonb, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE TABLE IF NOT EXISTS thermite_plugins (name TEXT PRIMARY KEY, version TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, settings JSONB NOT NULL DEFAULT '{}'::jsonb, enabled BOOLEAN NOT NULL DEFAULT TRUE, installed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
  ]),
  mig("008_harness_and_providers", "thermite_harness_journal", [
    "CREATE TABLE IF NOT EXISTS thermite_harness_journal (session_id TEXT NOT NULL, seq BIGINT NOT NULL, cursor TEXT NOT NULL, prev_cursor TEXT NOT NULL, idempotency_key TEXT NOT NULL, barrier BOOLEAN NOT NULL DEFAULT FALSE, data BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (session_id, seq), UNIQUE (session_id, cursor), UNIQUE (session_id, prev_cursor), UNIQUE (session_id, idempotency_key))",
    "CREATE TABLE IF NOT EXISTS thermite_harness_checkpoints (session_id TEXT PRIMARY KEY, through_cursor TEXT NOT NULL, data BYTEA NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE TABLE IF NOT EXISTS thermite_providers (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, auth_kind TEXT NOT NULL, api_shape TEXT NOT NULL, base_url TEXT, headers JSONB NOT NULL DEFAULT '{}'::jsonb, config JSONB NOT NULL DEFAULT '{}'::jsonb, enabled BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
  ]),
  mig("009_knowledge", "kb_collections", [
    "CREATE EXTENSION IF NOT EXISTS pg_trgm",
    "CREATE TABLE IF NOT EXISTS kb_collections (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'campaign', campaign_id TEXT, description TEXT, item_count INT NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE TABLE IF NOT EXISTS kb_blobs (sha256 TEXT PRIMARY KEY, bytes INT NOT NULL, mime TEXT NOT NULL DEFAULT 'text/plain', content TEXT NOT NULL, extracted_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE TABLE IF NOT EXISTS kb_items (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, collection_id TEXT NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE, run_id TEXT, slot TEXT NOT NULL DEFAULT 'owner', kind TEXT NOT NULL DEFAULT 'note', ref TEXT NOT NULL, version INT NOT NULL DEFAULT 1, title TEXT NOT NULL, outcome TEXT, authority SMALLINT NOT NULL DEFAULT 50, meta JSONB NOT NULL DEFAULT '{}'::jsonb, blob_sha256 TEXT REFERENCES kb_blobs(sha256), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE NULLS NOT DISTINCT (collection_id, run_id, slot, kind, ref))",
    "CREATE TABLE IF NOT EXISTS kb_versions (item_id BIGINT NOT NULL REFERENCES kb_items(id) ON DELETE CASCADE, version INT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', blob_sha256 TEXT REFERENCES kb_blobs(sha256), meta JSONB NOT NULL DEFAULT '{}'::jsonb, by TEXT NOT NULL DEFAULT 'system', at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (item_id, version))",
    "CREATE TABLE IF NOT EXISTS kb_chunks (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, item_id BIGINT NOT NULL REFERENCES kb_items(id) ON DELETE CASCADE, collection_id TEXT NOT NULL, run_id TEXT, chunk_no INT NOT NULL, heading_path TEXT NOT NULL DEFAULT '', char_start INT NOT NULL, char_end INT NOT NULL, content TEXT NOT NULL, tsv_en TSVECTOR GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce(heading_path, '')), 'A') || setweight(to_tsvector('english', content), 'B')) STORED, tsv_code TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', regexp_replace(coalesce(heading_path, '') || ' ' || content, '[/\\\\.:-]+', ' ', 'g'))) STORED)",
    "CREATE TABLE IF NOT EXISTS kb_links (item_id BIGINT NOT NULL REFERENCES kb_items(id) ON DELETE CASCADE, version INT NOT NULL, rel TEXT NOT NULL, target_id BIGINT NOT NULL REFERENCES kb_items(id) ON DELETE CASCADE, PRIMARY KEY (item_id, version, rel, target_id))",
    "CREATE TABLE IF NOT EXISTS kb_grants (grantee_collection TEXT NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE, target_collection TEXT NOT NULL REFERENCES kb_collections(id) ON DELETE CASCADE, granted_by TEXT NOT NULL, granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (grantee_collection, target_collection))",
    "CREATE TABLE IF NOT EXISTS kb_run_scopes (run_id TEXT PRIMARY KEY, own_run_only BOOLEAN NOT NULL DEFAULT FALSE, collections TEXT[] NOT NULL DEFAULT '{}'::text[], updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE INDEX IF NOT EXISTS kb_items_scope_updated ON kb_items (collection_id, updated_at DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS kb_items_run_updated ON kb_items (collection_id, run_id, updated_at DESC) WHERE run_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS kb_items_facets ON kb_items (collection_id, kind, outcome, slot)",
    "CREATE INDEX IF NOT EXISTS kb_chunks_scope_item ON kb_chunks (collection_id, run_id, item_id)",
    "CREATE INDEX IF NOT EXISTS kb_chunks_item_id ON kb_chunks (item_id)",
    "CREATE INDEX IF NOT EXISTS kb_chunks_tsv_en ON kb_chunks USING gin (tsv_en)",
    "CREATE INDEX IF NOT EXISTS kb_chunks_tsv_code ON kb_chunks USING gin (tsv_code)",
    "CREATE INDEX IF NOT EXISTS kb_chunks_trgm ON kb_chunks USING gin (content gin_trgm_ops)",
    "CREATE INDEX IF NOT EXISTS kb_items_title_trgm ON kb_items USING gin (title gin_trgm_ops)",
  ]),
  mig("010_owner_profile", "thermite_owners", [
    "ALTER TABLE thermite_owners ADD COLUMN IF NOT EXISTS display_name TEXT",
    "ALTER TABLE thermite_owners ADD COLUMN IF NOT EXISTS avatar_url TEXT",
    "ALTER TABLE thermite_owners ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
  ]),
  mig("011_git_credentials", "thermite_git_credentials", [
    "CREATE TABLE IF NOT EXISTS thermite_git_credentials (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, forge TEXT, host TEXT NOT NULL, path_prefix TEXT, username TEXT, ssh_public_key TEXT, fingerprint TEXT, known_hosts TEXT, api_base TEXT, is_default BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE INDEX IF NOT EXISTS idx_git_credentials_host ON thermite_git_credentials (host, kind)",
    "ALTER TABLE thermite_campaigns ADD COLUMN IF NOT EXISTS git_credential_id TEXT REFERENCES thermite_git_credentials(id) ON DELETE SET NULL",
  ]),
  mig("012_telemetry_logs", "thermite_log_streams", [
    "CREATE TABLE IF NOT EXISTS thermite_log_streams (id TEXT PRIMARY KEY, source TEXT NOT NULL, run_id TEXT, campaign_id TEXT, attempt_id TEXT, job_id TEXT, machine_id TEXT, lane_id TEXT, outcome TEXT, line_count INT NOT NULL DEFAULT 0, total_bytes BIGINT NOT NULL DEFAULT 0, kept_bytes BIGINT NOT NULL DEFAULT 0, dropped_bytes BIGINT NOT NULL DEFAULT 0, truncated BOOLEAN NOT NULL DEFAULT FALSE, started_at_ms BIGINT NOT NULL, ended_at_ms BIGINT NOT NULL, retained_until_ms BIGINT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_log_streams_run_attempt ON thermite_log_streams (run_id, attempt_id, started_at_ms DESC) WHERE attempt_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_log_streams_job ON thermite_log_streams (job_id) WHERE job_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_log_streams_retention ON thermite_log_streams (retained_until_ms ASC)",
    "CREATE TABLE IF NOT EXISTS thermite_log_chunks (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, stream_id TEXT NOT NULL REFERENCES thermite_log_streams(id) ON DELETE CASCADE, source TEXT NOT NULL, stream TEXT NOT NULL, level TEXT NOT NULL DEFAULT 'info', run_id TEXT, campaign_id TEXT, attempt_id TEXT, job_id TEXT, step_id TEXT, machine_id TEXT, lane_id TEXT, seq_start BIGINT NOT NULL, seq_end BIGINT NOT NULL, line_count INT NOT NULL, byte_count INT NOT NULL, start_ms BIGINT NOT NULL, end_ms BIGINT NOT NULL, body TEXT NOT NULL, tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', body)) STORED, meta JSONB NOT NULL DEFAULT '{}'::jsonb)",
    "CREATE INDEX IF NOT EXISTS idx_log_chunks_run_attempt_ms ON thermite_log_chunks (run_id, attempt_id, start_ms DESC, id DESC) WHERE run_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_log_chunks_campaign_ms ON thermite_log_chunks (campaign_id, start_ms DESC, id DESC) WHERE campaign_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_log_chunks_stream_seq ON thermite_log_chunks (stream_id, seq_start ASC)",
    "CREATE INDEX IF NOT EXISTS idx_log_chunks_job_seq ON thermite_log_chunks (job_id, seq_start ASC) WHERE job_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_log_chunks_source_ms ON thermite_log_chunks (source, start_ms DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_log_chunks_start_ms ON thermite_log_chunks (start_ms DESC, id DESC)",
    "CREATE INDEX IF NOT EXISTS idx_log_chunks_tsv ON thermite_log_chunks USING gin (tsv)",
    "CREATE TABLE IF NOT EXISTS thermite_llm_requests (request_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, campaign_id TEXT, attempt_id TEXT, lane_id TEXT, role TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT, provider_id TEXT NOT NULL, model_id TEXT NOT NULL, api_shape TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT 'agent', retry_attempt INT NOT NULL DEFAULT 0, http_status INT, started_at_ms BIGINT NOT NULL, ttft_ms INT, duration_ms INT NOT NULL, tokens_in INT NOT NULL DEFAULT 0, tokens_out INT NOT NULL DEFAULT 0, total_tokens INT GENERATED ALWAYS AS (tokens_in + tokens_out) STORED, cache_read_tokens INT NOT NULL DEFAULT 0, cache_write_tokens INT NOT NULL DEFAULT 0, reasoning_tokens INT NOT NULL DEFAULT 0, cost_usd DOUBLE PRECISION, stop_reason TEXT, error_message TEXT, payload_mode TEXT NOT NULL DEFAULT 'truncated', request_bytes INT NOT NULL DEFAULT 0, response_bytes INT NOT NULL DEFAULT 0, request_truncated BOOLEAN NOT NULL DEFAULT FALSE, response_truncated BOOLEAN NOT NULL DEFAULT FALSE, request_body JSONB, response_body JSONB, retained_until_ms BIGINT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS idx_llm_requests_run_ms ON thermite_llm_requests (run_id, started_at_ms DESC)",
    "CREATE INDEX IF NOT EXISTS idx_llm_requests_campaign_ms ON thermite_llm_requests (campaign_id, started_at_ms DESC) WHERE campaign_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_llm_requests_attempt_ms ON thermite_llm_requests (attempt_id, started_at_ms DESC) WHERE attempt_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_llm_requests_model_ms ON thermite_llm_requests (model_id, started_at_ms DESC)",
    "CREATE INDEX IF NOT EXISTS idx_llm_requests_started_ms ON thermite_llm_requests (started_at_ms DESC)",
    "CREATE INDEX IF NOT EXISTS idx_llm_requests_retention ON thermite_llm_requests (retained_until_ms ASC)",
    "CREATE INDEX IF NOT EXISTS idx_thermite_events_at ON thermite_events (at DESC, seq DESC)",
    "CREATE INDEX IF NOT EXISTS idx_thermite_audit_at ON thermite_audit (at DESC, id DESC)",
  ]),
  mig("013_kb_hierarchy", "kb_collections", [
    "ALTER TABLE kb_collections ADD COLUMN IF NOT EXISTS auto_grant_new_campaigns BOOLEAN NOT NULL DEFAULT FALSE",
    "ALTER TABLE kb_items ADD COLUMN IF NOT EXISTS path TEXT NOT NULL DEFAULT ''",
    "CREATE INDEX IF NOT EXISTS idx_kb_items_col_path_prefix ON kb_items (collection_id, path text_pattern_ops)",
    "CREATE UNIQUE INDEX IF NOT EXISTS kb_items_col_path_uniq ON kb_items (collection_id, path) WHERE path <> ''",
    "ALTER TABLE kb_versions ADD COLUMN IF NOT EXISTS path TEXT NOT NULL DEFAULT ''",
    "ALTER TABLE kb_blobs ADD COLUMN IF NOT EXISTS filename TEXT",
    "ALTER TABLE kb_blobs ADD COLUMN IF NOT EXISTS raw_sha256 TEXT",
    "CREATE INDEX IF NOT EXISTS idx_kb_blobs_raw_sha256 ON kb_blobs (raw_sha256) WHERE raw_sha256 IS NOT NULL",
  ]),
  mig("014_explorer_views_metrics", "thermite_explorer_views", [
    "CREATE TABLE IF NOT EXISTS thermite_explorer_views (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', scope_run_ids TEXT[], scope_campaign_ids TEXT[], query_spec JSONB NOT NULL, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE TABLE IF NOT EXISTS thermite_metric_samples (bucket_ms BIGINT NOT NULL, metric TEXT NOT NULL, scope_key TEXT NOT NULL, run_id TEXT, campaign_id TEXT, machine_id TEXT, sample_count INT NOT NULL DEFAULT 1, val_sum DOUBLE PRECISION NOT NULL, val_min DOUBLE PRECISION NOT NULL, val_max DOUBLE PRECISION NOT NULL, PRIMARY KEY (bucket_ms, metric, scope_key))",
    "CREATE INDEX IF NOT EXISTS idx_metric_samples_run_bucket ON thermite_metric_samples (run_id, metric, bucket_ms DESC) WHERE run_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_metric_samples_machine_bucket ON thermite_metric_samples (machine_id, metric, bucket_ms DESC) WHERE machine_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_metric_samples_bucket ON thermite_metric_samples (bucket_ms ASC)",
  ]),
  mig("015_attempt_artifacts", "thermite_attempt_artifacts", [
    "CREATE TABLE IF NOT EXISTS thermite_attempt_artifacts (run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, job_id TEXT NOT NULL, name TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INT NOT NULL, mime TEXT NOT NULL, storage_path TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (run_id, attempt_id, name))",
    "CREATE INDEX IF NOT EXISTS idx_attempt_artifacts_run ON thermite_attempt_artifacts (run_id, created_at DESC)",
  ]),
  mig("016_llm_server_completion_ms", "thermite_llm_requests", [
    "ALTER TABLE thermite_llm_requests ADD COLUMN IF NOT EXISTS server_completion_ms DOUBLE PRECISION",
  ]),
  mig("017_unwrap_double_encoded_jsonb", "thermite_events", [
    "UPDATE thermite_events SET payload = (payload #>> '{}')::jsonb WHERE jsonb_typeof(payload) = 'string' AND left(payload #>> '{}', 1) IN ('{', '[')",
    "UPDATE thermite_projections SET data = (data #>> '{}')::jsonb WHERE jsonb_typeof(data) = 'string' AND left(data #>> '{}', 1) IN ('{', '[')",
    "UPDATE thermite_log_chunks SET meta = (meta #>> '{}')::jsonb WHERE jsonb_typeof(meta) = 'string' AND left(meta #>> '{}', 1) IN ('{', '[')",
    "UPDATE thermite_llm_requests SET request_body = (request_body #>> '{}')::jsonb WHERE request_body IS NOT NULL AND jsonb_typeof(request_body) = 'string' AND left(request_body #>> '{}', 1) IN ('{', '[')",
    "UPDATE thermite_llm_requests SET response_body = (response_body #>> '{}')::jsonb WHERE response_body IS NOT NULL AND jsonb_typeof(response_body) = 'string' AND left(response_body #>> '{}', 1) IN ('{', '[')",
  ]),
  mig("018_campaign_drafts", "thermite_campaign_drafts", [
    "CREATE TABLE IF NOT EXISTS thermite_campaign_drafts (draft_id TEXT PRIMARY KEY, owner_principal_id TEXT NOT NULL DEFAULT 'owner', name TEXT NOT NULL DEFAULT '', mode TEXT NOT NULL DEFAULT 'hill_climb', entry TEXT NOT NULL DEFAULT 'manual', template_id TEXT, blank_mode TEXT, repo_url TEXT, device TEXT, git_credential_id TEXT REFERENCES thermite_git_credentials(id) ON DELETE SET NULL, yaml TEXT NOT NULL DEFAULT '', structured_state JSONB NOT NULL DEFAULT '{}'::jsonb, guided_session_id TEXT, guided_scope_id TEXT, last_dry_run JSONB, dry_run_valid BOOLEAN, summary_note TEXT, status TEXT NOT NULL DEFAULT 'draft', launched_campaign_id TEXT, launched_run_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())",
    "CREATE INDEX IF NOT EXISTS idx_campaign_drafts_owner_updated ON thermite_campaign_drafts (owner_principal_id, status, updated_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_campaign_drafts_guided_scope ON thermite_campaign_drafts (owner_principal_id, guided_scope_id) WHERE guided_scope_id IS NOT NULL",
  ]),
  mig("019_perf_indexes_and_cost_columns", "thermite_llm_requests", [
    "ALTER TABLE thermite_llm_requests ADD COLUMN IF NOT EXISTS modeled_cost_usd DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS pricing_version SMALLINT NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS stored_payload_bytes INT NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS content_preview TEXT",
    "CREATE INDEX IF NOT EXISTS idx_kb_items_run_slot_kind_id ON kb_items (run_id, slot, kind, id DESC) WHERE run_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_kb_items_blob_sha256 ON kb_items (blob_sha256) WHERE blob_sha256 IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_thermite_events_usage_run_at ON thermite_events (run_id, at DESC) WHERE type = 'usage.recorded' AND run_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_thermite_events_run_type_seq ON thermite_events (run_id, type, seq DESC) WHERE run_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_thermite_events_run_at_seq ON thermite_events (run_id, at DESC, seq DESC) WHERE run_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_thermite_events_type_at ON thermite_events (type, at DESC, seq DESC)",
    "CREATE INDEX IF NOT EXISTS idx_log_chunks_run_ms ON thermite_log_chunks (run_id, start_ms DESC, id DESC) WHERE run_id IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS idx_log_chunks_err_warn_ms ON thermite_log_chunks (start_ms DESC, id DESC) WHERE level IN ('error', 'warn')",
    "CREATE INDEX IF NOT EXISTS idx_llm_requests_thermy_ms ON thermite_llm_requests (started_at_ms DESC) WHERE role = 'thermy'",
    "CREATE INDEX IF NOT EXISTS idx_llm_requests_gc_payload ON thermite_llm_requests (started_at_ms ASC, request_id ASC) WHERE payload_mode <> 'metadata_only'",
    "CREATE INDEX IF NOT EXISTS idx_llm_requests_run_duration ON thermite_llm_requests (run_id, duration_ms DESC)",
    "CREATE INDEX IF NOT EXISTS idx_projections_table_updated ON thermite_projections (table_name, updated_at DESC)",
  ]),
];

const CREATE_LEDGER_SQL =
  "CREATE TABLE IF NOT EXISTS thermite_schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())";

export type MigrateControlDbOptions = Readonly<{
  /**
   * When true, skips migrations already recorded in `thermite_schema_migrations` so restarts
   * avoid re-running full-table data migrations (e.g. `017_unwrap_double_encoded_jsonb`).
   * Omit or pass false to re-run all migrations idempotently.
   */
  useLedger?: boolean;
}>;

export async function migrateControlDb(
  sql: PluginSql,
  opts?: MigrateControlDbOptions,
): Promise<void> {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe() for DDL");
  const useLedger = opts?.useLedger === true;
  const run = async (tx: PluginSql) => {
    if (!tx.unsafe) throw new ThermiteError("INTERNAL", "PluginSql transaction missing unsafe()");
    await tx.unsafe(CREATE_LEDGER_SQL);
    let applied: Set<string> | null = null;
    if (useLedger) {
      const rows = await tx.unsafe<{ id: string }>("SELECT id FROM thermite_schema_migrations");
      applied = new Set(rows.map((r) => String(r.id)));
    }
    for (const m of MIGRATIONS) {
      if (applied?.has(m.id)) continue;
      for (const stmt of m.statements) await tx.unsafe(stmt);
      await tx.unsafe(
        "INSERT INTO thermite_schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING",
        [m.id],
      );
    }
  };
  await (sql.begin ? sql.begin(run) : run(sql));
}
