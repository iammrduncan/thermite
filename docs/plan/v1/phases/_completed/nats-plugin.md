# Bundled `nats` Core Plugin — System Metrics, Retention & Scaling Controls

**Track:** `Feature / Plugin` *(with minimal, 100% additive Core seams)*  
**Status:** `Completed & Verified (2026-12-09)` *(Gate 6 verified 2026-12-05; deployed & archived 2026-12-09)*  
**Intake (Gate 1):** Issue `#TBD` *(link before Gate 6 merge per [`process.md`](../../process.md))* · Requirements `REQ-076`–`REQ-078` *(added in [`requirements.md`](../../requirements.md) `§5.18` marked `Implemented`, immediately following `REQ-072`–`REQ-075` from [`machinelearning-models-plugin.md`](machinelearning-models-plugin.md))* · Wave / Goal `v1.1 / Bundled Core Observability & Stream-Tuning Plugin`  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/_completed/nats-plugin.html`](../../mockups/_completed/nats-plugin.html) *(interactive offline Magnesium mockup at `1440px` & `390px`, Light & Dark, 6 operational states + live `Plugin: Enabled | Disabled` toggle)* · **LOC bound:** `<= 1,800` prod LOC (`Core additive seams <= 600`, `bundled nats plugin <= 1,200`; est. `~1,592`) + `<= 850` test LOC (est. `~680`) *(excluding plugin README, `docs-catalog.ts`, `CREDITS.md`, and governance docs)*

- **Full NATS & JetStream visibility on demand (zero background polling):** Operators inspect live JetStream account/stream/consumer state (`$JS.API`), server health (`VARZ`), JetStream storage/memory ceilings (`JSZ`), connections (`CONNZ`), `THERMITE`-account subscriptions (`SUBSZ`), hardened lazy `msgs/sec` & `bytes/sec` rate deltas, and sanitized NKey principal status across REST, policy-filtered MCP, CLI (`thermite nats ...`), and UI — with honest degraded (`js_only`, `http`) and in-memory (`dev:portal`) readouts.
- **Safe, restart-persistent retention & scaling tuning:** Operators tune JetStream stream limits (`maxAgeSec`, `maxBytes`, `maxMsgsPerSubject`, `maxMsgSizeBytes`, `discard`, `discardNewPerSubject`, `duplicateWindowSec`, `compression`) using integer-second API/DB schemas, pure Sans-I/O cross-field & per-stream guardrails for `EVENTS`/`JOBS`/`LIVE`, server-side `dryRun` diff previews (`M.DiffView`), explicit NATS reset baselines, `plugin_nats.override_audit` history (alongside automatic Door `thermite_audit` rows), and boot-order-safe reconciliation so `control-bus.ts` never clobbers or truncates tuned streams on restart.
- **Zero core clutter & true zero idle cost when disabled:** Ships as a bundled core plugin on `PluginApi` mounted strictly inside its own **Setup › NATS Bus** (`setup.section`) tab — zero top-level nav additions, zero `Setup › System` coupling, zero files under `packages/ui/src/plugins/`. Disabling `nats` in **Setup › Plugins** yields `0` processes, `0` background timers, `0` `plugin_nats` schemas/tables, `0` routes/actions, and `0` UI bundle bytes.

**What prompted this:**
> "NATS is a key system to Thermite, but advanced enough that most users should not need to concern themselves with it. Make it a bundled core plugin (like `git-sync` per Decision #9) that provides: (1) full visibility over Thermite/NATS system metrics, (2) ability to configure JetStream retention policies and scaling knobs (with persistence so `control-bus.ts` doesn't clobber them on restart), and (3) zero clutter in the core UI for everyday users."

---

## 0. Core or plugin (Gate 3)

**Placement:** `Plugin (nats)` — bundled core plugin at `packages/control/src/plugins/nats/` backed by a reusable bundled-plugin lifecycle registry in `packages/control/src/runtime.ts` and minimal, 100% additive Core bus/UI seams.

Why this split satisfies [`README.md`](../../README.md) §1, [`decisions.md`](../../decisions.md) §1 & Decision #9, and Core Tenet #3:
1. **Everyday users never touch NATS internals:** Every Thermite deployment runs NATS JetStream, yet 90% of Solo Builders never need `/varz`, `CONNZ`, or JetStream byte ceilings. Keeping telemetry parsing, override persistence, and the tuning UI inside a disableable `PluginApi` plugin keeps Core slim and **Setup › System** calm while ensuring first-party availability when a lab scales up.
2. **Why bundled under `packages/control/src/plugins/nats/` instead of `plugins/nats/`:** Disk plugins loaded by `loadPluginFromDisk()` (`packages/control/src/plugins/loader.ts:274`) receive `{}` as factory args and cannot receive internal Control handles (`ControlBus["natsAdmin"]` or a narrow read-only NKey principal-prefix directory). Bundling `nats` inside `packages/control/src/plugins/nats/` behind a generic bundled-plugin factory registry in `runtime.ts` injects only those narrow read/admin interfaces while preserving identical Enable/Disable/Uninstall behavior through `thermite_plugins`. *(Unlike `git-sync`, which currently loads directly into `pluginHost` with no `thermite_plugins` row and no `PluginSql` at `runtime.ts:3144-3159`, `nats` is a first-class `thermite_plugins`-tracked bundled plugin.)*
3. **Zero Core-to-Plugin-schema coupling:** Core `control-bus.ts` never reads `plugin_nats.*`. Core `provisionStreams()` only creates missing streams and merges new core subjects; the `nats` plugin reconciles `plugin_nats.stream_overrides` via its own isolated `t.sql` during `setup(t)`.

- **Smallest Core / `PluginApi` seams needed (100% additive, `0` breaking changes):**
  1. **Sans-I/O override & formatting primitives (`packages/core/src/bus/streams.ts`, `~170 LOC`):** Pure types and functions (`NormalizedStreamConfig`, `StreamOverridePatch`, `normalizeStreamSpec`, `mergeStreamOverride`, `validateStreamOverride`, `formatDurationSec`, `parseDurationSec`, `formatBytes`) importing zero `node:*` / runtime I/O (Tenet #4).
  2. **`SUBSZ` permission on `systemPrincipal()` (`packages/core/src/bus/principals.ts:101`, `~2 LOC`):** Add `"SUBSZ"` to `["RELOAD", "VARZ", "CONNZ", "JSZ", "SUBSZ"]` so `$SYS.REQ.SERVER.<id>.SUBSZ` is permitted in generated `users.conf`.
  3. **Safe `provisionStreams()`, explicit reset baselines & optional `ControlBus["natsAdmin"]` (`packages/control/src/bus/control-bus.ts`, `~185 LOC`; `packages/runner/src/nats.ts`, `~2 LOC`):**
     - `provisionStreams()` inspects via `jsm.streams.info(spec.name)` first: only `add()` on NATS `10059` (not found), and only merges missing core `subjects` on existing streams without overwriting tuned limits.
     - `streamSpecToNatsUpdateConfig(spec)` emits explicit NATS reset baselines (`max_bytes: -1`, `max_msgs_per_subject: -1`, `max_msg_size: -1`, `duplicate_window: 0`, `discard_new_per_subject: false`, `compression: "none"`) so `nats.reset_stream_config` actually clears overrides despite `jsm.streams.update()`'s `Object.assign(old.config, cfg)`.
     - Optional `ControlBus["natsAdmin"]` sub-interface (preserving all 5 existing `ControlBus` wrappers/stubs with `0` breakages!) exposing `$JS.API` + `$SYS.REQ.SERVER.<serverId>.<OP>` operations; forwarded in `runtime.ts:1270-1298` (`serverBus`) and `server.ts:312-325` (`doorBus`).
     - Explicit NATS connection `name`s (`"control"`, `"system"`, `"runner:<machineId>"`) in `control-bus.ts:184-190` and `runner/src/nats.ts:130-134`.
  4. **Bundled-plugin lifecycle registry in `packages/control/src/runtime.ts` + `handlers.ts` (`~115 LOC`):** Per-slug `bundledSeededSlugs` seeding in `thermite_settings` (`section = 'plugins_bootstrap'`), bundled lookup in `onPluginSetEnabled` / `onPluginInstall` / `onPluginUninstall` / `plugins.list` (`available[]`), lazy `createPluginSql(sql, "nats")` ONLY when enabled, and a narrow read-only principal-prefix directory callback (`{ account, role, nkeyPrefix }` — prefixes only, never seeds).
  5. **Browser-safe `ThermiteClient.callPlugin` helper (`packages/core/src/client.ts`, `~25 LOC`):** Additive helper enforcing `/v1/plugins/` prefix and mapping errors through `mapHttpError`, enabling zero-bare-import dynamic plugin UIs (`ui/client.mjs`) to invoke Door plugin actions cleanly through `window.__THERMITE_PLUGIN_RUNTIME__.client` (Tenet #2).
  6. **`SetupView` error isolation + optional wide `SettingsShell` (`packages/design-system/src/parts/settings-shell.tsx`, `~8 LOC`; `packages/ui/src/app/{plugin-bridge.ts,SetupView.tsx}`, `~15 LOC`):**
     - Wrap `SetupView.tsx:1467-1471` `activeSlot?.render(...)` in `<Bridge.PluginErrorBoundary>` (fixes an existing core bug where a crashing `setup.section` plugin white-screens all of Setup).
     - Propose additive `size?: "default" | "wide"` on `M.SettingsShell` (`"default"` = `max-w-xl` / `576px`, `"wide"` = `max-w-4xl` / `896px`) and optional `width?: "default" | "wide"` on `PluginSlotSpec` *(Gate 5 Decision #2; default `"default"` keeps all existing Setup tabs unchanged)*.
  7. **`PluginApi` compatibility:** Zero breaking changes (`packages/core/src/plugin/plugin-breaks.json` stays `[]`; `minThermite: "1.0.0"`). Reuses existing `PluginApi.registerActions`, `t.route(..., { auth: "public" })`, `PluginSql` (`plugin_nats`), and the existing `setup.section` UI slot (`PLUGIN_UI_SLOTS` stays at `11`).
- **Idle cost when disabled/uninstalled:** `0` processes, `0` background timers, `0` `plugin_nats` schemas/tables (`createPluginSql` is never called while disabled), `0` registered routes/actions, and `0` UI bundle bytes (`packages/ui/dist/` contains zero NATS plugin code; `/v1/plugins/nats/ui.js` is only mounted and fetched when enabled). Even when enabled, rate derivation (`msgs/sec`, `bytes/sec`) is computed lazily on request — `0` background polling timers.

### 0.1 Core vs. Plugin Split Matrix

| Concern | Placement | Rationale (Gate 3) |
| --- | --- | --- |
| Pure `NormalizedStreamConfig`, `validateStreamOverride`, `mergeStreamOverride`, duration/byte formatters | **Core (`packages/core/src/bus/streams.ts`)** | Pure Sans-I/O bus domain contract (`zod`-only, `0` I/O); shared by Control bus, plugin, and SDK callers. |
| `"SUBSZ"` on `systemPrincipal()`, `info()`-first `provisionStreams()`, explicit reset baselines, optional `ControlBus["natsAdmin"]`, connection `name`s | **Core (`core/bus`, `control/bus`, `runner/nats.ts`)** | Low-level NATS protocol & connection lifecycle that plugins plug into; `0` overhead when `nats` plugin is disabled. |
| Reusable bundled-plugin factory registry (`runtime.ts`, `handlers.ts`), `ThermiteClient.callPlugin`, `SetupView` `<PluginErrorBoundary>`, optional `M.SettingsShell` `size="wide"` | **Core (`control`, `core/client`, `design-system`, `ui`)** | Generic platform seams usable by any bundled or dense operator plugin; zero NATS-specific branches in Core UI or `SystemTab`. |
| `$SYS`/HTTP monitoring adapter, allowlist projector, `subsz` `THERMITE` filter, lazy rate-delta tracker, 7 `nats.*` actions, `plugin_nats` tables & boot reconciliation, zero-bare-import `ui/client.mjs` | **Plugin (`packages/control/src/plugins/nats/`)** | Optional observability & tuning workflow isolated behind `PluginApi`, `PluginSql`, and dynamic `uiEntry`; `0` cost when disabled. |

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite today — verified codebase audit

Inspected directly on branch `v1` (`thermite@1.0.0-alpha.0`):

1. **Stream contracts & restart clobbering (`packages/core/src/bus/streams.ts:28-62`, `packages/control/src/bus/control-bus.ts:148-169,243-248`):**
   - `JETSTREAM_STREAMS` defines 3 streams (`EVENTS`, `JOBS`, `LIVE`) with `MAX_JOB_PAYLOAD_BYTES = 1_048_576` (`1 MiB`). Several optional fields are left `undefined` (`EVENTS`: `maxBytes`, `maxMsgsPerSubject`, `maxMsgSizeBytes`, `duplicateWindowNs`, `discardNewPerSubject`; `JOBS`: `maxBytes`, `compression`; `LIVE`: `maxMsgSizeBytes`, `duplicateWindowNs`, `discardNewPerSubject`, `compression`).
   - `provisionStreams()` (`control-bus.ts:243-248`) runs `jsm.streams.add(cfg).catch(() => jsm.streams.update(spec.name, cfg))` unconditionally at **Step 6** (`runtime.ts:996`), masking non-exists `add()` errors AND immediately overwriting (and truncating `discard: "old"` streams) with hardcoded defaults on every Control restart.
   - `node_modules/@nats-io/jetstream/lib/jsmstream_api.js:379-380` implements `jsm.streams.update(name, cfg)` as `const old = await this.info(name); const update = Object.assign(old.config, cfg);`. Because `streamSpecToNatsConfig` (`control-bus.ts:148-169`) omits `undefined` fields, passing `JETSTREAM_STREAMS.EVENTS` back to `update()` silently leaves previously set overrides (`max_bytes`, etc.) active in NATS forever.
2. **Control-plane write path & JetStream failure hazards (`packages/control/src/record/writer.ts:68-113`, `packages/runner/src/nats.ts:237-244`):**
   - PostgreSQL `thermite_events` is the sole replay source of truth (`writer.ts:91-97`). `applyOne()` commits `persistPg()` (`:105`) and mutates in-memory `state` (`:107`) **before** awaiting `forwardBusEffect()` (`bus.publishEvent` at `:75`, `bus.publishLive` at `:82-85`) and `opts.onEffect()` (`:110`). Setting a finite `maxBytes`/`maxMsgsPerSubject` on `EVENTS` while `discard === "new"`, or switching `LIVE` to `discard: "new"`, causes NATS `10077`/`10047` rejection *after* PG commits — wedging the Control plane!
   - `deploy/nats.conf:1-19` never sets `max_payload`, so `nats-server` enforces its `1 MiB` (`1_048_576`) frame ceiling. Both `encodeJobPayload` (`control-bus.ts:139`) and `publishJobResult` (`runner/src/nats.ts:239`) also hardcode `MAX_JOB_PAYLOAD_BYTES` (`1 MiB`).
   - `control-bus.ts:251-256` creates `runner-<id>` consumers with `max_deliver: 10` and NATS's default `30s` `ack_wait`, while `packages/runner/src/worker.ts:655-659` acks only after `executeJob()` finishes. Meanwhile browser SSE replay uses Control's in-memory `RunLiveBuffer` (`25` turns / `256 KiB` / `64` runs, `packages/control/src/engine/live-buffer.ts:4-6`), NOT JetStream `LIVE` (`control-bus.ts:314` uses Core `nc.subscribe`).
3. **NKey principals, `$SYS`, HTTP `:8222`, and `dev:portal` (`packages/core/src/bus/principals.ts:96-103`, `packages/control/src/bus/nats-config.ts:40-90`, `deploy/compose.dev.yaml:8-12`, `.github/workflows/ci.yml:126-137`, `scripts/dev-portal.mjs:394-458`):**
   - `systemPrincipal()` (`principals.ts:101`) allows only `["RELOAD", "VARZ", "CONNZ", "JSZ"]` — `"SUBSZ"` is currently missing (asserted in `packages/core/tests/bus.test.ts:716-735`).
   - `runtime.ts:916,985` always generates and passes `systemSeed`, whereas `deploy/compose.dev.yaml:9` and `.github/workflows/ci.yml:130` run `nats-server -js -sd /data -m 8222` without `users.conf` or `system_account: SYS`, so `$SYS` fails with `503 No Responders` even though `systemSeed` is present.
   - Neither `control-bus.ts:184-190` nor `runner/src/nats.ts:130-134` sets a NATS connection `name`; `nats-config.ts:44` writes `# runner:<id>` only as a config comment invisible to `/connz`.
   - `ControlBus` is wrapped/stubbed in 5 places (`runtime.ts:1270-1298` `serverBus`, `server.ts:312-325` `doorBus`, `tests/helpers/bus-test.ts:61`, `tests/p2p-host-seams.test.ts:58`, `scripts/dev-portal.mjs:393`, `scripts/checks/edit-existing-run.playwright.mjs:240`). Notably `dev-portal.mjs` sets `natsUrl: "nats://127.0.0.1:4222"` with no NATS server running.
