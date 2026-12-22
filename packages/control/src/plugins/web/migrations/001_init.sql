CREATE TABLE IF NOT EXISTS web_providers (
  provider_id TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  base_url TEXT NOT NULL DEFAULT '',
  has_secret BOOLEAN NOT NULL DEFAULT FALSE,
  secret_hint TEXT NOT NULL DEFAULT '',
  options_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_health TEXT NOT NULL DEFAULT 'untested',
  last_health_detail TEXT NOT NULL DEFAULT '',
  last_tested_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS web_settings (
  id TEXT PRIMARY KEY DEFAULT 'default',
  search_order TEXT[] NOT NULL DEFAULT ARRAY['parallel-free']::TEXT[],
  fetch_order TEXT[] NOT NULL DEFAULT ARRAY['direct']::TEXT[],
  parallel_free_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  allow_non_air_gapped_workers BOOLEAN NOT NULL DEFAULT FALSE,
  max_calls_per_turn INT NOT NULL DEFAULT 20,
  request_timeout_ms INT NOT NULL DEFAULT 15000,
  max_body_bytes INT NOT NULL DEFAULT 2097152,
  allow_domains TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  block_domains TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
