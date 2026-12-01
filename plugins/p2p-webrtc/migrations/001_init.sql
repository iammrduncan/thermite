-- Runner-only P2P WebRTC transport tables (schema: plugin_p2p_webrtc)
CREATE SCHEMA IF NOT EXISTS plugin_p2p_webrtc;
CREATE TABLE IF NOT EXISTS plugin_p2p_webrtc.peers (
  peer_id TEXT PRIMARY KEY,
  machine_id TEXT,
  label TEXT NOT NULL,
  public_key TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  last_transport TEXT,
  last_seen_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS plugin_p2p_webrtc.pair_tokens (
  token_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS plugin_p2p_webrtc.config (
  key TEXT PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
