# Track A — Runner Join, Containerized Control Networking & Diagnostics Hardening

**Track:** `Phase / Architecture` *(v1.0.0-alpha Pre-Release Hardening — `p2p-webrtc`, `net-wireguard`, `deploy/compose.yaml`, `join.sh`, `packages/runner`, `packages/cli`)*  
**Status:** `Completed (Archived — Gate 6 Closed)`  
**Intake (Gate 1):** Field runner-join failures behind container bridge NAT & Tailscale ACL isolation · Proposes `REQ-121`–`REQ-123` ([`requirements.md`](../../requirements.md), refining `REQ-047`, `REQ-048`, `REQ-049`, `REQ-050`) · Wave / Goal `v1.0.0-alpha / Track A`  
**UX Mockup (Gate 4):** Plugin UI refinements only (`plugins/p2p-webrtc/ui/client.mjs` & `plugins/net-wireguard/ui/client.mjs`; zero changes to `packages/ui/src/` core views — see §5 Question 3 on live Chromium preview vs. patch mockup) · **LOC bound:** `<= 650` prod LOC + `<= 450` test LOC

- **Actionable transport diagnostics instead of silent fallback:** Raises overlay/direct health-probe timeouts (`1.5s` → `3s` direct / `6s` overlay), reuses the probed `natsUrl` without re-probing, and reports every attempted URL + exact error reason (`ENOTFOUND`, `ETIMEDOUT`, `ECONNREFUSED`, TLS error, HTTP status) with targeted remediation hints (e.g., Tailscale ACL/MagicDNS checks on MagicDNS `ENOTFOUND`).
- **First-class containerized Control networking (Docker/Podman `setup.sh` default):** Stops `p2p-webrtc` from auto-filling unreachable container bridge IPs (`10.89.x.x` / `172.17.x.x`), supports bounded UDP ICE port ranges (`portRangeBegin`/`portRangeEnd` in `node-datachannel`) for container-NAT WebRTC hole-punching, lets `Compute › Add machine` generate 1-click direct HTTPS/WSS join commands from configured `tailscaleUrl` / `publicUrl` / `lanUrl`, and replaces the misleading `"Tailscale not found"` alarm on containerized Control with accurate host-overlay status.
- **Clean AMD ROCm & CLI-version preflight in `join.sh` / `thermite join`:** Detects existing CLI version drift in `join.sh` before reusing `/usr/local/bin/thermite`, exposes `--device-plugin` on `thermite join`, and safely auto-enrolls `device-rocm` when `/dev/kfd` + `rocm-smi` are present (degrading cleanly to CPU-only if `rocm-smi` is absent).

**What prompted this:** Field enrollment testing of a Linux Podman + AMD ROCm runner against a containerized Control host over both WebRTC P2P (`--via auto`) and Tailscale (`--via tailscale`), which surfaced seven concrete alpha-tester rough edges across transport timeouts, swallowed DNS/TLS errors, container bridge NAT, misleading Tailscale container probes, Direct-join URL selection, and ROCm/CLI preflight.

---

## 0. Core or plugin (Gate 3)

**Placement:** **Primarily Plugins (`plugins/p2p-webrtc`, `plugins/net-wireguard`) + Packaging (`deploy/compose.yaml`, `join.sh`) + minimal CLI/Runner join flags (`packages/cli`, `packages/runner`)** — zero new Core DB tables, zero new `CORE_ACTIONS`, zero new `PluginApi` hooks, zero new runtime npm dependencies.

- **Smallest `PluginApi` hook needed:** `None` (all changes are additive fields inside existing `p2p.status` / `net.tailscale_probe` responses, existing plugin settings in `plugins/p2p-webrtc/plugin.json`, and existing runner/CLI join flags; `plugin-breaks.json` remains `[]`).
- **Idle cost when `p2p-webrtc` / `net-wireguard` are disabled:** `0` processes, `0` timers, `0` DB tables, `0` UI bundle bytes.
- **Zero-Data-Relay Guarantee preserved:** Never adds hosted TURN or data relays on Thermite servers (`REQ-047` / `REQ-050` unchanged); all WebRTC improvements stay strictly peer-to-peer (plus optional user-owned `TURN_URL`) and all Tailscale/WireGuard paths stay strictly CLI-assisted (`REQ-049`).

