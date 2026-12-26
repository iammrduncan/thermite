# WebRTC P2P Pairing

Runner-only WebRTC DataChannel transport with stateless zero-data-relay signaling and mutual Noise/Ed25519 authentication for enrolling runners behind home, office, or cloud NATs without exposing Control ports.

## Install & enable

Install and enable `p2p-webrtc` in **Setup › Plugins** (`#/setup/plugins`) or via the CLI:

```sh
thermite plugins install --source p2p-webrtc --json
thermite plugins set-enabled p2p-webrtc --enabled true --json
```

When disabled, Core runs direct NATS/WSS with zero native WebRTC initialization. Even when enabled, Control opens a signaling WebSocket only after a peer is paired or a pairing token is minted.

## Configuration & secrets

Configure networking endpoints and signaling settings in **Setup › P2P Runners** (`#/setup/p2p-runners`), via `p2p.configure_network`, or via `plugins.install` settings:

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `signalingUrl` | No | `wss://signal.usethermite.com` | Stateless WebRTC handshake signaling URL (`ws://` or `wss://`; never relays job data or TURN). |
| `turnUrl` | No | *(unset)* | Optional strictly user-owned `turn:` or `turns:` server URL (Thermite never hosts TURN). |
| `stunServers` | No | `stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478` | Comma-separated STUN URLs used solely for ICE reflexive address discovery. |
| `bindAddress` | No | *(unset)* | Optional ICE bind address override (for loopback-only environments). |
| `udpPortRange` | No | `49160` *(in Compose)* | Single UDP port (for example `49160`, enabling single-port ICE UDP mux) or bounded range `MIN-MAX` (`1024..65535`, `<= 256` ports). |

Control automatically generates and seals its Ed25519 identity keypair in Control's encrypted secrets store, and stores pairing token secrets only as SHA-256 hashes. Runner Ed25519 keys stay on the runner at `<configDir>/p2p-key.json` (`0600`).

Key host/Compose environment variables (see [Configuration, environment variables, ports, and paths](../../docs/reference/configuration-and-env.md)):

- `THERMITE_P2P_UDP_PORT` / `THERMITE_P2P_UDP_PORT_RANGE` — single UDP mux port (`49160` default in `deploy/compose.yaml`) or range; set `THERMITE_P2P_UDP_BIND=127.0.0.1` for loopback-only installs.
- `THERMITE_HOST_LAN_IP` — auto-detected by `setup.sh` so containerized Control advertises a direct LAN ICE candidate without exposing TCP `:8800`.
- `THERMITE_PAIR_TOKEN` — env-var alternative to passing `--pair <token>` on `thermite join` or `join.sh`.

## Usage

### Control UI & runner pairing

1. Open **Setup › P2P Runners** (`#/setup/p2p-runners`) to verify detected LAN, public, Tailscale, or WireGuard endpoints and signaling status.
2. Open **Compute › Add machine** (or call `p2p.create_pair_token`) to mint a single-use `thm_pair_v1_...` pairing token (default TTL `900s`, range `60..86400s`).
3. Run the generated command on any Linux or macOS runner:
   ```sh
   # Fresh machine
   curl -fsSL https://usethermite.com/join.sh | sh -s -- --pair thm_pair_v1_example

   # Machine with thermite CLI already installed (or alias: thermite pair <token>)
   thermite join --pair thm_pair_v1_example --via auto
   ```

Under `--via auto`, runners negotiate transports in strict priority order:

1. **Direct NATS / HTTP** over saved LAN or public addresses.
2. **Private overlay** via Tailscale or WireGuard (cooperating with [WireGuard & Tailscale](../net-wireguard/README.md) when `--tailscale-auth-key-file` is provided).
3. **Direct WebRTC P2P** carrying encrypted `control-rpc`, `nats`, and read-only `git-http` DataChannels directly between Control and the runner.
4. **Symmetric NAT / UDP blocked:** Fails with concrete diagnostics listing user-controlled alternatives (`--via tailscale`, `--via wireguard`, user-owned `--turn`, or Direct WSS); traffic is never relayed through Thermite infrastructure.

See [Add a runner](../../docs/how-to/add-a-runner.md) for NAT and multi-site enrollment guidance.

### CLI & API actions

Invoke actions via `thermite p2p <subcommand>` (or `thermite plugin p2p <subcommand>`), REST, or MCP:

```sh
# Inspect Control P2P fingerprint, saved endpoints, and signaling status
thermite p2p status --json

# Mint a single-use 15-minute pairing token
thermite p2p create-pair-token --label gpu-runner-01 --ttl-seconds 900 --json

# List paired runner fingerprints or revoke a peer
thermite p2p list-peers --json
thermite p2p revoke-peer <peerId> --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `p2p.create_pair_token` | `POST /v1/p2p/pair-tokens` | `p2p-webrtc:pair` | Mint a single-use `thm_pair_v1_...` pairing token with pinned Control public key and copy-paste join commands. |
| `p2p.status` | `GET /v1/p2p/status` | `p2p-webrtc:read` | Report Control identity fingerprint, saved/detected endpoints, UDP port config, and peer counts. |
| `p2p.list_peers` | `GET /v1/p2p/peers` | `p2p-webrtc:read` | List paired runner fingerprints and connection states (never returns raw tokens). |
| `p2p.revoke_peer` | `DELETE /v1/p2p/peers/:peerId` | `p2p-webrtc:manage` | Revoke a peer key and disconnect active sessions (also triggered automatically on machine retirement). |
| `p2p.configure_network` | `PATCH /v1/p2p/network` | `p2p-webrtc:manage` | Save Control LAN/public/Tailscale/WireGuard URLs, signaling URL, optional user TURN URL, and UDP port range. |

## Security & isolation

- **Zero-data-relay signaling:** Both the hosted Cloudflare Worker (`wss://signal.usethermite.com`) and self-hosted signal server handle handshake messages only (`<= 4096 B`, `60s` ephemeral RAM TTL, zero disk persistence, zero TURN relay). SDP/ICE payloads are AEAD-sealed (`ChaCha20-Poly1305`) using a key derived from Control's pinned public key, and runners close the signaling WebSocket immediately after handshake completion.
- **Mutual DTLS-bound Noise/Ed25519 auth:** Peers authenticate over `control-rpc` by binding DTLS certificate fingerprints, `peerId`, and `sha256(pairToken)` via X25519 + Ed25519, encrypting all DataChannel frames with per-channel `ChaCha20-Poly1305` and monotonic sequence counters.
- **Strict runner-only Control bridge:** Over P2P, `control-rpc` exposes only `/v1/health`, `/v1/machines/preflight`, and `/v1/machines/enroll`; `git-http` exposes strictly read-only `git-upload-pack` (`git-receive-pack` and path traversal are blocked); `nats` bridges only the local `/nats` WebSocket. Zero browser or admin API routes are reachable over P2P.
- **Capabilities & schema isolation:** Mutating actions (`create_pair_token`, `revoke_peer`, `configure_network`) reject web-paired sessions (`403 FORBIDDEN`), and internal `run_worker`/`run_advisor` principals are denied. State lives strictly in the isolated `plugin_p2p_webrtc` PostgreSQL schema.
