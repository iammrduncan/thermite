# Thermite v1 — Goal 0 Decisions & Open Owner Calls

**Status:** Goal 0 locked (2026-11-28) — all 16 owner calls settled via `/grill-me`; ready to start Goal 1.  
**Inputs:** [Direction & Foundations](README.md) and 6 independently verified Goal 0 spikes under [`goal-0/`](README.md#9-goal-0-outputs-and-navigation).

---

## 1. Settled Direction (Owner-Locked)

- **Slim, minimum LOC to outcome:** simplest plain TypeScript that solves the problem; small single-job files, few dependencies, no classes/wrappers/speculative layers, delete before adding.
- **Thin core, features in plugins (`fxbot` model):** core holds *only* what every run needs and what plugins plug into; core never imports or names optional plugins; unused plugins cost zero processes, tables, timers, or UI bytes.
- **Shared plugin discipline & proof-based trust:** `fxbot`-aligned `plugin.json` (`"com.usethermite"`), `provide`/`need`, `plugin-breaks.json`, plugin-owned `plugin_<name>` Postgres schemas, owner-only install, wall isolation `selfTest()`, judge A/A calibration, and `{ judgePlugin, judgeVersion }` attribution on every verdict.
- **Agents propose; separate code judges:** measurement, verdicts, completion, and promotion stay structurally outside what a run's own worker/advisor agents can write, read, or load.
- **No default research caps:** no hidden turn, submission, time, or spend limits unless explicitly configured — only safety circuit breakers that pause broken infrastructure or oscillating loops.
- **NATS JetStream + Sans-I/O everywhere:** pure deterministic TypeScript core (`(state, event, now) => { state, effects }`) decoupled from network, database, process, and clock I/O; thin edge adapters handle NATS, PostgreSQL 18, HTTP/MCP, and OS processes.
- **Delete `rig` completely:** a **run** owns its agents, models, and compute share; **machines & devices** (`machine › device`) are a shared pool allocated whole, in turns, or shared. Control owns Door, Record, Agents, and Scheduler; machine runners are thin hardware-only NATS workers with no supervisor, no local ledger, and no model credentials.
- **`libfx` (`fx.sh`) core agent loop:** single built-in runtime behind one `harness-*` seam; external coding CLIs (**Claude Code**, **Agy**, Codex, Pi) ship as optional post-MVP `harness-*` plugins.
- **One surface parity (API/MCP-first) + shared UI library:** one typed `core/api` action registry auto-generates REST, MCP, typed client, CLI, and reference docs — zero API-only / UI-only / MCP-only splits. Thin React 19 / Vite / Tailwind 4 / Radix / Geist app (`packages/ui`) consumes only the typed client and shares `packages/design-system` with `fxbot` (`0.12.0`+).
- **Clarity-first UX:** clean white & black `fxbot.sh` OKLCH neutral surfaces (`#ffffff`/`#fafafa` light, `#0a0a0a`/`#171717` dark) with restrained Thermite flame accents (`#c2410c` / `#fb923c`), **tight, refined `4px / 6px / 8px` corner geometry (Linear / Vercel / `fxbot.sh` precision), and zero `16px` bubble cards or `999px` pill/badge soup** (flat `1px` hairlines, natural circular `6px` status dots + semantic text on transparent backgrounds instead of pastel capsule pills; warm-paper/warm-stone palette explicitly retired — owner direction, 2026-11-28) — system light/dark, `390px` mobile, catalogue-driven provider setup (allowing LAN HTTP local-LM servers out of the box), and clean core nav (**Home / Needs you, Compute, Knowledge, Campaigns, Setup**; **Thermy** later as a plugin).
- **Configurable full owner delegation (no hardcoded owner-only walls):** `PolicyGrant` lets the owner delegate **100% end-to-end campaign operations** (including promotions, compute, settings, and closures) to an operator or external orchestrator agent, while internal run workers/advisors remain structurally walled from the Door and Judge.
- **Effortless onboarding & machine join:** `< 2 min` one-command install (`setup.sh` + host `thermite` CLI), 3-step first-run UI with bundled `matmul-cpu` sample, minimal 7–12 line `thermite.yaml`, and one-command `herdr`/`rex`-style `thermite join` over NATS.
- **Git auto-sync, built-in Live, WebRTC pairing & JSONL distillation:**
  - Configurable per-campaign Git auto-sync on champions + fast incremental `thermite pull <run>` (replacing giant export tarballs and manual `.patch` shuffling).
  - Built-in per-run `live` toggle projecting sanitized events onto NATS for `live-publish` / `thermite live` (replacing multi-agent folder-sync deployments).
  - Remote encrypted WebRTC pairing (`web-pairing` / `web.usethermite.com`) with zero VPN or port forwarding; first-class fine-tuning JSONL distillation (`distill-jsonl`) for redacted SFT, preference-pair, and trajectory exports.
- **v0.2 reliability lessons & lean repo checks:** Sans-I/O circuit breakers (`3` infra crashes, `5` identical invalid builds, first-class `rejudge`, `2` invalid planner epochs failover, `3`-round research `(decision, certainty)` oscillation freeze), host-proportional limits, `-pgid` timeout kills, interleaved A/B + B/A + GPU-drain checks, narrowed non-blocking approvals + auditor timeout, event-driven advisors injecting scoped `AVOID` directives, and `< 2 min` pre-commit checks (dropping `--lower` baseline ratchets, forced file-split traps, and CSS-ban tests).

---

## 2. Goal 0 Recommended Technical Foundations

### 2.1 NATS JetStream + Sans-I/O Core, Unified API, Policy & Plugins ([`goal-0/sansio-nats-contract.md`](goal-0/sansio-nats-contract.md))
- **3 JetStream streams + 2 ephemeral Core NATS subjects:**
  - `EVENTS` (`t.run.<run>.ev.<kind>`, `t.run.<run>.attempt.<stage>`, `t.run.<run>.need.<state>`, `t.machine.<machine>.ev.<kind>` — `O(runs)` subject cardinality, `s2`, `discard: new`, `max_age: 0`).
  - `JOBS` (`t.machine.<machine>.job.{dispatch,result}` — `workqueue`, `< 1 MiB` payloads, Control authenticated Git-HTTP commit fetch, `7d` dedup).
  - `LIVE` (`t.run.<run>.live.<source>`, `t.machine.<machine>.job.<job>.live`, `t.need.<need>.live`, `t.live.<run>.<channel>` — 1 h / 256 MiB rolling; `t.live.<run>.>` populated only when `run.live === true`).
  - Core NATS: `t.machine.<machine>.hb` (5 s heartbeats) and `t.machine.<machine>.cancel` (`-pgid` kill). Ed25519 NKey principals across two NATS accounts enforce strict isolation (`THERMITE`: `control`, `runner:<m>`, `live-reader`, `backup`; `SYS`: `system`).
- **Four minimal contracts in `packages/core`:** pure `reduce(state, event, now)` (`21` core `DomainEvent`s, `8` `Effect`s, zero I/O imports); `core/api` `ActionDef` registry generating REST, policy-filtered MCP, typed `fetch` client, CLI, and docs; `PolicyGrant` profiles (`viewer`, `operator`, `autonomous_delegate`, `owner`); and `fxbot`-aligned `PluginApi` (`provide`/`need`, `onEvent`, `registerActions`, `route`, `socket`, `callAction`, `register{Harness,Device,Compute,Wall,Judge}`, `postgres.js` `PluginSql`).

### 2.2 `libfx` Agent Loop, Packaging & `harness-*` Seam ([`goal-0/libfx-audit.md`](goal-0/libfx-audit.md))
- **Runtime & Option C (Hybrid) packaging:** drive `libfx` via **`createFxEngine({ persistence })`** (~120 LOC Postgres journal/checkpoint adapter + NATS `LIVE` stream), avoiding `createFxAgent` / `@workflow/world-postgres`. Wrap `libfx` inside Thermite (`packages/harness-libfx`, ~750–900 LOC) + port ~271 LOC pure OAuth helpers + consume `fxbot`'s `providers-registry.json` schema; do **not** block Goal 1 on extracting `@fxbot/agent-core` from `fxbot`'s 9,112-LOC DB-coupled SDK.
- **Close 5 verified `libfx@0.0.16` edge gaps (~500 LOC in `options.fetch` + `hooks`):** synthetic-loopback LAN HTTP rewrite (~15 LOC); `hooks.onEvent` TTFT/call-ms + ~60 LOC SSE usage scanner (fixes dropped `cached_tokens`/`cache_write_tokens`/`reasoning_tokens` on custom providers); ~250 LOC Anthropic Chat-Completions-to-Messages caching translator + `reasoning_effort` injection; synchronous turn/token/wall limits + `stallGuard`; and 60 KiB UTF-8 host tool truncation (avoids `libfx`'s 64 KiB hard fail).
- **One `HarnessPlugin` / `HarnessSession` contract (`packages/core/src/plugin/harness.ts`):** gated by one ~150 LOC scripted HTTP/SSE conformance suite shared by `harness-libfx` and later `harness-claude`/`agy`/`codex`/`pi`.

### 2.3 Shared Design System Sync ([`goal-0/design-system-sync.md`](goal-0/design-system-sync.md))
- **One workspace package (`packages/design-system/`), source-exported `.ts`/`.tsx`:** move to root npm workspaces (deleting `web/package-lock.json` and `scripts/design-system/link.mjs`) with clean subpath exports (`./primitives`, `./parts`, `./chat`, `./providers`, `./provider-logos`, `./editor`, `./theme/*`) and optional peer deps (`9` `prosemirror-*`, `streamdown`, `@shadcn/react`, `qrcode-generator`) so unused modules cost `0 KB`.
- **Brand-vs-semantic split & `fxbot` `0.12.0` sync:** split `theme.css` into `theme/base.css` (20 semantic status tokens + `.gutter`/`[data-beside]`/`.plugin-icon`) + thin presets (`src/theme/presets/thermite.css` ~70 LOC, `src/theme/presets/fxbot.css` ~45 LOC); de-brand 8 Thermite part files (`brand`/`art` props); sync 17 stock `radix-nova` primitives (12 core + 5 chat/trace; 26 total), `ResizeGutter`/`BesidePanel`/`SettingsShell`/`ResponsiveDialog`/`ModelCombobox`/`TraceSteps`, and Vite `lucideIcons()`.
- **Replace CSS-ban bureaucracy:** delete `tests/web/design-system.test.ts`, `tests/web/brand.test.ts`, and `design-door`/`design-own` import rules; keep workspace `tsc --noEmit` + one ~25-LOC boundary/token-parity check.

### 2.4 Knowledge Architecture ([`goal-0/knowledge-research.md`](goal-0/knowledge-research.md))
- **Two-layer PostgreSQL 18 stack (do NOT port `v0.2`'s 11,580-LOC / 67-file synchronous SQLite KB):**
  - **Core (~900–1,100 LOC, zero extra services):** normalized `kb_collections`/`kb_items`/`kb_versions`/`kb_chunks`/`kb_blobs`/`kb_links`/`kb_grants`/`kb_run_scopes`; content-addressed blobs (zero text duplication); async NATS-driven heading-aware parent-child chunker; dual `tsvector` (`english` + `simple`) + `pg_trgm`; O(1) empty-scope `< 1 ms` short-circuit; pooled async PG (`max >= 8`); pure Sans-I/O query parser + RRF (`packages/core/src/plugin/kb.ts`).
  - **Default semantic plugin `knowledge-semantic` (~450–650 LOC):** `pgvector` 0.8+ partial `halfvec` HNSW per `(model, dims)` + `hnsw.iterative_scan = 'relaxed_order'`, async batch embedder (`off | remote | local` `llama.cpp` `EmbeddingGemma 2`/`Qwen3-Embedding`), running on one PG image (`pgvector/pgvector:0.8.x-pg18-trixie`, PG-licensed; never AGPLv3 `pg_search`). Validate via a 1-day 60-needle / 30k & 150k-chunk benchmark before coding; defer `knowledge-bm25` (`pg_textsearch`), `knowledge-ingest-pdf`, `knowledge-contextual`, and `knowledge-graph` to optional plugins.

### 2.5 Control-Plane Isolation *(Exploration Verdict — NOT an Imposed Directive)* ([`goal-0/wasm-isolation-spike.md`](goal-0/wasm-isolation-spike.md))
- **NO-GO for full agent zones inside V8 isolates or WASM:** `libfx`'s native N-API addon cannot load in isolates/WASM; `fx-core.wasm` requires WebAssembly JSPI (`LIBFX_JSPI_UNAVAILABLE` on Node 22 LTS / V8 12.4); `isomorphic-git` + `memfs` stalls/OOMs on large C++/Zig/Rust repos; external CLIs (`claude`, `agy`) cannot run in isolates/WASM.
- **Conditional GO for zero-container Control:** keep `libfx` (native N-API, built-in shell/FS off) + sealed secrets on host Node and isolate untrusted tools/CLIs behind **`WallPlugin`** (`registerWall` + active `selfTest()`): **Tier 1 `wall-tools`** (path-jailed `git worktree` + structured file tools, zero OS shell), **Tier 2 `wall-os`** (Linux `bwrap`+Landlock+seccomp / macOS `Seatbelt` + host egress proxy), and optional **Tier 3 plugins** (`wall-container` rootless Podman/Docker; post-MVP `wall-microsandbox` on `libkrun`). Compute runners stay bare metal / VM / container (`wall-container` default in `v1.0`).

### 2.6 Onboarding, Machine Join, Campaign DX & `v1.0` Cut Line ([`goal-0/onboarding-and-mvp.md`](goal-0/onboarding-and-mvp.md))
- **Install & join:** `curl -fsSL https://usethermite.com/setup.sh | sudo bash` (`< 2 min`) deploys a 3-service Compose stack (`control`, `nats`, `db`, ~55 lines vs. v0.2's 547) + host `thermite-runner.service`, systemd boot + `thermite-control.path` atomic rollback updates, and a 3-step first-run UI with bundled 60 s `matmul-cpu`. `thermite join <url> --token <tok>` enrolls any remote machine in `~30 s` (non-destructive preflight before token burn, `device-*` probe, Ed25519 NKey, TLS `:4222` + `wss://<control>/nats`).
- **Cleanroom `v1.0` cut (~10–15k LOC vs. v0.2's ~220k LOC):** dedicated `v1` branch (`main` stays `v0.2.x`); ships hill-climb + goal + research on `libfx` + NATS Sans-I/O + `device-cpu`/`device-cuda` + unified API/MCP/CLI + core UI + core PG 18 FTS Knowledge + bundled `git-sync` (`push | tag | none`). External harnesses, macOS Metal/Vulkan/ROCm, cloud/cluster compute, `web-pairing`, `live-publish`, `distill-jsonl`, `knowledge-semantic`, `thermy`, and `sql-explorer` ship as post-MVP plugins.

---

## 3. Owner Calls — All 16 Locked (2026-11-28)

All 27 open questions across the 6 spikes were deduplicated into **16 decisions** and locked by the owner on `2026-11-28`.

### Core, Repo & Data Stack

1. **`[Decided]` Cleanroom git home** ([`onboarding-and-mvp.md`](goal-0/onboarding-and-mvp.md#open-owner-calls-decide-before-goal-1))
   - *Decision:* **Dedicated `v1` branch in this repo** — preserves `packages/design-system/`, `docs/plan/v1/`, `LICENSE`, `SECURITY.md`, `CREDITS.md`, `.gitleaks.toml`, and `scripts/checks/public.mjs`; `main` stays `v0.2.x` until `v1.0.0` `-s ours` cutover.

2. **`[Decided]` PostgreSQL driver & default PG 18 image** ([`sansio-nats-contract.md`](goal-0/sansio-nats-contract.md#6-open-owner-calls-goal-0-decisions), [`knowledge-research.md`](goal-0/knowledge-research.md#7-open-owner-calls-4-crisp-decisions))
   - *Decision:* **`postgres.js` + `pgvector/pgvector:0.8.x-pg18-trixie`** — verbatim `fxbot` plugin-API parity, zero overhead when `vector` is off, and zero DB image swap when enabling `knowledge-semantic`.

3. **`[Decided]` `libfx` pin version & Option C hybrid packaging** ([`libfx-audit.md`](goal-0/libfx-audit.md#5-open-owner-calls-goal-0-decisions))
   - *Decision:* **Option C Hybrid + evaluate/pin `libfx@0.0.18` in Goal 1** — wrap `libfx` directly in `packages/harness-libfx`, sync `fxbot`'s `providers-registry.json` + ~271 LOC pure OAuth helpers, and do not block Goal 1 on extracting `@fxbot/agent-core`.

4. **`[Decided]` Direct Anthropic caching shim & compaction scope in `v1.0`** ([`libfx-audit.md`](goal-0/libfx-audit.md#5-open-owner-calls-goal-0-decisions))
   - *Decision:* **Ship the ~250 LOC Anthropic Messages caching/thinking translator in `v1.0`** (85%+ token savings on API keys) + `libfx` auto-compaction (metered via `hooks`) & 60 KiB tool cap; **defer custom `compactAt` rollover** until needed.

### Control-Plane Isolation & Runners

5. **`[Decided]` Control-plane default wall & virtual bash** ([`wasm-isolation-spike.md`](goal-0/wasm-isolation-spike.md#open-owner-calls))
   - *Decision:* **Ship `wall-tools` (zero-dep shell-free default) WITH virtual bash (`bashkit-wasm`/`just-bash`) + `wall-os` (opt-in OS sandbox for local shell / external CLI harnesses) in `v1.0`**, so shell-free workers still get piped `grep`/`awk`/`sed` locally.

6. **`[Decided]` `wall-os` OS coverage & `wall-microsandbox` timing** ([`wasm-isolation-spike.md`](goal-0/wasm-isolation-spike.md#open-owner-calls))
   - *Decision:* **Include `wall-microsandbox` (`libkrun` microVM) in `v1.0` day one** alongside `wall-os` (Linux `bwrap`+Landlock+seccomp / macOS `Seatbelt` + `wall-container` fallback when `/dev/kvm` is absent) for hardware-virtualized isolation from launch.

7. **`[Decided]` Runner networking & Git artifact delivery** ([`onboarding-and-mvp.md`](goal-0/onboarding-and-mvp.md#open-owner-calls-decide-before-goal-1), [`sansio-nats-contract.md`](goal-0/sansio-nats-contract.md#6-open-owner-calls-goal-0-decisions))
   - *Decision:* **Ship `wss://<control>/nats` (proxied on `:8800`) alongside direct TLS `:4222` + authenticated Git-HTTP commit fetch in `v1.0`**; keep NATS leaf/Object-Store blobs optional inside `compute-*` plugins.

8. **`[Decided]` Native macOS runner (`launchd` + `device-metal`) timing** ([`onboarding-and-mvp.md`](goal-0/onboarding-and-mvp.md#open-owner-calls-decide-before-goal-1))
   - *Decision:* **Pull `launchd` + `device-metal` (Apple Silicon / MLX) into `v1.0` day one** so Apple Silicon MLX campaigns run natively from launch without waiting for `v1.1`.

### Policy, Plugins & Git Sync

9. **`[Decided]` `git-sync` placement & `git.onChampion: pr` timing** ([`sansio-nats-contract.md`](goal-0/sansio-nats-contract.md#6-open-owner-calls-goal-0-decisions), [`onboarding-and-mvp.md`](goal-0/onboarding-and-mvp.md#open-owner-calls-decide-before-goal-1))
   - *Decision:* **Bundled default-on `git-sync` plugin on `PluginApi` supporting all four modes (`push | pr | tag | none`, GitHub PRs first) in `v1.0` day one** (dogfoods `PluginApi` and delivers PR sync at launch).

10. **`[Decided]` First-run loopback auth & `autonomous_delegate` ceiling** ([`onboarding-and-mvp.md`](goal-0/onboarding-and-mvp.md#open-owner-calls-decide-before-goal-1), [`sansio-nats-contract.md`](goal-0/sansio-nats-contract.md#6-open-owner-calls-goal-0-decisions))
    - *Decision:* **Step 1 owner account (username + password cookie, plus optional `THERMITE_NO_AUTH_LOOPBACK=1` for dev)**, with `autonomous_delegate` granting 100% campaign/promotion/compute/settings/`terminal:input` + installed campaign plugin actions and excluding only `plugins:manage` & `tokens:manage` by default (still grantable via custom `PolicyGrant`).

11. **`[Decided]` Third-party `registerJudge` execution model** ([`sansio-nats-contract.md`](goal-0/sansio-nats-contract.md#6-open-owner-calls-goal-0-decisions))
    - *Decision:* **In-process for `v1.0`** (gated by owner-only `plugins:manage` + A/A calibration proof + `{ judgePlugin, judgeVersion }` verdict attribution); add optional subprocess isolation later if needed.

### Knowledge & Shared UI Library

12. **`[Decided]` Knowledge default embedder profile** ([`knowledge-research.md`](goal-0/knowledge-research.md#7-open-owner-calls-4-crisp-decisions))
    - *Decision:* **Core PG 18 FTS + `pg_trgm` default (`embedder: off` on minimal install)** with a 1-click UI toggle / `--with-semantic` flag to enable `knowledge-semantic` (`local` ~450 MB or `remote`).

13. **`[Decided]` Knowledge scope: compaction transcripts & shared collections** ([`knowledge-research.md`](goal-0/knowledge-research.md#7-open-owner-calls-4-crisp-decisions))
    - *Decision:* **Exclude compaction transcripts from default `kb_search`** (browsable by kind / `include_transcripts: true`) and **support `kind: 'campaign' | 'shared'` collections in Core schema from day one (~15 LOC)**.

14. **`[Decided]` Shared UI package name, palette, tight `4px / 6px / 8px` geometry & per-preset scale** ([`design-system-sync.md`](goal-0/design-system-sync.md#5-open-owner-calls))
    - *Decision:* **Workspace package name `@iammrduncan/magnesium`** (design system name: **Magnesium**, inside `packages/design-system/`, to be adopted later by `fxbot` in place of its own) + **clean white & black `fxbot.sh` OKLCH neutral surfaces (`#ffffff`/`#fafafa` light, `#0a0a0a`/`#171717` dark) with restrained Thermite flame accents (`#c2410c` / `#fb923c`), tight refined `4px / 6px / 8px` radii (`--radius: 0.375rem`, `--r-sm: 4px`, `--r-md`/`--r-lg: 6px`, `--r-xl`..`--r-3xl: 8px`, `--r-4xl: 4px`), and zero `16px` bubble cards or `999px` pill/badge soup** (retiring both the warm-paper/warm-stone palette and bubbly rounded capsule soup — owner direction, 2026-11-28) + **per-preset CSS variables** (`thermite.css` keeps tight `4px/6px/8px` radii, `--font-weight-medium: 600` & `36px`/`h-9`; `fxbot.css` keeps its proportional radius scale, `500` weight & `32px`/`h-8`).

15. **`[Decided]` Provider logos bundle (`./provider-logos`, 183 SVGs / 274 KB)** ([`design-system-sync.md`](goal-0/design-system-sync.md#5-open-owner-calls))
    - *Decision:* **Include lazy-loaded `./provider-logos` chunk in `@iammrduncan/magnesium`** with full `CREDITS.md` + `licenses-styles.md` attribution.

16. **`[Decided]` PWA (`VitePWA`) timing & gallery deployment** ([`design-system-sync.md`](goal-0/design-system-sync.md#5-open-owner-calls))
    - *Decision:* **Inline splash + safe-area insets + `interactive-widget=resizes-content` in `v1.0`**, **`VitePWA` with `web-pairing` (`v1.2`)**, and **dev-only Magnesium gallery (`npm run design:dev`, not served by production Control)**.

---

## 4. Post-Goal-0 Owner Decisions: P2P Runners (2026-12-01)

Owner Gate 5 `/grill-me` sign-off on `2026-12-01` locked all 8 architectural, UX, and sequencing calls for **P2P Runners** under Goal 11 (`REQ-047`–`REQ-050`, captured in [`goal-0/p2p-runners-research.md`](goal-0/p2p-runners-research.md), [`phases/_completed/p2p-runners.md`](phases/_completed/p2p-runners.md), and [`mockups/_completed/p2p-runners.html`](mockups/_completed/p2p-runners.html)):

- **Zero user data through Thermite's servers (hard boundary):** The signaling relay exchanges only ephemeral `<= 4 KiB` ICE/SDP handshake offers (`60s` in-memory TTL, zero disk persistence) and drops out of the path as soon as direct P2P ICE connects. **Zero TURN or media/data relay** is ever hosted on Thermite infrastructure. On strict symmetric NATs where direct UDP hole-punching fails, runners fail loudly and fall back strictly to user-controlled paths (Direct Network / WSS, Tailscale / WireGuard, or an optional user-owned `TURN_URL`).
- **Two distinct transport orderings (never conflated):**
  1. **Runtime / Auto-Selected Transport Preference (when connecting):** `Direct NATS over network (TLS :4222 / WSS :8800/nats)` **>** `NATS over WireGuard / Tailscale` **>** `NATS over WebRTC DataChannel (P2P)`.
  2. **Onboarding "Easiness" Default (UI "Add machine" Easy Button):** `NATS over WebRTC DataChannel (Auto / P2P, default)` **>** `Direct NATS over network` **>** `NATS over WireGuard / Tailscale (Advanced)`.

### Gate 5 Owner Calls — All 8 Locked (2026-12-01)

1. **`[Decided]` Two separate plugins sharing only the external stateless signaling protocol** ([`phases/_completed/p2p-runners.md`](phases/_completed/p2p-runners.md) §0 & §5)
   - *Decision:* **`plugins/p2p-webrtc` (`plugin_p2p_webrtc`) is runner-only** (zero browser passkeys, `VitePWA`, or browser HTTP proxy inside it), and **`plugins/web-pairing` (`plugin_web_pairing`) stays a separate plugin** for Goal 11 browser remote access (`web.usethermite.com`) + `VitePWA` (`REQ-041`). Both share **only** the external stateless signaling protocol. Keep the tiny additive `viaWebPairing?: boolean` Door seam (`DoorAuth` / `DoorContext` on REST + `POST /mcp`) so when `plugins/web-pairing` is installed, remote paired browsers receive `403 FORBIDDEN` on `p2p.*` admin actions (`p2p.create_pair_token`, `p2p.revoke_peer`, `p2p.configure_network`).

2. **`[Decided]` Default-on hosted stateless signaling on the `fxbot` free Cloudflare Worker relay pattern** ([`phases/_completed/p2p-runners.md`](phases/_completed/p2p-runners.md) §5, [`p2p-runners-research.md`](goal-0/p2p-runners-research.md) §5)
   - *Decision:* **Default `wss://signal.usethermite.com` enabled out of the box**, implemented on the **same free Cloudflare Worker / Durable Object stateless web signal relay pattern used in `fxbot`** (`<= 4 KiB` max frame cap, `60s` RAM TTL, zero disk persistence, zero TURN, zero user data relayed), paired with a 1-click self-hosted signaling URL override in **Setup › P2P Runners** (`p2p.configure_network`) and an open-source self-hostable reference relay.

3. **`[Decided]` Node 22 WebRTC library — 1-day pre-build benchmark gate first** ([`phases/_completed/p2p-runners.md`](phases/_completed/p2p-runners.md) §1 & §5, [`p2p-runners-research.md`](goal-0/p2p-runners-research.md) §3)
   - *Decision:* **Run the 1-day pre-build benchmark gate first; default to pure-TS MIT `werift`** if it clears `>= 10 MiB/s` LAN Git fetch, `< 100 ms` heartbeat jitter, and `< 64 MiB` RSS/peer; otherwise **swap cleanly to `node-datachannel` (MPL-2.0)** behind `PeerConnectionAdapter`.

4. **`[Decided]` Git fetch over WebRTC — local `127.0.0.1` loopback HTTP bridge** ([`phases/_completed/p2p-runners.md`](phases/_completed/p2p-runners.md) §1 & §5, [`p2p-runners-research.md`](goal-0/p2p-runners-research.md) §2.3)
   - *Decision:* **Local `127.0.0.1` loopback HTTP bridge on the runner over a `git-http` DataChannel** — reuses 100% of Control's `packages/control/src/git-http.ts`, `thm_git_*` job tokens, and `packages/runner/src/git-fetch.ts` with a `~5 LOC` `forceControlGitProxy` override in `packages/runner/src/worker.ts`.

5. **`[Decided]` Symmetric-NAT fallback policy — fail loudly + optional user-owned `TURN_URL`** ([`phases/_completed/p2p-runners.md`](phases/_completed/p2p-runners.md) §5, [`p2p-runners-research.md`](goal-0/p2p-runners-research.md) §5.2)
   - *Decision:* **Fail loudly by default** with a plain-English zero-data-relay diagnostic + copyable private fallback commands (`--via tailscale`, `--via wireguard`, Direct WSS) **AND** support an optional, strictly **user-owned** `TURN_URL` configured in **Setup › P2P Runners** (disabled by default; **never** Thermite-hosted TURN).

6. **`[Decided]` Phase B WireGuard non-root behavior — print scoped `/32` config & fail cleanly** ([`phases/_completed/p2p-runners.md`](phases/_completed/p2p-runners.md) §5, [`p2p-runners-research.md`](goal-0/p2p-runners-research.md) §6.2)
   - *Decision:* **Write the `0600` scoped `/32` peer config, print exact `sudo wg-quick up thermite0` steps, and fail cleanly on non-root hosts** (recommending Tailscale userspace mode or Phase A WebRTC P2P instead — zero bundled native VPN binaries).

7. **`[Decided]` `Add machine` UX — Setup hostnames + `Fresh machine (curl | bash)` default / `CLI installed` toggle** ([`phases/_completed/p2p-runners.md`](phases/_completed/p2p-runners.md) §3 & §5)
   - *Decision:* **Setup-configured Control hostnames** (`LAN IP`, `Public / Reverse Proxy`, `Tailscale / WireGuard`, `Localhost` + auto-detect via `p2p.status` / `p2p.configure_network`) live in **Setup › P2P Runners**. **Compute › Add machine (Easy default)** auto-fills those configured addresses into `thm_pair_v1_...` and presents a compact 2-way toggle: **`Fresh machine (curl | bash)` [default]** (`curl -fsSL https://usethermite.com/join.sh | bash -s -- --pair thm_pair_v1_...`, backed by `join.sh` `--pair <tok>` / `THERMITE_PAIR_TOKEN`, `~15 LOC`) vs. **`CLI installed`** (`thermite join --pair thm_pair_v1_...`), plus a read-only summary of auto-filled Setup endpoints (`Edit hostnames →` link) and one quiet live status line (`Waiting for machine to connect…`) — zero in-modal simulator.

8. **`[Decided]` Build sequencing & Gate 5 sign-off (`2026-12-01`)** ([`phases/_completed/p2p-runners.md`](phases/_completed/p2p-runners.md) §5)
   - *Decision:* **Gate 5 Approved (`2026-12-01`) for Phase A + Phase B** — build and verify **Phase A** (`plugins/p2p-webrtc` + Cloudflare Worker stateless signal relay + `join.sh --pair`) first, then **Phase B** (`plugins/net-wireguard`) back-to-back.

---

## 5. Post-Goal-0 Owner Decisions: Generic Core Artifact Staging & Optional ML Models Plugin (2026-12-05)

Owner Gate 5 sign-off on `2026-12-05` locked all 8 architectural, security, storage, and UX calls for the **Generic Core Pluggable Artifact Staging System** and bundled optional **`plugins/machinelearning-models`** (`REQ-072`–`REQ-075`, captured in [`phases/_completed/machinelearning-models-plugin.md`](phases/_completed/machinelearning-models-plugin.md) and [`mockups/_completed/machinelearning-models-plugin.html`](mockups/_completed/machinelearning-models-plugin.html)):

### Gate 5 Owner Calls — All 8 Locked (2026-12-05)

1. **`[Decided]` Expand `PLUGIN_UI_SLOTS` (`8 → 11`) + add Core `#/compute/:machineId` Machine Detail page** ([`phases/_completed/machinelearning-models-plugin.md`](phases/_completed/machinelearning-models-plugin.md) §3.4 & §5)
   - *Decision:* **Expand `PLUGIN_UI_SLOTS` from `8 → 11`** with strictly domain-agnostic names (`runtime.artifacts`, `compute.machine.summary`, `compute.machine.detail`), add Core **`#/compute/:machineId`** (`MachineDetailView`), and update `design-plan.md`, `process.md` Red Line #1, and `AGENTS.md` in the same commit. Keeps `ComputeView` list cards clean (at most a 1-line summary per plugin) while hosting wall proofs, devices, OCI cache, artifact storage mode, and full plugin inventories on the dedicated Machine Detail page.

2. **`[Decided]` Core `RUNTIME_MOUNT_PREFIXES` back-compat + neutralized copy + provider-registered prefixes** ([`phases/_completed/machinelearning-models-plugin.md`](phases/_completed/machinelearning-models-plugin.md) §0.3 & §5)
   - *Decision:* **Keep `/models/` accepted in `RUNTIME_MOUNT_PREFIXES`** for `REQ-069` backwards compatibility while single-sourcing the prefix list from `@thermite/core/api`, neutralizing all Core UI/bootstrap copy and placeholders to `/artifacts/` and `/data/`, and allowing `RuntimeArtifactProvider` plugins to declare additional safe mount prefixes.

3. **`[Decided]` Bundled default-OFF plugin distribution + toggleable left-nav visibility (`showNavItem`)** ([`phases/_completed/machinelearning-models-plugin.md`](phases/_completed/machinelearning-models-plugin.md) §3.3 & §5)
   - *Decision:* **Ship `plugins/machinelearning-models` bundled under `plugins/` and default-OFF** (`0` processes, timers, DB tables, sockets, and UI bundle bytes when disabled). When enabled, `showNavItem` defaults to `true` and can be toggled off in `Setup › ML Models` (backed by reactive `PluginTabSpec` nav visibility in Core) while keeping `Open Models catalog →` (`#/plugins/ml-models`) 1 click away.

4. **`[Decided]` Isolated artifact cache budget (`200 GiB` default + `10 GiB` free-disk floor)** ([`phases/_completed/machinelearning-models-plugin.md`](phases/_completed/machinelearning-models-plugin.md) §3.2 & §5)
   - *Decision:* **Set `maxArtifactCacheGb` default to `200 GiB` with a `10 GiB` `minFreeDiskGb` preflight floor**, physically isolated from the `40 GiB` OCI container image cache (`runtime-cache.json`), with active-run ref-count eviction protection (`PreparedRuntime.release()` fixed on `skipImage` paths).

5. **`[Decided]` Runner prepare broker auth (`auth: "public"` + mandatory scoped `Bearer thm_ml_*`)** ([`phases/_completed/machinelearning-models-plugin.md`](phases/_completed/machinelearning-models-plugin.md) §3.3 & §5)
   - *Decision:* **Mount `POST /v1/plugins/machinelearning-models/broker/resolve` with `auth: "public"` at Door + mandatory internal `Authorization: Bearer thm_ml_*` constant-time SHA-256 verification**, `{ jobId, machineId, artifactSlugs, commitShas }` scope binding (15-min TTL, revoked before offline wall entry), `assertNotInternalCaller`, per-token rate limit, and audit logging — keeping raw `hf_*` tokens strictly inside Control (`auth: "owner"` `isOwnerSessionAuth` + AES-256-GCM `thermite_secrets`).

6. **`[Decided]` Generic `JobKind: "artifact_op"` on existing NATS `JOBS` workqueue** ([`phases/_completed/machinelearning-models-plugin.md`](phases/_completed/machinelearning-models-plugin.md) §3.2 & §5)
   - *Decision:* **Add `"artifact_op"` to `JobKind` on the existing `JOBS` stream** (exposed via `PluginApi.dispatchMachineArtifactOp`), enabling pre-warm, verify, prune, scan, and storage-target updates with `0` NATS NKey ACL changes.

7. **`[Decided]` Plugin-scoped `PolicyGrant` capabilities for `ml.models.*`** ([`phases/_completed/machinelearning-models-plugin.md`](phases/_completed/machinelearning-models-plugin.md) §3.3 & §5)
   - *Decision:* **Use plugin-scoped `machinelearning-models:read` (`list`/`get`/`resolve`), `machinelearning-models:write` (`pin`/`unpin`), and `machinelearning-models:manage` (`prewarm`/`verify`/`prune`/`scan`)** via `PluginApi.registerActions` (satisfying `assertPluginCapability` while permitting `autonomous_delegate` via `plugin:*` and isolating HF token CRUD strictly behind `auth: "owner"`).

8. **`[Decided]` Dual runner artifact storage targets (`container_volume` vs. `runner_host`), editable per machine** ([`phases/_completed/machinelearning-models-plugin.md`](phases/_completed/machinelearning-models-plugin.md) §3.2 & §5)
   - *Decision:* **Default to `"container_volume"` on `--wall container` runners** (ephemeral helper container stages verified weights into engine-managed named volumes `thermite-art-*` mounted `:ro` into `--network=none` walls, writing `0` artifact files to the raw host filesystem and pruning via `volume rm`) and **default to `"runner_host"` on `--wall host` runners** (opt-in on `--wall container` for sharded host CAS dedup and bounded local `scanRoots` discovery). Editable per machine from `#/compute/:machineId` via Core `machines.set_artifact_storage` (`PATCH /v1/machines/:machineId/artifact-storage`, `compute:manage`, audited, rejecting active-job switches with `409 CONFLICT` and host-locked runners with `403 FORBIDDEN`).