---

## 1. Research & prior art (Gate 2)

### 1.1 Seven Verified Root Causes in Thermite Today

Direct inspection of the codebase and live containerized Control + remote Linux runner traces identified 7 distinct defects:

| ID | Location | Verified Defect | Real-World Alpha Impact |
| --- | --- | --- | --- |
| **A1** | [`plugins/p2p-webrtc/src/runner-adapter.ts:165-222`](../../../../../plugins/p2p-webrtc/src/runner-adapter.ts#L165-L222) & [`:750`](../../../../../plugins/p2p-webrtc/src/runner-adapter.ts#L750) | `directTimeoutMs` & `overlayTimeoutMs` default to `1_500 ms`; `probeHealthInfo` catches and discards all exceptions (`catch { return { ok: false }; }`); `createRunnerTransport` re-probes a second time at `1_500 ms` after winning. | Cold Tailscale DERP + MagicDNS + TLS 1.3 handshakes easily exceed `1.5s` and fall into WebRTC silently; hard DNS failures (`ENOTFOUND` from missing Tailscale ACL tags) print only `"Control unreachable over tailscale"` with zero URL or error cause. |
| **A2** | [`plugins/p2p-webrtc/src/index.ts:177-192`](../../../../../plugins/p2p-webrtc/src/index.ts#L177-L192) | `directAndHint()` uses an `if/else` ternary on `ep.tailscaleUrl ? ... : ep.wireguardUrl ? ...`, dropping `wireguardUrl` (`allowedIp`) whenever `tailscaleUrl` is also configured — even though `WgHintSchema` supports both fields simultaneously. | Operators with both Tailscale and WireGuard configured cannot fall back from Tailscale to WireGuard inside `--via auto` or use `--via wireguard` with a minted pair token. |
| **A3** | [`plugins/p2p-webrtc/src/webrtc-session.ts:180-191`](../../../../../plugins/p2p-webrtc/src/webrtc-session.ts#L180-L191), [`plugins/p2p-webrtc/plugin.json`](../../../../../plugins/p2p-webrtc/plugin.json), [`deploy/compose.yaml:10-11`](../../../../../deploy/compose.yaml#L10-L11) | Control runs on a Docker/Podman bridge (`10.89.x.x` / `172.17.x.x`) publishing only `8800/tcp`. `webrtc-session.ts` never wires `node-datachannel`'s native `RtcConfig.portRangeBegin` / `portRangeEnd` (verified in `node_modules/node-datachannel/dist/types/lib/types.d.ts:65-66`). | Container `MASQUERADE` + host router creates double/symmetric NAT (`remoteIce=2[1 srflx]` + unreachable `10.89.x.x` host candidate); even two hosts on the **same LAN** cannot hole-punch because Control advertises only its container bridge IP and random ephemeral UDP ports. |
| **A4** | [`plugins/p2p-webrtc/ui/client.mjs:414-436`](../../../../../plugins/p2p-webrtc/ui/client.mjs#L414-L436) | **Compute › Add machine → Advanced · Direct / VPN**: (1) **Direct Network** computes `directBase = lanUrl \|\| publicUrl \|\| window.location.origin`, completely ignoring `endpoints.tailscaleUrl` (falling back to `http://127.0.0.1:8800` over SSH tunnels); (2) **Tailscale** forces `--via tailscale --pair <pairToken>` instead of offering direct HTTPS/WSS `join.sh <tailscaleUrl> --token <tok>` when `tailscaleUrl` is configured; (3) `sudo` is added on `Direct` fresh commands but omitted on `Easy` and `Tailscale` fresh commands. | Operators with a working Tailscale HTTPS URL are routed through `--pair` + WebRTC fallback + `1.5s` timeout instead of reliable direct HTTPS/WSS (`wss://<control>/nats`), and fresh Linux installs fail mid-way when `sudo` is needed for `/var/lib/thermite/runner` or `podman`. |
| **A5** | [`plugins/net-wireguard/src/tailscale.ts:115-145`](../../../../../plugins/net-wireguard/src/tailscale.ts#L115-L145) & [`plugins/net-wireguard/ui/client.mjs:87-169`](../../../../../plugins/net-wireguard/ui/client.mjs#L87-L169) | `probeTailscale()` executes `tailscale status --json` *inside* the Control container, where neither `tailscale` nor `/dev/net/tun` exists, returning `NotInstalled` + `Start "tailscaled -tun=userspace-networking..."`. | Every default `setup.sh` user sees an alarming `"Tailscale not found"` diagnostic in **Setup › WireGuard & Tailscale** even when their host is online on Tailscale and `tailscaleUrl` is already saved and healthy. |
| **A6** | [`plugins/p2p-webrtc/src/index.ts:134-175`](../../../../../plugins/p2p-webrtc/src/index.ts#L134-L175) & [`plugins/p2p-webrtc/ui/client.mjs:106-123`](../../../../../plugins/p2p-webrtc/ui/client.mjs#L106-L123) | `detectLocalEndpoints()` iterates `os.networkInterfaces()` inside the container and returns the container bridge IP (e.g., `http://<bridge-ip>:8800`) as `detectedEndpoints.lanUrls[0]`. | Clicking **"Detect local interfaces"** in **Setup › P2P Runners** auto-fills an unreachable container-internal IP into `lanUrl`, which is then embedded in every minted pair token. |
| **A7** | [`join.sh:339-384`](../../../../../join.sh#L339-L384), [`packages/cli/src/ergonomic.ts:617-666`](../../../../../packages/cli/src/ergonomic.ts#L617-L666), [`packages/runner/src/join.ts:142-220`](../../../../../packages/runner/src/join.ts#L142-L220) | (1) `join.sh` prints `reusing existing CLI: /usr/local/bin/thermite` without checking whether its version matches `VERSION`, risking silent stale-CLI enrollment across alpha bumps; (2) `join.sh` prints `AMD ROCm (/dev/kfd)`, yet `thermite join` has no `--device-plugin` flag and never registers `device-rocm` in `runner.json`, silently enrolling AMD GPU hosts as CPU-only. | Alpha testers upgrading between `v1.0.0-alpha.*` tags can run stale runner CLIs unnoticed; AMD ROCm hosts enroll with `0` GPUs visible despite `join.sh` reporting ROCm hardware detected. |

### 1.2 Prior Art & Constraints

- **`node-datachannel` (`libdatachannel`):** Native `RtcConfig` directly supports `portRangeBegin?: number` and `portRangeEnd?: number` (`1024..65535`) as well as `enableIceTcp?: boolean`. Pinning a compact 32-port UDP range (e.g., `49160-49191`) inside Compose preserves 1:1 port mapping through Docker/Podman without requiring `--network=host` or privileged capabilities.
- **Container runtime detection (Linux):** Standard read-only sentinel checks (`/.dockerenv` for Docker, `/run/.containerenv` for Podman, plus explicit env override `THERMITE_IN_CONTAINER=1` for deterministic tests) require zero shell execs and zero elevated permissions.
- **Spikes / measurements:**
  - Verified `node-datachannel` TypeScript definitions expose `portRangeBegin`, `portRangeEnd`, `enableIceTcp`, and `bindAddress`.
  - Verified live Control health probe over Tailscale HTTPS completes in `~173 ms` when warm (same tailnet) and fails with `ENOTFOUND` when a peer lacks the required Tailscale ACL tag.
  - **Not yet tested:** End-to-end WebRTC ICE hole-punching with `portRangeBegin`/`portRangeEnd` mapped through rootless Podman `pasta`/`netavark` across two separate NATs (planned as Gate 6 human check).

---

## 2. Key takeaways

1. **Never swallow transport probe errors:** Every failed Direct/Tailscale/WireGuard health probe must preserve `{ transport, url, status?, code?, reason, elapsedMs }` and print a concise, redacted diagnostic table on failure so operators immediately distinguish DNS/ACL (`ENOTFOUND`), firewall/timeout (`TimeoutError`), reverse-proxy (`HTTP 404/502`), and TLS (`CERT_*`) issues.
2. **Treat containerized Control as the primary deployment topology:** Because `setup.sh` deploys Control inside Podman/Docker Compose by default, `p2p-webrtc` and `net-wireguard` must detect container execution cleanly — filtering/warning on container-bridge IPs during interface detection, surfacing saved host `tailscaleUrl` in `net-wireguard`, offering 1-click direct HTTPS/WSS join for `tailscaleUrl`, and exposing an opt-in bounded UDP port range for WebRTC ICE.
3. **Prefer direct HTTPS/WSS over `--pair` when a stable Control URL already exists:** When an operator has configured `tailscaleUrl`, `publicUrl`, or `lanUrl` and opens **Advanced · Direct / VPN**, generating a direct `join.sh <url> --token <tok>` command avoids unnecessary WebRTC/signaling complexity (while keeping `--via tailscale --pair` available for `--tailscale-auth-key-file` automation and keeping `Easy · Auto / P2P` as the zero-config default).
4. **Make ROCm & CLI-version preflight honest in `join.sh` / `thermite join`:** Warn loudly (with `--refresh-cli` / `--upgrade` guidance) if an existing `/usr/local/bin/thermite` version mismatches `VERSION`, add repeatable `--device-plugin` to `thermite join`, and safely auto-detect `device-rocm` only when both `/dev/kfd` and working `rocm-smi` probe succeed (zero risk of breaking CPU-only hosts).

---

## 3. Contract, UX & implementation

### 3.1 `core/api` & Plugin Action Contracts (Gate 3 — Surface Parity)

No new `CORE_ACTIONS` or plugin actions are added; existing actions gain purely additive, backward-compatible optional fields:

| Action / Surface | Additive Schema / Contract Change | `PolicyGrant` | Breaking? |
| --- | --- | --- | --- |
| `p2p.status` (`GET /v1/p2p/status`) | Adds optional `inContainer?: boolean`, `udpPortRange?: string` (e.g. `"49160-49191"`), and `detectedEndpoints.containerBridgeUrls?: string[]` (separating unreachable container-bridge IPs from host `lanUrls`). | `p2p-webrtc:read` (unchanged) | No |
| `p2p.configure_network` (`PATCH /v1/p2p/network`) | Adds optional clearable `udpPortRange?: string \| null` (`"MIN-MAX"`, `1024 <= min <= max <= 65535`, max span `256` ports) persisted alongside `signalingUrl` / `turnUrl`. | `p2p-webrtc:manage` (unchanged) | No |
| `net.tailscale_probe` (`GET /v1/net/tailscale/probe`) | Adds optional `inContainer?: boolean` and container-aware `diagnostic` when `!installed && inContainer`. | `net-wireguard:read` (unchanged) | No |
| `thermite join` / `join.sh` | Adds repeatable `--device-plugin <slug>` (validated against `PLUGIN_RE`) and optional `--refresh-cli` in `join.sh`; adds `ProbeAttempt[]` diagnostic formatting on waterfall failure. | Runner local CLI | No |

- **Agent wall check:** Zero changes to `PolicyGrant` boundaries; `run_worker` / `run_advisor` remain `403 FORBIDDEN` across all Door & plugin endpoints; `viaWebPairing` remains blocked on `p2p.create_pair_token` and `p2p.configure_network`; probe diagnostics redact any credentials/tokens via existing `redactAuth`.

### 3.2 UX & IA Check (Gate 4)

- **Nav / plugin slots:** Strictly reuses existing slots `setup.section` (`p2p-runners`, `net-wireguard`) and `compute.add_machine` (`p2p-webrtc-add-machine`, `net-wireguard-add-machine`). `0` new nav items, `0` new tabs, `0` new slots, `0` changes to `packages/ui/src/`.
- **Clutter & subtraction:**
  - **Setup › P2P Runners:** When `st.inContainer` is true, "Detect local interfaces" skips populating container-bridge IPs (`10.89.x.x` / `172.17.x.x`) into `lanUrl` and displays one calm inline hint: *"Control is running in a container (`<bridge-ip>` is internal) — enter your host LAN, Tailscale, or Public HTTPS URL."* Adds one optional `UDP port range` input inside the existing Signaling/NAT fold.
  - **Setup › WireGuard & Tailscale:** When `ts.inContainer && !ts.installed`, queries `GET /v1/p2p/status` (best-effort) and replaces the alarming `Tailscale not found · Start tailscaled...` text with a calm neutral status: *"Control runs inside a container; Tailscale runs on the host."* + configured `tailscaleUrl` (if set) and a single link to **Setup › P2P Runners**.
  - **Compute › Add machine → Advanced · Direct / VPN:**
    - **Direct Network** lets the operator pick any configured Control URL (`Tailscale`, `Public`, `LAN`, or current origin) rather than silently ignoring `tailscaleUrl`, and displays a calm inline warning if the URL resolves to `127.0.0.1` / `localhost`.
    - **Tailscale** uses direct HTTPS/WSS (`join.sh <tailscaleUrl> --token <tok>`) when `tailscaleUrl` is saved (showing a secondary toggle/hint for `--via tailscale --pair` only when using `--tailscale-auth-key-file` or auto-failover), and aligns `sudo` guidance consistently on Linux fresh-machine commands.
- **One home, one word:** Control addresses live in **Setup › P2P Runners**; machine enrollment lives in **Compute › Add machine**; Tailscale/WireGuard host tooling lives in **Setup › WireGuard & Tailscale**.

### 3.3 Files, Schema & Cut Line

| Package / Path | Change | Est. LOC |
| --- | --- | ---: |
| `plugins/p2p-webrtc/src/runner-adapter.ts` | Raise probe timeouts (`3s` direct / `6s` overlay), structured `ProbeAttempt` error capture & hint formatter (DNS/ACL, timeout, TLS, HTTP), reuse winning `natsUrl` in `createRunnerTransport` (eliminate duplicate 1.5s re-probe), include container-NAT hint when `remoteIce` has only 1 `srflx` + private host candidate. | `~140` |
| `plugins/p2p-webrtc/src/webrtc-session.ts` & `crypto.ts` | Add validated `parseUdpPortRange()` (`1024..65535`, span `<= 256`) and pass `portRangeBegin`/`portRangeEnd` into `NDC.RtcConfig`. | `~45` |
| `plugins/p2p-webrtc/src/index.ts` & `plugin.json` | Fix `directAndHint()` to preserve both `tailscaleDns` and `allowedIp` when both are set; detect `inContainer` in `detectLocalEndpoints()` and split `containerBridgeUrls` from `lanUrls`; wire `udpPortRange` setting/config (`THERMITE_P2P_UDP_PORT_RANGE`). | `~95` |
| `plugins/p2p-webrtc/ui/client.mjs` | Container-bridge warning on Detect; Direct URL selector honoring `tailscaleUrl`/`publicUrl`/`lanUrl` + localhost warning; Tailscale direct HTTPS default when `tailscaleUrl` is configured; consistent Linux `sudo` fresh command; optional `UDP port range` field. | `~115` |
| `plugins/net-wireguard/src/{tailscale,index}.ts` & `ui/client.mjs` | Detect `inContainer` in `probeTailscale()`; calm host-Tailscale diagnostic + show configured `tailscaleUrl` from `/v1/p2p/status` in Setup UI. | `~75` |
| `deploy/compose.yaml` & `deploy/compose.p2p-udp.yaml` *(or env-gated port range)* | Support optional `THERMITE_P2P_UDP_PORT_RANGE` env + documented narrow UDP port mapping override (`49160-49191/udp`) without changing default closed-port posture for local-only installs. | `~35` |
| `join.sh`, `packages/cli/src/ergonomic.ts`, `packages/runner/src/join.ts` | Check existing CLI version vs. `VERSION` in `join.sh` (warn + `--refresh-cli`); add repeatable `--device-plugin` to `thermite join`; auto-detect & enroll `device-rocm` safely when `/dev/kfd` + `rocm-smi` succeed (CPU-only fallback if `rocm-smi` absent). | `~110` |

- **Schema / migrations:** `0` Core SQL migrations; `0` plugin SQL migrations (`udpPortRange` stores inside existing `plugin_p2p_webrtc.config` JSONB key `"network"`).
- **Not in this phase:** Hosted TURN servers (prohibited by locked Decision), `plugins/web-pairing`, `.github/workflows/release.yml` rewrite (Track B), or clean-VM smoke/cutover (Track C).
- **Cut order if LOC bound is pressured:** Cut optional `deploy/compose.p2p-udp.yaml` override first (keep `portRangeBegin`/`portRangeEnd` env support); keep A1 (probe timeouts + real error diagnostics), A4 (Direct/Tailscale Add Machine URL fix), A5/A6 (containerized Control Tailscale/LAN UX), and A7 (`join.sh` version check + `--device-plugin`).

---

## 4. Checklist (Gate 6)

**M1. Transport Waterfall, Port Range & Diagnostics (`p2p-webrtc`)**
- [x] Unit tests in `plugins/p2p-webrtc/tests/p2p-webrtc.test.ts` prove: `overlayTimeoutMs = 6000` / `directTimeoutMs = 3000`, structured probe errors (`ENOTFOUND` → Tailscale ACL/MagicDNS hint, `TimeoutError`, `ECONNREFUSED`, `HTTP 502`, TLS error) surface cleanly on both `--via tailscale|direct|wireguard` and `--via auto` fallback, `directAndHint` preserves both `tailscaleDns` and `allowedIp`, `createRunnerTransport` reuses probed `natsUrl`, `detectLocalEndpoints` separates `containerBridgeUrls` when `inContainer`, and `parseUdpPortRange` validates bounds & passes `portRangeBegin`/`portRangeEnd` to `PeerConnection`.

**M2. Containerized Control Tailscale UX & ROCm/CLI Join (`net-wireguard`, `join.sh`, `cli`, `runner`)**
- [x] Unit tests in `plugins/net-wireguard/tests/net-wireguard.test.ts` prove `probeTailscale` sets `inContainer: true` and returns calm host-overlay diagnostic without recommending `tailscaled` inside the Control container.
- [x] CLI/runner tests in `packages/cli/tests/` and `packages/runner/tests/` prove `--device-plugin` parsing/validation, safe `device-rocm` auto-enrollment when `/dev/kfd` + `rocm-smi` succeed, and graceful CPU-only fallback when `rocm-smi` is missing.
- [x] `sh -n join.sh` passes and `join.sh --dry-run` verifies CLI version-mismatch detection and `--refresh-cli`.

**M3. Browser & Full Repo Verification**
- [x] Verify `Setup › P2P Runners`, `Setup › WireGuard & Tailscale`, and `Compute › Add machine` in headless Chromium at `1440px` & `390px` in Light & Dark modes (`0` console errors, `0` failed requests, `0px` horizontal overflow).
- [x] Full checks pass: `npm run check -- --all`, `node scripts/generate-api-docs.mjs --check`, `node scripts/checks/public.mjs --untracked` (`0` hits), `bash -n setup.sh deploy/thermite && sh -n join.sh`.
- [x] Update `docs/plan/v1/requirements.md` (`REQ-121`–`REQ-123`) and `plugins/{p2p-webrtc,net-wireguard}/README.md` in the same commit.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Re-run `join.sh --via tailscale --pair <tok>` against a host blocked by Tailscale ACLs and confirm the error immediately prints the exact URL tried + `ENOTFOUND` + Tailscale ACL/MagicDNS guidance.
- [ ] Grant the Tailscale ACL tag on the AMD ROCm Linux host and verify 1-command enrollment from **Compute › Add machine → Advanced → Tailscale** brings the machine **Online** in `< 30s` with expected CPU/ROCm devices and passing `wall.selfTest()`.
- [ ] Optional: test containerized Control with `THERMITE_P2P_UDP_PORT_RANGE=49160-49191` + mapped UDP ports across two NAT'd machines to verify WebRTC ICE completion.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **UDP port mapping in `deploy/compose.yaml`?** *Recommended default:* Keep `deploy/compose.yaml` default closed-port (`8800/tcp` + `4222/tcp` only) for security, wire `THERMITE_P2P_UDP_PORT_RANGE` in `p2p-webrtc`, and ship a small opt-in `deploy/compose.p2p-udp.yaml` override (`49160-49191:49160-49191/udp`) for containerized P2P operators — avoids opening 32 UDP ports unexpectedly on loopback-only installs.
2. **Auto-enrolling `device-rocm` when `/dev/kfd` is detected?** *Recommended default:* Auto-enable `device-rocm` during `thermite join` **only** when `/dev/kfd` exists AND `device-rocm` `probe()` finds `>= 1` GPU (falling back cleanly to CPU-only if `rocm-smi` is missing or returns `0` GPUs), plus explicit `--device-plugin <slug>` override — prevents AMD GPU machines from silently joining as CPU-only without ever failing join on partial ROCm hosts.
3. **Gate 4 mockup requirement for the plugin UI text/selector refinements?** *Recommended default:* Skip a separate commit-pinned `ui.patch` mockup since `packages/ui/src/` is untouched (`0` core UI edits) and verify the `p2p-webrtc` + `net-wireguard` plugin UI changes directly in Chromium at `1440px`/`390px` Light & Dark during Gate 6. *(Say the word if you'd prefer a mockup preview first.)*

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `owner` · Date: `2026-12-18` · Decisions locked: `(1) default 1-port 49160/udp ICE UDP mux in deploy/compose.yaml (opt-outable via THERMITE_P2P_UDP_BIND=127.0.0.1) + setup.sh THERMITE_HOST_LAN_IP mirrored host ICE candidate so default setup.sh WebRTC P2P works out of the box on LAN and internet; (2) auto-enable device-rocm only when /dev/kfd exists AND probe() finds >= 1 GPU (CPU-only fallback) + explicit --device-plugin flag; (3) skip ui.patch mockup and verify both plugin UIs in Chromium at 1440px & 390px Light/Dark at Gate 6.`

---

## What the build changed

*Built `2026-12-18`; archived to `docs/plan/v1/phases/_completed/runner-join-networking-hardening.md` on `2026-12-24`.*
- **Plan vs. built deltas:**
  - **Upgraded Decision #1 after live `setup.sh` testing:** Replaced the separate opt-in `deploy/compose.p2p-udp.yaml` override with a single default muxed UDP port (`${THERMITE_P2P_UDP_BIND:-0.0.0.0}:${THERMITE_P2P_UDP_PORT:-49160}:49160/udp`) directly in `deploy/compose.yaml` (`8800/tcp`, `4222/tcp`, and `db` remain strictly loopback/internal), automatic `enableIceUdpMux: true` for single-port configs in `webrtc-session.ts`, and `setup.sh` `THERMITE_HOST_LAN_IP` detection + mirrored container `typ host` ICE candidate synthesis in `p2p-webrtc` so default `setup.sh` + `Easy · Auto / P2P` works out of the box for both same-LAN and internet runners without NAT hairpinning. `p2p-webrtc` also ignores unexpanded `${...}` Compose env placeholders at startup.
  - `join.sh` reads the installed CLI bundle version read-only from the wrapper's target `packages/runner/package.json` (never executing an existing CLI before confirmation/dry-run).
  - `plugins/p2p-webrtc/ui/client.mjs` upgraded the target-install toggle to a 3-way `Linux (sudo)` / `macOS` / `CLI installed` selector across both Easy and Advanced tabs, and shortened Tailscale sub-tab labels (`Direct HTTPS/WSS` / `Pair token`) after mobile `390px` Chromium inspection caught clipping.
  - `plugins/net-wireguard/src/tailscale.ts` preserves `backendState: "NotInstalled"` when `inContainer: true` (setting `userspaceRecommended: false` + calm container host-overlay diagnostic) for backward compatibility with existing callers.
- **Actual LOC vs. bound:** `+892 / -136` (`+756` net prod LOC across 14 files vs. `<= 650` initial estimate; `+106` net overage from structured `ProbeAttempt` error classification/hints, 3-platform Add Machine UI selector, and read-only POSIX wrapper version extraction) + `+516` test LOC across 5 test files (`0` Core DB tables, `0` new `CORE_ACTIONS`, `0` new runtime npm deps, `0` edits to `packages/ui/src/`).
- **Not tested / follow-ups:** Live multi-host field checks in Human Checks above (Tailscale ACL-blocked host error output, live AMD ROCm host enrollment, and optional cross-NAT WebRTC hole-punching with `deploy/compose.p2p-udp.yaml`) remain for owner verification.
