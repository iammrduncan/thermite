# `p2p-webrtc`

Runner-only WebRTC DataChannel P2P transport plugin with stateless zero-data-relay signaling and mutual Noise/Ed25519 authentication (`@thermite/plugin-p2p-webrtc`).

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "p2p-webrtc"`, `version: "1.0.0"`, `minThermite: "1.0.0"`, Control entry `./src/index.ts`, Runner entry `./src/runner-adapter.ts`, UI page `./ui/client.mjs`, `uiEntry: "/v1/plugins/p2p-webrtc/ui.js"`, migrations `./migrations`.
- **Control actions (`ActionDef`) & capabilities:**
  - `p2p.create_pair_token` (`POST /v1/p2p/pair-tokens`, capability `p2p-webrtc:pair`) — mints a one-time `thm_pair_v1_...` pairing token (default TTL `900s`, range `60..86400s`) embedding saved Control endpoints, optional `wgHint`, `signalingUrl`, pinned `controlPubKey`, and single-use `enrollToken`, plus `freshCommand` and `cliCommand`.
  - `p2p.status` (`GET /v1/p2p/status`, capability `p2p-webrtc:read`, idempotent, MCP `readOnly: true`) — reports `controlId`, `controlPubKey`, `fingerprint`, `roomId`, saved `endpoints`, `signalingUrl`, `turnUrl`, `udpPortRange`, `inContainer`, `signalingConnected`, peer counts, and `detectedEndpoints` (splitting `containerBridgeUrls` from host `lanUrls` when running inside a container).
  - `p2p.list_peers` (`GET /v1/p2p/peers`, capability `p2p-webrtc:read`, idempotent, MCP `readOnly: true`) — lists paired runner fingerprints and connection state (never returns raw pairing tokens).
  - `p2p.revoke_peer` (`DELETE /v1/p2p/peers/:peerId`, capability `p2p-webrtc:manage`, idempotent, MCP `destructive: true`) — revokes a peer key and disconnects active sessions. Also auto-revokes on Core `machine.status_changed` (`status === "retired"`).
  - `p2p.configure_network` (`PATCH /v1/p2p/network`, capability `p2p-webrtc:manage`, idempotent) — persists Control `endpoints` (`lanUrl`, `publicUrl`, `tailscaleUrl`, `wireguardUrl`, `includeLocalhost`; `null`/`""` clears a field), `signalingUrl`, optional user-owned `turnUrl`, and optional bounded `udpPortRange` (`MIN-MAX`, `1024..65535`, `<= 256` ports).
- **Transport priority waterfall (`negotiateTransportWaterfall`):** Under `--via auto`, runners try transports in strict order (with `3s` direct / `6s` overlay health-probe timeouts, single-probe `natsUrl` reuse, dual `tailscaleUrl` + `wireguardUrl` pair-token hints, and structured `ProbeAttempt[]` failure diagnostics with DNS/ACL, timeout, refusal, TLS, and HTTP hints):
  1. **Direct NATS / HTTP** (`directUrls` from saved LAN, public, or optional localhost addresses via `GET /v1/health`).
  2. **Private overlay** (`Tailscale` or `WireGuard` via `wgHint`; optional `--tailscale-auth-key-file` delegates to [`net-wireguard`](../net-wireguard/README.md)).
  3. **Direct WebRTC P2P** (`node-datachannel@0.33.7`) carrying three ordered DataChannels: `control-rpc`, `nats` (via `createDataChannelWsFactory` with fresh-PeerConnection reconnect), and `git-http` (via `startLoopbackHttpProxy` on `127.0.0.1`).
  4. **Symmetric NAT / UDP blocked:** Fails with explicit diagnostics listing private user-controlled fallbacks (`--via tailscale`, `--via wireguard`, user-owned `--turn`, or Direct WSS); never relays user traffic through Thermite servers.
- **Postgres schema (`plugin_p2p_webrtc`):** [`migrations/001_init.sql`](./migrations/001_init.sql) creates `plugin_p2p_webrtc.peers`, `plugin_p2p_webrtc.pair_tokens` (SHA-256 `secret_hash` only), and `plugin_p2p_webrtc.config`. Control's Ed25519 keypair is stored in plugin secrets (`control_identity_v1`).
- **UI slots (`uiSlots`):** Serves `/v1/plugins/p2p-webrtc/ui.js` (`registerP2pWebrtcUi`, typed wrapper in `ui/index.tsx`), registering `setup.section` (`id: "p2p-runners"`, `#/setup/p2p-runners`) and `compute.add_machine` (`id: "p2p-webrtc-add-machine"`).
- **Zero idle cost when disabled:** Core runs direct NATS/WSS with zero native WebRTC initialization. When loaded, Control opens the signaling WebSocket only after a peer is paired, a pairing token is minted, or `connectSignalingOnStart: true` is set.

## Requirements

- Node.js `>= 22.19`, `node-datachannel` (`^0.33.7`, native addon in root `optionalDependencies`), and `ws` (`^8.18.0`).
- A stateless WebRTC handshake signal server (**not** a data or TURN relay): either the default hosted Cloudflare Worker (`wss://signal.usethermite.com`) or a self-hosted instance from [`deploy/signal/`](../../deploy/signal/README.md) (Cloudflare Worker + Durable Object `SignalRoomDO` or standalone Node 22 server).

## Configuration & usage

### Plugin settings (`plugin.json`) & environment variables

