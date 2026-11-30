# P2P Runners & Transport Modes (Phase A: WebRTC DataChannel · Phase B: WireGuard / Tailscale)

**Track:** `Phase / Architecture` · `Feature / Plugin`  
**Status:** `In Review (Gate 5)`  
**Intake (Gate 1):** Owner directive (`2026-11-30`) & `#48` · Requirements `REQ-047`–`REQ-050` + `REQ-041` ([`requirements.md`](../requirements.md)) · Wave / Goal `v1.2 / Goal 11 (Phase A + Phase B)`  
**UX Mockup (Gate 4):** [`mockups/p2p-runners.html`](../mockups/p2p-runners.html) · **LOC bound:** Phase A `<= 1,100` (`plugins/p2p-webrtc` + stateless signaling relay `<= 120` + runner transport adapter); Phase B `<= 550` (`plugins/net-wireguard` + CLI helpers); runner/CLI seam `<= 80`; generic Control/Door/UI host seams `<= 80`

- **Easy P2P runner onboarding (Phase A, default):** Configure Control's reachable addresses once in **Setup › P2P & Pairing** (LAN IP, public/reverse-proxy hostname, Tailscale/WireGuard address, localhost, with local interface auto-detect); clicking **Compute › Add machine** auto-fills those saved addresses + signaling + `controlPubKey` + `enrollToken` into one copy-and-paste `thermite join --pair thm_pair_v1_...` command that connects NATS JetStream and authenticated Git-HTTP over direct LAN/overlay when reachable or an encrypted direct WebRTC DataChannel with zero open inbound ports or VPN setup.
- **Zero user data through Thermite's servers:** Thermite's stateless signaling relay (`<= 120 LOC`) exchanges only ephemeral `<= 4 KiB` ICE/SDP handshake offers (`60s` in-memory TTL) and drops out of the path as soon as P2P ICE connects; zero TURN or data relay is ever hosted on Thermite infrastructure, and symmetric-NAT failures surface actionable user-controlled fallbacks (Direct/WSS, Tailscale, WireGuard, or an optional user-owned TURN/signaling URL).
- **Advanced overlays & zero idle cost (Phase B + plugin isolation):** Optional `plugins/net-wireguard` adds CLI-assisted Tailscale (`tailscale status --json`, `tailscale up --auth-key=file:...`) and least-privilege `/32` WireGuard peer generation; both plugins cost `0` processes, `0` timers, `0` tables, and `0` UI bytes when disabled, and Phase A unifies its Noise/Ed25519 + WebRTC stack with Goal 11's browser `web-pairing` (`web.usethermite.com`).

**What prompted this:**
> *"we don't want peoples data going through our servers."*
>
> *"I want two phases (easy = webrtc datachannel, advanced = wireguard/tailscale)... Both should be supported, with easy as default. use our planning decision setup system for v1 to plan out this... our research directive, and then plan a phase for it and get ready. This is more than just web pairing in order to view control from anywhere, this is p2p runners. So when adding a runner its: direct NATS over network > NATS over wireguard or tailscale > NATS over webRTC datachannels pairing. Depending on your setup and easy button with NATS over webRTC > NATS over network > NATS over wireguard as your order of easiness. Likely also our pair/connect/join whatever command can use relay endpoint, and then if it can see control over network it auto picks that, if it can't then it auto picks webRTC, otherwise it uses cli commands to do wireguard/tailscale."*
>
> *"hostname shoud be setup in thermite control settings (local network ip, tailscale, localhost, etc...) then when you click 'add machine' it's command auto fills in pairing token and other details needed for it to auto negotiate the link on the easy link. just copy and paste on machine and go."*

### Two Distinct Transport Orderings (Locked — Never Conflated)

1. **Runtime / Auto-Selected Transport Preference (when connecting):**  
   `Direct NATS over network (TLS :4222 / WSS :8800/nats)` **>** `NATS over WireGuard / Tailscale` **>** `NATS over WebRTC DataChannel (P2P)`  
   *When `thermite join --pair ...` runs, a machine that can already reach Control directly on the LAN/network or over an existing WireGuard/Tailscale overlay picks that lower-overhead path automatically instead of tunneling through WebRTC.*
