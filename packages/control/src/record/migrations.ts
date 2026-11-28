import { ThermiteError } from "@thermite/core/errors";
import type { PluginSql } from "@thermite/core/plugin";

export type ControlMigration = Readonly<{
  id: string;
  table: string;
  statements: readonly string[];
}>;

export const CONTROL_TABLES = [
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
];

export async function migrateControlDb(sql: PluginSql): Promise<void> {
  if (!sql.unsafe) throw new ThermiteError("INTERNAL", "PluginSql requires unsafe() for DDL");
  const run = async (tx: PluginSql) => {
    if (!tx.unsafe) throw new ThermiteError("INTERNAL", "PluginSql transaction missing unsafe()");
    for (const m of MIGRATIONS) {
      for (const stmt of m.statements) await tx.unsafe(stmt);
    }
  };
  await (sql.begin ? sql.begin(run) : run(sql));
}
