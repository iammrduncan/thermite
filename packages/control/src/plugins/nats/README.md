# Bundled `nats` Plugin

Bundled core plugin for on-demand NATS & JetStream observability and restart-persistent stream retention and scaling controls (`EVENTS`, `JOBS`, `LIVE`). Use it to inspect broker health, connections, `THERMITE`-account subscriptions, and JetStream consumer lag, or to tune stream limits without SSHing into the NATS host or cluttering Core views.

```sh
# Inspect broker health, JetStream usage, and principals (single-shot 1s rate sample)
thermite nats overview --sample-ms 1000 --json

# Inspect EVENTS, JOBS, and LIVE streams + durable consumers
thermite nats streams --json

# Preview a LIVE retention change with dry-run diff and guardrail warnings
thermite nats update-stream-config LIVE \
  --patch '{"maxAgeSec":7200,"maxBytes":536870912}' \
  --dry-run --reason "Extend LIVE retention for multi-hour run" --json
```

## Actions & surface parity

All 7 actions are declared once in [`actions.ts`](actions.ts) (`NATS_PLUGIN_ACTIONS`, re-exported from `@thermite/control`) and registered via `PluginApi.registerActions`. REST (`/v1/plugins/nats/*`), policy-filtered MCP (`nats_*`), `/v1/catalog.json`, dynamic CLI discovery (`packages/cli/src/plugins.ts`), and `ThermiteClient` all derive from that single declaration.

| Action | HTTP route | MCP tool & hints | Canonical CLI | Capability |
| --- | --- | --- | --- | --- |
| `nats.overview` | `GET /v1/plugins/nats/overview` | `nats_overview` (`readOnly`, `idempotent`) | `thermite nats overview [--sample-ms <0..2000>] [--json]` | `nats:read` |
| `nats.streams` | `GET /v1/plugins/nats/streams` | `nats_streams` (`readOnly`, `idempotent`) | `thermite nats streams [--stream <EVENTS\|JOBS\|LIVE>] [--include-subjects] [--max-subjects <1..200>] [--json]` | `nats:read` |
| `nats.connections` | `GET /v1/plugins/nats/connections` | `nats_connections` (`readOnly`, `idempotent`) | `thermite nats connections [--limit <1..200>] [--sort <in_msgs\|out_msgs\|pending\|uptime>] [--json]` | `nats:read` |
| `nats.subscriptions` | `GET /v1/plugins/nats/subscriptions` | `nats_subscriptions` (`readOnly`, `idempotent`) | `thermite nats subscriptions [--prefix <str>] [--limit <1..500>] [--json]` | `nats:read` |
| `nats.get_stream_config` | `GET /v1/plugins/nats/streams/:stream/config` | `nats_get_stream_config` (`readOnly`, `idempotent`) | `thermite nats get-stream-config <stream> [--json]` | `nats:read` |
| `nats.update_stream_config` | `PATCH /v1/plugins/nats/streams/:stream/config` | `nats_update_stream_config` (`destructive`, `idempotent`) | `thermite nats update-stream-config <stream> --patch '<json>' [--dry-run] [--allow-history-discard] [--reason <str>] [--json]` | `nats:configure` |
| `nats.reset_stream_config` | `POST /v1/plugins/nats/streams/:stream/reset` | `nats_reset_stream_config` (`destructive`, `idempotent`) | `thermite nats reset-stream-config <stream> [--dry-run] [--reason <str>] [--json]` | `nats:configure` |

- **CLI alias form:** Every command also accepts `thermite plugin nats.<verb> [<stream>]` (for example, `thermite plugin nats.get_stream_config LIVE --json`).
- **SDK parity:** TypeScript/Node callers invoke typed `client.callAction(NATS_PLUGIN_ACTIONS.overview, {})`; browser dynamic UI modules call `client.callPlugin("GET", "/v1/plugins/nats/overview")` through `window.__THERMITE_PLUGIN_RUNTIME__.client`.

## Authorization, redaction & audit (`PolicyGrant`)