4. **Plugin loading, `PluginSql`, `PolicyGrant`, `thermite_audit`, and Dynamic UI (`packages/control/src/runtime.ts:2945-3243`, `record/pg.ts:64-83`, `record/migrations.ts:68`, `packages/core/src/policy/{profiles,evaluate}.ts`, `packages/ui/src/{App.tsx,app/{SetupView.tsx,plugin-bridge.ts}}`, `packages/design-system/src/parts/settings-shell.tsx`):**
   - `packages/control/src/server.ts:270-471` loads `0` plugins; plugin loading lives in `packages/control/src/runtime.ts:3133-3243`. `git-sync` (`:3144-3159`) has no `thermite_plugins` row and no `PluginSql` (calling `plugins.set_enabled("git-sync", false)` returns `404 NOT_FOUND` at `handlers.ts:3413-3415`). `onPluginSetEnabled` (`runtime.ts:2975-3008`) only loads from `pluginsDir` via `loadPluginFromDisk()`, and `createPluginSql(sql, "nats")` (`pg.ts:68`) immediately executes `CREATE SCHEMA IF NOT EXISTS "plugin_nats"`.
   - `POLICY_PROFILES` (`profiles.ts:3-19`, verified by `policy.test.ts:170-220` and `portal.ts:493-504`) gives `viewer` `["runs:read", "compute:read", "settings:read"]`, `operator` adds `["runs:write", "attempts:rejudge", "compute:manage"]`, `autonomous_delegate` includes `"plugin:*"`, and `owner` has `"*"`. Neither `viewer` nor `operator` has any `nats:*` access by default; `evaluate.ts:22-28` grants `"plugin:*"` for all non-core prefixes with no verb wildcard or deny-list.
   - `DoorExecutor` (`door.ts:105-106`, `handlers.ts:3487-3493`) automatically writes `thermite_audit` rows with `(at, action, capability, principal_id, principal_kind, grant_id, ok, error_code, scope)` (`migrations.ts:68`) for every action call, with no `stream`/`diff`/`reason` columns, and has no built-in `idempotencyKey` replay store.
   - Dynamic UI plugins (`plugins/p2p-webrtc/{plugin.json,src/index.ts,ui/client.mjs}`, `plugins/net-wireguard/...`) serve zero-bare-import browser ESM at `GET /v1/plugins/<name>/ui.js` (`auth: "public"`) loaded via `App.tsx:353-386` → `plugin-bridge.ts:158-193`. `SetupView.tsx:1411-1471` mounts `setup.section` strictly as a rail tab in `M.SettingsShell` (`max-w-xl` = `576px`, `settings-shell.tsx:101-102`) — NOT inline inside `SystemTab()` (`SetupView.tsx:1350-1400`) — and currently lacks `<PluginErrorBoundary>` around `activeSlot?.render(...)`.
   - `packages/cli/src/plugins.ts:59-189` automatically discovers plugin actions via `/v1/catalog.json` as `thermite nats <subcommand> [<stream>]` (and `thermite plugin nats.<verb> [<stream>]`). `scripts/generate-api-docs.mjs:14,300-302` generates `docs/reference/api-mcp-cli.md` strictly from `CORE_ACTIONS`.

### 1.2 Prior art comparison (verified public URLs & licenses for `CREDITS.md`)