2. **Onboarding "Easiness" Default (UI "Add machine" Easy Button):**  
   `NATS over WebRTC DataChannel (Auto / P2P, default)` **>** `Direct NATS over network` **>** `NATS over WireGuard / Tailscale (Advanced)`  
   *The **Compute › Add machine** dialog leads with the one-command Easy pairing flow (which auto-negotiates using ordering #1), while Direct, Tailscale, and WireGuard remain one click away under **Advanced**.*

---

## 0. Core or plugin (Gate 3)

**Placement:** `Plugin (p2p-webrtc)` *(Phase A — Easy default)* + `Plugin (net-wireguard)` *(Phase B — Advanced)* — **not Core**. Per [`README.md`](../README.md) §1 and [`decisions.md`](../decisions.md) §1, a single-host or LAN lab running `Direct NATS` / `WSS` never needs a WebRTC stack, a signaling client, or WireGuard/Tailscale CLI helpers; core holds only what every run needs and what plugins plug into.

- **Smallest `PluginApi`, runner & host seams needed (`<= 80 LOC` runner/CLI + `<= 80 LOC` generic Control/Door/UI host seams; zero `packages/core/src/machine/` domain reducer changes; zero `PluginApi` breaking changes — `minThermite: "1.0.0"`, `plugin-breaks.json` unchanged):**
  - **Control (`PluginApi` + Door/Heartbeat host seams, `~35 LOC`):** `PluginApi` (`packages/core/src/plugin/types.ts:61-72`) already provides `registerActions`, `route`, `socket`, `sql`, `secrets`, `settings`, `localUrl`, `signal`, `onEvent`, `provide`, and `need` with zero breaking changes. Two tiny additive host seams are required:
    1. *Ephemeral opaque `transport?: string` (`~20 LOC`):* `MachineHeartbeatMessage` (`packages/control/src/bus/control-bus.ts:42-47`), `onHb` (`packages/control/src/server.ts:141-145`), `mapM` (`packages/control/src/door/handlers.ts:76-86`), and `Mach` (`packages/core/src/api/actions.ts:37`) carry an optional opaque string `transport?: string` (never enumerating optional plugin names in core); `server.ts:141-143` caches `transport` in memory and **strips `transport` before `record.dispatch(...)`** so `reduce.ts`, `EVENTS`, and core SQL migrations stay 100% untouched.
    2. *Proxied-header flag for `registerActions` (`~15 LOC`):* `packages/control/src/door/rest.ts` (for both REST actions and `POST /mcp`), `packages/control/src/auth/index.ts`, and `packages/core/src/api/door.ts` propagate an additive `viaWebPairing?: boolean` flag (derived from `x-thermite-web-pairing`) onto `DoorAuth` / `DoorContext`, paired with a defense-in-depth block in `plugins/p2p-webrtc/src/control-bridge.ts`, so pairing admin actions registered via `PluginApi.registerActions` reject proxied browser calls with `403 FORBIDDEN`.
  - **Runner (`packages/runner`, `~50 LOC`) & CLI (`packages/cli`, `~25 LOC`):** Add an optional `transportFactory?: RunnerTransportFactory` returning `ActiveRunnerTransport` (`{ wsFactory, loopbackControlUrl?, forceControlGitProxy?, transportLabel, close() }`) to `NatsRunnerBusOptions` (`packages/runner/src/nats.ts:39-44`), add opaque `transport?: string` to `RunnerHeartbeat` (`packages/runner/src/nats.ts:27`), permit an optional `transport` stanza in `RunnerConfigFile` (`packages/runner/src/join.ts:14-15`), add a ~5-LOC `forceControlGitProxy?: boolean` override to `resolveJobRepoUrl` / `RunnerWorkerOptions` (`packages/runner/src/worker.ts:57-80`) so mixed-fleet Control servers with a dotted `THERMITE_PUBLIC_URL` still route `/git/` fetches through the runner's `127.0.0.1` loopback bridge, load the configured transport dynamically in `bootRunnerDaemon` (`packages/runner/src/runtime.ts:112-168`), and add `--pair <thm_pair_v1_...>`, `--via <auto|direct|tailscale|wireguard|webrtc>`, `--signal-url`, `--turn`, and `--tailscale-auth-key-file` flags (plus `thermite pair` alias) to `packages/cli/src/ergonomic.ts:259-290`.
  - **UI host plugin slots (`packages/ui`, `~45 LOC`, zero plugin names):** `packages/ui/src/app/plugin-bridge.ts:9-30` currently exposes only top-level `registerTab` (`#/plugins/<id>`), `SetupView.tsx:19-25` passes a static `TABS` array to `M.SettingsShell`, and `ComputeView.tsx:159-201` has no extension point on `Add compute machine`. Add a generic, plugin-agnostic `registerSlot("setup.section" | "compute.add_machine", ...)` hook in `plugin-bridge.ts`, merge registered `setup.section` tabs dynamically in `SetupView.tsx`, and render an optional `compute.add_machine` slot inside `ComputeView.tsx`'s `ResponsiveDialog` (falling back to baseline token minting when no plugin is installed).
- **Idle cost when disabled/uninstalled:** `0` processes, `0` timers, `0` database tables (`plugin_p2p_webrtc` and `plugin_net_wireguard` schemas exist only when enabled), `0` outbound signaling sockets, and `0` UI bundle bytes (plugin UI mounts exclusively through `window.__THERMITE_PLUGIN_RUNTIME__`).

---

## 1. Research & prior art (Gate 2)

Companion deep-dive research directive: [`goal-0/p2p-runners-research.md`](../goal-0/p2p-runners-research.md).

- **Thermite today (verified `v1` code seams):**
  - **NATS-over-WebSocket factory seam (`packages/runner/src/nats.ts:12,39-44,66-73`):** `createNatsRunnerBus` already authenticates via Ed25519 NKeys (`nkeyAuthenticator(seedBytes)`, lines 54–57) and connects through `@nats-io/nats-core` `wsconnect({ ...base, servers: [url], wsFactory })` using `NC.WsSocketFactory` (`async (u) => ({ socket })`). Verified against `node_modules/@nats-io/nats-core/lib/ws_transport.js` (`@nats-io/nats-core@3.5.0`), `WsTransport` touches only 9 members on `socket` (`url`, `bufferedAmount`, `binaryType`, `send`, `close`, `onopen`, `onmessage`, `onerror`, `onclose`), so wrapping a WebRTC DataChannel as a `WsSocketFactory` runs full JetStream `JOBS`/`LIVE`/heartbeat/cancel framing with zero `@nats-io/nats-core` forks.
  - **Non-destructive enrollment & injectable `fetch` (`packages/runner/src/join.ts:14-33,60-93,95-169`):** `joinMachine` accepts `fetchImpl` (line 21), checks `GET /v1/health` and `POST /v1/machines/preflight` before burning any token (lines 112–118), probes devices and runs `runActiveWallSelfTest` (lines 119–123), mints the runner's Ed25519 NKey locally (`createUser()`, line 126; seed written `0600`, never sent over the network), enrolls via `POST /v1/machines/enroll` (line 136), and resolves fallback URLs via `resolveRunnerWsFallbackUrl` (lines 60–93). Running enrollment over the runner's `127.0.0.1` loopback HTTP bridge onto the `control-rpc` DataChannel preserves 100% of existing enrollment guarantees with zero open inbound Control ports.
  - **Git-HTTP shallow commit fetch (`packages/runner/src/git-fetch.ts:38-53`, `packages/runner/src/worker.ts:57-80,212-222`, `packages/control/src/git-http.ts:26,38-65,85-150`, `packages/control/src/runtime.ts:633,1020`):** `fetchCommitFromControl` runs `git fetch --depth=1 --no-tags` with `Authorization: Bearer <jobToken>`, and Control's `createGitHttpHandler` enforces `JobTokenStore` (`thm_git_*`), blocks `git-receive-pack` (lines 108–110), and streams `git upload-pack --stateless-rpc`. Because `runtime.ts:633,1020` emits `${publicControlUrl}/git/${repoId}.git` whenever `THERMITE_PUBLIC_URL` is configured — and `resolveJobRepoUrl` (`worker.ts:73-75`) currently rewrites only wildcard/loopback/single-label hosts — adding a ~5-LOC `forceControlGitProxy?: boolean` override to `resolveJobRepoUrl` / `RunnerWorkerOptions` ensures mixed-fleet P2P runners always redirect `/git/` fetches through their `127.0.0.1` loopback `git-http` DataChannel bridge with zero changes to `git-fetch.ts` or `git-http.ts`.
  - **Control loopback & plugin runtime (`packages/control/src/ws-proxy.ts:23-92`, `packages/control/src/runtime.ts:1267-1304`, `packages/control/src/door/rest.ts:527-579`, `packages/core/src/api/door.ts:39-48,94-101`):** Control boots `createControlServer` first and passes its bound loopback `localUrl` into `createPluginHost` (`runtime.ts:1302-1304`), giving `plugins/p2p-webrtc` direct local access to `ws://127.0.0.1:<port>/nats` (`ws-proxy.ts`) and `${t.localUrl}/git/*` + `/v1/machines/{preflight,enroll}`. `DoorExecutor` enforces `<pluginName>:<verb>` capability prefixes (`door.ts:39-48`), and both `authenticateRequest` (`packages/control/src/auth/index.ts:130-133`) and plugin route/socket dispatch (`rest.ts:564`, `server.ts:73`) block internal `run_worker`/`run_advisor` callers; today `rest.ts:537-562` does not pass `req.headers` into `DoorAuth`/`DoorContext` (`packages/core/src/api/types.ts:24-36`), which the ~15-LOC `viaWebPairing?: boolean` seam closes cleanly for both REST and `POST /mcp`.
  - **Current UI surfaces (`packages/ui/src/app/ComputeView.tsx:159-201`, `packages/ui/src/app/SetupView.tsx:19-25,454-497`, `packages/ui/src/app/plugin-bridge.ts:9-30`):** Compute renders the `Add compute machine` `ResponsiveDialog` (currently single-mode token minting with no plugin slot), Setup renders `M.SettingsShell` with a static 5-tab `TABS` list (listing plugin tabs only as links inside `PluginsTab` at `:367-389`), and `plugin-bridge.ts` currently exposes only `registerTab`. The ~45-LOC generic `registerSlot` seam enables both `setup.section` and `compute.add_machine` cleanly without naming any plugin in `packages/ui`.
- **Prior art:**
  - **`fxbot/plugins/web-pairing`:** Proven Noise + Ed25519 mutual authentication, short-lived signaling WebSocket, encrypted WebRTC DataChannel bridge to `t.localUrl`, plugin-owned `devices`/`passkeys` tables, and `x-thermite-web-pairing` header defense blocking remote browsers from invoking pairing admin routes. Phase A unifies runner P2P and browser `web-pairing` on this single crypto + signaling core, differing only by peer role (`runner` vs. `browser`).
  - **Node 22 WebRTC library comparison:**
    - `werift` (`github.com/shinyoshiaki/werift-webrtc`, MIT): pure TypeScript ICE/STUN/DTLS/SCTP over Node built-ins (`node:dgram`, `node:crypto`). Zero `node-gyp` / C++ prebuild / glibc-vs-musl breakage across Linux x64/ARM64 and macOS Apple Silicon; Apache-2.0 compatible; lower raw SCTP ceiling than native C++ `usrsctp`.
    - `node-datachannel` (`github.com/murat-dogan/node-datachannel`, MPL-2.0 wrapping `libdatachannel` C++ / `libjuice` / `usrsctp`): high native SCTP throughput, file-level MPL-2.0 compatible with an Apache-2.0 optional plugin (not AGPLv3), but introduces native N-API prebuild & cross-platform packaging surface.
    - `wrtc` / `@roamhq/wrtc`: heavy full-media Chromium libwebrtc binaries (`~100+ MB`), unmaintained — rejected.
  - **Overlay CLIs (Phase B):** Tailscale exposes machine-readable `tailscale status --json`, file-backed non-argv auth (`tailscale up --auth-key=file:<0600-path>`), and non-root userspace networking (`tailscaled --tun=userspace-networking`). WireGuard (`wg` / `wg-quick`) generates Curve25519 keys locally (`wg genkey | wg pubkey`) and scopes peer routing to least-privilege `/32` `AllowedIPs` (never `0.0.0.0/0`), requiring `CAP_NET_ADMIN` / root on Linux (`sudo wg-quick up thermite0`).
  - **Attribution:** `CREDITS.md` must record whichever WebRTC library passes the benchmark gate, `fxbot/plugins/web-pairing`, Noise Protocol Framework, RFC 8445 (ICE), RFC 8831 (WebRTC DataChannels), Tailscale, and WireGuard in the build commit.
- **Spikes / measurements (verified micro-probes vs. honest "Not tested yet" boundary):**
  - **Verified (`goal-0/p2p-runners-research.md` §7, Node `v22.23.4`, `@nats-io/nats-core@3.5.0`):**
    - Native `node:crypto` mutual Noise/Ed25519 handshake: `0.29 ms` p50 (`0.60 ms` mean); ChaCha20-Poly1305 16 KiB frame encrypt/decrypt: `335.5 MiB/s` / `356.7 MiB/s` mean (`> 1.3 GiB/s` p50) — zero external crypto packages needed.
    - `@nats-io/nats-core@3.5.0` `wsFactory` seam proven in memory with a 9-property W3C WebSocket shim (`wssOnly: true`, verified Ed25519 NKey `CONNECT` signature, `PUB` + `flush()`), catching the pre-attach `INFO` frame race (`ws_transport.js:65-93`) that requires buffering inbound DataChannel frames until `onmessage` attaches.
    - `thm_pair_v1_*` base64url token size: `371` chars compact / `576` chars full (with WireGuard hint).
  - **Not tested yet (mandatory 1-day pre-build benchmark gate before Phase A code):**
    1. Live `werift` vs. `node-datachannel` UDP DataChannel throughput, peak RSS, and NATS heartbeat jitter transferring a `50 MiB`–`200 MiB` shallow Git packfile over the `127.0.0.1` loopback `git-http` bridge with a forced mid-transfer ICE restart;
    2. Real-world NAT traversal timing across residential routers, cloud VPC NATs, mobile CGNAT, and symmetric-to-symmetric NAT failures (confirming clean diagnostic within the `10s` ICE timeout);
    3. macOS `launchd` + Tailscale app integration and sleep/wake ICE restart on Apple Silicon;
    4. Cross-browser interop (Chromium, Safari, Firefox) between `web.usethermite.com` and the chosen Node 22 WebRTC library.
  - **Benchmark gate:** Default to `werift` if it clears `>= 10 MiB/s` LAN Git fetch throughput, `< 100 ms` heartbeat jitter, `< 64 MiB` RSS per active peer, and `0` dropped NATS messages across an ICE restart; otherwise lock `node-datachannel` behind `PeerConnectionAdapter` before implementing `plugins/p2p-webrtc`.

---

## 2. Key takeaways

1. **Preserve both transport orderings explicitly:** UI **Compute › Add machine** defaults to Easy (`WebRTC P2P (Auto) > Direct > WireGuard/Tailscale`), while runtime auto-negotiation connects in strict priority order (`Direct NATS > WireGuard/Tailscale > WebRTC P2P`) so LAN and overlay hosts never pay WebRTC overhead.
2. **Enforce zero user data on Thermite servers by construction:** The signaling relay (`<= 120 LOC`) holds only in-memory ephemeral rooms (`<= 4 KiB` max frame, `60s` TTL), closes immediately upon ICE open, and hosts zero TURN or data relays. Symmetric NAT / UDP-blocked environments fail cleanly with actionable user-controlled fallbacks (`Direct/WSS`, `Tailscale`, `WireGuard`, or an optional user-owned `TURN_URL`).
3. **Reuse existing `wsFactory` and `git-http` seams rather than duplicating protocols:** Multiplexing `nats` (`WsSocketFactory`) and `git-http` (`127.0.0.1` loopback proxy + ~5-LOC `forceControlGitProxy` override in `worker.ts` → `t.localUrl`) over WebRTC DataChannels keeps the runner/CLI seam `<= 80 LOC` and leaves `@nats-io/nats-core`, `packages/core/src/machine/reduce.ts`, `JobTokenStore`, `git-http.ts`, and `fetchCommitFromControl` untouched.
4. **Never trust the signaling server — and auto-fill from Control Setup:** `thm_pair_v1_*` carries `{ controlId, controlPubKey, directUrls[], wgHint?, signalUrl, enrollToken, expiresAt }` (with `roomId = sha256(controlPubKey)`), where `directUrls[]` (LAN IP, public URL, localhost) and `wgHint` (Tailscale/WireGuard) are auto-populated from Control's saved **Setup › P2P & Pairing** Control Addresses configuration (seeded via local interface auto-detect) so clicking **Add machine** requires zero manual host typing. Noise/Ed25519 mutual authentication pins `controlPubKey` inside DTLS, while NATS Ed25519 NKeys (`runner:<m>`) and short-lived `thm_git_*` bearer tokens remain enforced inside the tunnel.
5. **Unify Phase A runner P2P and browser `web-pairing` on one stack:** One stateless signaling protocol, one `plugin_p2p_webrtc` peer table (recommended default pending Gate 5 Q3), and one **Setup › P2P & Pairing** pane serve both `runner` and `browser` roles, separated by strict channel allowlists and the `x-thermite-web-pairing` (`viaWebPairing`) admin block.
6. **Keep Phase B (`plugins/net-wireguard`) CLI-assisted and zero-binary-bloat:** Invoke `tailscale` (`status --json`, `up --auth-key=file:...`) and `wg`/`wg-quick` (`execFile`, `shell: false`) with least-privilege `/32` `AllowedIPs` and explicit non-root diagnostics instead of bundling userspace VPN binaries.

---

## 3. Contract, UX & implementation

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

Per `packages/core/src/api/door.ts:39-48` (`assertPluginCapability`), every plugin-registered action uses the `<pluginName>:<verb>` capability prefix (`p2p-webrtc:*` for Phase A, `net-wireguard:*` for Phase B). All actions compile through `DoorExecutor` into identical REST, policy-filtered MCP, typed client, CLI, and OpenAPI/catalog surfaces.

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `p2p.create_pair_token` | `POST /v1/p2p/pair-tokens` · `p2p_create_pair_token` · `thermite p2p pair-token` | `p2p-webrtc:pair` *(blocks `x-thermite-web-pairing`)* | No *(supports `idempotencyKey`; auto-bakes saved Control addresses/hostnames + signaling + `controlPubKey` + `enrollToken` into one-time `thm_pair_v1_*`)* |
| `p2p.status` | `GET /v1/p2p/status` · `p2p_status` · `thermite p2p status` | `p2p-webrtc:read` | Yes *(read-only; returns saved Control addresses/hostnames, signaling/TURN config, signaling status, and live-probed `detectedEndpoints` from local interfaces / Tailscale / WireGuard)* |
| `p2p.list_peers` | `GET /v1/p2p/peers` · `p2p_list_peers` · `thermite p2p peers` | `p2p-webrtc:read` | Yes *(read-only; returns fingerprint prefix & last transport, never raw tokens)* |
| `p2p.revoke_peer` | `DELETE /v1/p2p/peers/:peerId` · `p2p_revoke_peer` · `thermite p2p revoke <peerId>` | `p2p-webrtc:manage` *(blocks `x-thermite-web-pairing`)* | Yes |
| `p2p.configure_network` | `PATCH /v1/p2p/network` · `p2p_configure_network` · `thermite p2p network` | `p2p-webrtc:manage` *(blocks `x-thermite-web-pairing`)* | Yes *(stores Control addresses/hostnames `{ lanUrl?, publicUrl?, tailscaleUrl?, wireguardUrl?, includeLocalhost? }`, `signalingUrl`, and optional user-owned `turnUrl`)* |
| `net.tailscale_probe` | `GET /v1/net/tailscale/probe` · `net_tailscale_probe` · `thermite net tailscale-probe` | `net-wireguard:read` | Yes *(read-only; runs `tailscale status --json`, `shell: false`)* |
| `net.wireguard_peer_config` | `POST /v1/net/wireguard/peer-config` · `net_wireguard_peer_config` · `thermite net wireguard-peer` | `net-wireguard:manage` | Yes *(for same `peerPublicKey`; enforces `/32` `AllowedIPs`)* |
| *(Core — additive field)* `machines.list` / `machines.get` | `GET /v1/machines` / `GET /v1/machines/:machineId` · `machines_list` / `machines_get` · `thermite status` / `thermite machines list` | `compute:read` | Yes *(surfaces opaque optional `transport?: string` cached in memory from runner heartbeat and stripped before `record.dispatch` — core never enumerates optional plugin transport strings; zero reducer/SQL changes)* |

- **Auto-negotiation CLI (`thermite join --pair <thm_pair_v1_...>` / `thermite pair`):** Defaults to `--via auto`, probing in strict **Runtime Preference** order: (1) Direct NATS (`TLS :4222` / `WSS :8800/nats`, `1.5s` timeout) → (2) existing WireGuard/Tailscale overlay (`tailscale status --json` or `thermite0`, `1.5s` timeout) → (3) WebRTC DataChannel P2P via stateless signaling (`10s` ICE timeout, closing signaling immediately on open) → (4) loud, actionable symmetric-NAT diagnostic listing `--via tailscale`, `--via wireguard`, Direct/WSS, or user-owned `TURN_URL`. Explicit overrides `--via direct | tailscale | wireguard | webrtc` skip probing.
- **Agent wall check:** Internal `run_worker` and `run_advisor` principals hold zero Door tokens and are unconditionally denied `403 FORBIDDEN` by `evaluatePolicy` (`packages/core/src/policy/evaluate.ts:48-49`) and `assertNotInternalCaller` (`packages/control/src/auth/index.ts:130-133`, enforced on all REST actions, plugin HTTP routes at `rest.ts:564`, and plugin sockets at `server.ts:73`). Internal agents cannot mint pair tokens, revoke peers, alter Control addresses or signaling/TURN URLs, probe overlays, or reach Judge code. Furthermore, remote browsers proxied over `web-pairing` receive `x-thermite-web-pairing: 1` from `control-bridge.ts`, propagated into `DoorAuth` / `DoorContext` as `viaWebPairing?: boolean` across both REST and `POST /mcp` (`rest.ts` + `auth/index.ts` + `door.ts`, with a defense-in-depth route/action block in `control-bridge.ts`), so `p2p.create_pair_token`, `p2p.revoke_peer`, and `p2p.configure_network` reject proxied calls with `403 FORBIDDEN`.

### UX & IA check (Gate 4)

1. **Nav / plugin slot:**
   - **Compute › Add machine** dialog (`packages/ui/src/app/ComputeView.tsx:159-201`) via the generic `compute.add_machine` slot + inline active transport readout on each machine row in **Compute** (existing core nav slot).
   - **Setup › P2P & Pairing** via the generic **`setup.section`** plugin slot (`packages/ui/src/app/SetupView.tsx` + `plugin-bridge.ts`).
   - **Zero 6th core nav item** and zero rogue chrome. When `p2p-webrtc` and `net-wireguard` are uninstalled, **Compute › Add machine** falls back cleanly to the baseline `thermite join <url> --token` dialog and **Setup › P2P & Pairing** renders `0` DOM nodes and `0 KB` bundle bytes.
2. **Clutter & subtraction:**
   - **Consolidates & subtracts:** Operators configure Control's reachable hostnames/addresses once in **Setup › P2P & Pairing**; clicking **Compute › Add machine** auto-fills those saved addresses + signaling + `controlPubKey` + `enrollToken` into **one** copy-and-paste Easy command (`thermite join --pair thm_pair_v1_...`) inside a tight segmented control (**Easy · Auto / WebRTC P2P** default vs. collapsed **Advanced · Direct / Tailscale / WireGuard**, whose Direct URLs also auto-fill from the same Setup addresses).
   - **Ultra-slim Add machine dialog (no in-modal simulator):** The real **Add machine** Easy view holds strictly: (a) the Easy / Advanced segmented control, (b) one crisp sentence + a compact read-only summary bar of which Setup-configured Control endpoints are auto-baked into the token (`Edit hostnames →` link straight to **Setup › P2P & Pairing**), (c) the copy-once `thermite join --pair ...` command box (`Mask`, `New token`, `Copy command`, expiry countdown; never stored or listed after creation, matching `ComputeView.tsx:184-187`), and (d) one compact live status line (`Waiting for machine to connect…` → live connected readout, or the symmetric-NAT fallback banner only if a real runner hits ICE failure). There is **zero** "Interactive auto-probe simulator" inside the real modal — the 3-step auto-probe executes in the runner CLI terminal (in the offline review mockup, the review-only `Waiting | Direct | WebRTC | SymNAT` state switcher lives strictly in the top review bar outside the product UI).
   - **No noise:** Tight `4px / 6px / 8px` Magnesium geometry (`decisions.md` #14); compact `6px` circular status dot + semantic text (`Direct NATS`, `Tailscale`, `WireGuard`, `WebRTC P2P`) instead of `999px` capsule pills; zero multi-sentence prose walls above machine rows.
3. **One home, one word:**
   - **Compute** is the single primary home for adding machines (`Add machine`, zero manual hostname typing once Setup is configured) and observing each machine's live transport (`Direct NATS`, `Tailscale`, `WireGuard`, `WebRTC P2P`).
   - **Setup › P2P & Pairing** is the single primary home for:
     - **Control Addresses & Hostnames** (placed directly above **Signaling Endpoint**): editable/toggleable rows for Local network (LAN IP), Public / Reverse Proxy URL, Tailscale / WireGuard address, and Localhost (same machine), plus a `Detect local interfaces` button (powered by `p2p.status` `detectedEndpoints`) and `Save addresses` (`p2p.configure_network`).
     - **Signaling Endpoint** & optional user-owned **TURN** override (`p2p.configure_network`) + zero-data-relay guarantee readout.
     - Managing/revoking paired peers (`Runner` and `Browser` peers unified in one table).
   - Vocabulary matches [`design-plan.md`](../design-plan.md): `machine › device`, `Wall verified`, zero `rig` terms, and uniform transport labels (`Direct NATS`, `Tailscale`, `WireGuard`, `WebRTC P2P`) across UI, CLI, and API.
4. **Mockup verification:**
   - Interactive offline prototype at [`mockups/p2p-runners.html`](../mockups/p2p-runners.html) verified in **Light & Dark** (`@iammrduncan/magnesium` clean white/black `fxbot.sh` neutrals + restrained Thermite flame accent `#c2410c` / `#fb923c`, tight `4px/6px/8px` radii) at **Desktop (`1440px`)** and **Mobile (`390px`)**, covering:
     - **Empty & Dense Compute states:** First-time `0`-machine Compute screen with single `Add machine` CTA, and multi-machine Compute pool with mixed transports (`Direct NATS`, `Tailscale`, `WireGuard`, `WebRTC P2P`) and long hostnames.
     - **Setup › P2P & Pairing (Control Addresses & Hostnames + Signaling + Peers):** Editable/toggleable LAN IP, Public URL, Tailscale/WireGuard, and Localhost rows + `Detect local interfaces` live-bound to **Add machine**'s `Auto-filled from Setup` summary and Advanced Direct URLs, plus Signaling Endpoint and unified `Runner`/`Browser` peer table.
     - **Slim Add machine modal states (driven strictly by the mockup's top review bar — zero in-modal simulator):** `Waiting` (`Waiting for machine to connect…`), `Direct` (live connected over `Direct NATS`), `WebRTC` (live connected over `WebRTC P2P` with `0 B` user data via signaling), and `SymNAT` (actionable banner stating *"Thermite never relays your code or traffic through our servers"* with copyable `--via tailscale`, `--via wireguard`, and user-owned TURN/WSS steps).

### Files, schema & cut line

#### Runner & CLI Seam (`<= 80 LOC` bound)

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/runner/src/nats.ts` | Optional `transportFactory` (`RunnerTransportFactory` → `ActiveRunnerTransport`) / `wsFactory` injection in `NatsRunnerBusOptions` & opaque `transport?: string` on `RunnerHeartbeat` | `~20` |
| `packages/runner/src/join.ts`, `packages/runner/src/runtime.ts` | Optional `transport` config stanza in `RunnerConfigFile` & dynamic `ActiveRunnerTransport` loader in `bootRunnerDaemon` | `~25` |
| `packages/runner/src/worker.ts` | `forceControlGitProxy?: boolean` override in `resolveJobRepoUrl` / `RunnerWorkerOptions` (`:57-80`) so dotted `THERMITE_PUBLIC_URL` `/git/` URLs still route via `loopbackControlUrl` | `~5` |
| `packages/cli/src/ergonomic.ts` | `--pair`, `--via`, `--signal-url`, `--turn`, `--tailscale-auth-key-file` flags & `thermite pair` alias delegating to auto-negotiation waterfall | `~25` |
| **Runner & CLI Seam Subtotal** | | **`~75`** |

#### Generic Control, Door & UI Host Seams (`<= 80 LOC` bound; zero reducer/SQL changes, zero plugin names)

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/api/actions.ts`, `packages/control/src/bus/control-bus.ts`, `packages/control/src/server.ts`, `packages/control/src/door/handlers.ts` | Opaque `transport?: string` cached in memory on `server.ts:141-143` `onHb` (stripped before `record.dispatch`) and surfaced on `machines.list`/`machines.get` | `~20` |
| `packages/control/src/door/rest.ts`, `packages/control/src/auth/index.ts`, `packages/core/src/api/door.ts` | Additive `viaWebPairing?: boolean` flag propagated on REST + `POST /mcp` into `DoorAuth` / `DoorContext` so `registerActions` pairing admin actions enforce `x-thermite-web-pairing` denial | `~15` |
| `packages/ui/src/app/plugin-bridge.ts`, `packages/ui/src/app/SetupView.tsx`, `packages/ui/src/app/ComputeView.tsx` | Generic plugin-agnostic `registerSlot("setup.section" \| "compute.add_machine", ...)` runtime hook, dynamic `SetupView` `setup.section` tabs, and `ComputeView` `Add compute machine` slot fallback | `~45` |
| **Control / Door / UI Host Seam Subtotal** | | **`~80`** |

#### Phase A — Easy Default: `plugins/p2p-webrtc` + Stateless Signaling Relay (`<= 1,100 LOC` bound)

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `deploy/signal-relay/src/index.ts` | Standalone stateless in-memory WebSocket rendezvous (`<= 4 KiB` max frame, `60s` room TTL, per-IP rate limit, zero DB, zero TURN) | `~110` |
| `plugins/p2p-webrtc/src/crypto.ts` | Noise (`IK`) / Ed25519 peer identity, `thm_pair_v1_*` codec (`controlId`, `controlPubKey`, `directUrls[]`, `wgHint?`, `signalUrl`, `enrollToken`, `expiresAt`) & `controlPubKey` verification (shared with `web-pairing`) | `~150` |
| `plugins/p2p-webrtc/src/webrtc-session.ts` | WebRTC peer session lifecycle, ICE-restart reconnect, `nats` + `git-http` + `control-rpc` DataChannel framing & backpressure pacing | `~240` |
| `plugins/p2p-webrtc/src/control-bridge.ts` | Control DataChannel bridges to `ws://127.0.0.1:<port>/nats`, `${t.localUrl}/git/*`, allowlisted `control-rpc` enrollment & `browser` proxy (`x-thermite-web-pairing` injection + defense-in-depth admin block) | `~190` |
| `plugins/p2p-webrtc/src/runner-adapter.ts` | Runner `RunnerTransportFactory` → `ActiveRunnerTransport` (`wsFactory` shim over `nats` DC + `127.0.0.1` `loopbackControlUrl` HTTP proxy w/ `forceControlGitProxy: true` + `transportLabel` + auto-negotiation waterfall) | `~200` |
| `plugins/p2p-webrtc/src/index.ts` | `PluginSetup`, `plugin_p2p_webrtc` schema migration, `registerActions` (`p2p.create_pair_token`, `p2p.status` w/ `detectedEndpoints`, `p2p.list_peers`, `p2p.revoke_peer`, `p2p.configure_network`), signaling client lifecycle | `~130` |
| `plugins/p2p-webrtc/ui/index.tsx` | Magnesium `setup.section` (**Setup › P2P & Pairing**: Control Addresses & Hostnames + Signaling + Peers) + slim Compute `Add machine` Easy/Advanced slot (auto-filled endpoints summary + copy-once command + compact live status line; no simulator) | `~80` |
| **Phase A Subtotal** | | **`~1,100`** |

#### Phase B — Advanced: `plugins/net-wireguard` (`<= 550 LOC` bound)

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `plugins/net-wireguard/src/tailscale.ts` | `tailscale status --json` parser (`execFile`, `shell: false`), peer reachability check, `tailscale up --auth-key=file:...` (`0600`) & non-root userspace detection | `~170` |
| `plugins/net-wireguard/src/wireguard.ts` | Local Curve25519 keygen helper, least-privilege `/32` `AllowedIPs` peer config generator (`[Interface]`/`[Peer]`, e.g., `198.51.100.1/32`), root/`CAP_NET_ADMIN` check & `sudo wg-quick` diagnostics | `~160` |
| `plugins/net-wireguard/src/index.ts` | `PluginSetup`, `plugin_net_wireguard` schema migration, `registerActions` (`net.tailscale_probe`, `net.wireguard_peer_config`) | `~120` |
| `plugins/net-wireguard/ui/index.tsx` | Advanced Tailscale / WireGuard drawer snippet in **Compute › Add machine** & peer rows in **Setup › P2P & Pairing** | `~100` |
| **Phase B Subtotal** | | **`~550`** |

- **Schema / migrations (zero core migrations):**
  - `plugins/p2p-webrtc/migrations/001_init.sql` (`plugin_p2p_webrtc` schema): `peers` (`peer_id`, `role` `'runner' | 'browser'`, `machine_id`, `label`, `public_key`, `fingerprint`, `last_transport`, `last_seen_at`, `revoked_at`, `created_at`), `pair_tokens` (`token_id`, `role`, `label`, `secret_hash`, `expires_at`, `consumed_at`, `created_by`), and `config` (`key`, `value_json`, `updated_at` — stores Control `endpoints` `{ lanUrl?, publicUrl?, tailscaleUrl?, wireguardUrl?, includeLocalhost? }`, `signalingUrl`, optional user-owned `turnUrl`, and `iceServers` with zero core schema edits).
  - `plugins/net-wireguard/migrations/001_init.sql` (`plugin_net_wireguard` schema): `peers` (`peer_id`, `machine_id`, `label`, `public_key`, `allowed_ip_cidr`, `endpoint_hint`, `created_at`, `revoked_at`).
- **Not in this phase:**
  - **NO Thermite-hosted TURN or media/data relay** (hard privacy invariant — user traffic never traverses Thermite servers).
  - **NO mesh runner-to-runner traffic** (star topology only: runners connect only to Control).
  - **NO Windows `wg.exe` service installer** in Phase B (Linux `wg-quick`/`systemd` and macOS `wg-quick`/`launchd` only; Windows runners use Phase A WebRTC P2P or Direct/Tailscale).
  - **NO bundled userspace WireGuard binaries (`wireguard-go` / `boringtun`)** in Phase B (non-root hosts use Tailscale userspace mode or Phase A WebRTC P2P).
  - **NO automatic Tailscale ACL/policy-file mutation** on the user's tailnet.
- **Cut order if LOC bound is pressured:**
  1. Drop Phase B's UI drawer snippet first (all Phase B commands remain available via `core/api` CLI/MCP/REST).
  2. Ship Phase A (`plugins/p2p-webrtc` + stateless signaling relay) first and defer Phase B (`plugins/net-wireguard`) to a follow-up PR on the same seam.
  3. Never cut: stateless `<= 120 LOC` signaling relay, Noise/Ed25519 mutual authentication, `wsFactory` NATS-over-DC, loopback `git-http` DC bridge, runtime-preference waterfall (`Direct > WireGuard/Tailscale > WebRTC`), or symmetric-NAT diagnostic.

---

## 4. Checklist (Gate 6)

**M1. Core logic / contract**
- [ ] Pre-build 1-day Node 22 WebRTC benchmark (`werift` vs. `node-datachannel`) executed and recorded (`>= 10 MiB/s` LAN Git packfile throughput, `< 100 ms` heartbeat jitter, `< 64 MiB` RSS/peer, `0` dropped NATS messages across ICE restart, cross-OS portability).
- [ ] Pure Sans-I/O tests pass in `< 1s`: `thm_pair_v1_*` encode/decode/expiry/tamper rejection and automatic `directUrls[]`/`wgHint` assembly from saved `plugin_p2p_webrtc.config` endpoints, Noise/Ed25519 fingerprint mismatch refusal, auto-negotiation waterfall ordering (`Direct > WireGuard/Tailscale > WebRTC`), signaling `> 4 KiB` frame rejection & `60s` room TTL eviction, WireGuard `/32` `AllowedIPs` validation (rejecting `0.0.0.0/0` and malformed keys), and `tailscale status --json` parsing.
- [ ] Unified `core/api` parity verified across REST, policy-filtered MCP, typed client, and CLI for all 7 plugin actions (`p2p.*` incl. `p2p.configure_network` & `p2p.status` `detectedEndpoints`, `net.*`) plus `machines.list`/`machines.get` `transport`; `PolicyGrant` tests prove `run_worker`/`run_advisor` receive `403 FORBIDDEN` and `x-thermite-web-pairing` proxied requests are rejected on admin pairing actions.

**M2. Integration, UI & docs**
- [ ] Integration tests prove end-to-end runner enrollment and job execution over WebRTC P2P (`nats` + `git-http` DataChannels), live `JOBS`/`LIVE` streaming, simulated ICE drop + reconnect with zero duplicate job execution, and `0 B` of NATS/Git traffic hitting the signaling relay after ICE open.
- [ ] Plugin unload/uninstall tests verify `0` residual routes, actions, sockets, timers, or UI chrome when `p2p-webrtc` and `net-wireguard` are disabled.
- [ ] Real browser check at `1440px` & `390px` in Light and Dark: `0` console errors, `0px` horizontal overflow, **Setup › P2P & Pairing** (**Control Addresses & Hostnames** + Signaling + Peers) live-updating the slim **Compute › Add machine** dialog (Easy auto-filled default, Advanced modes, live status & symmetric-NAT fallback, zero in-modal simulator) verified.
- [ ] `< 2 min` checks pass: `npm run typecheck`, `npm run lint`, `npm test`, `npm run build:ui`, `node scripts/checks/public.mjs --untracked` (`0` hits).
- [ ] Docs (`docs/_site/`), generated REST/MCP/CLI reference, `CREDITS.md`, and `REQ-047`–`REQ-050` in [`requirements.md`](../requirements.md) updated in the same commit.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Configure Control addresses once in **Setup › P2P & Pairing** (using `Detect local interfaces` + custom hostname/tailnet as needed), click **Compute › Add machine**, and confirm the generated Easy command auto-fills everything cleanly ("copy and paste and go").
- [ ] Dogfood Phase A across **two real NAT-separated machines** (zero forwarded ports) and complete a real campaign job end-to-end (`git-http` fetch + NATS `JOBS`/`LIVE` + verdict).
- [ ] Verify with `tcpdump` / relay byte counter that **0 bytes** of NATS or Git traffic hit the signaling server after ICE connects.
- [ ] Run the Easy `thermite join --pair ...` command on a **same-LAN machine** and confirm it auto-selects `Direct NATS` (skipping WebRTC).
- [ ] Test against a **strict symmetric NAT / UDP-blocked network** and confirm the plain-English zero-data-relay diagnostic and copyable fallback commands work cleanly.
- [ ] Dogfood Phase B on a real **Tailscale** tailnet (`thermite join --via tailscale`) and a real **WireGuard** host (`thermite net wireguard-peer` + `wg-quick`), verifying `/32` scoping and non-root privilege guidance.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Node 22 WebRTC library (`werift` pure TS/MIT vs. `node-datachannel` native MPL-2.0)?** *Recommended default:* Run the 1-day pre-build benchmark gate first; default to `werift` (zero native-addon packaging risk across Linux glibc/musl and macOS ARM64) if it clears `>= 10 MiB/s` LAN Git packfile throughput, `< 100 ms` heartbeat jitter, and `< 64 MiB` RSS/peer, otherwise adopt `node-datachannel` behind `PeerConnectionAdapter`.
2. **Hosted signaling endpoint default (`wss://signal.usethermite.com` opt-in vs. default-on with 1-click self-host override)?** *Recommended default:* Default-on stateless hosted signaling (`wss://signal.usethermite.com`, hard `4 KiB` frame cap, `60s` in-memory TTL, zero TURN) so the Easy button works out of the box, paired with a 1-click self-hosted `signalingUrl` override in **Setup › P2P & Pairing** and `p2p.configure_network`.
3. **Unify Phase A `p2p-webrtc` with Goal 11's `web-pairing` into one plugin/signaling relay vs. two separate plugins?** *Recommended default:* Unified stateless signaling relay + shared Noise/Ed25519/WebRTC core inside `plugins/p2p-webrtc` (with modular `runner` and `browser` bridges), avoiding duplicate WebRTC dependencies and duplicate Setup tabs while preserving strict role isolation and the `x-thermite-web-pairing` admin block.
4. **Git transport over WebRTC (`git-http` over local `127.0.0.1` runner loopback bridge vs. chunked `git bundle` stream)?** *Recommended default:* Local `127.0.0.1` loopback HTTP proxy over a `git-http` DataChannel — reuses 100% of Control's `packages/control/src/git-http.ts` (`JobTokenStore`, `git-upload-pack --stateless-rpc`, `git-receive-pack` block) and `packages/runner/src/git-fetch.ts` with zero git-protocol duplication.
5. **Symmetric-NAT fallback policy (strictly fail with actionable CLI steps vs. also supporting an optional user-supplied `TURN_URL`)?** *Recommended default:* Fail loudly by default with actionable CLI steps (`Direct/WSS`, `Tailscale`, `WireGuard`) AND allow an optional, strictly user-owned `TURN_URL` configured in **Setup › P2P & Pairing** — **never** Thermite-hosted TURN.
6. **WireGuard non-root behavior (print exact `sudo wg-quick` config & fail cleanly vs. bundle userspace `wireguard-go`/`boringtun`)?** *Recommended default:* Print the scoped `/32` peer config plus exact `sudo wg-quick up thermite0` steps and fail cleanly on non-root hosts (recommending Tailscale userspace mode or Phase A WebRTC P2P instead), keeping Phase B free of native VPN binary bloat.

- **Owner Sign-Off:** `[ ] Approved to build` — Owner: `<name>` · Date: `YYYY-MM-DD` · Decisions locked: `<notes or link to decisions.md>`.

---

## What the build changed

*Fill during Gate 6 close-out before `git mv` to `docs/plan/v1/phases/_completed/p2p-runners.md`.*
- **Plan vs. built deltas:** `<pending Gate 5 sign-off>`
- **Actual LOC vs. bound:** `<pending>`
- **Not tested / follow-ups:** `<pending>`