- **Profile grants:** `owner` (`"*"`) and `autonomous_delegate` (`"plugin:*"`) hold `nats:read` and `nats:configure`. `viewer` and `operator` hold no plugin capabilities by default (`403 FORBIDDEN`) and opt in explicitly via `extraCapabilities: ["nats:read"]` or `["nats:read", "nats:configure"]`.
- **Structural denials:** Internal `run_worker` and `run_advisor` principals and run/campaign-scoped grants (`scope.runIds` / `scope.campaignIds`) are denied (`403 FORBIDDEN`) across all 7 actions.
- **Web pairing guard (`viaWebPairing`):** `nats.update_stream_config` and `nats.reset_stream_config` reject web-paired sessions (`ctx.auth.viaWebPairing === true`) with `403 FORBIDDEN`.
- **Allowlist projection & redaction:**
  - Server payloads are strictly allowlist-projected — `store_dir`, `connect_urls`, `config_load_time`, full NKey public keys, NKey seeds, JWTs, and TLS keys are never exposed.
  - `nats.overview` `accounts[].principals[]` exposes only 8-character public key prefixes (`"…"`).
  - `nats.connections` sets `ip: null`, `port: null`, `ipRedacted: true` unless the caller satisfies `nats:configure`.
  - `nats.subscriptions` filters strictly to the `THERMITE` account and excludes `_INBOX.*`, `$SYS.*`, and `$JS.API.*`.
- **Dual-layer audit:** Door records every invocation (including reads and `dryRun: true`) in `thermite_audit`. Every applied (non-`dryRun`) `update_stream_config` and `reset_stream_config` also writes a diff entry (`stream`, `action`, `diff`, `reason`, `actor_id`, `actor_kind`, `grant_id`, `applied_at`) to `plugin_nats.override_audit`.

## Telemetry transports, fallback & modes

| Mode / source | When used | Behavior |
| --- | --- | --- |
| `mode: "live"`, `source: "sys"` | Real NATS broker with `users.conf` + `system_account: SYS` (`systemPrincipal()` allows `VARZ`, `JSZ`, `CONNZ`, `SUBSZ`) | JetStream state, consumers, bounded subject paging, and config updates use `$JS.API` over Control's `nc`; server telemetry targets `$SYS.REQ.SERVER.<serverId>.{VARZ,JSZ,CONNZ,SUBSZ}` over `sysNc` with lightweight queries (`JSZ` without embedded streams/consumers, `CONNZ` with `subs: 0`). |
| `mode: "live"`, `source: "http"` | `$SYS` fails (`503 No Responders`, permission error, timeout, or no `systemSeed`), e.g. `deploy/compose.dev.yaml` | Falls back to HTTP monitoring at `THERMITE_NATS_HTTP_URL` or `http://<configured-nats-host>:8222`. Enforces host pinning against configured NATS hosts, `redirect: "error"`, a `3s` timeout, and a `2 MiB` streaming byte cap. |
| `mode: "live"`, `source: "js_only"` | `$JS.API` succeeds, but both `$SYS` and HTTP `:8222` monitoring fail | `nats.overview` returns `server: null` and JetStream usage from `getAccountInfo()` with a `degradedReason`; `connections` and `subscriptions` report `source: "unavailable"`. |
| `mode: "in_memory"`, `source: "in_memory"` | Control runs without a live NATS broker (`npm run dev:portal`, in-memory test bus where `bus.natsAdmin` is undefined) | Never dials `:8222`. Reports canonical `JETSTREAM_STREAMS` defaults read-only, allows `dryRun: true` previews, and rejects non-`dryRun` mutations with `503 SERVICE_UNAVAILABLE`. |

- **On-demand throughput rates (zero background timers):** `rates` (`inMsgsPerSec`, `outMsgsPerSec`, `inBytesPerSec`, `outBytesPerSec`) is derived lazily on request using monotonic `performance.now()` deltas (`0.5s <= dt <= 300s`). Baseline resets cleanly if `{ serverId, start }` changes (broker restart) or counters decrease. Pass `sampleMs` (`0..2000`; positive values wait `max(500, min(2000, sampleMs))` respecting request cancellation) for one-shot CLI/MCP rate readings.
- **Bounded subject breakdown:** `nats.streams` skips subject enumeration unless `includeSubjects: true` is passed. When enabled, raw `$JS.API.STREAM.INFO.<name>` paging caps at `<= 4` pages (`<= 1,000` raw entries) and returns up to `maxSubjects` (`1..200`, default `50`) plus `totalSubjects` and `subjectsTruncated`.