| Setting / Env var | Default | Description |
| --- | --- | --- |
| `signalingUrl` | `wss://signal.usethermite.com` | Stateless WebRTC signaling WebSocket URL (`ws://` or `wss://`). |
| `turnUrl` | *(unset)* | Optional strictly user-owned `turn:`/`turns:` URL (Thermite never hosts TURN). |
| `stunServers` | `stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478` | Comma-separated STUN URLs used only for ICE reflexive address discovery. |
| `bindAddress` / `THERMITE_P2P_BIND_ADDRESS` | *(unset)* | Optional ICE bind address override (for loopback-only environments). |
| `udpPortRange` / `THERMITE_P2P_UDP_PORT` / `THERMITE_P2P_UDP_PORT_RANGE` | `49160` *(in Compose)* | Single UDP port (e.g. `49160`, automatically enables `node-datachannel` `enableIceUdpMux: true` — published by default in `deploy/compose.yaml` as `${THERMITE_P2P_UDP_BIND:-0.0.0.0}:49160:49160/udp`) or bounded range `MIN-MAX` (`1024..65535`, `<= 256` ports). Set `THERMITE_P2P_UDP_BIND=127.0.0.1` for loopback-only installs. |
| `THERMITE_HOST_LAN_IP` | *(auto-detected by `setup.sh`)* | Optional host LAN IPv4 written by `setup.sh` into `.env`. Inside containers with single-port UDP mux, Control mirrors a `typ host` ICE candidate on this IP so same-LAN runners connect directly without NAT hairpinning or exposing port `8800/tcp`. |
| `THERMITE_IN_CONTAINER` | *(auto-detected)* | Optional container-detection override (`1`/`0`; defaults to `/.dockerenv` or `/run/.containerenv`). When true, `detectLocalEndpoints` separates container-bridge IPs into `containerBridgeUrls`. |
| `THERMITE_PUBLIC_URL` | *(unset)* | Included in `detectLocalEndpoints` as `publicUrl` on Control. |
| `THERMITE_PAIR_TOKEN` | *(unset)* | Alternative to passing `--pair <tok>` on the CLI or `join.sh`. |
| `THERMITE_PLUGINS_DIR` | *(unset)* | Explicit plugin lookup directory for `loadRunnerPluginModule`. |

### Pairing a runner (`join.sh` & CLI)

```sh
# Fresh Linux or macOS machine (copies plugins/p2p-webrtc on local source bootstrap)
curl -fsSL https://usethermite.com/join.sh | sh -s -- --pair thm_pair_v1_example

# With the thermite CLI installed (or alias: thermite pair <token>)
thermite join --pair thm_pair_v1_example \
  --via auto \
  --signal-url wss://signal.example \
  --turn turns:turn.example:5349
```

Self-host the stateless signal server with Node 22 or Cloudflare Workers (`deploy/signal/`):

```sh
HOST=0.0.0.0 PORT=8787 node --experimental-strip-types --disable-warning=ExperimentalWarning deploy/signal/src/node-server.ts
```

Key exports (`src/index.ts`): `createP2pWebrtcPlugin`, `P2P_WEBRTC_MANIFEST`, `autoNegotiateAndJoin` (`pairRunner`, `joinWithPairToken`), `createRunnerTransport` (`runnerTransportFactory`), `negotiateTransportWaterfall`, `connectWebRtcOverSignal`, `createWebRtcPeerSession`, `attachControlBridges`, `createDataChannelWsFactory`, `startLoopbackHttpProxy`.

## Security & operational notes

- **Zero-data-relay guarantee:** The signal server (`deploy/signal/`, handshake-only — **not** a data or TURN relay) enforces `<= 4096` UTF-8 byte frames, `60s` ephemeral RAM TTL (zero disk, SQLite, KV, R2, or D1 storage), a `32`-message per-session cap, per-IP rate limits, zero payload/IP logging, and `turnHosted: false`. SDP/ICE payloads are AEAD-sealed (`ChaCha20-Poly1305`, HKDF key from `controlPubKey`), and the runner closes the signaling socket as soon as the direct P2P handshake completes.
- **Mutual DTLS-bound Noise/Ed25519 authentication:** Over `control-rpc`, peers complete an ephemeral X25519 + Ed25519 handshake binding local/remote DTLS certificate fingerprints, `peerId`, and `sha256(pairToken)`. Runners pin `controlPubKey` from the pair token; Control admits only unrevoked known keys or atomically consumes a single-use unexpired `pair_tokens.secret_hash` before promoting from `pendingOffers` (`<= 32` offers, `15s` TTL) to `active`. All DataChannel payloads are encrypted with per-channel `ChaCha20-Poly1305` and monotonic sequence counters.
- **Strict runner-only Control bridge allowlists (`control-bridge.ts`):**
  - `control-rpc`: only `GET /v1/health`, `POST /v1/machines/preflight`, and `POST /v1/machines/enroll` (zero browser HTTP proxy or admin routes).
  - `git-http`: only `GET /git/<repo>.git/info/refs?service=git-upload-pack` and `POST /git/<repo>.git/git-upload-pack` (`git-receive-pack`, `//`, `..`, `\`, control chars, and extra query params are blocked).
  - `nats`: binary WebSocket bridge to local `/nats` with bounded pre-open queue (`256` frames / `4 MiB`) and SCTP backpressure pause/resume (`64 KiB` low / `256 KiB` high water).
- **Credential & web-pairing isolation:** Runner Ed25519 keys are stored at `<configDir>/p2p-key.json` (`0600`). CLI errors redact `--pair`, `--token`, and `--turn` credentials. `p2p.create_pair_token`, `p2p.revoke_peer`, and `p2p.configure_network` are blocked via web pairing.

## Testing

```sh
node scripts/test.mjs plugins/p2p-webrtc/tests/p2p-webrtc.test.ts
npx tsc --noEmit -p plugins/p2p-webrtc/tsconfig.json
node --experimental-strip-types --disable-warning=ExperimentalWarning --test deploy/signal/tests/signal.test.ts
```
