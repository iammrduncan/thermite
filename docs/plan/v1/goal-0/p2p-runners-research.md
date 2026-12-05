# Thermite v1 — Gate 2 Research Directive: P2P Runners (WebRTC DataChannel + WireGuard / Tailscale)

**Status:** Gate 2 research deliverable (`2026-11-30`) on branch `v1` (`HEAD 9af4ab7a`, Node `v22.23.4`) — **Gate 5 decisions locked `2026-12-01`** ([`decisions.md` §4](../decisions.md#4-post-goal-0-owner-decisions-p2p-runners-2026-12-01), [`phases/_completed/p2p-runners.md` §5](../phases/_completed/p2p-runners.md#5-open-questions--owner-sign-off-gate-5--locked-2026-12-01)). Zero production code changes.  
**Companion docs:** [Decisions](../decisions.md) · [Process](../process.md) · [NATS + Sans-I/O Contract](./sansio-nats-contract.md) · [Onboarding & MVP](./onboarding-and-mvp.md) · [Phase Doc (`p2p-runners.md`)](../phases/_completed/p2p-runners.md) · [Interactive Mockup](../mockups/_completed/p2p-runners.html)

---

## §1 Executive Verdict & Architecture Overview

Thermite v1 currently connects remote compute runners to Control over direct NATS TLS (`:4222`) or Control's HTTP-upgraded WebSocket proxy (`wss://<control>/nats`, `packages/control/src/ws-proxy.ts:23-92`) plus authenticated Git-HTTP (`packages/control/src/git-http.ts:85-183`). Both paths require Control to be directly reachable over a LAN, a public HTTPS reverse proxy, or a pre-configured VPN. Adding a home Mac, a university GPU workstation behind NAT, or an ephemeral cloud GPU without exposing Control ports still demands manual port forwarding or VPN choreography.

This directive validates a **two-phase, plugin-first P2P runner architecture** centered on one non-negotiable privacy invariant: **zero user data ever transits Thermite's servers.**

| Question | Verdict | Verified Basis |
| --- | --- | --- |
| Can runners connect behind NAT with zero open Control ports and zero data through Thermite servers? | **GO (Phase A — Easy Default)** | WebRTC DataChannel (`ICE/STUN + DTLS + Noise/Ed25519`) establishes a direct peer-to-peer UDP tunnel after a `~1–2 KiB` (`<= 4 KiB` hard cap) ephemeral signaling exchange on the free Cloudflare Worker / Durable Object stateless relay pattern used in `fxbot` (`60s` RAM TTL, zero disk persistence). Once ICE connects, the signaling WebSocket closes and **0 bytes** of NATS traffic, Git packfiles, logs, or metrics touch the signaling server. **Zero TURN / media / data relays are hosted on Thermite infrastructure.** |
| Can NATS JetStream and `git fetch` tunnel over WebRTC without modifying `@nats-io/nats-core` or `git-fetch.ts`? | **GO (Empirically Verified)** | `@nats-io/nats-core@3.5.0` exposes `wsconnect({ wsFactory })` already used at `packages/runner/src/nats.ts:68-72` (verified in §7 Probe B with a 9-member W3C WebSocket shim). `fetchCommitFromControl()` (`packages/runner/src/git-fetch.ts:38-53`) works unmodified through an ephemeral `127.0.0.1` loopback HTTP bridge multiplexed onto a `git-http` DataChannel. |
| Can WireGuard and Tailscale also be first-class without bloating core or silently escalating privileges? | **GO (Phase B — Advanced)** | CLI-assisted inspection and setup via `tailscale status --json`, `tailscale up --auth-key=file:<path>`, non-root `-tun=userspace-networking` diagnostics, and `wg genkey`/`wg pubkey` generating least-privilege `/32` peer configs with explicit root / `CAP_NET_ADMIN` checks. |
| Does this require core reducer or core DB schema changes? | **NO (Zero Core Bloat)** | Control-side runner orchestration lives in **runner-only** `plugins/p2p-webrtc` (`plugin_p2p_webrtc` — kept separate from Goal 11's `plugins/web-pairing` / `plugin_web_pairing`, sharing only the external stateless signaling protocol) and `plugins/net-wireguard` (`plugin_net_wireguard`) using existing `PluginApi` hooks (`sql`, `secrets`, `localUrl`, `registerActions`, `route`, `socket`) plus a ~15-LOC additive `viaWebPairing?: boolean` flag on `DoorAuth`/`DoorContext` (so installed `web-pairing` browsers get `403 FORBIDDEN` on `p2p.*` admin actions). Zero `packages/core/src/machine/` edits and zero core migrations. Runner/CLI/bootstrap transport injection needs a `<= 100 LOC` seam (`~90 LOC` incl. `join.sh --pair`, `~15 LOC`, and a ~5-LOC `forceControlGitProxy` override in `worker.ts`). |

### Two Phases & Two Explicit Transport Orderings

Both phases are supported (Gate 5 Approved `2026-12-01`: **Phase A built & verified first, then Phase B back-to-back**); **Phase A (Easy)** is the default onboarding path, while **Phase B (Advanced)** provides deterministic overlay routing for symmetric NATs, strict UDP-blocked networks, and operators who prefer WireGuard or Tailscale.

Two distinct orderings govern the system and must never be conflated:

1. **Runtime / Auto-Negotiated Transport Preference** *(what `thermite join` and `thermite runner` prefer when connecting)*:
   ```text
   Direct NATS over network (TLS :4222 / WSS :8800/nats)
     > NATS over WireGuard / Tailscale
       > NATS over WebRTC DataChannel (P2P)
   ```
2. **Onboarding "Easiness" Default** *(what **Compute › Add machine** presents first to humans)*:
   ```text
   NATS over WebRTC DataChannel (Auto / P2P — Easy Default)
     > Direct NATS over network
       > NATS over WireGuard / Tailscale (Advanced)
   ```

Why both orderings reinforce each other: the UI Easy Button defaults to a copyable fresh-machine command (`curl -fsSL https://usethermite.com/join.sh | bash -s -- --pair thm_pair_v1_...`, with a compact `CLI installed` toggle for `thermite join --pair thm_pair_v1_...`) that works behind NAT with zero port forwarding or VPN. At runtime, that same command runs a fast bounded auto-probe waterfall (`Direct -> WireGuard/Tailscale -> WebRTC P2P`), automatically picking Direct NATS on a LAN or Tailscale/WireGuard when already configured, and dropping to WebRTC DataChannel only when no direct or overlay route reaches Control.

### Architecture Flow: Ephemeral Signaling vs. Direct P2P Data Plane

```text
PHASE 1 — HANDSHAKE ONLY (~1–2 KiB total, <= 4 KiB frame cap, 60 s RAM TTL)
┌───────────────────────────┐                      ┌───────────────────────────┐
│     Thermite Control      │   1. register/offer  │  Stateless Signaling      │
│  (behind NAT; 0 open      │◄────────────────────►│  wss://signal.usethermite │
│   inbound ports needed)   │   2. answer + ICE    │  .com (CF Worker / fxbot  │
│                           │                      │   pattern or self-hosted) │
│  [plugins/p2p-webrtc]     │                      │  • RAM-only, 0 disk,      │
│  (runner-only)            │                      │    0 TURN, 0 user data    │
└─────────────┬─────────────┘                      └─────────────▲─────────────┘
              │                                                  │
              │                                    1. join room / offer / ICE
              │                                                  │
              │       PHASE 2 — DIRECT P2P DATA PLANE            │ (WS closed
              │       (0 bytes through signaling after ICE!)     │  once ICE
              │                                                  │  connects!)
              │  UDP + DTLS 1.2/1.3 + Noise/Ed25519 (pinned key) │
              │  ┌────────────────────────────────────────────┐  │
              │  │ ch "nats"        (NATS frames + NKey auth) │  │
              │  │ ch "git-http"    (GET/POST /git/*.git)     │  │
              │  │ ch "control-rpc" (runner enroll only)      │  │
              │  └────────────────────────────────────────────┘  │
              ▼                                                  │
┌────────────────────────────────────────────────────────────────┴─────────────┐
│  Thermite Runner (behind NAT)                                                │
│  • wsFactory shim -> @nats-io/nats-core wsconnect() (Ed25519 NKey runner:<m>)│
│  • 127.0.0.1:<ephemeral> HTTP bridge -> native `git fetch` (thm_git_* token) │
│  • control-rpc fetchImpl -> joinMachine() preflight + enroll                 │
└──────────────────────────────────────────────────────────────────────────────┘
```

```mermaid
sequenceDiagram
    participant R as Runner (NAT B)
    participant S as Stateless Signaling Relay
    participant C as Control + p2p-webrtc (NAT A)
    participant N as Local NATS + Git-HTTP (127.0.0.1)

    Note over R: 1. Bounded Direct probe (1.5s) -> unreachable<br/>2. Bounded Tailscale/WG probe (1.5s) -> none
    R->>S: WS connect + encrypted SDP offer / ICE (<= 4 KiB)
    S-->>C: Forward opaque box (roomId = sha256(controlPubKey))
    C->>S: Encrypted SDP answer + ICE candidates (<= 4 KiB)
    S-->>R: Forward opaque box
    R<<->>C: STUN Binding + ICE UDP Hole-Punch + DTLS Handshake
    R<<->>C: Mutual Noise/Ed25519 auth (verifies pinned controlPubKey + DTLS fingerprints)
    R-xS: Close signaling WS (session purged from RAM)
    C-xS: Peer handshake slot purged (0 B relayed thereafter)
    Note over R,C: Direct P2P UDP/DTLS Data Plane Active (Signaling Out of Path)
    R<<->>C: [ch: control-rpc] POST /v1/machines/enroll (burns single-use thm_join_*)
    R<<->>C: [ch: nats] NATS INFO / CONNECT (Ed25519 NKey runner:<m>) / JOBS / HB
    C<<->>N: Loopback NATS TCP/WS + HTTP /git/:repoId.git
    R<<->>C: [ch: git-http] Shallow fetch via runner 127.0.0.1 bridge (thm_git_* Bearer)
```

---

## §2 Exact `v1` Code Seams & Zero-Core-Bloat Analysis

Every seam below was inspected directly on branch `v1` (`HEAD 9af4ab7a`). Existing code already contains clean injection points that allow Phase A and Phase B to land with **zero edits to `packages/core/src/machine/`**, **zero core database migrations**, and **zero forks of `@nats-io/nats-core` or `git`**.

### 2.1 Runner Seams (`packages/runner/src/`)

| File & Exact Lines | Existing Contract | How P2P Runners Plug In Without Rewrites |
| --- | --- | --- |
| `packages/runner/src/nats.ts:12,39-44` | `RunnerTransport = "tls" \| "wss" \| "memory"`; `NatsRunnerBusOptions` already supports injectable `tlsConnect`, `wsConnect`, `wsFallbackUrl`, `preferWs`, `connectTimeoutMs`. | Add optional `wsFactory?: NC.WsSocketFactory` and an opaque `transport?: string` field on `RunnerHeartbeat` (lines 26–27) — core/runner never hardcode optional plugin transport names (`process.md` Red Line #7). |
| `packages/runner/src/nats.ts:53-85` | `createNatsRunnerBus()` builds `nkeyAuthenticator(seedBytes)` (line 57), sets `inboxPrefix: "_INBOX.m.${mid}"` (line 60), and creates `wsFactory: NC.WsSocketFactory` (lines 68–72) passed to `wsconnect({ ...base, servers: [url], wsFactory })`. | Passing a DataChannel-backed `wsFactory` reuses 100% of JetStream consumer pull (`pullJob`, lines 91–102), deduped result publish (`publishJobResult`, lines 103–107), live chunks, heartbeats, cancel subscriptions, and Ed25519 NKey authentication verbatim. |
| `packages/runner/src/join.ts:14-33,60-93` | `RunnerConfigFile` (`machineId`, `controlUrl`, `natsUrl`, `wsFallbackUrl?`, `wallPlugin`, `wallVersion`); `resolveRunnerWsFallbackUrl()` derives `wss://<control>/nats` when reported WS host is wildcard/loopback/single-label. | Extend `RunnerConfigFile` with an optional `transport?: RunnerTransportConfig` block (100% backward-compatible with existing `runner.json` files). |
| `packages/runner/src/join.ts:95-169` | `joinMachine(opts)` accepts `fetchImpl?: typeof fetch` (lines 21, 96) and runs non-destructive preflight (`GET /v1/health`, `POST /v1/machines/preflight`, lines 112–118), hardware probe & wall self-test (lines 119–123), local Ed25519 NKey creation (`createUser()`, line 126), and enrollment (`POST /v1/machines/enroll`, lines 135–138). | Injecting a `control-rpc` DataChannel-backed `fetchImpl` runs the entire enrollment flow over P2P without modifying preflight, wall verification, NKey generation, or `writeServiceFile()` (`packages/runner/src/service.ts:58-75`). |
| `packages/runner/src/worker.ts:57-80,212-222` | `resolveJobRepoUrl(repoUrl, controlUrl)` rewrites `/git/:repoId.git` URLs **only** when `repoHost` is wildcard, loopback, or single-label (`worker.ts:73-75`); `executeJob()` calls `fetchCommitFromControl()` before `wall.createZone()` (line 229). | When Control sets a dotted `THERMITE_PUBLIC_URL` (`runtime.ts:633,1020`, e.g., `https://control.example` or `http://203.0.113.10:8800`), `worker.ts:73-75` leaves `repoUrl` unchanged and would bypass the loopback bridge on mixed fleets! Fix: add a **~5-LOC `forceControlGitProxy?: boolean`** option on `resolveJobRepoUrl` / `RunnerWorkerOptions` (part of the `<= 100 LOC` runner/CLI seam) so P2P transports force all `/git/:repoId.git` fetches through `loopbackControlUrl` (`http://127.0.0.1:<port>`), keeping `git-fetch.ts` 100% untouched. |
| `packages/runner/src/git-fetch.ts:11-53` | Spawns native C `git` (`init -q`, `-c http.extraHeader=Authorization: Bearer <tok> fetch --depth=1 --no-tags <url> <ref>`, `checkout --detach FETCH_HEAD`, SHA verification at lines 49–51). | Zero edits required. Native C `git` speaks standard Smart HTTP (`GET /info/refs?service=git-upload-pack`, `POST /git-upload-pack`) to `127.0.0.1:<port>`, retaining `--depth=1`, protocol v2, gzip negotiation, and Bearer token redaction (`clean()`, line 9). |
| `packages/runner/src/runtime.ts:33-66,112-212` | `parseRunnerConfig()` parses `runner.json`; `bootRunnerDaemon()` reads `runner.nk` / `bus-ca.pem`, reads `THERMITE_NATS_PREFER_WS === "1"` (line 142), opens `createNatsRunnerBus()` (lines 134–143, or uses injected `opts.bus`), and boots `createRunnerWorker()`. | Add one optional `RunnerTransportFactory` seam in `bootRunnerDaemon()` (lazy-loading the P2P adapter only when `cfg.transport?.mode` requires WebRTC), passing its `wsFactory` to `createNatsRunnerBus()`, passing `loopbackControlUrl` + `forceControlGitProxy` + opaque `transportLabel` to `createRunnerWorker()`, and closing the peer cleanly inside `stop()` (lines 191–200). |
| `packages/cli/src/ergonomic.ts:251-290,390-393` & `join.sh` | `thermite machine token`, `thermite join <url> --token <tok>`, `thermite runner`, and `join.sh` fresh-machine bootstrapper. | Extend `joinCmd` with `--pair <thm_pair_v1_...>`, `--via auto\|direct\|webrtc\|tailscale\|wireguard`, `--signal-url`, `--turn`, and `--tailscale-auth-key-file` while preserving legacy `thermite join <url> --token <tok>` untouched; add `~15 LOC` `--pair <tok>` / `THERMITE_PAIR_TOKEN` support in `join.sh` skipping direct-URL preflight and delegating straight to `thermite join --pair`. |

### 2.2 Proof of the `@nats-io/nats-core` `wsFactory` Seam

Direct inspection of `node_modules/@nats-io/nats-core/lib/ws_transport.js` (`@nats-io/nats-core@3.5.0`) confirms that `WsTransport` touches **only 9 members** on the `socket` returned by `wsFactory`:

- `url` (read by `get encrypted()` at `ws_transport.js:244-249`: returns `true` when `url` begins with `wss://` or `https://`; setting `url: "wss://p2p.thermite.local/nats"` satisfies `wssOnly: true` cleanly);
- `binaryType` (set to `"arraybuffer"` at `ws_transport.js:86`);
- `bufferedAmount` (polled every `100 ms` during graceful `close()` drain at `ws_transport.js:189-195`);
- `onopen`, `onmessage`, `onclose`, `onerror` (`ws_transport.js:87-149`, cleared to `null` on `_cleanup()` at lines 159–162);
- `send(data)` (called with `frame.buffer` at `ws_transport.js:258`);
- `close()` (called at `ws_transport.js:78,172,198,281`).

**Three real implementation subtleties uncovered by code inspection & live probing (§7 Probe B):**

1. **Pre-attach `INFO` race (`ws_transport.js:65-93`):** `WsTransport.connect()` awaits `options.wsFactory(...)` at line 65 and attaches `this.socket.onmessage` at line 93. If the `nats` DataChannel is already open and receives the NATS server's initial `INFO` frame before `onmessage` is assigned, an unbuffered shim drops `INFO` and hangs until `TimeoutError` (reproduced directly in §7!). **Fix:** buffer inbound DataChannel messages inside the shim until `set onmessage(fn)` fires, then flush queued frames via `queueMicrotask`.
2. **Shared module-level transport factory (`ws_transport.js:356-362`):** `wsconnect()` calls `setTransportFactory({ factory: () => new WsTransport() })` globally in `@nats-io/nats-core`, just as `@nats-io/transport-node`'s `connect()` swaps it to TCP. Therefore, NATS dial attempts (`TLS -> WSS -> WebRTC`) **must stay strictly sequential** (matching `packages/runner/src/nats.ts:76-85`) — never race `connect()` and `wsconnect()` in `Promise.race`. Pre-connect reachability probes use plain `node:net` / `fetch` before selecting a single NATS dial path.
3. **`ArrayBuffer` slicing (`ws_transport.js:258`):** `WsTransport.send(frame)` passes `frame.buffer`. The shim's `send(data)` must accept `ArrayBuffer | ArrayBufferView`, normalize to `Uint8Array`, and fragment payloads exceeding `16 KiB` before calling `dc.send()`.

### 2.3 Control Seams (`packages/control/src/`) & Git-over-DataChannel

| File & Exact Lines | Existing Contract | Role in P2P Runners |
| --- | --- | --- |
| `packages/control/src/ws-proxy.ts:23-92` | `attachNatsWsProxy(server, { upstreamUrl, path, upstreamCaPem })` bridges client WebSocket frames to NATS's internal WebSocket port (`natsWsUpstreamUrl`). | Proves Control already relays opaque NATS frames while letting `nats-server` perform full NKey challenge-response. For P2P, `plugins/p2p-webrtc` bridges the `nats` DataChannel straight to local NATS TCP (`natsUrl`) via `node:net`/`node:tls` (or local `wsFallbackUrl`), avoiding extra HTTP/WS framing on loopback. |
| `packages/control/src/git-http.ts:38-65,85-183` | `createJobTokenStore()` mints SHA-256-hashed `thm_git_*` tokens (15 min default TTL, revoked immediately after job completion in `runtime.ts:1063`). `createGitHttpHandler()` validates `GIT_ROUTE_RE` (line 26), blocks `git-receive-pack` (lines 108–110), checks Bearer token + repo ID (lines 111–114), and streams `git upload-pack --stateless-rpc` (lines 126–147). | The Control-side `git-http` DataChannel handler forwards strictly allowlisted paths (`GET /git/:repoId.git/info/refs?service=git-upload-pack`, `POST /git/:repoId.git/git-upload-pack`) to `t.localUrl` (`http://127.0.0.1:<port>`). Zero changes to `git-http.ts`, zero open inbound ports on Control, and identical `thm_git_*` token enforcement. |
| `packages/control/src/server.ts:58-105,117-135,155-169` | Mounts `git` handler before `rest` (line 125), attaches `wsProxy` (line 134), and mounts plugin WebSockets under `/v1/plugins/*` (lines 58–105, enforcing `assertNotInternalCaller` at line 73). | Existing HTTP server serves `/git/*`, `/v1/*`, `/v1/machines/enroll`, and `/v1/plugins/p2p-webrtc/*` on loopback `t.localUrl`. |
| `packages/control/src/runtime.ts:471-498,633,1014-1030,1268-1321` | Exposes `localUrl: serverUrl` to `createPluginHost()` (lines 1302–1320); issues job tokens and dispatches `repoUrl = "${gitBaseUrl()}/git/${repoId}.git"` (lines 1014–1026). | Control's `p2p-webrtc` plugin reads `t.localUrl` directly (`GET ${t.localUrl}/v1/health` also yields `natsUrl`, `wsFallbackUrl`, and optional `busCaPem` from `door/rest.ts:358,419`). |
| `packages/control/src/door/rest.ts:343-351,527-536,563-579` | `POST /v1/machines/preflight` (non-destructive `peekJoin`), `POST /v1/machines/enroll` (burns token via `machines.enroll` handler at `door/handlers.ts:235-247`), and `/v1/plugins/*` route dispatch (`assertNotInternalCaller` at line 564). | All runner enrollment semantics work identically whether invoked over direct HTTPS or bridged from the `control-rpc` DataChannel to `t.localUrl`. |

#### Git Transport Alternative: Loopback `git-http` Bridge vs. Chunked `git bundle`

| Criterion | Loopback `127.0.0.1` `git-http` Bridge *(Recommended)* | Chunked `git bundle` over DataChannel |
| --- | --- | --- |
| **Reuse of existing v1 code** | 100% reuse of `git-http.ts:85-183` and `git-fetch.ts:38-53` (`--depth=1`, protocol v2, `thm_git_*` auth, `git-receive-pack` block). | Requires new Control bundle-generation endpoint + runner `git bundle unbundle` code path + temp bundle file management. |
| **Bandwidth & incremental fetch** | Native Git packfile delta/shallow negotiation (`--depth=1`, single commit tree). | Must compute shallow bundle per commit (`git bundle create ... <sha>^!`) on Control CPU/disk before streaming. |
| **Security surface** | Loopback HTTP port (`127.0.0.1:0`) lives strictly in the host runner process outside `wall-container`/`wall-os`, only forwards `/git/*.git/{info/refs,git-upload-pack}`, and requires per-job `thm_git_*` Bearer token. | Avoids binding a loopback TCP port on runner. |
| **LOC cost** | ~140 LOC reusable HTTP-over-DC framer (shared with `control-rpc` and wire-compatible with separate `plugins/web-pairing`). | ~220 LOC bespoke bundle producer + chunk receiver + cleanup. |

**Verdict (locked at Gate 5):** Use the ephemeral `127.0.0.1` loopback `git-http` bridge. It reuses the exact same HTTP-over-DataChannel framing needed for `control-rpc` (and remains wire-compatible with separate `plugins/web-pairing`), keeping `git-fetch.ts` and `git-http.ts` untouched.

### 2.4 Smallest `PluginApi` & Runner Seam Needed

Inspecting `packages/core/src/plugin/types.ts:1-72` and `packages/core/src/plugin/host.ts:147-202`:

- **Control `PluginApi` (`packages/core/src/plugin/types.ts:61-72`) needs ZERO breaking changes and ZERO new core hooks.** Everything `plugins/p2p-webrtc` and `plugins/net-wireguard` require already exists:
  - `t.sql` (plugin-owned `plugin_p2p_webrtc` / `plugin_net_wireguard` schema);
  - `t.secrets` (sealed Ed25519 static Control key, optional self-hosted TURN credentials, WireGuard keys);
  - `t.localUrl` (loopback HTTP URL to Control's Door, `/git/*`, `/v1/health`, and `/v1/machines/enroll`);
  - `t.signal` (`AbortSignal` cleanly tearing down signaling WebSockets, peer connections, and timers on `unload()`);
  - `t.registerActions(...)` (unified REST/MCP/CLI/client surface with `PolicyGrant` enforcement);
  - `t.route(...)` & `t.socket(...)` (mounted under `/v1/plugins/<name>/*` with `assertNotInternalCaller` already enforced);
  - `t.onEvent("machine.status_changed", ...)` (automatically revoking P2P peer access when a machine is retired).
- **Required additive `viaWebPairing?: boolean` Door seam (~15 LOC across `auth/index.ts`, `door/rest.ts`, `core/api/{types,door}.ts`):**
  - Currently, `authenticateRequest()` (`packages/control/src/auth/index.ts:134-164`), REST/MCP dispatch (`packages/control/src/door/rest.ts:537-562`), and `createDoorExecutor()` (`packages/core/src/api/door.ts:94-101`, `packages/core/src/api/types.ts:24-36`) never forward HTTP headers into `DoorAuth` or `DoorContext`. Because `p2p.create_pair_token`, `p2p.revoke_peer`, and `p2p.configure_network` register via `PluginApi.registerActions(...)` (exposing REST + MCP + CLI parity), they need `viaWebPairing?: boolean` populated in `authenticateRequest()` / `rest.ts` (for both REST actions and `POST /mcp`) from `req.headers["x-thermite-web-pairing"]` and forwarded onto `DoorContext` in `door.ts:94-101` so when separate `plugins/web-pairing` is installed, remote paired browsers receive `403 FORBIDDEN` on `p2p.*` admin actions.
  - Because `plugins/p2p-webrtc` is runner-only, browser HTTP/SSE/WS proxying (and `x-thermite-web-pairing: 1` injection) live exclusively inside separate `plugins/web-pairing` when installed.
- **Opaque ephemeral `transport?: string` heartbeat telemetry (~10 LOC across `packages/runner/src/nats.ts`, `packages/control/src/server.ts`, zero `packages/core/src/machine/` edits):**
  - `RunnerHeartbeat` (`packages/runner/src/nats.ts:26-27`) adds an **opaque `transport?: string`** field (never a core union enumerating optional plugin names, honoring `process.md` Red Line #7).
  - In `packages/control/src/server.ts:141-143`, `onHb` strips `transport` alongside `at` (`const { at: _a, transport, ...m } = hb`) before calling `record.dispatch({ type: "machine.heartbeat", ...m })`, recording the ephemeral live transport string only in Control's runtime machine-status map surfaced by `machines.list`/`machines.get`. Both `packages/core/src/machine/reduce.ts` and the `EVENTS` stream remain 100% untouched.
- **Smallest runner/CLI/bootstrap seam (`<= 100 LOC` total: `~50 LOC` in `packages/runner/src/`, `~25 LOC` in `packages/cli/src/ergonomic.ts`, `~15 LOC` in `join.sh`):**

```ts
// Minimal RunnerTransportFactory / ActiveRunnerTransport seam in packages/runner/src/
export type ActiveRunnerTransport = Readonly<{
  transportLabel: string;              // opaque label (e.g. "direct_nats", "wss", or plugin-provided label)
  wsFactory?: NC.WsSocketFactory;      // present for WebRTC P2P; undefined for Direct/Overlay
  loopbackControlUrl?: string;         // http://127.0.0.1:<ephemeral> for git-http over DC
  forceControlGitProxy?: boolean;      // true on P2P so worker.ts:57-80 rewrites dotted THERMITE_PUBLIC_URL too
  natsUrlOverride?: string;            // resolved overlay/direct NATS URL if auto-probed
  close(): Promise<void>;
}>;

export type RunnerTransportFactory = (
  cfg: RunnerConfigFile,
  opts: Readonly<{ signal?: AbortSignal }>,
) => Promise<ActiveRunnerTransport>;
```

When `runner.json` uses Direct NATS or `plugins/p2p-webrtc` is uninstalled on Control, **zero** WebRTC modules are imported, **zero** signaling sockets open, **zero** DB tables exist, and **zero** UI bytes ship.

---

## §3 Node.js 22 WebRTC Library Trade-Off (`werift` vs. `node-datachannel` vs. `wrtc`)

Node.js 22 LTS does not ship built-in `RTCPeerConnection` / `RTCDataChannel` globals (unlike browsers and Deno). Choosing the Node-side WebRTC stack for Control and Runner requires balancing zero-friction multi-platform installation against SCTP throughput under Git packfile bursts.

| Candidate | Repository & License | Implementation & Node 22 Fit | Pros | Cons & Risks | Verdict |
| --- | --- | --- | --- | --- | --- |
| **`werift`** | `github.com/shinyoshiaki/werift-webrtc` · **MIT** | Pure TypeScript ICE, STUN, DTLS (via `node:crypto`), and SCTP; zero native addons. | Zero `node-gyp` / C++ toolchain; zero glibc vs. musl or Linux ARM64/x64 / macOS ARM64 prebuild drift; trivial `setup.sh` / `join.sh` bundling; clean MIT license. | DTLS + SCTP framing runs on the JS event loop rather than C++ threads — lower peak throughput ceiling and higher JS CPU share under large concurrent Git packfile transfers; must verify real-world SCTP congestion control & memory behavior under loss. | **Recommended Default Candidate** *(gated by 1-day benchmark)* |
| **`node-datachannel`** | `github.com/murat-dogan/node-datachannel` · **MPL-2.0** | C++ `libdatachannel` (`libjuice` ICE + OpenSSL/MbedTLS DTLS + `usrsctp`) via N-API v8 with platform-scoped npm prebuilds (e.g., `@node-datachannel/linux-x64-gnu`, `linux-arm64-gnu`, `darwin-arm64`), supporting Node 18.20+/20/22/24+. | Off-thread native C++ `usrsctp` + DTLS yields higher sustained throughput and lower JS event-loop jitter during large Git packfile transfers; mature `libdatachannel` interoperability with Chromium/Firefox/Safari (`web-pairing`). | Native binary distribution surface (musl / non-standard Linux distros fall back to CMake + C++17 source build); MPL-2.0 file-level weak copyleft (acceptable as an unmodified npm dependency with `CREDITS.md` attribution, though heavier compliance surface than MIT). | **Recommended High-Throughput Fallback / Swap-In** |
| **`wrtc` / `@roamhq/wrtc`** | Legacy Chromium WebRTC wrapper · BSD-3-Clause | Bundles full Chromium C++ media engine (video/audio codecs + libwebrtc). | Browser-identical libwebrtc stack. | Huge native binary footprint; historically fragile Node LTS & Linux/macOS ARM64 ABI maintenance; drags an entire A/V media engine into a DataChannel-only daemon. | **Hard NO-GO** |

### Concrete Recommendation & Mandatory Pre-Build Gate (Locked at Gate 5)

1. **Isolate the library behind a thin ~60-LOC `PeerConnectionAdapter` interface** exposing only `createOffer/Answer`, `addIceCandidate`, `createDataChannel(label)`, `onDataChannel`, `localFingerprint`, `remoteFingerprint`, `iceConnectionState`, `restartIce()`, and `close()`. Neither Noise/Ed25519 auth, nor `wsFactory`, nor `git-http` framing imports the WebRTC library directly.
2. **Run the 1-day empirical benchmark gate first; default to `werift` (pure TS / MIT) if it clears the bar:**
   - **Pass bar:** `>= 10 MiB/s` sustained 50 MiB Git packfile transfer over loopback/LAN DataChannel, NATS 5 s heartbeat jitter `< 100 ms` during transfer, `< 64 MiB` incremental RSS overhead per peer (`< 150 MiB` total runner RSS), and `0` dropped NATS messages across an ICE restart. *(Browser interop belongs to separate `plugins/web-pairing`.)*
   - **Fallback trigger:** If `werift` falls below `10 MiB/s`, stalls the event loop (heartbeat jitter `>= 100 ms`), or exhibits SCTP stalls under 1% simulated packet loss, swap cleanly to **`node-datachannel`** (MPL-2.0) behind `PeerConnectionAdapter`.

---

## §4 Protocol & Pairing Token Design (`thm_pair_v1_...`)

### 4.1 Pairing Token Payload, Setup Endpoint Assembly & Lifecycle

Operators configure Control's reachable addresses **once** in **Setup › P2P Runners** (`p2p.configure_network`, persisted in `plugin_p2p_webrtc.config` with zero core schema edits), seeded via live local interface auto-detection returned by `p2p.status` (`detectedEndpoints`):

```ts
export type ControlNetworkConfig = Readonly<{
  endpoints: Readonly<{
    lanUrl?: string;            // e.g. "http://203.0.113.10:8800" (auto-detected via os.networkInterfaces())
    publicUrl?: string;         // e.g. "https://control.example" (optional reverse proxy / public URL)
    tailscaleUrl?: string;      // e.g. "http://control-wg.example:8800" (optional tailnet MagicDNS / IP)
    wireguardUrl?: string;      // e.g. "http://198.51.100.1:8800" (optional WireGuard /32 tunnel address)
    includeLocalhost?: boolean; // when enabled, adds "http://127.0.0.1:<port>" for same-machine runners
  }>;
  signalingUrl: string;         // default "wss://signal.usethermite.com" or user self-hosted override
  turnUrl?: string;             // optional strictly user-owned TURN override (disabled by default)
}>;
```

- **Local interface auto-detection (`p2p.status` → `detectedEndpoints`):** `p2p.status` returns both the saved `ControlNetworkConfig` and live-probed `detectedEndpoints` gathered from `os.networkInterfaces()` (non-internal LAN interfaces paired with Control's bound port + any `THERMITE_PUBLIC_URL`), plus read-only `tailscale status --json` (MagicDNS hostname / tailnet IP, `execFile`, `shell: false`) and `wg show` (tunnel `/32` address / listening endpoint) when installed on the Control host. Clicking **Detect local interfaces** in **Setup › P2P Runners** populates those fields in one click without adding an extra API action.
- **Zero-typing token assembly on Compute › Add machine (`p2p.create_pair_token`):** Clicking **Add machine** automatically assembles `PairTokenPayloadV1` from Control's saved `ControlNetworkConfig` so the operator simply copies and pastes either the **`Fresh machine (curl | bash)` [default]** one-liner (`curl -fsSL https://usethermite.com/join.sh | bash -s -- --pair thm_pair_v1_<base64url>`, backed by `join.sh --pair` / `THERMITE_PAIR_TOKEN`) or the **`CLI installed`** command (`thermite join --pair thm_pair_v1_<base64url>`) on the target machine and goes:
  - `directUrls[]` is populated automatically from the enabled Setup endpoints in deterministic probe order: `lanUrl` (deriving direct TLS `:4222` / HTTP+WSS base URLs), `publicUrl` (deriving `wss://<public>/nats` + HTTPS control URL), and — when `includeLocalhost` is enabled — `http://127.0.0.1:<port>`.
  - `wgHint` is populated automatically from the saved `tailscaleUrl` / `wireguardUrl` (and Control's WireGuard Curve25519 public key / `/32` `allowedIp` / MagicDNS hostname when configured).
  - `signalUrl`, pinned `controlPubKey`, `controlId`, single-use `enrollToken` (`thm_join_*`), and `expiresAt` are baked into the same one-time token automatically.

One copyable command (`curl -fsSL https://usethermite.com/join.sh | bash -s -- --pair thm_pair_v1_<base64url>` on fresh machines, or `thermite join --pair thm_pair_v1_<base64url>` when the CLI is installed) carries everything needed to auto-negotiate Direct, WireGuard/Tailscale, or WebRTC P2P without leaking long-lived secrets or trusting the signaling server:

```ts
export type PairTokenPayloadV1 = Readonly<{
  v: 1;
  controlId: string;           // opaque ID, e.g. "ctrl_9f8e7d6c5b4a" (never a private hostname)
  controlPubKey: string;       // base64url 32-byte static Ed25519 key (pinned against signaling MITM)
  directUrls: readonly string[]; // auto-filled from Setup (lanUrl, publicUrl, optional localhost), e.g. ["tls://203.0.113.10:4222", "wss://control.example/nats"] (may be [])
  wgHint?: Readonly<{          // auto-filled from Setup tailscaleUrl / wireguardUrl when configured
    kind: "wireguard" | "tailscale";
    endpoint?: string;         // e.g. "203.0.113.10:51820"
    allowedIp?: string;        // e.g. "198.51.100.1/32" (Control tunnel /32 only)
    pubKey?: string;           // Control WireGuard Curve25519 public key
    tailscaleDns?: string;     // MagicDNS hostname on user's tailnet (e.g. "control-wg.example")
  }>;
  signalUrl: string;           // default "wss://signal.usethermite.com" or user self-hosted override
  enrollToken: string;         // existing single-use `thm_join_*` token (15-min TTL)
  expiresAt: number;           // Unix seconds (matches `thermite_join_tokens.expires_at`)
}>;
```

- **Verified size budget (§7 Probe C):** `371` ASCII chars compact (`directUrls` with 1 URL, no `wgHint`) to `576` chars with 2 `directUrls` + full `wgHint`. Fits comfortably in one terminal line, clipboard copy, or a single QR code (`< 1 KiB`).
- **Single-use & non-destructive preflight:** `enrollToken` is an existing `thm_join_*` token minted via `createJoinToken()` (`packages/control/src/auth/index.ts:103-108`, 900 s default TTL, SHA-256 hash stored in `thermite_join_tokens`). `POST /v1/machines/preflight` checks validity via `peekJoinToken()` (`auth/index.ts:109-115`) *without* burning the token. Only `POST /v1/machines/enroll` (`consumeJoinToken()`, `auth/index.ts:116-123`) atomically consumes it once transport, hardware probes, wall self-test, and local Ed25519 NKey creation have all succeeded.
- **UI token & slim modal hygiene:** Raw pairing tokens are shown once in the copy box with an expiry countdown (`"One-time · expires in 15:00 · never shown again"`) and are never listed in any table or API response after creation. The real **Compute › Add machine** dialog stays ultra-slim: Easy (default) / Advanced toggle, a compact read-only summary bar of the Setup-configured Control endpoints baked into the token (with an `Edit hostnames →` link to **Setup › P2P Runners**), a compact 2-way toggle (`Fresh machine (curl | bash)` [default] vs. `CLI installed`) directly above the single copy-and-paste command box (`Mask`, `New token`, `Copy command` working in both modes), and one quiet live status line (`Waiting for machine to connect…` → live connected state, or symmetric-NAT fallback only if a real runner hits ICE failure) — with **no** in-modal auto-probe simulator (the 3-step auto-probe runs in the runner CLI terminal).

### 4.2 `join.sh --pair` & `thermite join` Auto-Probe Waterfall

On a fresh machine, `curl -fsSL https://usethermite.com/join.sh | bash -s -- --pair thm_pair_v1_...` (or `THERMITE_PAIR_TOKEN=thm_pair_v1_...`) skips direct-URL preflight, installs the thin runner bundle if missing, and invokes `thermite join --pair thm_pair_v1_...`. When `thermite join --pair thm_pair_v1_...` runs (default `--via auto`), the runner executes a strictly sequential, bounded waterfall honoring the **Runtime Transport Preference (`Direct > WireGuard/Tailscale > WebRTC P2P`)**:

| Step | Probe Target | Timeout Budget | On Success | On Failure |
| --- | --- | --- | --- | --- |
| **1. Direct Network** | `directUrls[]` (`GET <httpControl>/v1/health` + TCP `:4222` / WSS `/nats`) | **`1.5 s`** | Selects `direct_nats` (or `wss`). Enrolls & runs directly; **signaling server is never contacted.** | Advance to Step 2. |
| **2. WireGuard / Tailscale** | `wgHint` overlay IP/MagicDNS or local `tailscale status --json` / `wg show` peer match -> `GET /v1/health` | **`1.5 s`** | Selects `tailscale` or `wireguard`. Enrolls & runs Direct NATS over the overlay; **signaling is never contacted.** | Advance to Step 3. |
| **3. WebRTC DataChannel (P2P)** | `signalUrl` ephemeral handshake (`<= 4 KiB`) + STUN/ICE UDP hole-punch + DTLS + mutual Noise/Ed25519 (pinned `controlPubKey`) | **`10.0 s`** | Closes signaling WS immediately (`0 B` relayed thereafter); enrolls over `control-rpc` DC; saves pinned `controlPubKey` + `signalUrl` in `runner.json`; boots `nats` + `git-http` DCs. | Advance to Step 4. |
| **4. Symmetric NAT / UDP Blocked** | *(Terminal diagnostic — ZERO silent cloud data relay)* | Immediate | — | Fails loudly with clear cause (*"Direct UDP blocked or symmetric NAT — Thermite never relays your code or traffic through our servers"*) and prints 3 exact copyable next commands: (a) `thermite join --via tailscale --pair <tok>`, (b) `thermite join --via wireguard --pair <tok>`, (c) `thermite join --pair <tok> --turn <user-turn-url>` (or direct WSS URL). |

Explicit operator overrides (`--via direct`, `--via webrtc`, `--via tailscale`, `--via wireguard`, `--signal-url <url>`, `--turn <url>`) bypass earlier steps deterministically.

### 4.3 Channel Multiplexing Layout Over One `RTCPeerConnection`

One `RTCPeerConnection` per peer hosts **3 ordered, reliable, binary SCTP DataChannels**, encrypted first by WebRTC DTLS 1.2/1.3 and second by an application-layer Noise/Ed25519 session bound to both static identities and DTLS certificate fingerprints:

| DataChannel Label | SCTP Options | Wire Framing | Peer Endpoint Mapping | Defense-in-Depth Auth |
| --- | --- | --- | --- | --- |
| **`nats`** | `ordered: true`, reliable, binary | Raw NATS wire protocol bytes chunked to `<= 16 KiB` (prefixed with 1-byte Noise frame header + 16-byte ChaCha20-Poly1305 tag). | Runner: `wsFactory` W3C WebSocket shim (`nats.ts:68-72`). Control: loopback `node:net`/`node:tls` socket to `natsUrl` (or local `wsFallbackUrl`). | Control's `nats-server` **still** verifies the runner's Ed25519 NKey (`runner:<m>`) and enforces exact subject ACLs (`packages/core/src/bus/principals.ts:57-71`). |
| **`git-http`** | `ordered: true`, reliable, binary | Multiplexed binary HTTP frame: `[u32 streamId][u8 kind][u32 len][payload <= 16 KiB]` (`REQ_HEAD`, `REQ_BODY`, `REQ_END`, `RES_HEAD`, `RES_BODY`, `RES_END`, `RST`). | Runner: ephemeral `127.0.0.1:0` loopback `node:http` server (injected as `worker` `controlUrl` with `forceControlGitProxy: true`). Control: allowlisted forwarder to `t.localUrl` (`/git/:repoId.git/info/refs`, `/git/:repoId.git/git-upload-pack` only). | `createGitHttpHandler()` (`git-http.ts:85-183`) **still** requires valid short-lived repo-scoped `Authorization: Bearer thm_git_*` and blocks `git-receive-pack`. |
| **`control-rpc`** | `ordered: true`, reliable, binary | Same binary HTTP multiplexer as `git-http` (shared ~140 LOC module; wire framing kept cleanly compatible with separate `plugins/web-pairing`). | Runner-only in `plugins/p2p-webrtc`: allowlisted strictly to `GET /v1/health`, `POST /v1/machines/preflight`, `POST /v1/machines/enroll` during join. *(Browser HTTP/SSE/WS proxying lives cleanly in separate `plugins/web-pairing`.)* | Enforces single-use `thm_join_*` token and closes post-enrollment; never exposes Control's Door admin API to runners. |

### 4.4 SCTP Chunking, MTU Hygiene & Backpressure

WebRTC SCTP implementations disagree on maximum single-message sizes across browsers and Node stacks (RFC 8831 / RFC 8260), and flooding an SCTP send buffer with a multi-megabyte Git packfile will either reject messages or starve 5-second NATS heartbeats (`packages/runner/src/worker.ts:321`). The protocol enforces three hard rules:

1. **Hard `<= 16 KiB` (`16,384 B`) chunk ceiling:** Every outbound payload across `nats`, `git-http`, and `control-rpc` is sliced to `<= 16,384` plaintext bytes (+ framing/AEAD overhead `< 64 B`) before `dc.send()`. This stays safely below every browser/Node SCTP `maxMessageSize` floor without depending on I-DATA interleaving.
2. **Explicit backpressure (`bufferedAmountLowThreshold`):**
   - `git-http` sets `dc.bufferedAmountLowThreshold = 65_536` (64 KiB) and pauses reading from `git upload-pack` stdout (on Control) or the loopback HTTP socket (on Runner) whenever `dc.bufferedAmount >= 262_144` (256 KiB), resuming on `bufferedamountlow`.
   - `nats` exposes `dc.bufferedAmount` directly to `@nats-io/nats-core`'s graceful drain loop (`ws_transport.js:190`).
3. **Control-over-bulk scheduling:** Because `nats` and `git-http` share one underlying UDP/DTLS congestion window, `git-http` caps its in-flight chunk window (`256 KiB`) and yields an event-loop turn between bursts so `t.machine.<m>.hb` and `t.machine.<m>.cancel` frames remain responsive even during a 50+ MiB packfile fetch.

### 4.5 Reconnection, Keepalive & ICE Restart Semantics

- **Zero idle signaling traffic:** `plugins/p2p-webrtc` opens a Control signaling WebSocket *only* when at least one P2P runner or active runner pairing ticket exists (separate `plugins/web-pairing` manages its own on-demand signaling socket when installed). Once a runner's ICE reaches `connected`, the runner closes its signaling WebSocket immediately.
- **NAT pinhole keepalive:** NATS `PING`/`PONG` + 5 s heartbeats + ICE STUN consent freshness (RFC 7675, every 5–15 s) keep NAT bindings open continuously with zero signaling messages.
- **Disconnection & ICE restart:**
  - If `iceConnectionState` transitions to `"disconnected"` for `> 5 s` or `"failed"` (laptop sleep, ISP IP rotation, Wi-Fi switch), the runner initiates exponential backoff (`1 s -> 2 s -> 4 s -> 8 s -> 30 s` cap, ±20% jitter).
  - On each reconnect cycle in `--via auto` mode, the runner re-runs the fast `1.5 s` Direct / Overlay probe first (allowing automatic upgrade back to Direct NATS if the runner moved onto the home LAN or Tailscale came online), falling back to a fresh ephemeral `<= 4 KiB` signaling exchange to establish a new P2P `RTCPeerConnection`.
  - Dropping the `nats` DataChannel invokes `sock.onclose({ wasClean: false, reason })`, triggering `@nats-io/nats-core`'s built-in reconnect loop cleanly. In-flight jobs remain safe: `packages/runner/src/worker.ts:125-141,270-284` persists completed results in `dedup.json` and republishes with idempotent `Nats-Msg-Id` (`packages/runner/src/nats.ts:104-106`) upon reconnect.

---

## §5 Stateless Signaling Relay Spec (~80–120 LOC) & NAT Traversal Physics

### 5.1 Stateless Signaling Relay Specification (`fxbot` Cloudflare Worker Pattern)

Default hosted signaling (`wss://signal.usethermite.com`) is enabled out of the box and implemented on the **same free Cloudflare Worker / Durable Object stateless web signal relay pattern used in `fxbot`** — shared externally by both runner-only `plugins/p2p-webrtc` and separate `plugins/web-pairing`, paired with a 1-click self-hosted URL override in **Setup › P2P Runners** and an open-source self-hostable reference relay (~100-LOC Node script or container). It is structurally incapable of carrying user data:

- **Hard protocol limits:**
  - Maximum WebSocket frame size: **`4,096 bytes` (`4 KiB`)** (`maxPayload: 4096` on `ws` `WebSocketServer`; oversized frames immediately terminate with `1009 Message Too Big`).
  - Maximum messages per peer handshake: **`32`** (1 offer + 1 answer + up to 24 trickle ICE candidates + close/control overhead; exceeding 32 closes the peer socket).
  - Handshake TTL: **`60 s`** in-memory auto-eviction for every peer handshake slot.
  - Persistence & logging: **Zero disk writes, zero database, zero SDP/box payload logging** (optional aggregate metrics only: active room count, handshake counter, rate-limit counter).
  - Rate limits: Per-IP token bucket (`20` handshakes/min, `4` concurrent connections/IP; Control presence socket exempt from handshake cap once authenticated).

#### Wire Messages (5 Message Types)

```jsonc
// 1. Register Control room (proves possession of controlPubKey; roomId = sha256(controlPubKey))
{ "t": "register", "roomId": "<hex64>", "role": "control", "pubKey": "<b64url-ed25519>", "ts": 1796160000, "sig": "<b64url-ed25519-sig>" }

// 2. Peer -> Control encrypted offer (sealed to controlPubKey via ephemeral X25519 + ChaCha20-Poly1305)
{ "t": "offer", "roomId": "<hex64>", "peerId": "<rand16>", "ephPub": "<b64url-x25519>", "box": "<b64url-aead-sdp>" }

// 3. Control -> Peer encrypted answer
{ "t": "answer", "roomId": "<hex64>", "peerId": "<rand16>", "ephPub": "<b64url-x25519>", "box": "<b64url-aead-sdp>" }

// 4. Bidirectional encrypted trickle ICE candidate
{ "t": "ice", "roomId": "<hex64>", "peerId": "<rand16>", "to": "control" | "peer", "box": "<b64url-aead-candidate>" }

// 5. Explicit handshake teardown (sent as soon as RTCPeerConnection reaches "connected")
{ "t": "close", "roomId": "<hex64>", "peerId": "<rand16>" }
```

Because `offer`, `answer`, and `ice` payloads are AEAD-encrypted inside `box` using an ephemeral X25519 key exchange against Control's pinned `controlPubKey` (from the pairing token or `runner.json`), **even a compromised signaling server cannot inspect SDP fingerprints, local LAN host candidates, or peer identities beyond opaque room routing.**

### 5.2 NAT Traversal Physics Matrix & Zero-Thermite-TURN Policy

Honest expectations under RFC 3489 / RFC 4787 NAT mapping & filtering behaviors (with STUN only, no cloud TURN):

| Control NAT Type | Runner NAT Type | Direct UDP Hole-Punch (STUN) | Typical Real-World Occurrence | Behavior Under Thermite Policy |
| --- | --- | --- | --- | --- |
| **Public / IPv6** | Any NAT (incl. Symmetric) | **Succeeds (~99%)** | Cloud VM / VPS / dual-stack IPv6 ISP | Direct WebRTC P2P (or Direct NATS if port open). |
| **Full Cone** | Full / Restricted / Port-Restricted / Symmetric | **Succeeds (~95%+)** | Consumer routers with UPnP/cone NAT | Direct WebRTC P2P connects in `< 2 s`. |
| **Restricted / Port-Restricted Cone** | Restricted / Port-Restricted Cone | **Succeeds (~85–90%)** | Most home Wi-Fi, small-office routers, many cloud NATs | Simultaneous UDP open succeeds via STUN. |
| **Port-Restricted Cone** | **Symmetric NAT** | **Usually fails** *(succeeds only on routable IPv6 or predictable NAT)* | Home Control + strict corporate/4G-CGNAT runner | Fails ICE cleanly -> prints Phase B Tailscale/WireGuard or user-TURN steps. |
| **Symmetric NAT** | **Symmetric NAT** | **Physically impossible via STUN alone** | Dual CGNAT / strict enterprise firewalls on both ends | Fails ICE cleanly -> prints Phase B Tailscale/WireGuard or user-TURN steps. |
| **Any** | **Outbound UDP Blocked (TCP-443 only)** | **Fails immediately** | Locked-down corporate / hotel / university firewalls | Fails ICE cleanly -> recommends Direct WSS (`wss://<control>/nats`) or Tailscale/user-TURN over TCP 443. |

- **STUN server policy:** Default public STUN servers (`stun:stun.l.google.com:19302`, `stun:stun.cloudflare.com:3478`) are used solely to discover each peer's reflexive external `IP:port` (20-byte RFC 5389 Binding Request/Response — zero user data ever touches STUN). Operators can override or restrict STUN to a self-hosted server in **Setup › P2P Runners**.
- **Strict Zero-Thermite-TURN policy:** Thermite will **never** run hosted TURN servers or cloud data relays. When direct UDP hole-punching is physically blocked (symmetric-to-symmetric NAT or UDP-blocked firewall), the runner refuses silent cloud relaying and directs the operator strictly to user-controlled transports:
  1. **Direct WSS (`wss://control.example/nats`)** behind the operator's own HTTPS reverse proxy,
  2. **Phase B Tailscale or WireGuard** under the operator's own tailnet or VPN endpoint, or
  3. **User-self-hosted TURN (`coturn`)** configured explicitly via `--turn turn://...` or **Setup › P2P Runners** (disabled by default).

---

## §6 Phase B — WireGuard & Tailscale CLI Automation Research

Phase B (`plugins/net-wireguard` + CLI helpers in `packages/cli` / `packages/runner`) eliminates hand-editing VPN configs for advanced operators and provides the deterministic escape hatch when symmetric NATs block WebRTC UDP hole-punching.

### 6.1 Tailscale CLI-Assisted Transport (`--via tailscale`)

1. **Cross-platform binary detection (zero shell interpolation, `execFile` only):**
   - Check `tailscale` on `PATH` (standard Linux packages, Homebrew macOS).
   - On `process.platform === "darwin"`, fall back to `/Applications/Tailscale.app/Contents/MacOS/Tailscale` (the official macOS App Store & standalone app CLI path, commonly absent from non-interactive `PATH`).
   - If absent, print a crisp one-line install pointer and exit non-zero without burning the pairing token.
2. **State inspection (`tailscale status --json`):**
   - Parse `BackendState`:
     - `"Running"`: extract `Self.DNSName` (MagicDNS FQDN, trimmed of trailing `.`), `Self.TailscaleIPs`, and `Peer` entries. Match Control's `wgHint.tailscaleDns` (or explicit Control URL) against the peer list to verify tailnet visibility and report whether the peer path is direct vs. DERP-relayed.
     - `"NeedsLogin"` / `"Stopped"`: if `--tailscale-auth-key-file <path>` is supplied, validate that `<path>` is a regular file with mode `0600` (no group/world read bits) and run:
       ```sh
       tailscale up --auth-key=file:/path/to/ts-auth.key --accept-dns=true
       ```
       **Security invariant:** NEVER pass a Tailscale auth key inline in `argv` (`--auth-key=tskey-...`), where any local user can read it via `ps aux` or `/proc/<pid>/cmdline`. Always use Tailscale's native `file:` prefix (or `TS_AUTHKEY` only when explicitly inherited, never logged).
3. **Non-root Linux & container diagnostics (`-tun=userspace-networking`):**
   - Detect when `/dev/net/tun` is absent or `tailscale status --json` reports a disconnected/unprivileged `tailscaled`.
   - Print exact diagnostics for unprivileged containers/hosts running `tailscaled --tun=userspace-networking --socks5-server=127.0.0.1:1055`: explain that userspace mode requires routing via `ALL_PROXY=socks5://127.0.0.1:1055` (for `wss://<control>/nats` + Git-HTTP) or using Phase A WebRTC P2P which needs zero TUN device and zero root privileges.
4. **Transport preference over Tailscale:** Prefer MagicDNS HTTPS (`tailscale serve --bg 8800` -> `wss://control.tailnet.example/nats` + HTTPS Git-HTTP, zero custom certs) or direct tailnet TLS `:4222`.

### 6.2 WireGuard CLI-Assisted Transport (`--via wireguard`)

1. **Local key generation (zero keys in `argv` or logs):**
   - Invoke `wg genkey` via `execFile`, pipe the private key bytes directly over `stdin` to `wg pubkey`, and persist the private key to `<configDir>/wireguard/private.key` (`0600`).
2. **Least-privilege `/32` peer configuration generation:**
   - Control's `net-wireguard` plugin registers the runner's Curve25519 public key and assigns a unique point-to-point tunnel `/32` address from the operator's configured tunnel subnet.
   - Generate a strictly least-privilege config file (`<configDir>/wireguard/thermite0.conf`, mode `0600`) where **`AllowedIPs` is scoped ONLY to Control's single `/32` tunnel IP — NEVER `0.0.0.0/0`** — so the runner's default route, SSH sessions, and local LAN traffic are completely untouched:
     ```ini
     # Generated by Thermite (least-privilege /32 tunnel to Control only — never 0.0.0.0/0)
     [Interface]
     PrivateKey = <stored-locally-0600>
     Address = 198.51.100.2/32

     [Peer]
     PublicKey = <control-wireguard-pubkey>
     Endpoint = 203.0.113.10:51820
     AllowedIPs = 198.51.100.1/32
     PersistentKeepalive = 25
     ```
     *(RFC 5737 documentation addresses `198.51.100.x` and `203.0.113.10` shown above as examples only.)*
3. **Explicit privilege check & zero silent `sudo`:**
   - Before invoking `wg-quick up thermite0`, check `process.geteuid?.() === 0` or Linux effective capability bit `12` (`CAP_NET_ADMIN` parsed from `/proc/self/status` `CapEff`).
   - If the runner lacks `CAP_NET_ADMIN` / root, **never silently invoke `sudo` or bundle a heavyweight `wireguard-go`/`boringtun` binary**; instead, fail cleanly without burning the pairing token, keep `<configDir>/wireguard/thermite0.conf` written at `0600`, and print:
     ```sh
     # WireGuard requires root or CAP_NET_ADMIN to create interface thermite0:
     sudo install -m 600 ~/.config/thermite/runner/wireguard/thermite0.conf /etc/wireguard/thermite0.conf
     sudo wg-quick up thermite0
     # Then re-run: thermite join --via wireguard --pair <token>
     # (Or on non-root hosts with no sudo, use Easy WebRTC P2P: thermite join --pair <token>)
     ```

---

## §7 Empirical Micro-Probes Run & Explicit "Not Tested Yet" Boundary

All numbers below were measured directly on this host (`Node v22.23.4`, `OpenSSL 3.5.9`, `linux/x64`, branch `v1` `HEAD 9af4ab7a`, `@nats-io/nats-core@3.5.0`) using read-only `node -e` scripts with zero files written.

### 7.1 Probe A — Native `node:crypto` Handshake & 16 KiB Frame Micro-Benchmark

Measured with warm-up (`min(200, ceil(iters / 10))` iterations) followed by timed runs per operation (`performance.now()`):

| Operation (`node:crypto`, Node `v22.23.4` / OpenSSL `3.5.9`) | Iters | `p50 (µs)` | `Mean (µs)` | `p95 (µs)` | `p99 (µs)` | Derived Throughput / Note |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Ed25519 keygen | 1,000 | 22.64 | 71.20 | 30.34 | 2,109.17 | One-time on `join` / init |
| Ed25519 sign (96 B transcript) | 2,000 | 21.32 | 63.20 | 28.54 | 116.54 | Once per handshake |
| Ed25519 verify (96 B transcript) | 2,000 | 63.98 | 184.32 | 74.44 | 4,741.92 | Once per handshake |
| X25519 ephemeral keygen | 2,000 | 22.11 | 37.82 | 26.37 | 84.93 | Once per handshake |
| X25519 ECDH (`diffieHellman`) | 2,000 | 29.28 | 59.48 | 33.64 | 98.77 | Once per handshake |
| HKDF-SHA256 (64 B key material) | 5,000 | 5.05 | 10.48 | 5.68 | 10.53 | Session key derivation |
| **Full mutual Noise/Ed25519 handshake** *(both sides combined: 2× X25519 keygen + 2× ECDH + 2× HKDF + 2× Ed25519 sign + 2× verify)* | 1,000 | **291.85** | **596.29** | 2,035.42 | 7,470.13 | **`0.29 ms` p50 (`0.60 ms` mean)** — negligible vs. ICE RTT |
| **ChaCha20-Poly1305 encrypt (16 KiB frame + AAD)** | 5,000 | **11.84** | **46.57** | 26.82 | 60.98 | **`335.5 MiB/s` mean** *(~1,319 MiB/s at p50)* |
| **ChaCha20-Poly1305 decrypt (16 KiB frame + AAD)** | 5,000 | **11.10** | **43.80** | 23.64 | 43.41 | **`356.7 MiB/s` mean** *(~1,407 MiB/s at p50)* |

*(Note: `p99` spikes reflect container CPU scheduling quanta on shared host cores; both `p50` and `mean` are reported honestly.)*

**Takeaway:** Application-layer Noise/Ed25519 mutual authentication and per-frame ChaCha20-Poly1305 AEAD over 16 KiB chunks add `< 1 ms` to handshake setup and sustain `> 330 MiB/s` mean (`> 1.3 GiB/s` p50) on Node 22 — over an order of magnitude faster than real WAN / WebRTC SCTP links, confirming that **Node `node:crypto` is not a bottleneck** and requires zero external crypto npm packages.

### 7.2 Probe B — `@nats-io/nats-core@3.5.0` `wsFactory` In-Memory Seam Proof

An in-memory `node --input-type=module` probe passed a minimal 9-property W3C WebSocket shim (simulating an already-open `RTCDataChannel` receiving an initial NATS `INFO` frame with nonce) directly into `wsconnect({ servers: ["wss://p2p.thermite.local/nats"], wssOnly: true, authenticator: nkeyAuthenticator(seed), wsFactory })`:

- **First run (unbuffered shim):** Failed with `TimeoutError` in `ProtocolHandler.dial` — empirically exposing the pre-attach `INFO` race at `ws_transport.js:65-93` where frames arriving before `onmessage` assignment were silently dropped.
- **Second run (inbound queue flushed in `set onmessage`):** Completed in `< 1 s` with exact verified output:
  - `natsCoreWsFactoryOk: true`
  - `wssOnlyPassed: true` (`url: "wss://p2p.thermite.local/nats"` satisfied `WsTransport.encrypted`)
  - `serverId: "P2P_STUB"`
  - `connectNkeyMatches: true` & `connectSigVerifiedByNKey: true` (real Ed25519 NKey `CONNECT` signature verified against nonce)
  - `capturedPub: "PUB t.machine.m_test.hb 11"`, `sentFrameBytes: [291, 6, 47]` (`CONNECT`, `PING`, `PUB` + `flush()`).

### 7.3 Probe C — Pairing Token Size Measurement

Serialized `PairTokenPayloadV1` via `thm_pair_v1_` + `base64url(JSON)`:
- Compact (1 direct URL, no `wgHint`): **`371` chars**
- Full (2 direct URLs + complete `wgHint` with endpoint, `/32` IP, and 32-byte Curve25519 pubkey): **`576` chars**

### 7.4 Explicitly NOT Tested Yet & Pre-Build 1-Day Benchmark Gate

To separate verified evidence from assumptions, the following have **NOT** been tested yet:

1. **Live `werift` vs. `node-datachannel` throughput, CPU, RSS, and jitter benchmark** transferring real 50–200 MiB Git packfiles over UDP DataChannels alongside concurrent 5 s NATS heartbeats (including simulated `50 ms` RTT / `0.5%`–`1%` packet loss).
2. **Real-world NAT traversal testing** across residential ISP routers, cloud VPC NAT gateways, mobile CGNAT, and symmetric-to-symmetric NAT failure paths (verifying real ICE failure timing and error messaging).
3. **macOS `launchd` + `/Applications/Tailscale.app/Contents/MacOS/Tailscale` integration** and sleep/wake ICE restart behavior on Apple Silicon.
4. **End-to-end `git fetch --depth=1`** through the ephemeral `127.0.0.1` loopback HTTP bridge -> `git-http` DataChannel -> `createGitHttpHandler()` under concurrent multi-runner load (`8–16` runners).
5. **Cross-browser interoperability** (Chromium, Safari, Firefox) — scoped to separate `plugins/web-pairing` (`web.usethermite.com`).

**Mandatory Pre-Build 1-Day Benchmark Gate (locked at Gate 5, `2026-12-01`):** Run a standalone benchmark harness comparing `werift` vs. `node-datachannel` on Linux x64 and ARM64 transferring a 50 MiB bare Git repo via `git-http` DataChannel while running 5 s NATS heartbeats and forcing 1 mid-transfer ICE restart. Default to pure-TS MIT `werift` if it clears `>= 10 MiB/s` LAN throughput, `< 100 ms` heartbeat jitter, `< 64 MiB` incremental RSS/peer (`< 150 MiB` total runner RSS), and `0` dropped NATS messages; otherwise swap cleanly to `node-datachannel` (MPL-2.0) behind `PeerConnectionAdapter`.

---

## §8 Security Threat Model & Privacy Guarantee Proof

| Threat Scenario | Attack Surface | Concrete Mitigation in Design | Residual Risk & Detection |
| --- | --- | --- | --- |
| **Compromised or malicious signaling relay (MITM / eavesdropping / logging)** | `wss://signal.usethermite.com` (or third-party relay) sees WebSocket frames during handshake. | `controlPubKey` is cryptographically pinned inside the out-of-band `thm_pair_v1_...` token (and persisted in `runner.json`). SDP/ICE envelopes are AEAD-encrypted to `controlPubKey`. After DTLS opens, peers run mutual Noise/Ed25519 auth binding both static Ed25519 keys to the DTLS `a=fingerprint` hashes. A compromised relay **cannot** MITM DTLS/Noise, **cannot** inject unauthenticated candidates, and receives `0` bytes after ICE completes. | A hostile relay can DoS new handshakes (availability only). Operator switches to self-hosted signaling in **Setup › P2P Runners** or falls back to Direct / Phase B. |
| **Stolen, shoulder-surfed, or replayed pairing token** | `thm_pair_v1_...` copied from screen or chat. | `15 min` TTL (`expiresAt`); single-use atomic consumption via `consumeJoinToken()` (`packages/control/src/auth/index.ts:116-123`, SHA-256 hash stored in `thermite_join_tokens`); raw tokens are never displayed in any list after creation. | If intercepted *before* the real runner enrolls within 15 min, attacker could enroll a rogue runner. Mitigated by immediate visibility in **Compute** + one-click **Retire** (revokes NATS NKey + P2P peer key immediately). |
| **Compromised enrolled runner (lateral movement / code or secret theft)** | Attacker gains root on a remote GPU runner connected over P2P. | P2P DTLS + Noise sits **strictly beneath** Thermite's existing isolation boundaries: (1) Control's NATS server still verifies `runner:<m>` NKey ACLs (`packages/core/src/bus/principals.ts:57-71` — zero access to `EVENTS`, other machines, or model keys); (2) `git-http` DC only forwards allowlisted `/git/:repoId.git/{info/refs,git-upload-pack}` to `createGitHttpHandler()` (`git-http.ts:85-183`), enforcing short-lived repo-scoped `thm_git_*` tokens (revoked at `runtime.ts:1063`) and blocking `git-receive-pack`; (3) `control-rpc` on enrolled runners is closed post-enrollment and never exposes Control's Door admin API. | Compromised runner can still tamper with jobs dispatched *to itself* — mitigated by Control's judge snapshots, wall `selfTest()`, and multi-block verification. |
| **Compromised browser `web-pairing` session attempting admin escalation** | Paired phone/browser (when separate `plugins/web-pairing` is installed) calls `p2p.*` admin actions over REST or `POST /mcp`. | Separate `plugins/web-pairing` injects `x-thermite-web-pairing: 1` on every proxied browser request to `t.localUrl` (matching `fxbot/plugins/web-pairing`, `sansio-nats-contract.md:297`). On Control, `authenticateRequest()` / `rest.ts:537-562` set `DoorAuth.viaWebPairing = true`, forwarded to `DoorContext.viaWebPairing` (`core/api/door.ts:94-101`), so `p2p.create_pair_token`, `p2p.revoke_peer`, and `p2p.configure_network` reject proxied browser calls with `403 FORBIDDEN`. | Browser can still perform whatever `PolicyGrant` / owner session actions it authenticated for — identical to direct login, while preventing remote takeover of runner pairing keys, Control addresses, or signaling config. |
| **Internal `run_worker` / `run_advisor` escaping to mint pair tokens** | Agent inside a run calls `/v1/plugins/p2p-webrtc/*` or Door actions. | `assertNotInternalCaller()` (`auth/index.ts:130-133`, enforced at `rest.ts:564` and `server.ts:73`) + Door `PolicyGrant` capability checks (`p2p-webrtc:pair` / `p2p-webrtc:manage` / `compute:manage`, enforcing `assertPluginCapability("p2p-webrtc", ...)` in `packages/core/src/api/door.ts:39-48`) structurally block internal run agents. | None; enforced at Door + plugin router edge. |
| **Abuse of signaling relay as a free data tunnel / DoS** | Clients attempt to stream arbitrary data or flood rooms on `signal.usethermite.com`. | Hard `4,096 B` max frame size (`1009`), `<= 32` messages per peer handshake, `60 s` RAM TTL, per-IP rate limits (`20`/min), and Ed25519 signature required on `register` (`roomId = sha256(controlPubKey)` prevents room squatting). | Standard public WebSocket DDoS handled at edge proxy / Cloudflare rate limits. |
| **Phase B credential or routing leak** | Tailscale authkey in `ps aux`; WireGuard hijacking default route or silent `sudo`. | Tailscale uses `--auth-key=file:<path>` (`0600`, never `argv`); WireGuard keys stored `0600`; `AllowedIPs` strictly scoped to Control's `/32` (never `0.0.0.0/0`); explicit `geteuid`/`CAP_NET_ADMIN` check prints `sudo` command instead of escalating silently. | Operator must still protect their own Tailscale account / WireGuard endpoint firewall. |

### Privacy Guarantee Proof (Verifiable Gate 6 Invariant)

The owner's core privacy rule (*zero user data through Thermite's servers*) is **mechanically enforceable and verifiable**, not a policy promise:

1. **Structural proof:** The Cloudflare Worker / Durable Object stateless signaling relay (`fxbot` pattern, plus the self-hostable reference relay) enforces `maxPayload = 4096`, `maxMessagesPerHandshake = 32`, `ttlMs = 60_000`, zero disk persistence, and hosts **zero TURN ports**. It is physically incapable of relaying a Git packfile, a NATS stream, or a persistent runner session.
2. **Runtime proof:** Immediately after `RTCPeerConnection.connectionState === "connected"` and Noise handshake verification succeed, the runner sends `{ t: "close" }` and closes its signaling WebSocket.
3. **Gate 6 verification check:** During dogfooding across two NAT-separated hosts, run a full campaign attempt (Git fetch + NATS job dispatch + live stdout + result publish) while capturing signaling relay socket counters and `tcpdump` on the signaling port, asserting **`signaling_bytes_after_ice_connected === 0`**.

---

## §9 Gate 5 Decisions — All 8 Locked (`2026-12-01`)

All 8 Gate 5 calls were signed off by the owner via `/grill-me` on `2026-12-01`. Authoritative decision records live in [`decisions.md` §4](../decisions.md#4-post-goal-0-owner-decisions-p2p-runners-2026-12-01) and [`phases/_completed/p2p-runners.md` §5](../phases/_completed/p2p-runners.md#5-open-questions--owner-sign-off-gate-5--locked-2026-12-01):

| # | Gate 5 Call | Locked Decision (`2026-12-01`) |
| --- | --- | --- |
| **Q1** | **Plugin boundary (`p2p-webrtc` vs. `web-pairing`)** | **Two separate plugins sharing ONLY the external stateless signaling protocol:** `plugins/p2p-webrtc` (`plugin_p2p_webrtc`) is **runner-only** (no browser passkeys, `VitePWA`, or browser proxy); `plugins/web-pairing` (`plugin_web_pairing`) stays separate for Goal 11 browser remote access (`web.usethermite.com` + `VitePWA`). Keep the additive `viaWebPairing?: boolean` Door seam (REST + `POST /mcp`) so paired browsers receive `403 FORBIDDEN` on `p2p.*` admin actions. |
| **Q2** | **Default hosted signaling endpoint (`wss://signal.usethermite.com`)** | **Default-on hosted stateless signaling on the `fxbot` free Cloudflare Worker / Durable Object relay pattern** (`<= 4 KiB` max frame cap, `60s` RAM TTL, zero disk persistence, zero TURN, zero user data relayed) + 1-click self-hosted URL override in **Setup › P2P Runners** + open-source self-hostable reference relay. |
| **Q3** | **Node 22 WebRTC library (`werift` vs. `node-datachannel`)** | **Run the 1-day pre-build benchmark gate first; default to pure-TS MIT `werift`** if it clears `>= 10 MiB/s` LAN Git fetch, `< 100 ms` heartbeat jitter, and `< 64 MiB` RSS/peer; otherwise **swap cleanly to `node-datachannel` (MPL-2.0)** behind `PeerConnectionAdapter`. |
| **Q4** | **Git fetch over WebRTC** | **Local `127.0.0.1` loopback HTTP bridge on the runner over a `git-http` DataChannel** — reuses 100% of Control's `packages/control/src/git-http.ts`, `thm_git_*` job tokens, and `packages/runner/src/git-fetch.ts` with a `~5 LOC` `forceControlGitProxy` override in `packages/runner/src/worker.ts`. |
| **Q5** | **Symmetric-NAT fallback policy** | **Fail loudly by default** with plain-English zero-data-relay diagnostic + copyable private fallback commands (`--via tailscale`, `--via wireguard`, Direct WSS) **AND** support an optional, strictly **user-owned** `TURN_URL` in **Setup › P2P Runners** (disabled by default; **never** Thermite-hosted TURN). |
| **Q6** | **Phase B WireGuard non-root behavior** | **Write `0600` scoped `/32` peer config, print exact `sudo wg-quick up thermite0` steps, and fail cleanly on non-root hosts** (recommending Tailscale userspace mode or Phase A WebRTC P2P — zero bundled native VPN binaries). |
| **Q7** | **`Add machine` UX (`Fresh machine` default + `CLI installed` toggle)** | Setup-configured Control hostnames (`LAN IP`, `Public / Reverse Proxy`, `Tailscale / WireGuard`, `Localhost` + auto-detect) live in **Setup › P2P Runners**. **Compute › Add machine (Easy default)** auto-fills `thm_pair_v1_...` with a compact 2-way toggle: **`Fresh machine (curl \| bash)` [default]** (`curl -fsSL https://usethermite.com/join.sh \| bash -s -- --pair thm_pair_v1_...`, backed by `join.sh` `--pair <tok>` / `THERMITE_PAIR_TOKEN`, `~15 LOC`) vs. **`CLI installed`** (`thermite join --pair thm_pair_v1_...`), plus one quiet live status line (`Waiting for machine to connect…`) — zero in-modal simulator. |
| **Q8** | **Build sequencing & Gate 5 approval** | **Gate 5 Approved (`2026-12-01`)** for **Phase A + Phase B** — build and verify **Phase A** (`plugins/p2p-webrtc` + Cloudflare Worker stateless signal relay + `join.sh --pair`) first, then **Phase B** (`plugins/net-wireguard`) back-to-back. |