## Stream defaults, guardrails & restart persistence

### Canonical `JETSTREAM_STREAMS` defaults

Immutable stream fields (`name`, `retention`, `storage`, `subjects`) are rejected if included in a patch. Durations use integer seconds (`maxAgeSec`, `duplicateWindowSec`) in API and PostgreSQL schemas and convert to exact nanoseconds at the NATS wire boundary.

| Field | `EVENTS` | `JOBS` | `LIVE` |
| --- | --- | --- | --- |
| `retention` *(immutable)* | `"limits"` | `"workqueue"` | `"limits"` |
| `storage` *(immutable)* | `"file"` | `"file"` | `"file"` |
| `discard` | `"new"` | `"new"` *(locked)* | `"old"` *(locked)* |
| `discardNewPerSubject` | `false` | `true` *(locked)* | `false` *(locked)* |
| `compression` | `"s2"` | `"none"` | `"none"` |
| `maxAgeSec` | `0` *(unlimited)* | `604800` (`7d`) | `3600` (`1h`) |
| `maxBytes` | `-1` *(unlimited)* | `-1` *(unlimited)* | `268435456` (`256 MiB`) |
| `maxMsgsPerSubject` | `-1` *(unlimited)* | `256` | `1000` |
| `maxMsgSizeBytes` | `-1` *(server default)* | `1048576` (`1 MiB`) | `-1` *(server default)* |
| `duplicateWindowSec` | `0` *(NATS 2m default)* | `604800` (`7d`) | `0` *(NATS 2m default)* |

### Validation guardrails (`400 VALIDATION_ERROR`)

Pure Sans-I/O validation (`validateStreamOverride` in [`packages/core/src/bus/streams.ts`](../../../../core/src/bus/streams.ts)) evaluates every patch against the merged effective config:

- **Universal & cross-field rules:**
  - Unknown or immutable keys (`name`, `retention`, `storage`, `subjects`) are rejected (`strict()`).
  - `0` is rejected on `maxBytes`, `maxMsgsPerSubject`, and `maxMsgSizeBytes` (use `-1` for unlimited / server default).
  - `maxAgeSec`: `0..315_360_000` (`0` = unlimited, up to `10y`). `duplicateWindowSec`: `0..2_592_000` (`0` = NATS `120s` default, up to `30d`).
  - Whenever `maxAgeSec > 0`: `duplicateWindowSec <= maxAgeSec`, and if `duplicateWindowSec === 0` then `maxAgeSec >= 120`.
  - `discardNewPerSubject === true` requires `discard === "new"` and `maxMsgsPerSubject > 0`.
  - `maxMsgSizeBytes` cannot exceed live `server.maxPayloadBytes` (`1 MiB` default in `deploy/nats.conf`).
- **Per-stream invariants:**

| Stream | Rejected (`400 VALIDATION_ERROR`) | Warnings & required opt-ins |
| --- | --- | --- |
| `EVENTS` | `maxMsgSizeBytes` in `1..65_535` (`< 64 KiB`); `maxAgeSec` in `1..3_599` (`< 1h`); `maxBytes > 0` below live `currentBytes`; finite `maxBytes > 0` or `maxMsgsPerSubject > 0` while `discard === "new"` (prevents PG-commit / NATS-reject split-brain) unless also switching to `discard: "old"` with `allowHistoryDiscard: true`. | Setting `discard: "old"` or `maxAgeSec > 0` requires `allowHistoryDiscard: true`. Tightening limits under `discard: "old"` warns of immediate JetStream purge. Changing `compression` notes new blocks only. |
| `JOBS` | `discard !== "new"`; `discardNewPerSubject !== true`; `maxMsgSizeBytes` in `1..1_048_575` (`< 1 MiB`); `maxBytes` in `1..16_777_215` (`< 16 MiB`); `maxMsgsPerSubject <= 0` or `< 16`; `duplicateWindowSec < 60` (including `0`). | `maxMsgSizeBytes > 1 MiB` warns that Control and Runner job JSON encoders enforce a `1 MiB` ceiling (`MAX_JOB_PAYLOAD_BYTES`). Changing `compression` notes new blocks only. |
| `LIVE` | `discard !== "old"`; `discardNewPerSubject === true`; `maxAgeSec === 0`, `< 60`, or `> 604_800` (`60s..7d`); `maxBytes <= 0`, `< 16 MiB`, or `> 16 GiB`; `maxMsgsPerSubject <= 0` or `< 100`; `maxMsgSizeBytes` in `1..65_535` (`< 64 KiB`). | Tightening `maxAgeSec`, `maxBytes`, or `maxMsgsPerSubject` warns of immediate JetStream purge. `compression: "s2"` notes CPU cost on high-churn logs + new blocks only. |

