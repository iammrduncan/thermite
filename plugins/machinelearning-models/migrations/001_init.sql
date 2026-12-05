-- ML Models plugin tables (schema: plugin_machinelearning_models)
-- HF tokens are NEVER stored here - they live exclusively in thermite_secrets via PluginApi.secrets.
CREATE SCHEMA IF NOT EXISTS plugin_machinelearning_models;

CREATE TABLE IF NOT EXISTS plugin_machinelearning_models.models (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('huggingface', 'url', 'local')),
  repo_id TEXT,
  source_url TEXT,
  revision TEXT,
  manifest_digest TEXT NOT NULL,
  format TEXT NOT NULL CHECK (
    format IN ('gguf', 'safetensors', 'mlx', 'tffp6', 'pickle_legacy', 'mixed', 'unknown')
  ),
  has_pickle_weights BOOLEAN NOT NULL DEFAULT FALSE,
  gated BOOLEAN NOT NULL DEFAULT FALSE,
  license TEXT,
  total_bytes BIGINT NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
  file_count INTEGER NOT NULL DEFAULT 0 CHECK (file_count >= 0),
  file_globs JSONB NOT NULL DEFAULT '[]'::jsonb,
  default_target TEXT NOT NULL,
  default_env TEXT NOT NULL DEFAULT 'MODEL_PATH',
  pinned BOOLEAN NOT NULL DEFAULT TRUE,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ml_models_repo_rev
  ON plugin_machinelearning_models.models (repo_id, revision);

CREATE INDEX IF NOT EXISTS idx_ml_models_source_kind
  ON plugin_machinelearning_models.models (source_kind);

CREATE TABLE IF NOT EXISTS plugin_machinelearning_models.model_files (
  model_id TEXT NOT NULL REFERENCES plugin_machinelearning_models.models(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL CHECK (rel_path NOT LIKE '/%' AND rel_path NOT LIKE '%..%'),
  size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  sha256 TEXT,
  is_lfs BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (model_id, rel_path)
);

CREATE TABLE IF NOT EXISTS plugin_machinelearning_models.machine_models (
  machine_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('cached', 'local')),
  storage_target TEXT NOT NULL DEFAULT 'container_volume'
    CHECK (storage_target IN ('container_volume', 'runner_host')),
  status TEXT NOT NULL DEFAULT 'verified'
    CHECK (status IN ('verified', 'warming', 'stale', 'error')),
  digest TEXT,
  size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  active_run_count INTEGER NOT NULL DEFAULT 0 CHECK (active_run_count >= 0),
  format TEXT,
  has_pickle_weights BOOLEAN NOT NULL DEFAULT FALSE,
  last_verified_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  error_detail TEXT,
  PRIMARY KEY (machine_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_ml_machine_models_slug
  ON plugin_machinelearning_models.machine_models (slug);

CREATE INDEX IF NOT EXISTS idx_ml_machine_models_machine
  ON plugin_machinelearning_models.machine_models (machine_id);

CREATE TABLE IF NOT EXISTS plugin_machinelearning_models.settings (
  key TEXT PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