| Work | By | License | Key Mechanism Studied | Trade-off / How Thermite Adapts It |
| --- | --- | --- | --- | --- |
| [`nats-server`](https://github.com/nats-io/nats-server) & [NATS Docs](https://docs.nats.io) *(already in `CREDITS.md:246,304`)* | The NATS Authors (CNCF) | Apache-2.0 | `$SYS.REQ.SERVER.<id>.{VARZ,JSZ,CONNZ,SUBSZ}` (`{ server, data, error }` envelope, 1 MiB `$SYS` limit), HTTP `:8222` monitoring, JetStream `$JS.API` stream update/purge semantics, `max_payload` ceiling. | Primary `$JS.API` over `nc` + `$SYS.REQ.SERVER.<id>.<OP>` over `sysNc`, with SSRF-pinned HTTP fallback on `$SYS` failure; allowlist-projected payloads only. |
| [`nats.js`](https://github.com/nats-io/nats.js) (`@nats-io/{jetstream,nats-core,transport-node}`) & [`nkeys.js`](https://github.com/nats-io/nkeys.js) *(already in `CREDITS.md:319-320`)* | The NATS Authors | Apache-2.0 | `jsm.getAccountInfo()`, `jsm.streams.info()`, `jsm.consumers.list()`, `jsm.streams.update()` (`Object.assign(old.config, cfg)` merge behavior). | Emit explicit reset baselines on `update()` and bound raw `$JS.API.STREAM.INFO.<name>` subject paging instead of unbounded `jsm.streams.info({ subjects_filter: ">" })`. |
| [`natscli`](https://github.com/nats-io/natscli) | The NATS Authors | Apache-2.0 | `nats server report`, `nats stream info`, `nats stream edit` operator mental model separating Overview, Streams/Consumers, and mutable vs. immutable stream config. | Mirrors the 3-view operator workflow (`Overview`, `Streams & Consumers`, `Retention & Scaling`) inside **Setup › NATS Bus** with strict Thermite invariants and dry-run diffs. |
| [`NUI`](https://github.com/nats-nui/nui) | NATS NUI Authors | Unlicense | Browser/desktop GUI layout for JetStream streams, consumer lag inspection, and connection/subscription browsing. | Adopts calm tabular inspection of stream state, consumer delivery config (`ack_wait`, `max_deliver`), and filtered subscriptions without adding a standalone broker-management app or raw message-editor clutter. |
| [`prometheus-nats-exporter`](https://github.com/nats-io/prometheus-nats-exporter) | The NATS Authors | Apache-2.0 | Monitoring endpoint mapping (`/varz`, `/jsz`, `/connz`, `/subsz`) and counter-vs-gauge separation (`in_msgs`/`out_msgs` monotonic counters). | Derives `msgs/sec` & `bytes/sec` lazily from monotonic counter deltas with server-restart guards (`{ serverId, start }`) instead of running a continuous scrape daemon. |

- **`CREDITS.md` update plan (Gate 6, same commit):** Add `natscli` (Apache-2.0), `NUI` (Unlicense), and `prometheus-nats-exporter` (Apache-2.0) to `CREDITS.md` under studied prior art; reference existing `nats-server`, `nats.js`, and `nkeys.js` entries (`CREDITS.md:246,304,319-320`). **Zero new runtime npm dependencies** are added.

### 1.3 Spikes, observed baselines & what has NOT been tested yet

- **Verified against live codebase & `@nats-io/jetstream` package (`node_modules/@nats-io/jetstream/lib/jsmstream_api.js:379-435`):**
  - Confirmed `jsm.streams.update()` merges via `Object.assign(old.config, cfg)`.
  - Confirmed `jsm.streams.info(name, { subjects_filter: ">" })` eagerly loops `while (total > have)` paginating every subject into memory regardless of caller cap.
  - Confirmed Zod `4.6.7` (`packages/core/package.json:25`) enforces `Number.isSafeInteger` in `z.number().int()`, rejecting nanosecond durations `> 104.25d`, whereas integer seconds `sec * 1e9` (`sec * 5^9 * 2^9`) remain bit-for-bit exact in IEEE-754 double up to `146.23` years!
- **Explicitly NOT tested yet (verified in Gate 6 CI against real `nats:2.15.1-alpine`, `.github/workflows/ci.yml:123-163`):**
  - Live `$SYS.REQ.SERVER.<serverId>.{VARZ,JSZ,CONNZ,SUBSZ}` response sizes and latency on NATS `2.15.1` with `users.conf` + `system_account: SYS` and `> 500` active subjects.
  - Live `jsm.streams.update()` reset-to-defaults round-trip (`max_bytes: -1`, `duplicate_window: 0`, `compression: "none"`) and `10052` cross-field checks against real NATS `2.15.1`.
  - Live HTTP `:8222` fallback against `nats-server -js -sd /tmp/nats-js -m 8222` (without `SYS` account).

---

## 2. Key takeaways

1. **Layered telemetry (`$JS.API` + `$SYS` + SSRF-pinned HTTP fallback + honest `in_memory` mode):** Always query JetStream state/config/consumers over Control's primary `nc` (`$JS.API` — works on every real NATS broker). Query server-level stats via `$SYS.REQ.SERVER.<serverId>.{VARZ,JSZ,CONNZ,SUBSZ}` (with lightweight payloads: no embedded `streams`/`consumers` on `JSZ`, `subs: 0` on `CONNZ`), automatically falling back to SSRF-pinned HTTP monitoring (`THERMITE_NATS_HTTP_URL` / `:8222`) whenever `$SYS` fails with `503 No Responders` / auth / timeout — never gating fallback on `!systemSeed`. When `bus.natsAdmin` is absent (`dev:portal`, test stubs), return `mode: "in_memory"` cleanly and never dial `127.0.0.1:8222`.
2. **Boot-order decoupling & explicit reset baselines prevent restart data loss and silent reset failure:** Core `provisionStreams()` (Step 6) switches to `info()`-first (create only on `10059`, merge only missing core subjects, never downgrading live limits). The `nats` plugin reconciles `plugin_nats.stream_overrides` via isolated `t.sql` during Step 12b `setup(t)` (restoring overrides if the NATS volume was recreated). Update configs emit explicit NATS reset baselines (`-1` / `0` / `false` / `"none"`) so `nats.reset_stream_config` genuinely clears overrides under `jsm.streams.update()`'s `Object.assign` merge.
3. **Integer-second schemas & complete cross-field/stream invariants eliminate Control-plane split-brain:** Expressing `maxAgeSec` and `duplicateWindowSec` in integer seconds avoids Zod 4's `104.25d` safe-int cliff while staying bit-for-bit exact at the NATS nanosecond boundary. Pure Sans-I/O guardrails lock `LIVE.discard = "old"`, `JOBS.discard = "new"`, `JOBS.discardNewPerSubject = true`, block `0`/`-1` bypasses, forbid finite caps on `EVENTS` while `discard === "new"`, enforce `duplicateWindowSec <= maxAgeSec` and `maxMsgSizeBytes <= server.maxPayloadBytes`, and warn honestly about immediate JetStream purge on `discard: "old"` tightening and new-blocks-only `compression`.
4. **Hardened lazy rate tracker + honest client-side session sparkline:** Zero background polling timers on Control. In-memory rate derivation uses `performance.now()`, `{ serverId, start }` reset detection, `0.5s <= dt <= 300s` clamping, counter-reset checks (`curr < prev`), and optional bounded `sampleMs: 0..2000` for one-shot CLI/MCP calls. The UI renders a client-side live session sparkline (warming on sample #1, `Auto-refresh (5s)` OFF by default).
5. **True dynamic plugin isolation & calm Magnesium UX:** Zero files in `packages/ui/src/plugins/`; `ui/client.mjs` is served at `/v1/plugins/nats/ui.js` (`auth: "public"`) and mounted exclusively in **Setup › NATS Bus** (`setup.section`), leaving **Setup › System** 100% untouched. Reusable bundled-plugin registration in `runtime.ts` ensures lazy `createPluginSql` and genuine `0` schemas/tables/routes/timers/UI bytes when disabled.

---

## 3. Contract, UX & implementation

### 3.1 Gate 1 Requirements (`REQ-076`–`REQ-078`), Scope & Non-Goals

Appended to [`docs/plan/v1/requirements.md`](../../requirements.md) (`§5.18`, marked `Implemented`, following `REQ-072`–`REQ-075` from [`machinelearning-models-plugin.md`](machinelearning-models-plugin.md)):

| ID | Wave · Goal · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-076` | `v1.1` · `Bundled Core Plugin` · `Proposed` | As a **Multi-Machine Lab Operator** or **Delegated Operator Agent**, I want a disableable bundled `nats` core plugin exposing live NATS server metrics (`VARZ`, `CONNZ`, `SUBSZ`), JetStream account/stream/consumer/subject telemetry (`$JS.API` + `JSZ`), hardened on-demand throughput rates, and sanitized NKey principal status across REST, MCP, CLI, and UI with zero background polling and honest degraded/in-memory readouts, so that I can diagnose broker lag, memory/disk usage, and runner connectivity without SSHing into the NATS host. | **Accept:** Bundled `nats` plugin registers via a reusable bundled-plugin factory registry in `packages/control/src/runtime.ts` (tracked in `thermite_plugins` with per-slug `bundledSeededSlugs`, lazy `createPluginSql` only when enabled, and `0` schemas/tables/routes/timers/UI bytes when disabled); `systemPrincipal()` adds `"SUBSZ"`; `control-bus.ts` & `runner/src/nats.ts` set explicit connection `name`s (`control`, `system`, `runner:<id>`); optional `ControlBus["natsAdmin"]` queries `$JS.API` over `nc` and `$SYS.REQ.SERVER.<id>.{VARZ,JSZ,CONNZ,SUBSZ}` over `sysNc`, falling back to SSRF-pinned HTTP (`THERMITE_NATS_HTTP_URL` / `:8222`, `redirect: "error"`, 3s timeout, 2 MiB cap) on `$SYS` `503`/auth/timeout and returning `mode: "in_memory"` (never dialing `:8222`) when no live broker exists (`dev:portal`/tests); all telemetry is allowlist-projected (never leaking `store_dir`, full NKeys, or `_INBOX.*`/`$SYS.*` subscriptions); `connections` redacts `ip`/`port` unless caller holds `nats:configure`; `consumers[]` exposes `ackWaitMs`/`maxDeliver`/`maxAckPending`; `rates` uses monotonic `performance.now()` with `0.5s <= dt <= 300s` & `{ serverId, start }` reset checks + optional `sampleMs: 0..2000`. **Parity:** `nats.{overview,streams,connections,subscriptions}` via `PluginApi.registerActions` (REST `/v1/plugins/nats/*`, policy-filtered MCP `nats_*`, `/v1/catalog.json`, CLI `thermite nats <verb> --json`, UI `setup.section`). | Owner ask (`2026-12-05`), Issue `#TBD`, [`phases/nats-plugin.md`](nats-plugin.md) |
| `REQ-077` | `v1.1` · `Bundled Core Plugin` · `Proposed` | As a **Multi-Machine Lab Operator**, I want safe, audited, restart-persistent JetStream retention and scaling configuration for `EVENTS`, `JOBS`, and `LIVE` with dry-run diff previews, hard per-stream and cross-field guardrails, and true reset-to-defaults, so that I can scale broker retention for multi-day campaigns without clobbering overrides on Control restart or wedging the Control plane. | **Accept:** Core `provisionStreams()` uses `info()`-first (create only on `10059`, merge only missing core subjects, never downgrading live limits); `streamSpecToNatsUpdateConfig` emits explicit NATS reset baselines (`-1`/`0`/`false`/`"none"`) so `nats.reset_stream_config` clears overrides despite `jsm.streams.update()`'s `Object.assign`; `nats` plugin reconciles `plugin_nats.stream_overrides` via isolated `PluginSql` during `setup(t)`; API/DB schemas use integer seconds (`maxAgeSec`, `duplicateWindowSec`); pure Sans-I/O `validateStreamOverride` in `packages/core/src/bus/streams.ts` locks `LIVE.discard = "old"`, `JOBS.discard = "new"`, `JOBS.discardNewPerSubject = true`, rejects `0`/`-1` bypasses, blocks finite `EVENTS` caps while `discard === "new"` unless switching to `discard: "old"` + `allowHistoryDiscard: true`, enforces `JOBS.maxBytes` floor (`>= 16 MiB`), enforces `duplicateWindowSec <= maxAgeSec` & `maxMsgSizeBytes <= server.maxPayloadBytes`, and emits immediate-purge & new-blocks-only warnings; mutations enforce `viaWebPairing` denial (`403`), automatic Door `thermite_audit` rows, and `plugin_nats.override_audit` persistence; `run_worker`/`run_advisor` & scoped grants stay `403 FORBIDDEN`. **Parity:** `nats.{get_stream_config,update_stream_config,reset_stream_config}` (REST/MCP/CLI/UI) + real NATS `2.15.1` CI verification. | Owner ask (`2026-12-05`), Issue `#TBD`, [`phases/nats-plugin.md`](nats-plugin.md) |
| `REQ-078` | `v1.1` · `Bundled Core Plugin` · `Proposed` | As a **Solo Builder**, I want NATS metrics and stream tuning tucked cleanly into a dynamically loaded **Setup › NATS Bus** (`setup.section`) tab with zero core nav clutter, zero `Setup › System` coupling, and crash-isolated rendering at `1440px` and `390px` in Light and Dark Magnesium themes, so that everyday workflows remain calm while full broker diagnostics are one click away when needed. | **Accept:** Zero files under `packages/ui/src/plugins/`; `packages/control/src/plugins/nats/ui/client.mjs` is zero-bare-import browser ESM served at `GET /v1/plugins/nats/ui.js` (`auth: "public"`) with `uiEntry` & `uiSlots: ["setup.section"]` in `plugin.json`; `SetupView.tsx` leaves `SystemTab` untouched (`NATS bus: h.natsUrl`) and wraps `activeSlot?.render(...)` in `<PluginErrorBoundary>`; **Setup › NATS Bus** (`id: "nats"`, `#/setup/nats`) renders `Overview`, `Streams & Consumers`, and `Retention & Scaling` using Magnesium components (client-side live session sparkline with opt-in `Auto-refresh (5s)` OFF by default, `M.DiffView` server `dryRun` preview + `reason` before `Apply`, `LIVE` vs `RunLiveBuffer` inline note, and complete Healthy/Degraded/In-Memory/Unreachable/High-Scale/Read-Only states); disabling `nats` removes the tab and loads `0` UI bundle bytes; verified in Chromium at `1440×900` & `390×844` in Light & Dark with `0` console errors, `0px` horizontal overflow, and left-border = selected only. **Parity:** `packages/control/src/plugins/nats/ui/client.mjs`, `packages/ui`, `packages/design-system`, [`docs/plan/v1/mockups/_completed/nats-plugin.html`](../../mockups/_completed/nats-plugin.html). | Owner ask (`2026-12-05`), Issue `#TBD`, [`phases/nats-plugin.md`](nats-plugin.md) |

- **In scope:** Bundled `nats` plugin (Control + dynamic `ui/client.mjs` + `plugin_nats` PG migrations + README); reusable bundled-plugin lifecycle registry in `runtime.ts`; Core `streams.ts` pure Sans-I/O override/validation/format helpers; `SUBSZ` on `systemPrincipal()`; `info()`-first `provisionStreams()` & explicit reset baselines; optional `ControlBus["natsAdmin"]`; explicit NATS connection `name`s; `ThermiteClient.callPlugin`; `SetupView` `<PluginErrorBoundary>` + optional `M.SettingsShell` `size="wide"`; real NATS `2.15.1` CI integration test.
- **Explicit non-goals (not in this phase):**
  - Multi-node NATS JetStream cluster / RAFT replica (`num_replicas`) management or leaf-node topology editor.
  - Creating or deleting custom user-defined JetStream streams, or mutating immutable stream properties (`name`, `subjects`, `retention`, `storage`).
  - Exposing `max_msgs` (total stream message count across all subjects; `maxMsgsPerSubject` + `maxBytes` + `maxAgeSec` cover Thermite's per-run/per-machine subject bounds — `max_msgs` can be added additively later if needed).
  - Editing server-level `nats.conf` settings (`max_payload`, `max_memory_store`, `max_file_store`), which require NATS server config/restart — instead, the plugin surfaces the live server ceilings (`server.maxPayloadBytes`, `jetstream.maxMemoryBytes`, `jetstream.maxStorageBytes`) so operators can see when a stream limit approaches or exceeds the server ceiling.
  - Prometheus `/metrics` scrape endpoint (operators needing Prometheus scraping can run external `prometheus-nats-exporter` or a tiny follow-up plugin).
  - Modifying `runner-<id>` consumer `ack_wait` / `max_deliver` or adding `msg.working()` heartbeats (this phase surfaces live `ackWaitMs`, `maxDeliver`, `maxAckPending` for diagnosis; runner ack-heartbeat tuning is a separate runner fix).

---

### 3.2 Core Additive Seams (Zero Breaking Changes, `plugin-breaks.json` stays `[]`)

#### 1. Pure Sans-I/O Stream Override Contract (`packages/core/src/bus/streams.ts`)

All duration inputs/outputs in API and PostgreSQL use **integer seconds** (`maxAgeSec`, `duplicateWindowSec`), eliminating Zod 4's `Number.isSafeInteger` overflow above `104.25` days in nanoseconds while converting bit-for-bit identically to nanoseconds at the NATS wire boundary (`sec * 1e9 = sec * 5^9 * 2^9`, exact in IEEE-754 double up to `146.23` years).

```ts
export type NormalizedStreamConfig = Readonly<{
  name: JetStreamName;
  subjects: readonly string[];
  retention: JetStreamRetention;
  storage: JetStreamStorage;
  discard: JetStreamDiscard;
  discardNewPerSubject: boolean;
  compression: JetStreamCompression;
  maxAgeSec: number;            // 0 = unlimited
  maxBytes: number;             // -1 = unlimited
  maxMsgsPerSubject: number;    // -1 = unlimited
  maxMsgSizeBytes: number;      // -1 = server default (bounded by server max_payload)
  duplicateWindowSec: number;   // 0 = NATS 2-minute server default (120s), NOT disabled
}>;

export type StreamOverridePatch = Readonly<{
  maxAgeSec?: number;
  maxBytes?: number;
  maxMsgsPerSubject?: number;
  maxMsgSizeBytes?: number;
  discard?: JetStreamDiscard;
  discardNewPerSubject?: boolean;
  duplicateWindowSec?: number;
  compression?: JetStreamCompression;
}>;

export type StreamConfigDiffEntry = Readonly<{
  field: keyof StreamOverridePatch;
  before: number | string | boolean;
  after: number | string | boolean;
}>;

export type ValidateStreamOverrideInput = Readonly<{
  name: JetStreamName;
  patch: StreamOverridePatch;
  currentEffective: NormalizedStreamConfig;
  currentBytes?: number;
  serverMaxPayloadBytes?: number;
  allowHistoryDiscard?: boolean;
}>;

export type ValidateStreamOverrideResult = Readonly<{
  ok: boolean;
  errors: readonly string[];
  warnings: readonly string[];
  effective: NormalizedStreamConfig;
  diff: readonly StreamConfigDiffEntry[];
}>;
```

Also exported (pure Sans-I/O):
- `normalizeStreamSpec(spec: JetStreamStreamSpec): NormalizedStreamConfig`
- `mergeStreamOverride(base: NormalizedStreamConfig, override: StreamOverridePatch): NormalizedStreamConfig`
- `validateStreamOverride(input: ValidateStreamOverrideInput): ValidateStreamOverrideResult`
- `formatDurationSec(sec: number): string` (e.g. `0 → "Unlimited"`, `3600 → "1h"`, `604800 → "7d"`)
- `parseDurationSec(raw: string): number | null` (parses `"0"`, `"unlimited"`, `"60s"`, `"15m"`, `"24h"`, `"7d"`, `"180d"`)
- `formatBytes(bytes: number): string` (`-1 → "Unlimited"`, `1048576 → "1 MiB"`, `268435456 → "256 MiB"`)

#### Canonical `JETSTREAM_STREAMS` Normalized Defaults (`packages/core/src/bus/streams.ts:28-62`)

| Field | `EVENTS` | `JOBS` | `LIVE` |
| --- | --- | --- | --- |
| `retention` *(immutable)* | `"limits"` | `"workqueue"` | `"limits"` |
| `storage` *(immutable)* | `"file"` | `"file"` | `"file"` |
| `subjects` *(immutable)* | `t.run.*.ev.*`, `t.run.*.attempt.*`, `t.run.*.need.*`, `t.machine.*.ev.*` | `t.machine.*.job.dispatch`, `t.machine.*.job.result` | `t.run.*.live.*`, `t.machine.*.job.*.live`, `t.need.*.live`, `t.live.*.*` |
| `discard` | `"new"` | `"new"` *(locked)* | `"old"` *(locked)* |
| `discardNewPerSubject` | `false` | `true` *(locked)* | `false` *(locked)* |
| `compression` | `"s2"` | `"none"` | `"none"` |
| `maxAgeSec` | `0` *(unlimited)* | `604_800` (`7d`) | `3_600` (`1h`) |
| `maxBytes` | `-1` *(unlimited)* | `-1` *(unlimited)* | `268_435_456` (`256 MiB`) |
| `maxMsgsPerSubject` | `-1` *(unlimited)* | `256` | `1_000` |
| `maxMsgSizeBytes` | `-1` *(server default)* | `1_048_576` (`1 MiB`) | `-1` *(server default)* |
| `duplicateWindowSec` | `0` *(NATS 2m default)* | `604_800` (`7d`) | `0` *(NATS 2m default)* |

#### Complete Universal, Cross-Field & Per-Stream Guardrails (Rejected `400 VALIDATION_ERROR`)

**Universal & cross-field NATS JetStream rules (evaluated on merged `effective` config):**
1. **Immutable fields:** `StreamOverridePatchSchema.strict()` rejects `name`, `subjects`, `retention`, `storage`, or unknown keys.
2. **No zero sentinels for byte/count limits:** `maxBytes === 0`, `maxMsgsPerSubject === 0`, and `maxMsgSizeBytes === 0` are rejected (`-1` means unlimited / server default; NATS normalizes `0` to `-1`, which would create UI/DB drift).
3. **`maxAgeSec` upper bound:** integer `0..315_360_000` (`0` = unlimited, up to `10y`). `duplicateWindowSec`: integer `0..2_592_000` (`0` = NATS `120s` server default, up to `30d`).
4. **Cross-field `duplicate_window <= max_age` (NATS error `10052`):** Whenever `effective.maxAgeSec > 0`:
   - Reject if `effective.duplicateWindowSec > effective.maxAgeSec` (e.g., lowering `JOBS.maxAgeSec` from `7d` to `24h` without lowering `duplicateWindowSec` in the same patch).
   - Reject if `effective.duplicateWindowSec === 0 && effective.maxAgeSec < 120` (because NATS applies its `120s` default duplicate window when `duplicate_window === 0`, which exceeds `max_age < 120s`).
5. **Cross-field `discard_new_per_subject`:** Reject if `effective.discardNewPerSubject === true && (effective.discard !== "new" || effective.maxMsgsPerSubject <= 0)`.
6. **Server `max_payload` ceiling (`serverMaxPayloadBytes`, default `1_048_576` / `1 MiB` in `deploy/nats.conf`):**
   - If `effective.maxMsgSizeBytes > 0 && serverMaxPayloadBytes !== undefined && effective.maxMsgSizeBytes > serverMaxPayloadBytes`: **reject `400`** with an actionable message citing `server.maxPayloadBytes` (`deploy/nats.conf` `max_payload`). (If `serverMaxPayloadBytes` is unavailable in degraded mode and `maxMsgSizeBytes > 1_048_576`, emit a warning.)
   - **Dead-knob honesty on `JOBS`:** Even when a custom `nats.conf` raises `max_payload > 1 MiB`, setting `JOBS.maxMsgSizeBytes > MAX_JOB_PAYLOAD_BYTES` (`1 MiB`) emits a clear warning that Control (`control-bus.ts:139`) and Runner (`runner/src/nats.ts:239`) currently enforce a `1 MiB` job JSON ceiling.

**Per-stream invariants:**

| Stream | Hard Guardrails (rejected `400`) | Warnings & Required Opt-Ins |
| --- | --- | --- |
| `EVENTS` | `maxMsgSizeBytes > 0 && maxMsgSizeBytes < 65_536` (`< 64 KiB`; `-1` allowed); `maxAgeSec > 0 && maxAgeSec < 3_600` (`< 1h`); `maxBytes > 0 && currentBytes !== undefined && maxBytes < currentBytes` (prevents truncating below live bytes; `-1` allowed); **finite `maxBytes > 0` or finite `maxMsgsPerSubject > 0` while merged `effective.discard === "new"`** (prevents PG/NATS split-brain outage where `writer.ts:105` commits PG before `publishEvent` throws NATS `10077`/`10047`) unless the patch ALSO sets `discard: "old"` + `allowHistoryDiscard: true`. | Setting `discard: "old"` or `maxAgeSec > 0` requires `allowHistoryDiscard: true`. Tightening limits while `effective.discard === "old"` warns that NATS immediately purges excess messages. Changing `compression` notes new blocks only. |
| `JOBS` | `discard !== "new"` *(locked)*; `discardNewPerSubject !== true` *(locked — prevents one offline runner blocking all runners & `job.result`)*; `maxMsgSizeBytes > 0 && maxMsgSizeBytes < 1_048_576` (`< MAX_JOB_PAYLOAD_BYTES`; `-1` allowed); `maxBytes > 0 && maxBytes < 16 * 1_048_576` (`< 16 MiB` floor; `-1` allowed); `maxMsgsPerSubject <= 0 \|\| maxMsgsPerSubject < 16` *(forbids `-1` and `0` because `discardNewPerSubject` is locked `true`, matching Rule #5 & NATS `10052`)*; `duplicateWindowSec < 60` (`< 60s`, including `0`). | `maxMsgSizeBytes > 1 MiB` warns that Control/Runner encoders cap job payloads at `1 MiB`. Changing `compression` notes new blocks only. |
| `LIVE` | `discard !== "old"` *(locked — prevents `writer.ts:82` `publishLive` and `runner/src/nats.ts:242` stdout streaming failure on cap)*; `discardNewPerSubject === true` *(locked `false`)*; `maxAgeSec === 0 \|\| maxAgeSec < 60 \|\| maxAgeSec > 7 * 86_400` (`60s..7d`, forbids `0` unlimited bypass); `maxBytes <= 0 \|\| maxBytes < 16 * 1_048_576 \|\| maxBytes > 16 * 1024**3` (`16 MiB..16 GiB`, forbids `-1` bypass); `maxMsgsPerSubject <= 0 \|\| maxMsgsPerSubject < 100` (forbids `-1` bypass); `maxMsgSizeBytes > 0 && maxMsgSizeBytes < 65_536` (`< 64 KiB`; `-1` allowed). | Tightening `maxAgeSec`, `maxBytes`, or `maxMsgsPerSubject` warns of immediate JetStream purge on `LIVE`. `compression: "s2"` notes CPU tradeoff on high-churn live logs + new blocks only. |

#### 2. `systemPrincipal()` Update (`packages/core/src/bus/principals.ts:101`)

Update `systemPrincipal()` publish allowlist from `["RELOAD", "VARZ", "CONNZ", "JSZ"]` to:
```ts
["RELOAD", "VARZ", "CONNZ", "JSZ", "SUBSZ"].map((op) => `$SYS.REQ.SERVER.*.${op}`)
```
Update `packages/core/tests/bus.test.ts:716-735` to assert `$SYS.REQ.SERVER.PING.SUBSZ` is allowed while `$SYS.REQ.SERVER.PING.SHUTDOWN` remains denied. On upgrade, Control's existing Step 4 + Step 6 (`runtime.ts:958-995`) automatically rewrites `users.conf` and reloads NATS.

#### 3. Safe `provisionStreams()`, Explicit Reset Baselines, Connection Names & Optional `ControlBus["natsAdmin"]`

- **Boot-order decoupling (`packages/control/src/bus/control-bus.ts:243-248`):**
  ```ts
  async provisionStreams() {
    for (const spec of Object.values(B.JETSTREAM_STREAMS)) {
      let existing = null;
      try {
        existing = await jsm.streams.info(spec.name);
      } catch (err) {
        if (!isNatsStreamNotFound(err)) throw err; // err_code === 10059
      }
      if (!existing) {
        await jsm.streams.add(streamSpecToNatsConfig(spec));
        continue;
      }
      const liveSubjects = existing.config.subjects ?? [];
      const missing = spec.subjects.filter((s) => !liveSubjects.includes(s));
      if (missing.length > 0) {
        await jsm.streams.update(spec.name, { subjects: [...liveSubjects, ...missing] });
      }
    }
  }
  ```
  This eliminates: (a) Core querying `plugin_nats.*` at Step 6, (b) Step 6 error masking in `.catch()`, and (c) Step 6 downgrading tuned `LIVE`/`EVENTS` limits and immediately purging messages before Step 12b loads the `nats` plugin. When `nats` loads at Step 12b, `setup(t)` reads `plugin_nats.stream_overrides` via `t.sql` and reconciles any persisted overrides onto JetStream (restoring them cleanly if the NATS `/data` volume was wiped and recreated).
- **Explicit NATS reset baselines (`streamSpecToNatsUpdateConfig` in `control-bus.ts`):**
  Used by `natsAdmin.updateStreamConfig(name, effective)`:
  ```ts
  export function streamSpecToNatsUpdateConfig(s: B.NormalizedStreamConfig) {
    return {
      subjects: [...s.subjects],
      discard: s.discard,
      discard_new_per_subject: s.discardNewPerSubject,
      compression: s.compression,
      max_age: s.maxAgeSec * 1_000_000_000,
      max_bytes: s.maxBytes,
      max_msgs_per_subject: s.maxMsgsPerSubject,
      max_msg_size: s.maxMsgSizeBytes,
      duplicate_window: s.duplicateWindowSec * 1_000_000_000,
    };
  }
  ```
  Every mutable field carries an explicit NATS reset value (`-1`, `0`, `false`, `"none"`), so `jsm.streams.update()`'s `Object.assign(old.config, cfg)` genuinely resets cleared overrides.
- **Explicit NATS connection `name`s:**
  - `control-bus.ts:184-190`: pass `name: "control"` for `nc` and `name: "system"` for `sysNc`.
  - `packages/runner/src/nats.ts:130-134`: pass `name: \`runner:\${mid}\`` in `base` connection options.
- **Optional `ControlBus["natsAdmin"]` sub-interface (zero breakage to 5 existing wrappers/stubs):**
  Add `readonly natsAdmin?: NatsAdminBus` to `ControlBus` (`control-bus.ts:113-126`), populated only by `createNatsControlBus()` and forwarded in `runtime.ts:1270-1298` (`serverBus`) and `server.ts:312-325` (`doorBus`):
  ```ts
  export type NatsAdminBus = Readonly<{
    readonly servers: readonly string[];
    getAccountInfo(): Promise<JetStreamAccountInfo>;
    getStreamInfo(name: B.JetStreamName): Promise<StreamInfo>;
    getStreamSubjectsBounded(
      name: B.JetStreamName,
      opts: { maxSubjects: number; filter?: string },
    ): Promise<{ subjects: Record<string, number>; total: number; truncated: boolean }>;
    listStreamConsumers(name: B.JetStreamName): Promise<readonly ConsumerInfo[]>;
    updateStreamConfig(name: B.JetStreamName, effective: B.NormalizedStreamConfig): Promise<StreamInfo>;
    sysRequest(op: "VARZ" | "JSZ" | "CONNZ" | "SUBSZ", payload?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  }>;
  ```
  - **Bounded subject paging (`getStreamSubjectsBounded`):** Instead of calling `jsm.streams.info(name, { subjects_filter: ">" })` (which loops all pages into RAM in `jsmstream_api.js:394-435`), sends raw `$JS.API.STREAM.INFO.<name>` request(s) with `{ subjects_filter: filter ?? ">", offset }` stopping after `<= 4` pages (`<= 1,000` raw entries) and returning the top `maxSubjects` plus `{ total, truncated }` (and skipping `subjects_filter` entirely when `includeSubjects` is `false`!).
  - **Direct server-targeted `$SYS` (`sysRequest`):** Targets `$SYS.REQ.SERVER.${serverId}.${op}` (using `sysNc.info?.server_id`, matching `control-bus.ts:325-326` — never broadcast `PING`), unwraps `{ server, data, error }`, and surfaces structured errors (`503 No Responders`, `Permissions Violation`, timeout) so `monitor.ts` triggers HTTP fallback cleanly.
  - **In-memory bus (`dev:portal`, test stubs):** `bus.natsAdmin` is `undefined`, so the plugin immediately returns `mode: "in_memory"` / `source: "in_memory"` and **never** attempts to dial `http://127.0.0.1:8222`.

#### 4. Bundled-Plugin Factory Registry in `packages/control/src/runtime.ts` (NOT `server.ts`)

Add a small, generic `BUNDLED_PLUGINS` map in `runtime.ts` (initially `["nats"]`, reusable by any future bundled disableable core plugin):
1. **Per-slug seeding across fresh & upgraded DBs:** Extend `thermite_settings` (`section = 'plugins_bootstrap'`) JSON value with `bundledSeededSlugs: string[]`. On boot (Step 12b, `runtime.ts:3162-3209`), after the existing disk-plugin bootstrap pass, for each registered bundled plugin whose slug is not yet in `bundledSeededSlugs`, insert a `thermite_plugins` row (`ON CONFLICT (name) DO NOTHING`) with `enabled = TRUE` (or `FALSE` per Gate 5 Decision #1) and append the slug to both `bundledSeededSlugs` and `slugs` (so `loadSeededPluginSlugs()` at `handlers.ts:1269-1277` automatically marks `seededByDefault: true` in `plugins.list`). Subsequent boots never re-enable or re-insert a plugin the operator disabled or uninstalled!
2. **Lifecycle wiring:**
   - Startup enabled-plugin loop (`runtime.ts:3211-3243`), `onPluginSetEnabled` (`:2975-3008`), and `onPluginInstall` (`:2945-2969`) check `bundledPlugins.get(name)` **before** falling back to `loadPluginFromDisk(pluginsDir, slug)`.
   - When loading a bundled plugin that declares `migrations` (like `nats`), `runtime.ts` calls `await createPluginSql(sql, name)` **lazily inside the enabled branch only** — guaranteeing `plugin_nats` schema is never created while `nats` is disabled.
   - `onPluginUninstall` (`:2970-2974`) unloads it cleanly, and `plugins.list` (`handlers.ts:3346-3376`) merges uninstalled bundled manifests into `available[]` so operators can re-install from **Setup › Plugins**.
3. **Narrow read-only principal-prefix directory callback:** `runtime.ts` passes `getPrincipalDirectory: () => Promise<readonly { account: "THERMITE" | "SYS"; role: string; nkeyPrefix: string }[]>` into `createNatsPlugin(...)`, reading `controlKey.publicKey.slice(0, 8) + "…"`, `systemKey.publicKey.slice(0, 8) + "…"`, and `SELECT machine_id, public_key FROM thermite_machines WHERE status <> 'retired'` (returning 8-char public key prefixes + `"…"` ONLY — never full NKeys, never seeds, never granting `nats` access to `public.*` tables).

#### 5. Browser-Safe `ThermiteClient.callPlugin` & `SetupView` / `SettingsShell` Seams

- **`packages/core/src/client.ts` (`~25 LOC`):** Add optional `callPlugin<T = unknown>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, input?: Record<string, unknown>, opts?: CallOptions): Promise<T>` on `ThermiteClient`. Enforces `path.startsWith("/v1/plugins/")` (rejecting any non-plugin path), attaches query params for `GET`/`DELETE` or JSON body for `POST`/`PATCH`, sends `credentials: "same-origin"` when no Bearer token is set (plus `Authorization: Bearer` when `options.token` is set), and maps HTTP errors via `mapHttpError`. (`client.ts` is explicitly exempted for browser-safe `fetch` in `scripts/checks/boundaries.mjs:398`.)
  - TypeScript/Node SDK callers continue using typed `client.callAction(NATS_PLUGIN_ACTIONS.overview, {})` via `NATS_PLUGIN_ACTIONS` exported from `packages/control/src/plugins/nats/actions.ts` (re-exported from `@thermite/control`).
  - Browser dynamic `ui/client.mjs` calls `rt.client.callPlugin("GET", "/v1/plugins/nats/overview")` through `window.__THERMITE_PLUGIN_RUNTIME__.client` (zero ad-hoc `fetch` duplication, full Tenet #2 compliance).
- **`packages/ui/src/app/SetupView.tsx:1467-1471` + `plugin-bridge.ts:33-35` (`~15 LOC`):**
  - Wrap `activeSlot?.render(...)` in `<Bridge.PluginErrorBoundary pluginName={activeSlot.pluginName}>` (matching `App.tsx:215` and `RunView.tsx:1429`) so a failing `setup.section` plugin never crashes Setup.
  - Add optional `width?: "default" | "wide"` to `SlotMeta` in `plugin-bridge.ts:33` and pass `size={activeSlot?.width ?? "default"}` to `<M.SettingsShell>`.
- **`packages/design-system/src/parts/settings-shell.tsx:21-39,101-102` (`~8 LOC`, Gate 5 Decision #2):**
  - Add optional `size?: "default" | "wide"` prop (default `"default"`): `"default"` keeps `max-w-xl` (`576px`) for all existing Setup tabs; `"wide"` applies `max-w-4xl` (`896px`) for dense operator plugin panes like **Setup › NATS Bus** (leaving comfortable margins inside `1440px` desktop while remaining 100% responsive down to `390px`).

---

### 3.3 Bundled `nats` Plugin Contract (`packages/control/src/plugins/nats/`)

#### Manifest (`packages/control/src/plugins/nats/plugin.json`)

```json
{
  "name": "nats",
  "version": "1.0.0",
  "description": "Live NATS & JetStream system metrics, connection/subscription inspection, and restart-persistent stream retention & scaling controls.",
  "license": "Apache-2.0",
  "extensions": {
    "com.usethermite": {
      "minThermite": "1.0.0",
      "control": "./index.ts",
      "page": "./ui/client.mjs",
      "uiEntry": "/v1/plugins/nats/ui.js",
      "migrations": "./migrations",
      "uiSlots": ["setup.section"]
    }
  }
}
```

*(Note: `t.route("GET", "/ui.js", ..., { auth: "public" })` serves `ui/client.mjs` with `content-type: text/javascript; charset=utf-8`, `cache-control: no-store`, `x-content-type-options: nosniff` — matching `plugins/p2p-webrtc/src/index.ts:248-262` and passing `check:boundaries` Rule 4.)*

#### PostgreSQL Schema (`plugin_nats` via `migrations/001_init.sql`)

Created lazily via `createPluginSql(sql, "nats")` **only** when the plugin is enabled (`SET LOCAL search_path TO "plugin_nats"`):

```sql
CREATE TABLE IF NOT EXISTS stream_overrides (
  stream TEXT PRIMARY KEY CHECK (stream IN ('EVENTS', 'JOBS', 'LIVE')),
  overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  reason TEXT,
  updated_by TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS override_audit (
  id BIGSERIAL PRIMARY KEY,
  stream TEXT NOT NULL CHECK (stream IN ('EVENTS', 'JOBS', 'LIVE')),
  action TEXT NOT NULL CHECK (action IN ('update', 'reset')),
  diff JSONB NOT NULL,
  reason TEXT,
  actor_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL,
  grant_id TEXT,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_override_audit_stream_at
  ON override_audit (stream, applied_at DESC);
```

#### `PluginApi.registerActions` & Surface Parity (Gate 3)

All 7 actions are declared once in `packages/control/src/plugins/nats/actions.ts` (`NATS_PLUGIN_ACTIONS`) and registered via `t.registerActions(...)`, automatically binding REST (`/v1/plugins/nats/*`), policy-filtered MCP (`nats_*` with `readOnlyHint`/`destructiveHint`/`idempotentHint` via `compileMcpTools` at `packages/core/src/api/schema.ts:41-45`), `/v1/catalog.json`, `ThermiteClient.callAction`, and CLI (`packages/cli/src/plugins.ts:70-88,171-172`). Declarative stream patches and resets are naturally idempotent — no dead `idempotencyKey` parameter is declared.

| `ActionDef` name | HTTP route | MCP tool & hints | Canonical CLI (`packages/cli/src/plugins.ts`) | `PolicyGrant` capability |
| --- | --- | --- | --- | --- |
| `nats.overview` | `GET /v1/plugins/nats/overview` | `nats_overview` (`readOnly`, `idempotent`) | `thermite nats overview [--sample-ms <0..2000>] [--json]` | `nats:read` |
| `nats.streams` | `GET /v1/plugins/nats/streams` | `nats_streams` (`readOnly`, `idempotent`) | `thermite nats streams [--stream <EVENTS\|JOBS\|LIVE>] [--include-subjects] [--max-subjects <1..200>] [--json]` | `nats:read` |
| `nats.connections` | `GET /v1/plugins/nats/connections` | `nats_connections` (`readOnly`, `idempotent`) | `thermite nats connections [--limit <1..200>] [--sort <in_msgs\|out_msgs\|pending\|uptime>] [--json]` | `nats:read` |
| `nats.subscriptions` | `GET /v1/plugins/nats/subscriptions` | `nats_subscriptions` (`readOnly`, `idempotent`) | `thermite nats subscriptions [--prefix <str>] [--limit <1..500>] [--json]` | `nats:read` |
| `nats.get_stream_config` | `GET /v1/plugins/nats/streams/:stream/config` | `nats_get_stream_config` (`readOnly`, `idempotent`) | `thermite nats get-stream-config <stream> [--json]` | `nats:read` |
| `nats.update_stream_config` | `PATCH /v1/plugins/nats/streams/:stream/config` | `nats_update_stream_config` (`destructive`, `idempotent`) | `thermite nats update-stream-config <stream> --patch '<json>' [--dry-run] [--allow-history-discard] [--reason <str>] [--json]` | `nats:configure` |
| `nats.reset_stream_config` | `POST /v1/plugins/nats/streams/:stream/reset` | `nats_reset_stream_config` (`destructive`, `idempotent`) | `thermite nats reset-stream-config <stream> [--dry-run] [--reason <str>] [--json]` | `nats:configure` |

*(Alias form `thermite plugin nats.<verb> [<stream>]` / `thermite plugin nats <subcommand> [<stream>]` also resolves automatically via `packages/cli/src/plugins.ts:81-88`.)*

#### Exact Zod Input / Output Contracts

```ts
const JetStreamNameSchema = z.enum(["EVENTS", "JOBS", "LIVE"]);
const DiscardSchema = z.enum(["old", "new"]);
const CompressionSchema = z.enum(["none", "s2"]);
const ModeSchema = z.enum(["live", "in_memory"]);
const OverviewSourceSchema = z.enum(["sys", "http", "js_only", "in_memory"]);
const TelemetrySourceSchema = z.enum(["sys", "http", "unavailable", "in_memory"]);

const NormalizedStreamConfigSchema = z.object({
  name: JetStreamNameSchema,
  subjects: z.array(z.string()),
  retention: z.enum(["limits", "workqueue"]),
  storage: z.enum(["file", "memory"]),
  discard: DiscardSchema,
  discardNewPerSubject: z.boolean(),
  compression: CompressionSchema,
  maxAgeSec: z.number().int().min(0),
  maxBytes: z.number().int().min(-1),
  maxMsgsPerSubject: z.number().int().min(-1),
  maxMsgSizeBytes: z.number().int().min(-1),
  duplicateWindowSec: z.number().int().min(0),
});

const DiffEntrySchema = z.object({
  field: z.string(),
  before: z.union([z.number(), z.string(), z.boolean()]),
  after: z.union([z.number(), z.string(), z.boolean()]),
});

const AuditEntrySchema = z.object({
  id: z.string(),
  stream: JetStreamNameSchema,
  action: z.enum(["update", "reset"]),
  diff: z.array(DiffEntrySchema),
  reason: z.string().nullable(),
  actorId: z.string(),
  actorKind: z.string(),
  appliedAt: z.string(),
});

// 1. nats.overview  (mcp: { readOnly: true }, idempotent: true)
// Input: { sampleMs?: number (int 0..2000, default 0) }
const NatsOverviewOutput = z.object({
  collectedAt: z.string(),
  mode: ModeSchema,
  source: OverviewSourceSchema,
  degradedReason: z.string().nullable(),
  server: z.object({
    serverId: z.string(),
    version: z.string(),
    uptimeSec: z.number().nonnegative(), // computed from Date.parse(now) - Date.parse(start)
    maxPayloadBytes: z.number().int().positive(), // from varz.max_payload (1_048_576 default)
    cpuPct: z.number().nonnegative(),
    memBytes: z.number().nonnegative(),
    connections: z.number().int().nonnegative(),
    subscriptions: z.number().int().nonnegative(),
    slowConsumers: z.number().int().nonnegative(),
    inMsgs: z.number().nonnegative(),
    outMsgs: z.number().nonnegative(),
    inBytes: z.number().nonnegative(),
    outBytes: z.number().nonnegative(),
  }).nullable(),
  rates: z.object({
    windowSec: z.number().nullable(),
    inMsgsPerSec: z.number().nullable(),
    outMsgsPerSec: z.number().nullable(),
    inBytesPerSec: z.number().nullable(),
    outBytesPerSec: z.number().nullable(),
  }),
  jetstream: z.object({
    enabled: z.boolean(),
    memoryBytes: z.number().nonnegative(),
    storageBytes: z.number().nonnegative(),
    maxMemoryBytes: z.number().int(),  // -1 or 0 if dynamic server limit in deploy/nats.conf
    maxStorageBytes: z.number().int(),
    streams: z.number().int().nonnegative(),
    consumers: z.number().int().nonnegative(),
    apiTotal: z.number().nonnegative(),
    apiErrors: z.number().nonnegative(),
  }).nullable(),
  accounts: z.array(z.object({
    account: z.enum(["THERMITE", "SYS"]),
    activeConnections: z.number().int().nonnegative(),
    principals: z.array(z.object({
      role: z.string(),        // "control", "system", "runner:<id>"
      nkeyPrefix: z.string(),  // 8-char public key prefix + "…", never full NKeys or seeds
      connected: z.boolean(),
    })),
  })),
});

// 2. nats.streams  (mcp: { readOnly: true }, idempotent: true)
// Input: { stream?: JetStreamName, includeSubjects?: boolean (default false), maxSubjects?: number (int 1..200, default 50) }
// Output: {
//   collectedAt, mode, degradedReason,
//   streams: Array<{
//     name, subjects,
//     state: { messages, bytes, firstSeq, lastSeq, consumerCount, numSubjects },
//     config: NormalizedStreamConfig,
//     hasOverrides: boolean,
//     consumers: Array<{
//       name, durableName, filterSubject,
//       numPending, numAckPending, numRedelivered, numWaiting,
//       ackWaitMs, maxDeliver, maxAckPending
//     }>,
//     topSubjects?: Array<{ subject, messages }>,
//     subjectsTruncated?: boolean,
//     totalSubjects?: number,
//   }>
// }

// 3. nats.connections  (mcp: { readOnly: true }, idempotent: true)
// Input: { limit?: number (int 1..200, default 50), sort?: "in_msgs" | "out_msgs" | "pending" | "uptime" (default "in_msgs") }
// Output: {
//   collectedAt, mode, source: TelemetrySourceSchema, degradedReason,
//   total, truncated: boolean, ipRedacted: boolean,
//   connections: Array<{
//     cid, name, account, role, ip: string | null, port: number | null,
//     uptimeSec, pendingBytes, inMsgs, outMsgs, inBytes, outBytes, subscriptions, tls
//   }>
// }

// 4. nats.subscriptions  (mcp: { readOnly: true }, idempotent: true)
// Input: { prefix?: string, limit?: number (int 1..500, default 100) }
// Output: {
//   collectedAt, mode, source: TelemetrySourceSchema, degradedReason,
//   total, truncated: boolean, numCache, cacheHitRate,
//   subscriptions: Array<{ subject, count, queueGroups: string[] }>
// }

// 5. nats.get_stream_config  (mcp: { readOnly: true }, idempotent: true)
// Input: { stream: JetStreamName }
// Output: {
//   stream, mode, serverMaxPayloadBytes: number | null,
//   defaults: NormalizedStreamConfig, overrides: StreamOverridePatch,
//   effective: NormalizedStreamConfig, live: NormalizedStreamConfig | null,
//   hasOverrides: boolean, immutableFields: ["name", "retention", "storage", "subjects"],
//   updatedAt: string | null, updatedBy: string | null,
//   recentAudit: AuditEntrySchema[]
// }

// 6. nats.update_stream_config  (mcp: { destructive: true }, idempotent: true)
const StreamOverridePatchSchema = z.object({
  maxAgeSec: z.number().int().min(0).max(315_360_000).optional(),              // 0 = unlimited; <= 10y
  maxBytes: z.number().int().min(-1).refine((v) => v !== 0, "Use -1 for unlimited").optional(),
  maxMsgsPerSubject: z.number().int().min(-1).refine((v) => v !== 0, "Use -1 for unlimited").optional(),
  maxMsgSizeBytes: z.number().int().refine(
    (v) => v === -1 || (v >= 1_024 && v <= 67_108_864),
    "Must be -1 (server default) or 1 KiB..64 MiB",
  ).optional(),
  discard: DiscardSchema.optional(),
  discardNewPerSubject: z.boolean().optional(),
  duplicateWindowSec: z.number().int().min(0).max(2_592_000).optional(),       // 0 = NATS 2m default; <= 30d
  compression: CompressionSchema.optional(),
}).strict();
// Input: { stream: JetStreamName, patch: StreamOverridePatchSchema, dryRun?: boolean (default false), allowHistoryDiscard?: boolean (default false), reason?: string (max 500) }
// Output: { stream, dryRun: boolean, applied: boolean, diff: DiffEntrySchema[], warnings: string[], effective: NormalizedStreamConfig, auditId: string | null }

// 7. nats.reset_stream_config  (mcp: { destructive: true }, idempotent: true)
// Input: { stream: JetStreamName, dryRun?: boolean (default false), reason?: string (max 500) }
// Output: { stream, dryRun: boolean, applied: boolean, diff: DiffEntrySchema[], warnings: string[], effective: NormalizedStreamConfig, auditId: string | null }
```

#### Monitoring Transport, Hardened Rate Tracker & Unload Cleanup (`monitor.ts` + `index.ts`)

1. **Telemetry acquisition strategy:**
   - **JetStream data (`nats.streams`, `nats.get_stream_config`, `nats.overview.jetstream` fallback):** Always uses `$JS.API` via `natsAdmin` over Control's primary `nc` (`getAccountInfo`, `getStreamInfo`, `getStreamSubjectsBounded`, `listStreamConsumers`, `updateStreamConfig`). Works across production (`deploy/nats.conf`), `compose.dev.yaml`, and CI without needing `$SYS` or `:8222`.
   - **Server telemetry (`VARZ`, `JSZ`, `CONNZ`, `SUBSZ`):**
     - Primary: `natsAdmin.sysRequest(op, opts, signal)` targeting `$SYS.REQ.SERVER.<serverId>.<op>` (`overview` sends lightweight `VARZ` `{}` + `JSZ` `{}` with NO embedded streams/consumers; `connections` sends `CONNZ` `{ auth: true, subs: 0 }`; `subscriptions` sends `SUBSZ` `{ subscriptions: true }`), staying well under NATS's `1 MiB` `$SYS` frame limit.
     - Fallback: If `$SYS` throws `503 No Responders`, `Permissions Violation`, timeout, or missing `systemSeed`, attempt HTTP monitoring against `THERMITE_NATS_HTTP_URL` (if set, e.g. `http://127.0.0.1:18222` in CI / `THERMITE_DEV_NATS_HTTP_PORT` in `compose.dev.yaml`) OR `http://<first-nats-host>:8222` (parsing comma-separated `THERMITE_NATS_URL` and bracketed IPv6 hosts cleanly).
     - **SSRF & response hardening on HTTP fallback:** Pin target hostname strictly against the configured NATS server host(s) (or explicit loopback/configured host in `THERMITE_NATS_HTTP_URL`), enforce `redirect: "error"`, `AbortSignal.any([t.signal, AbortSignal.timeout(3_000)])`, and a `2 MiB` streaming response byte cap. Never echo raw server JSON in error messages.
     - **Degraded `js_only` & `in_memory`:** If both `$SYS` and HTTP monitoring fail while `$JS.API` works, `nats.overview` returns `mode: "live", source: "js_only", server: null, jetstream: <from getAccountInfo()>, degradedReason: "..."` (and `connections`/`subscriptions` return `source: "unavailable"`). If `bus.natsAdmin` is undefined (`dev:portal`/tests), return `mode: "in_memory", source: "in_memory"` with zero HTTP calls.
2. **Hardened lazy rate-delta tracker (zero background timers):**
   - Stores `{ serverId, start, monoMs, inMsgs, outMsgs, inBytes, outBytes, lastRates }` in plugin-local memory using monotonic `performance.now()` (`monoMs`).
   - If `serverId` or `start` changed (NATS server restarted), or `curr < prev` on any counter, or `dtSec > 300` (stale > 5 min): reset baseline and return all-`null` rates.
   - If `dtSec < 0.5` (concurrent or rapid back-to-back calls): return `lastRates` (or `null` if none yet) WITHOUT overwriting the baseline — preventing divide-by-zero / `NaN` / `Infinity` Zod crashes.
   - If `sampleMs > 0` (`0..2000` clamped, useful for one-shot CLI/MCP calls) and no valid recent baseline exists: sleep `Math.max(500, Math.min(2000, sampleMs))` respecting `t.signal` and take a second `VARZ` sample before computing rates.
3. **Boot reconciliation, NATS-first mutation atomicity & unload cleanup (`setup(t)` in `index.ts`, `packages/core/src/plugin/host.ts:258-277`):**
   - **Boot reconciliation:** When `bus.natsAdmin` is present, `setup(t)` runs `migrations/001_init.sql`, reads `stream_overrides`, merges each with `normalizeStreamSpec(JETSTREAM_STREAMS[stream])`, and reconciles any live drift onto JetStream via `natsAdmin.updateStreamConfig` (logging a warning rather than aborting Control startup on transient broker error). When `bus.natsAdmin` is absent (`in_memory` / `dev:portal`), reconciliation is a clean no-op.
   - **Mutation ordering & `in_memory` guard:** For non-`dryRun` `nats.update_stream_config` / `nats.reset_stream_config`, if `!bus.natsAdmin`, reject with `503 SERVICE_UNAVAILABLE` (`"NATS JetStream server unavailable (running on in-memory bus)."` — `dryRun: true` still returns validated diff/warnings). On live brokers, call `natsAdmin.updateStreamConfig(...)` **first**, and only after NATS accepts the update, commit `stream_overrides` (upsert on update, `DELETE` on reset) + `override_audit` insert inside one `t.sql.begin(...)` transaction so a NATS error never leaves PostgreSQL ahead of live JetStream.
   - **Unload cleanup:** `setup(t)` returns a `Cleanup` function that clears the in-memory rate-delta cache and cancels any in-flight `sampleMs` / `$SYS` / HTTP probe via `t.signal`.

#### Security, Truthful `PolicyGrant` Contract & Audit Check

- **Internal agent wall:** `run_worker` and `run_advisor` are structurally denied (`403 FORBIDDEN`) across Door, REST, MCP, and plugin endpoints (`packages/core/src/policy/evaluate.ts:48-49`, `rest.ts:640`).
- **Scoped grant exclusion:** Policy grants restricted by `scope.runIds` or `scope.campaignIds` are automatically denied (`403 FORBIDDEN`) on all unscoped NATS actions (`evaluate.ts:66-72`), preventing run-scoped tokens from inspecting broker-wide topology.
- **Truthful `PolicyGrant` profile mapping (verified against `packages/core/src/policy/profiles.ts:3-19` & `portal.ts:493-504`):**
  - `owner` (`"*"`) and `autonomous_delegate` (`"plugin:*"`) automatically hold `nats:read` + `nats:configure`.
  - `viewer` and `operator` hold **no** plugin capabilities by default (`403 FORBIDDEN` on all 7 actions; `/v1/catalog.json` `policyCoverage` truthfully reports `viewer: false, operator: false, autonomous_delegate: true, owner: true`). Operators mint read-only or configure-capable tokens for `viewer`/`operator` profiles via `extraCapabilities: ["nats:read"]` or `["nats:read", "nats:configure"]` — matching `git-sync`, `p2p-webrtc`, and `net-wireguard` without hardcoding `nats:*` into Core `POLICY_PROFILES`. *(See Gate 5 Decision #3 if the owner prefers a generic Core `plugin:read` wildcard or withholding `nats:configure` from `autonomous_delegate`.)*
- **`viaWebPairing` guard on mutations:** Both `nats.update_stream_config` and `nats.reset_stream_config` enforce:
  ```ts
  if (ctx.auth.viaWebPairing) {
    throw new ThermiteError("FORBIDDEN", `Admin action "${ctx.action}" is blocked via web pairing.`);
  }
  ```
  (matching `decisions.md:139`, `plugins/p2p-webrtc/src/index.ts:113-115`, `plugins/net-wireguard/src/index.ts:112-113`).
- **Allowlist projection & redaction:**
  - Never expose `jetstream.config.store_dir`, `connect_urls`, `config_load_time`, full NKey public keys, NKey seeds, JWTs, or TLS keys.
  - `nats.subscriptions` filters strictly to `account === "THERMITE"` and excludes `_INBOX.*`, `$SYS.*`, and `$JS.API.*` internal subjects.
  - `nats.connections` sets `ip: null, port: null, ipRedacted: true` unless the caller's grant satisfies `nats:configure` (preventing private LAN/Docker/WireGuard/Tailscale IP disclosure to read-only `nats:read` tokens).
- **Dual-layer audit trail:**
  - `DoorExecutor` (`door.ts:105-106`, `handlers.ts:3487-3493`) automatically logs every invoked action (including reads and `dryRun: true`) to `thermite_audit` (`at, action, capability, principal_id, principal_kind, grant_id, ok, error_code, scope`).
  - Every applied (non-`dryRun`) `nats.update_stream_config` and `nats.reset_stream_config` additionally inserts a rich diff record `{ stream, action, diff, reason, actor_id, actor_kind, grant_id, applied_at }` into `plugin_nats.override_audit` via `t.sql` (confining plugin writes strictly to `plugin_nats`).

---

### 3.4 UX & IA Check (Gate 4)

**Interactive HTML Mockup:** [`docs/plan/v1/mockups/_completed/nats-plugin.html`](../../mockups/_completed/nats-plugin.html) *(100% offline self-contained HTML built strictly on `@iammrduncan/magnesium` `thermite.css` oklch Light & Dark tokens, real `AppShell` + `SettingsShell` chrome, `1440px` & `390px` viewports, live `Plugin: Enabled | Disabled` toggle, and all 6 operational states).*

#### Four Mandatory IA Questions (`process.md` §3 Gate 4)

1. **Placement & real `setup.section` contract:**
   - Zero 6th core sidebar nav slot (`Home`, `Compute`, `Knowledge`, `Explorer`, divider, `Campaigns`, footer `Setup` — matching `packages/ui/src/App.tsx:640-675`, zero sidebar theme button per `REQ-066`).
   - Mounts strictly through the existing `setup.section` slot as a standalone **Setup › NATS Bus** tab (`id: "nats"`, `#/setup/nats`) in `M.SettingsShell` directly after the 6 core Setup tabs (`Providers`, `Git & Sync`, `Policy & Grants`, `Plugins`, `Appearance`, `System` — `SetupView.tsx:23-30`).
   - Uses real `SettingsShell` chrome (`PluginIcon` `size={16}`, `bg-brand-accent-tint text-brand-accent` active highlight, zero bespoke `"plugin"` rail badge).
   - **Zero `Setup › System` coupling:** `SystemTab()` (`SetupView.tsx:1350-1400`) remains 100% untouched (`NATS bus: nats://nats:4222` in `M.Facts`) — zero injected `msgs/s` polling and zero NATS-hardcoded buttons.
   - **Width contract (`M.SettingsShell`):** Core Setup tabs (`System`, `Plugins`, etc.) stay at `max-w-xl` (`576px`); **Setup › NATS Bus** declares `width: "wide"` (`max-w-4xl` = `896px` on desktop via additive `M.SettingsShell` `size="wide"`, Gate 5 Decision #2), preventing table cramping at `1440px` while stacking cleanly at `390px` with `0px` horizontal overflow.
2. **Clutter & subtraction:**
   - Everyday Solo Builders stay on `Home` / `Campaigns` / `Compute` / `Setup › Providers` and never see NATS metrics unless they open **Setup › NATS Bus**.
   - **Setup › NATS Bus** organizes into 3 focused inner `M.Tabs`:
     1. **`Overview`:** 4-metric `M.KpiStrip` (Throughput `in/out msgs/s` & `bytes/s`, Connections & Slow Consumers, JetStream File & Memory usage vs. server limits, Server `max_payload` & uptime), honest client-side live session sparkline (**warming on sample #1**, `Auto-refresh (5s)` `P.Switch` **OFF by default**, manual `Refresh` button), transport source badge (`$SYS` / `HTTP :8222` / `$JS.API only` / `In-Memory`), `M.Facts` server summary, `Accounts & Principals` (`control`, `system`, `runner:*` with redacted 8-char NKey prefixes), and collapsible `M.Fold` sections for `Connections` (with IP-redacted badge in read-only mode) and `Subscriptions` (`THERMITE` account filtered, prefix search).
     2. **`Streams & Consumers`:** Selectable `EVENTS` / `JOBS` / `LIVE` table (left accent stripe `inset 2px 0 0 var(--brand-accent)` strictly on the selected row) showing messages, bytes, subject cardinality, consumer count, and `Default` / `Modified` status; detail pane showing durable consumers with `numPending`, `numAckPending`, `numRedelivered`, `ackWaitMs`, `maxDeliver`, `maxAckPending`; explicit opt-in `Load top subjects` (`includeSubjects: true`) with filter & `"Showing top 50 of N"` truncation notice; and an explicit inline note clarifying that JetStream `LIVE` governs `live-reader` replay consumers while browser SSE reconnect uses Control's in-memory `RunLiveBuffer` (`25` turns / `256 KiB` / `64` runs).
     3. **`Retention & Scaling`:** Per-stream selector (`EVENTS` | `JOBS` | `LIVE`), read-only immutable strip (`retention`, `storage`, `subjects`), Magnesium form controls (`P.Input`, `P.NativeSelect`/`M.Select`, `P.Switch` — zero raw `<select>` or fake `<span>` switches) accepting human durations (`1h`, `7d`) and `MiB`/`KiB` via pure Sans-I/O formatters/parsers, locked-field indicators (`JOBS.discard = new`, `JOBS.discardNewPerSubject = true`, `LIVE.discard = old`), real-time cross-field & guardrail validation, `reason` input, mandatory **`Preview diff (dryRun)`** rendering `M.DiffView` + immediate-purge / new-blocks-only warnings before `Apply changes`, **`Reset to defaults`** (`nats.reset_stream_config` with `dryRun` preview), and a collapsible **`Override audit history`** (`plugin_nats.override_audit`).
3. **One home, one word:**
   - Single home: **Setup › NATS Bus** (`#/setup/nats`). Consistent Magnesium status vocabulary (`Healthy`, `Degraded`, `In-Memory`, `Unreachable`, `Modified`, `Default`) using circular `6px` `M.Dot`/`M.Status`, flat `1px` hairlines, and `tabular-nums`.
4. **Empty, degraded, error, high-scale, read-only & disabled states (all interactively verified in mockup):**
   - **Healthy (`$SYS`):** Primary `$SYS.REQ.SERVER.<id>.*` telemetry + `$JS.API` streams; sparkline starts warming on sample #1 and plots points only as the user clicks `Refresh` or enables `Auto-refresh (5s)`.
   - **Degraded (`HTTP :8222` fallback):** `$SYS` returned `503 No Responders` (e.g. `compose.dev.yaml`); `M.Callout tone="needs"` explains fallback transport and how `deploy/nats.conf` enables `$SYS`; all panels stay functional.
   - **In-Memory (`dev:portal` / unit test bus):** `mode: "in_memory"` — `M.Callout tone="info"` states Control is running on an in-process bus without a live `nats-server`, displays canonical `JETSTREAM_STREAMS` defaults read-only, disables mutations cleanly, and performs zero `:8222` requests.
   - **NATS Unreachable:** Broker connection error — actionable `M.Callout tone="wrong"` with `Retry` button, last-known `plugin_nats.stream_overrides` still viewable from PostgreSQL, and live mutations disabled.
   - **High-Scale (`140` active runs / `1,840` subjects / `84` connections):** Demonstrates prefix search/filter, `"Showing top 50 of 1,840 subjects"` & `"Showing top 50 of 84 connections"` truncation notices, long machine/subject identifier truncation (`truncate` + `title`), and `0px` horizontal overflow.
   - **Read-Only (`nats:read` grant without `nats:configure`):** `Connections` shows `ipRedacted: true` (`Redacted (requires nats:configure)`), `Retention & Scaling` displays an informational read-only notice, and all form inputs / `Apply` / `Reset` buttons are cleanly disabled.
   - **Plugin Disabled (toggled in **Setup › Plugins**):** `NATS Bus` tab disappears cleanly from the Setup rail; `Setup › System` stays unchanged; `0` leftover DOM nodes or bundle bytes.

#### Magnesium Design System Compliance (`@iammrduncan/magnesium`)

- Exact Light & Dark OKLCH tokens verbatim from `packages/design-system/src/theme/presets/thermite.css` (`--brand-accent`, `--good`/`--working`/`--needs`/`--wrong`/`--idle`, WCAG AA `--quiet` & `--border`).
- **Left-border = selected only (`Tenet #6`, `REQ-065`):** `shadow-[inset_2px_0_0_var(--brand-accent)]` ONLY on active nav/rail tabs and the selected stream table row; ZERO colored or thick left borders on static cards, callouts, banners, or notices (uniform `1px` semantic hairlines + `6px` `M.Dot`).
- Zero raw `<select>` or `<input type="checkbox">` (uses `M.Select`/`P.NativeSelect`, `P.Switch` with `role="switch"` + keyboard support), `M.DiffView`, `M.KpiStrip`, `M.Facts`, `M.Fold`, tight `4px/6px/8px` radii, zero pill soup, `16px` mobile inputs, `0px` overflow at `1440px` and `390px`.

---

### 3.5 Files, Schema & Cut Line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/bus/streams.ts` | Pure Sans-I/O `NormalizedStreamConfig`, `StreamOverridePatch`, `normalizeStreamSpec`, `mergeStreamOverride`, `validateStreamOverride`, `formatDurationSec`, `parseDurationSec`, `formatBytes` | `~170` |
| `packages/core/src/bus/principals.ts` | Add `"SUBSZ"` to `systemPrincipal()` publish allowlist (`:101`) | `~2` |
| `packages/core/src/client.ts` | Additive browser-safe `callPlugin(method, path, input?, opts?)` on `ThermiteClient` (`/v1/plugins/` prefix guard) | `~25` |
| `packages/design-system/src/parts/settings-shell.tsx` | Additive `size?: "default" \| "wide"` (`max-w-xl` vs `max-w-4xl`; Gate 5 Decision #2) | `~8` |
| `packages/ui/src/app/{plugin-bridge.ts,SetupView.tsx}` | Optional `width?: "default" \| "wide"` on `PluginSlotSpec`, forward `size`, wrap `SetupView.tsx:1467` `activeSlot?.render(...)` in `<Bridge.PluginErrorBoundary>` | `~15` |
| `packages/control/src/bus/control-bus.ts` | Connection `name` (`control`, `system`), `info()`-first `provisionStreams()`, explicit reset-baseline `streamSpecToNatsUpdateConfig()`, optional `ControlBus["natsAdmin"]` (`$JS.API`, `$SYS.REQ.SERVER.<id>.*`, bounded subject paging) | `~185` |
| `packages/runner/src/nats.ts` | Set explicit NATS connection `name: "runner:<machineId>"` (`:130-134`) | `~2` |
| `packages/control/src/{runtime.ts,server.ts,door/handlers.ts}` | Reusable bundled-plugin factory registry (`bundledSeededSlugs`, `onPluginSetEnabled`, `onPluginInstall`, `onPluginUninstall`, lazy `createPluginSql`, read-only principal-prefix directory callback), forward optional `natsAdmin` in `serverBus`/`doorBus`, merge uninstalled bundled manifests into `plugins.list` `available[]` | `~115` |
| `packages/control/src/plugins/nats/{plugin.json,migrations/001_init.sql}` | Bundled plugin manifest (`uiEntry`, `uiSlots: ["setup.section"]`) and `plugin_nats` tables (`stream_overrides`, `override_audit`) | `~55` |
| `packages/control/src/plugins/nats/{actions.ts,index.ts}` | Exported `NATS_PLUGIN_ACTIONS` (`mcp` hints + Zod schemas), `setup(t)` reconciliation + unload cleanup, 7 handlers (`viaWebPairing` guard, `override_audit`, `ipRedacted`), `GET /ui.js` (`auth: "public"`) | `~330` |
| `packages/control/src/plugins/nats/monitor.ts` | `$JS.API` + `$SYS` unwrapper + SSRF-pinned HTTP fallback (`THERMITE_NATS_HTTP_URL` / `:8222`, `redirect: "error"`, 3s timeout, 2 MiB cap), allowlist projector, `subsz` `THERMITE` filter, hardened `performance.now()` rate-delta tracker | `~245` |
| `packages/control/src/plugins/nats/ui/client.mjs` | Zero-bare-import browser ESM `setup.section` UI (`Overview`, `Streams & Consumers`, `Retention & Scaling`, client-side live session sparkline, `M.DiffView` dry-run, all 6 states) | `~440` |
| `packages/control/src/plugins/nats/README.md` + `packages/control/README.md` + `packages/ui/src/portal/docs-catalog.ts` | Plugin operator & action reference surfaced in `/docs` portal *(excluded from prod code LOC bound; do NOT hand-edit generated `docs/reference/api-mcp-cli.md`)* | *(docs)* |
| **Tests:** `packages/core/tests/{bus,bus-stream-overrides}.test.ts`, `packages/control/tests/nats-plugin.test.ts` + `.github/workflows/ci.yml` real-NATS 2.15.1 step | Pure Sans-I/O guardrails/cross-field/formatters, `SUBSZ` ACL, action parity, `PolicyGrant`/`viaWebPairing`/redaction, restart reconciliation, reset-to-defaults, disabled zero-cost proof, `in_memory` mode, and CI real-NATS 2.15.1 verification | `~680` |
| **Total (est.)** | **Prod: `~1,592` (`Core <= 600` est. `~522`, `Plugin <= 1,200` est. `~1,070`; bound `<= 1,800`) · Tests: `~680` (bound `<= 850`)** | **`~2,272`** |

- **Schema / migrations:** `packages/control/src/plugins/nats/migrations/001_init.sql` (`plugin_nats` schema only, created lazily when enabled); **`0` core SQL migrations**.
- **Cut order if LOC bound is pressured:** Drop `nats.subscriptions` (`/subsz`) prefix filtering and `includeSubjects` bounded top-subjects breakdown first; keep `nats.overview` (`VARZ`/`JSZ`/hardened rates/principals), `nats.streams` (streams + consumers with `ackWaitMs`/`maxDeliver`), `nats.connections` (with IP redaction), and guarded `nats.{get,update,reset}_stream_config` with restart persistence and `override_audit`.

---

## 4. Checklist (Gate 6)

**M1. Pure Sans-I/O & Core bus contracts**
- [x] Pure Sans-I/O tests (`packages/core/tests/bus-stream-overrides.test.ts`, `bus.test.ts`) pass in `< 1 s`: `normalizeStreamSpec` matches `JETSTREAM_STREAMS`, integer-second durations (`> 104.25d`, up to `10y`) validate cleanly and round-trip to exact ns, immutable fields and `0` sentinels reject `400`, all `EVENTS`/`JOBS`/`LIVE` locks and cross-field rules (`duplicateWindowSec <= maxAgeSec`, `discardNewPerSubject`, `serverMaxPayloadBytes`, `EVENTS` finite-cap split-brain prevention, `JOBS.maxBytes` floor) pass, and `systemPrincipal()` allows `$SYS.REQ.SERVER.*.SUBSZ` while denying `SHUTDOWN`.
- [x] `control-bus.ts` unit tests prove `provisionStreams()` calls `info()` first (only `add()` on `10059`, merges missing core subjects without overwriting tuned limits) and `streamSpecToNatsUpdateConfig()` emits explicit reset baselines (`-1`/`0`/`false`/`"none"`).

**M2. Plugin lifecycle, surface parity, security & persistence**
- [x] Unified `PluginApi.registerActions` parity verified across REST (`/v1/plugins/nats/*`), policy-filtered MCP (`nats_*` with `readOnlyHint`/`destructiveHint`/`idempotentHint`), `/v1/catalog.json`, `ThermiteClient.callAction(NATS_PLUGIN_ACTIONS.*) + callPlugin`, and CLI (`thermite nats <verb> [<stream>] --json`).
- [x] `PolicyGrant` & security proofs pass: `owner` & `autonomous_delegate` allowed, `viewer`/`operator` denied `403` by default and allowed with `extraCapabilities: ["nats:read"]`/`["nats:configure"]`, scoped grants (`runIds`/`campaignIds`) denied `403`, `run_worker`/`run_advisor` denied `403`, `viaWebPairing` denied `403` on `update_stream_config` & `reset_stream_config`, `connections` redacts `ip`/`port` for `nats:read`-only callers, `subscriptions` filters strictly to `THERMITE` excluding `_INBOX.*`/`$SYS.*`/`$JS.API.*`, and HTTP fallback enforces host-pinned SSRF, `redirect: "error"`, 3s timeout, and 2 MiB cap.
- [x] Bundled lifecycle & restart persistence tests pass: Control restart reconciles `plugin_nats.stream_overrides` without truncating `LIVE`/`EVENTS`; `nats.reset_stream_config` clears overrides in both PG and NATS; `plugin_nats.override_audit` + automatic `thermite_audit` rows are recorded; disabling `nats` via `plugins.set_enabled("nats", false)` unloads routes/actions, runs cleanup closure, and survives restart without re-enabling; fresh boot with `nats` disabled proves `0` `plugin_nats` schemas/tables, `0` routes, `0` timers, and `0` UI bytes; re-enabling via `plugins.set_enabled("nats", true)` restores everything cleanly; `dev:portal` / in-memory bus returns `mode: "in_memory"` without dialing `:8222`.

**M3. Real NATS 2.15.1 CI, browser check, checks & docs**
- [x] Real NATS `2.15.1-alpine` integration verification added to `.github/workflows/ci.yml` (`Verify real NATS 2.15.1 bundled nats plugin ($SYS, HTTP fallback, overrides/reset, bounded subjects)`) + opt-in `packages/control/tests/nats-plugin.integration.test.ts` (`THERMITE_NATS_INTEGRATION=1`): covers `$SYS.REQ.SERVER.<id>.{VARZ,JSZ,CONNZ,SUBSZ}` (with `users.conf` + `SYS` account), HTTP `:8222` fallback (without `SYS`), `jsm.streams.update()` override + reset-to-defaults round-trip + boot reconciliation, and bounded subject paging under `> 500` subjects. *(Locally verified opt-in skip, loud failure when `THERMITE_NATS_INTEGRATION=1` lacks env vars, YAML validity, and generated `nats.conf`/`users.conf`; live `nats:2.15.1-alpine` execution runs in GitHub Actions CI because `docker` and `nats-server` are absent in the local dev container.)*
- [x] Real Chromium check at `1440×900` & `390×844` in Light and Dark modes (both live/degraded and `dev:portal` `in_memory` mode, plus `Plugin: Disabled`): `0` console errors, `0` failed requests, `0px` horizontal overflow, `<PluginErrorBoundary>` isolates simulated plugin throw, and left-border = selected only.
- [x] `< 2 min` checks pass: `npm run check -- --all` (`68.40s`: `typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `test`, `build:ui`), `node scripts/checks/public.mjs --untracked` (`0` hits).
- [x] Same-commit docs updated: `packages/control/src/plugins/nats/README.md`, `packages/control/README.md`, `packages/ui/src/portal/docs-catalog.ts`, `CREDITS.md` (`natscli`, `NUI`, `prometheus-nats-exporter`), and `docs/plan/v1/requirements.md` (`REQ-076`–`REQ-078`). *(Generated `docs/reference/api-mcp-cli.md` stays untouched and passes `node scripts/generate-api-docs.mjs --check`.)*

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Open **Setup › System** (unchanged calm view) and **Setup › NATS Bus** on desktop (`1440px`) and mobile (`390px`) in Light and Dark modes; verify live metrics, sparkline manual/opt-in refresh, consumer delivery stats, and clean disappearance when disabled in **Setup › Plugins**.
- [ ] Tune `LIVE` `maxAgeSec` (`2h`) and `maxBytes` (`512 MiB`) via **Retention & Scaling** (`Preview diff` → `Apply`), restart `thermite-control`, confirm the override persists in both the UI and `nats stream info LIVE`, then run `Reset to defaults` and confirm NATS returns to `1h` / `256 MiB` cleanly.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Default enabled state for bundled `nats` plugin (fresh & upgraded DBs):**  
   *Recommended default:* **Enabled by default** (seeded once per DB via `bundledSeededSlugs`, matching Decision #9's bundled-core spirit), because it has `0` background timers, sits quietly in its own **Setup › NATS Bus** tab with zero `Setup › System` clutter, and can be disabled or uninstalled cleanly in **Setup › Plugins** (dropping to `0` routes/tables/UI bytes). *(Alternative: seed disabled by default so `plugin_nats` schema is only created when an operator opts in.)*
2. **Additive `size?: "default" | "wide"` (`max-w-4xl` / `896px`) on `M.SettingsShell` for dense operator Setup plugin tabs:**  
   *Recommended default:* **Approve `size?: "default" | "wide"` on `M.SettingsShell` (~8 LOC in `packages/design-system`) + `width?: "default" | "wide"` on `PluginSlotSpec`**, keeping all existing Setup tabs at `max-w-xl` (`576px`) while letting **Setup › NATS Bus** (and future dense operator Setup plugins) breathe at `896px` on `1440px` desktop without horizontal table scrolling. *(Alternative: `0 LOC` in `packages/design-system`, compacting `NATS Bus` into `576px` with stacked 2×2 KPIs and 4-col tables.)*
3. **`PolicyGrant` scope for `nats:read` & `nats:configure`:**  
   *Recommended default:* **Keep existing v1 `POLICY_PROFILES` unchanged** (`owner` + `autonomous_delegate` via `plugin:*` receive `nats:read` + `nats:configure`; `viewer`/`operator` tokens opt in explicitly via `extraCapabilities: ["nats:read"]` / `["nats:configure"]`; `viaWebPairing` is blocked `403` on mutations). Zero policy-engine churn and consistent with `git-sync`, `p2p-webrtc`, and `net-wireguard`. *(Alternative A: add a generic Core `plugin:read` wildcard to `viewer`/`operator` in `packages/core/src/policy/evaluate.ts` + `profiles.ts` so read-only operators can inspect plugin telemetry without `extraCapabilities`. Alternative B: withhold `nats.update_stream_config`/`reset_stream_config` from `autonomous_delegate` by requiring an owner browser session or an explicit policy-engine deny seam.)*
4. **Add browser-safe `ThermiteClient.callPlugin(method, path, input?, opts?)` to `packages/core/src/client.ts` (`~25 LOC`):**  
   *Recommended default:* **Yes — add `callPlugin`** so dynamic `ui/client.mjs` plugins talk to Control through `@thermite/core/client` (Tenet #2) instead of repeating ad-hoc `fetch` wrappers. *(Alternative: `0 LOC` in `client.ts`, using a local same-origin `fetch` wrapper in `ui/client.mjs` matching `p2p-webrtc` / `net-wireguard`.)*

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `owner` · Date: `2026-12-05` · Decisions locked: All 4 recommended defaults approved (Q1: enabled by default, disableable; Q2: additive opt-in `size?: "default" | "wide"` on `M.SettingsShell` + `SlotMeta.width`; Q3: keep `POLICY_PROFILES` unchanged + `viaWebPairing` guard; Q4: add browser-safe `ThermiteClient.callPlugin`).

---

## What the build changed

*Gate 6 verified on `2026-12-05`; awaiting owner Human Checks before `git mv docs/plan/v1/phases/nats-plugin.md docs/plan/v1/phases/_completed/nats-plugin.md` (and `git mv docs/plan/v1/mockups/nats-plugin.html docs/plan/v1/mockups/_completed/nats-plugin.html`).*

- **Plan vs. built deltas:**
  - Added `SERVICE_UNAVAILABLE: 503` to `packages/core/src/errors.ts` (`ERROR_HTTP_STATUS`), mapped `503` in `packages/core/src/client.ts` `mapHttpError`, and mapped `SERVICE_UNAVAILABLE: -32053` in `packages/control/src/door/mcp.ts` so `in_memory` live-mutation rejections stay typed end-to-end across REST, MCP, SDK, and CLI.
  - Wired bundled `nats` + live `onPluginSetEnabled`/`onPluginInstall`/`onPluginUninstall` + `bundledPluginManifests` into `scripts/dev-portal.mjs` (`+78` LOC) so `npm run dev:portal` serves `/v1/plugins/nats/ui.js` in `in_memory` mode with full Setup › Plugins Enable/Disable parity.
  - Placed the live NATS `2.15.1-alpine` CI integration suite in dedicated opt-in `packages/control/tests/nats-plugin.integration.test.ts` (`359` LOC, gated on `THERMITE_NATS_INTEGRATION=1`) invoked from `.github/workflows/ci.yml` (`integration-services`).
- **Actual LOC vs. bound:**
  - **Core additive seams:** `+934` net (`+975` gross) across workspace packages (`core/bus/streams.ts` `+379`, `core/client.ts` `+61`, `core/bus/principals.ts` `+1/-1`, `core/errors.ts` `+1`, `runner/nats.ts` `+1`, `design-system/settings-shell.tsx` `+8/-1`, `ui/plugin-bridge.ts` `+7/-1`, `ui/SetupView.tsx` `+26/-5`, `control/bus/control-bus.ts` `+305/-10`, `control/runtime.ts` `+157/-19`, `control/server.ts` `+4/-1`, `control/door/handlers.ts` `+18/-2`, `control/door/mcp.ts` `+6/-1`, `control/index.ts` `+1`) plus `+78` in `scripts/dev-portal.mjs` (`+1,012` net / `+1,053` gross total; est. `<= 600`).
  - **Bundled `nats` plugin prod:** `3,591` LOC (`plugin.json` `16`, `migrations/001_init.sql` `22`, `actions.ts` `320`, `monitor.ts` `809`, `index.ts` `460`, `ui/client.mjs` `1,964`; est. `<= 1,200`).
  - **Total prod:** `4,525` net packages (`4,603` net incl. `scripts/dev-portal.mjs`) vs `1,800` initial estimate. Growth is explained by Biome 100-col vertical formatting of zero-bare-import `React.createElement` dynamic ESM `ui/client.mjs` (full desktop tables + mobile responsive cards + all 3 tabs + all 6 states + `M.DiffView` + audit history), complete SSRF / streaming-2 MiB-cap / rate-tracker / allowlist projection in `monitor.ts`, and `scripts/dev-portal.mjs` live wiring — zero dead code or speculative layers.
  - **Tests:** `1,961` net LOC (`bus-stream-overrides.test.ts` `290`, `nats-plugin.test.ts` `1,202`, `nats-plugin.integration.test.ts` `359`, existing test updates `+112/-2`) vs `850` initial estimate (includes dedicated `359`-LOC real-NATS 2.15.1 CI integration suite and exhaustive M1/M2 security and lifecycle proofs).
  - **Checks verified:** `npm run check -- --all` (`ok in 68.40s`: 18/18 `typecheck`, 499-file Biome `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `574 pass / 0 fail / 2 opt-in CI skipped`, `build:ui` with `0` NATS UI bytes in `index-*.js` and `plugin-nats` in `docs-*.js`), `node scripts/checks/public.mjs --untracked` (`1141` files, `0` hits), `bash -n setup.sh deploy/thermite && sh -n join.sh`, live CLI (`thermite nats {overview,streams,get-stream-config,update-stream-config --dry-run} --json`), and real headless Chromium Playwright checks at `1440×900` & `390×844` in Light & Dark (`0` console errors, `0` failed requests, `0px` horizontal overflow, `0` `:8222` dials in `in_memory`, `<PluginErrorBoundary>` crash isolation, and live Setup › Plugins Disable/Re-enable).
- **Not tested / follow-ups:** Live `nats:2.15.1-alpine` integration test (`packages/control/tests/nats-plugin.integration.test.ts`) runs in GitHub Actions CI (`docker` and `nats-server` are absent in this local dev container); live healthy `$SYS` Overview UI state was visually verified in Chromium via Playwright route stubs alongside real unmocked `dev:portal` `in_memory` and Plugins toggle tests; owner Human Checks remain before moving `nats-plugin.md` and `nats-plugin.html` to `_completed/`.
