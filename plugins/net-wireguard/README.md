# WireGuard & Tailscale

CLI-assisted Tailscale inspection and least-privilege `/32` WireGuard peer configuration for connecting runners across private networks without bundling third-party VPN binaries.

## Install & enable

Install and enable `net-wireguard` in **Setup › Plugins** (`#/setup/plugins`) or via the CLI:

```sh
thermite plugins install --source net-wireguard \
  --settings '{"controlEndpoint":"203.0.113.10:51820","controlTunnelIp":"198.51.100.1/32","interfaceName":"thermite0"}' \
  --json

thermite plugins set-enabled net-wireguard --enabled true --json
```

**Prerequisites:**

- **Tailscale mode:** `tailscale` CLI installed on `PATH` (or `/Applications/Tailscale.app/Contents/MacOS/Tailscale` on macOS).
- **WireGuard mode:** `wg` and `wg-quick` (`wireguard-tools`) installed on hosts using WireGuard, plus `root` or Linux `CAP_NET_ADMIN` when applying `wg-quick` manually. Thermite never bundles `wireguard-go`, `boringtun`, or `tailscaled`.

## Configuration & secrets

Configure `net-wireguard` via `plugins.install` settings (`--settings '<json>'` or **Setup › Plugins**):

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `controlEndpoint` | No | *(unset)* | Control WireGuard UDP endpoint `host:port` (for example `203.0.113.10:51820`). |
| `controlTunnelIp` | No | `"198.51.100.1/32"` | Control WireGuard `/32` tunnel IPv4 CIDR. |
| `interfaceName` | No | `"thermite0"` | WireGuard interface name used by `wg-quick`. |

Control automatically generates and seals its own Curve25519 WireGuard keypair in Control's encrypted secrets store on first load. Runner WireGuard private keys are generated on each runner host and never transmitted to Control.

## Usage

### Control UI

- **Setup › WireGuard & Tailscale (`#/setup/net-wireguard`):** Probe local Tailscale daemon status (including container-aware diagnostics when Control runs inside Docker/Podman) and generate `/32` WireGuard peer configurations.
- **Compute › Add machine:** Offers guided Tailscale and WireGuard enrollment tabs alongside direct NATS and [WebRTC P2P Pairing](../p2p-webrtc/README.md).

### WireGuard `/32` peer workflow

1. **Generate a keypair on the runner** (private key stays on the runner):
   ```sh
   umask 077
   wg genkey | tee thermite0.key | wg pubkey
   ```
2. **Register the runner's public key on Control** in **Setup › WireGuard & Tailscale** or via CLI:
   ```sh
   thermite net wireguard-peer-config \
     --peer-public-key "<runner-curve25519-pubkey>" \
     --allowed-ip-cidr 198.51.100.2/32 \
     --label gpu-wg-01 --json
   ```
3. **Apply the generated config manually on both hosts:** Replace `<RUNNER_PRIVATE_KEY_FROM_wg_genkey>` in `thermite0.conf`, install it with `0600` permissions (`sudo install -m 600 thermite0.conf /etc/wireguard/thermite0.conf && sudo wg-quick up thermite0`), and add the returned `[Peer]` snippet to Control's WireGuard interface.

### Tailscale inspection & runner pairing

```sh
# Inspect local Tailscale status, DNS name, and peers
thermite net tailscale-probe --json

# Enroll a runner over Tailscale using a 0600 auth-key file (cooperates with p2p-webrtc)
thermite join --pair <pair-token> --via tailscale --tailscale-auth-key-file /path/to/ts-auth.key
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `net.tailscale_probe` | `GET /v1/net/tailscale/probe` | `net-wireguard:read` | Run read-only `tailscale status --json` and return daemon state, IPs, peers, and container diagnostics. |
| `net.wireguard_peer_config` | `POST /v1/net/wireguard/peer-config` | `net-wireguard:manage` | Validate and register a runner public key and `/32` IPv4 CIDR, returning runner config and Control `[Peer]` snippet. |

See [Add a runner](../../docs/how-to/add-a-runner.md) for complete overlay enrollment workflows.

## Security & isolation

- **Strict `/32` host routing (never full-tunnel):** Rejects `0.0.0.0/0`, `::/0`, wider CIDR masks, loopback (`127/8`), unspecified (`0/8`), multicast/broadcast (`>= 224`), duplicate active `/32` assignments, collisions with `controlTunnelIp`, and previously revoked public keys (`403 FORBIDDEN`).
- **Zero silent `sudo` & non-root options:** Thermite never invokes `sudo`. When a host lacks `root`/`CAP_NET_ADMIN` or `/dev/net/tun`, diagnostics provide manual commands and non-root alternatives (Tailscale userspace networking or [WebRTC P2P Pairing](../p2p-webrtc/README.md)).
- **Subprocess, INI & auth-key hardening:** System CLIs run via `execFile` (`shell: false`, `<= 5s` timeout); config fields reject INI injection characters (`CR`/`LF`/`[`/`]`/`=`); Tailscale auth-key files must be regular `0600` non-symlink files passed via `--auth-key=file:<path>`.
- **Capabilities & database isolation:** Actions require `net-wireguard:read` or `net-wireguard:manage`; `net.wireguard_peer_config` blocks web-paired sessions (`403 FORBIDDEN`), and internal `run_worker`/`run_advisor` principals are denied. Peer records live strictly in the isolated `plugin_net_wireguard` PostgreSQL schema with zero background daemons.
