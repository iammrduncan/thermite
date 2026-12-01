-- CLI-assisted WireGuard / Tailscale overlay peers (schema: plugin_net_wireguard)
CREATE SCHEMA IF NOT EXISTS plugin_net_wireguard;
CREATE TABLE IF NOT EXISTS plugin_net_wireguard.peers (
  peer_id TEXT PRIMARY KEY,
  machine_id TEXT,
  label TEXT NOT NULL,
  public_key TEXT NOT NULL UNIQUE,
  allowed_ip_cidr TEXT NOT NULL,
  endpoint_hint TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS plugin_net_wireguard_active_cidr_idx
  ON plugin_net_wireguard.peers (allowed_ip_cidr)
  WHERE revoked_at IS NULL;