### Restart persistence & reset baselines

- **No restart clobbering:** Core `provisionStreams()` inspects `jsm.streams.info()` first — creating streams only on NATS `10059` (not found) and merging only missing core subjects on existing streams without overwriting tuned limits.
- **Boot reconciliation & NATS-first commits:** When enabled, `setup(t)` runs [`migrations/001_init.sql`](migrations/001_init.sql) in `plugin_nats` and reconciles persisted `plugin_nats.stream_overrides` onto JetStream (restoring them if the NATS store volume was recreated). Live updates apply to NATS first, then commit `stream_overrides` and `override_audit` inside a single PostgreSQL transaction.
- **True reset to defaults:** `nats.reset_stream_config` calls `streamSpecToNatsUpdateConfig()` with explicit reset values (`max_bytes: -1`, `max_msgs_per_subject: -1`, `max_msg_size: -1`, `duplicate_window: 0`, `discard_new_per_subject: false`, `compression: "none"`) so `jsm.streams.update()`'s `Object.assign` merge actually clears overrides.

### `LIVE` stream vs. `RunLiveBuffer`

JetStream's `LIVE` stream (`t.run.*.live.*`, `t.machine.*.job.*.live`, `t.need.*.live`, `t.live.*.*`) controls broker-side retention for external or durable `live-reader` consumers. Browser live-trace SSE reconnects (`/v1/runs/:runId/live`) replay from Control's in-memory `RunLiveBuffer` (`25` turns, `256 KiB` per run, `64` runs in `packages/control/src/engine/live-buffer.ts`), not from JetStream `LIVE`.

## UI, configuration & zero-cost disablement

- **UI placement:** Serves zero-bare-import browser ESM from `GET /v1/plugins/nats/ui.js` (`auth: "public"`) into the `setup.section` slot as **Setup › NATS Bus** (`#/setup/nats`, `M.SettingsShell` `size="wide"`), with three inner tabs (`Overview`, `Streams & Consumers`, `Retention & Scaling`). **Setup › System** stays untouched, and `Auto-refresh (5s)` defaults to OFF.
- **Enable / disable & zero idle cost:** Tracked in `thermite_plugins` and seeded enabled once per database via `bundledSeededSlugs` (`thermite_settings` `plugins_bootstrap`). Disabling `nats` in **Setup › Plugins** (`plugins.set_enabled("nats", false)`) unloads all routes and actions, clears rate-delta state, cancels in-flight probes, and persists across restarts. A fresh boot with `nats` disabled creates `0` `plugin_nats` schemas/tables, `0` background timers, `0` routes/actions, and `0` UI bundle bytes.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `THERMITE_NATS_URL` | `nats://127.0.0.1:4222` | NATS JetStream server URL(s) used by Control and host-pinning for HTTP monitoring fallback. |
| `THERMITE_NATS_HTTP_URL` | *(derived `:8222`)* | Optional explicit NATS HTTP monitoring URL (for example `http://127.0.0.1:18222`) when `$SYS` monitoring is unavailable. |

## Testing

```sh
# Pure Sans-I/O stream override & principal unit tests
node scripts/test.mjs packages/core/tests/bus.test.ts packages/core/tests/bus-stream-overrides.test.ts

# Bundled plugin unit & PGlite lifecycle tests
node scripts/test.mjs packages/control/tests/nats-plugin.test.ts

# Live NATS 2.15.1 integration test (requires a running nats-server; exercised in CI)
THERMITE_NATS_INTEGRATION=1 node scripts/test.mjs packages/control/tests/nats-plugin.integration.test.ts
```
