# Unified Explorer All-Logs, First-Class LLM Tracing, Slice-and-Dice Dashboards & Optional OTLP Plugin

**Track:** `Phase / Architecture` *(multi-wave observability foundation: Core durable log/trace + LLM request/response persistence, unified Explorer & Attempt Inspector, Core `analytics.query` + Explorer Saved Views + Plane 2 streaming export + always-enabled Core bundled `dashboards` plugin, and future additive `PluginApi.telemetry` seam)*  
**Status:** `Phase A Implemented (Gate 6 — awaiting owner Human Checks)` · `Phase B Verified (2026-12-09)` *(via [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D)* · `Phase C Proposed`  
**Intake (Gate 1):** Field attempt-diagnosis failure (`attempt 189575d6...` stdout/stderr uninspectable in Explorer & Attempt Inspector) + operator need for flexible slice-and-dice telemetry dashboards & scrubbed LLM request/response inspection · Requirements `REQ-087`–`REQ-090` & `REQ-104` *(recorded in [`requirements.md`](../requirements.md) §5.21 & §5.23; `REQ-087`–`REQ-088` `Implemented` `2026-12-07` awaiting owner Human Checks, `REQ-089` paired with `REQ-104` `Verified` `2026-12-09` via [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D, `REQ-090` `Proposed` for Phase C)* · Wave / Goal `v1.1–v1.2 / Unified Observability Foundation`  
**UX Mockups (Gate 4):** [`docs/plan/v1/mockups/explorer-all-logs.html`](../mockups/explorer-all-logs.html) *(Phase A & initial Phase B standalone offline Magnesium mockup at `1440px` & `390px`, Light & Dark)* · [`docs/plan/v1/mockups/_completed/v1-mockup-parity/`](../mockups/_completed/v1-mockup-parity/) *(updated, verified & archived Phase B real-app patch mockup — `Tabs 6. Explorer` & `7. Dashboards`)* · **LOC bound (original Gate 4 plan; see `## What the build changed` for measured LOC):** **Phase A:** `<= 2,850` prod LOC + `<= 1,350` test LOC · **Phase B:** `<= 2,300` prod LOC + `<= 1,100` test LOC *(re-budgeted to `<= 3,400` prod + `<= 1,650` test in `v1-mockup-parity.md` Wave D)* · **Phase C (Optional Plugin):** `<= 950` prod LOC + `<= 450` test LOC *(Phase A & C: `0` new runtime npm dependencies; Phase B: `+1` MIT UI dependency `chart.js@^4.6.3` declared in `packages/design-system/package.json` strictly behind `@iammrduncan/magnesium/charts` and dynamically loaded via `magnesium.loadCharts` → `0 KB` initial bundle outside `#/plugins/dashboards`; `0` server deps)*

- **Durable attempt logs, agent traces & first-class scrubbed LLM request/response telemetry in Core PostgreSQL 18 (`REQ-087` — `Implemented` `2026-12-07`):** Persist secret-scrubbed, head+tail bounded (`2 MiB`/job default), retention-pruned (`14d` default) log/trace chunks in `thermite_log_streams` / `thermite_log_chunks` AND every LLM HTTP exchange (`bootstrap`, `worker`, `research`, `teacher`, `reviewer`, `auditor`, `combiner`, `check`, plus legacy `planner`/`advisor` — including `429`/`5xx` retries and non-SSE errors) in `thermite_llm_requests` (migration `012_telemetry_logs`; auth headers stripped, `observability.captureLlmPayloads: "truncated"` `64 KiB`/side default), fixing the missing `attemptId`/`laneId`/`stepId`/`seq` correlation in `packages/control/src/server.ts` (`onJobLive`) with `0` extra containers, `0` NATS ACL changes, `0` runner DB/secret/sidecar coupling, and `100%` PGlite parity.
- **One Action Surface & unified Magnesium Explorer + Prompt/Response & Attempt Inspector (`REQ-088` — `Implemented` `2026-12-07`):** Added `logs.{query,facets,context}`, `attempts.logs`, and `llm_requests.{list,get}` to `CORE_ACTIONS` (`60 → 66` in Phase A; `86` total on `v1` today, plus SSE `GET /v1/logs/live`) with strict `deferScopeToHandler: true` SQL `PolicyGrant` scoping (`run_worker`/`run_advisor` unconditionally `403 FORBIDDEN`), upgrading **Explorer** (`#/explorer`, zero new core nav slot) with `LLM requests` (`Prompt / Response` inspector + `Model`/`Provider` facets) and adding inline `Diff | Logs` + `Open in Explorer` deep-linking (`#/explorer?run=...&attempt=...`) directly in the Run Workspace Attempt Inspector.
- **Core `analytics.query`, Explorer Saved Views, Plane 2 Streaming Export, Core Bundled `dashboards` Plugin (`REQ-089` / `REQ-104` — `Verified` `2026-12-09`) & Optional Apache-2.0 OTLP/Victoria Seam (`REQ-090` — `Proposed`):** Shipped via [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D: Core migration `014_explorer_views_metrics` (`thermite_explorer_views`, `thermite_metric_samples`), `+4` Core `CORE_ACTIONS` (`explorer.views_{list,save,delete}`, safe allowlisted `POST /v1/analytics/query`), additive `logs.query` (`sort?: "time" | "duration"`, comma-separated `level:error,warn`, bounded `includeContentPreview`), `O(1)`-heap streaming **`POST /v1/explorer/export`** (`jsonl | csv`, `50,000` rows / `100 MiB`, Plane 1 Git clone cross-link, **`thermite explorer export`**), and an always-enabled Core bundled **`dashboards`** plugin at `packages/control/src/plugins/dashboards/` (`core: true`, `plugin_dashboards.dashboards`, mounted at `#/plugins/dashboards` via `nav.item` separate from pure `Explorer`, `+3` plugin actions `dashboards.{list,save,delete}` with `dashboards:{read,write}` in `POLICY_PROFILES.viewer`/`operator`, lazy `<Chart />` over `chart.js@^4.6.3` MIT via `magnesium.loadCharts`, and dual-mode `Table` widgets). Phase C (`REQ-090`: additive `PluginApi.telemetry` seam + zero-dep `plugins/observability-otel` + opt-in Apache-2.0 VictoriaLogs/VictoriaMetrics Compose profile) remains `Proposed` — never embedding AGPL-3.0 LGTM containers or Grafana iframes into Core.

**What prompted this:**
> Attempting to diagnose why candidate attempt `189575d6...` failed revealed that Thermite has no durable per-attempt stdout/stderr log store and no way to inspect attempt logs from either the Run Workspace Attempt Inspector or Explorer — only a `64 KiB` ephemeral in-memory `RunLiveBuffer` non-turn slice (wiped on restart) and a `1h` / `1,000`-message NATS `LIVE` ring. In addition, operators need to inspect the last N LLM requests and responses sent (prompt, tool calls, response, TTFT, latency, token/cache/cost breakdown) and build/edit custom slice-and-dice dashboards (e.g., *Token usage by model × run*, *p95 latency by model over time*, *Last 50 LLM requests & responses*) directly inside Explorer.
>
> Owner direction: *"I feel like I should be able to view logs of any attempt in the explorer... do some research on how to best do that and then plan a phase for explorer-all-logs. We may need to look into something like loki/prometheus/alloy/grafana or something like that that we can embed as we need robust log/trace/event viewer and explorer... and want to save dashboards and stuff in the future."*

---

## 0. Core or plugin (Gate 3)

**Placement:** **Hybrid — Core Durable Log/Trace & LLM Exchange Store + Pure Magnesium Explorer, Saved Views, `analytics.query` & Plane 2 Streaming Export (Phase A + Phase B Core) + Always-Enabled Core Bundled `dashboards` Plugin (`packages/control/src/plugins/dashboards/`, `core: true`, Phase B) + Optional External Telemetry Plugins behind `PluginApi.telemetry` (Phase C, `Proposed`).**

Why this exact boundary satisfies [`README.md`](../README.md) §1, [`decisions.md`](../decisions.md) §1 & `decisions.md:53` (*"never AGPLv3"*), and `AGENTS.md` Tenets #1–#6:

1. **Every run needs durable attempt/job/prepare/agent logs AND scrubbed LLM request/response telemetry (`Core`, Phase A — `Implemented`):** Diagnosing why a candidate build, goal check, `prepare_runtime`, or model turn failed — or inspecting what prompt, tool calls, and HTTP status an agent turn actually exchanged with its provider — is a universal daily workflow for every Solo Builder, Delegated Operator Agent (via MCP/CLI), and Multi-Machine Lab Operator. It works out of the box on the 3-service Compose stack (`control`, `nats`, `db`), on `npm run dev:portal`, and in in-process PGlite unit tests with zero external sidecars.
2. **Saved Views, Declarative `analytics.query`, Plane 2 Streaming Export (`Core`) & Core Bundled `dashboards` Plugin (`core: true`, Phase B — `Verified` via [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D):** Keeping Explorer (`#/explorer`) laser-focused on Logs & Events, Saved Views, flat Inspector, and `O(1)` streaming `POST /v1/explorer/export` while shipping **Dashboards** as an always-enabled Core bundled plugin (`packages/control/src/plugins/dashboards/`, `plugin_dashboards.dashboards` via `PluginSql`, mounted at `#/plugins/dashboards` via the locked `nav.item` slot) powered by Core `analytics.query` / `logs.query` and a thin product-agnostic `<Chart />` wrapper over `chart.js@^4.6.3` (`MIT`, strictly behind `@iammrduncan/magnesium/charts` exposed lazily via `magnesium.loadCharts`) preserves `PolicyGrant` run/campaign scoping, Light/Dark/`theme-dracula` OKLCH parity, MCP/CLI dashboard authoring, and `390px` mobile craft with `0` extra containers and `0` 6th core nav slot.
3. **External observability stacks (OTLP, VictoriaLogs/VictoriaMetrics, Loki/Prometheus/Tempo/Grafana, OpenObserve, SigNoz) belong strictly behind optional `PluginApi.telemetry` plugins (`Plugin`, Phase C — `Proposed`):** Multi-terabyte log retention, PromQL/LogQL alerting, and existing enterprise Grafana clusters are optional scale/integration workflows. Keeping them as disableable plugins avoids forcing AGPL-3.0 components (Grafana, Loki, Tempo, OpenObserve) or `4` extra containers (`~650–960 MB` images, `1.0–2.5+ GB` active RAM) onto every Thermite install.

### 0.1 Core vs. Plugin Split Matrix

| Concern | Placement & Status | Rationale (Gate 3) |
| --- | --- | --- |
| Runner `RunnerLiveChunk` optional `stepId` + Control `onJobLive` (`packages/control/src/server.ts:793`) correlation (`attemptId`, `campaignId`, `laneId`, `jobKind`, `stepId`, `seq`) + maintenance job capture | **Core (`packages/runner`, `packages/control`) — Phase A `Implemented`** | Every run produces runner logs; zero NATS ACL changes (`runner:<id>` already publishes `t.machine.<id>.job.*.live`). |
| Pure Sans-I/O query parser (`level:error,warn`), secret redactor (`scrubLogText` + `scrubLlmPayload`), head+tail byte-cap math, histogram bucketing, `QuerySpec`, `DashboardWidgetSchema` & CSV/export helpers (`packages/core/src/telemetry/`) | **Core (`packages/core`) — Phase A `Implemented` · Phase B `Verified`** | `zod`-only, `0` I/O, shared by Control ingest, Door query/analytics/export handlers, Core `dashboards` plugin, CLI, and UI (`Tenet #4`). |
| PG 18 + PGlite chunked log/trace tables + first-class `thermite_llm_requests` (`012_telemetry_logs`), `createLlmCaptureFetch` (`harness-libfx`), head+tail ingest buffer, `14d` / `2 GiB` log & `1 GiB` LLM GC, `logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}`, SSE `GET /v1/logs/live` | **Core (`packages/core`, `packages/harness-libfx`, `packages/control`) — Phase A `Implemented`** | Zero extra containers; single Action Surface (`CORE_ACTIONS`); strict auth-header stripping & `PolicyGrant` SQL scoping; full PGlite parity. |
| Upgraded pure **Explorer** (`#/explorer`) w/ `LLM requests` source + flat `Prompt / Response` & `Context ±20` inspector, Saved Views, streaming `Export` dialog, Attempt Inspector `Diff \| Logs` + `Open in Explorer`, rich URL deep-links (`EXPLORER_QUERY_KEYS = 14`) | **Core (`packages/ui`) — Phase A `Implemented` · Phase B `Verified`** | Uses existing built-in Explorer nav slot (`0` new core nav items); consumes `@thermite/core/client` (`Tenet #2`). |
| Thin OKLCH `<Chart />` wrapper over `chart.js@^4.6.3` (`MIT`, lazy subpath `@iammrduncan/magnesium/charts`, exposed via `magnesium.loadCharts` on `ThermitePluginRuntime`) | **Core Design System (`packages/design-system`, Phase B — `Verified`)** | Product-agnostic (`0` `@thermite/*` imports), native OKLCH via `@kurkle/color@0.6+`, `0 KB` initial bundle outside `#/plugins/dashboards` (`Tenet #6`). |
| Core migration `014_explorer_views_metrics` (`thermite_explorer_views`, `thermite_metric_samples`), `explorer.views_{list,save,delete}`, allowlisted `analytics.query`, additive `logs.query` (`sort`/`level:a,b`/`includeContentPreview`), bounded fire-and-forget 1-min rollup writer + `LIMIT 5000` `30d` GC, Plane 2 streaming `POST /v1/explorer/export` + `thermite explorer export` | **Core (`packages/{core,control,cli,ui}`, Phase B — `Verified` via Wave D)** | Keeps Core Explorer fast and `PolicyGrant`-scoped with `O(1)` streaming export up to `50,000` rows / `100 MiB` (`0` extra containers, `100%` PGlite parity). |
| Always-enabled Core bundled **`dashboards`** plugin (`packages/control/src/plugins/dashboards/`, `core: true`, `BUNDLED_PLUGINS` + `requiredBundled`): `plugin_dashboards.dashboards` (`migrations/001_init.sql`), `nav.item` `#/plugins/dashboards`, `+3` plugin actions `dashboards.{list,save,delete}` (`dashboards:{read,write}` in `viewer`/`operator` profiles), `3` protected `builtin = TRUE` starters, dual-mode `Table` widgets (`query` + `rollup`), zero-bare-import ESM `ui/client.mjs` | **Core Bundled Plugin (`packages/control/src/plugins/dashboards/`, Phase B — `Verified` via Wave D)** | Top-level sidebar presence via locked `nav.item` without adding a 6th core nav slot or mixing dashboard tables into Core migrations (`Tenet #3`); server enforces `403` disable/uninstall, `409` update, boot self-heal, and anti-spoofing. |
| Additive `PluginApi.telemetry` (`registerSink`, `registerQueryBackend`, mirroring `t.kb`) | **Core seam (`packages/core/src/plugin`, Phase C — `Proposed`)** | Minimal general hook plugins plug into (`0` breaking changes; `plugin-breaks.json` stays `[]`). |
| `plugins/observability-otel` (zero-dep OTLP/HTTP JSON exporter incl. GenAI LLM spans) & optional `--profile observability-victoria` (Apache-2.0 VictoriaLogs/VictoriaMetrics) / BYO LGTM docs | **Optional Plugins (`plugins/observability-*`, Phase C — `Proposed`)** | `0` processes, `0` timers, `0` DB tables, `0` sockets, `0` UI bytes when disabled; keeps Core strictly Apache-2.0. |

- **Smallest `PluginApi` hook needed:**
  - **Phases A & B (shipped):** `None` on `PluginApi` (`packages/core/src/plugin/plugin-breaks.json` remains `{"version":"1.0.0","breaks":[]}`; `PLUGIN_UI_SLOTS` is `12` after Wave C added `campaign.advanced.section`). Phase B added only additive metadata/runtime seams: optional `core?: boolean` on manifests & `BundledPluginSpec`, `"dashboards:read"` / `"dashboards:write"` in `POLICY_PROFILES.{viewer,operator}` + `"dashboards"` in `installedPluginPrefixes`, optional `query?: string` on `{ kind: "plugin" }` routes & `PluginTabContext` (`#/plugins/dashboards?dashboard=<id>`), and lazy `magnesium.loadCharts` on `ThermitePluginRuntime`.
  - **Phase C (`Proposed`, 100% additive, `plugin-breaks.json` stays `[]`):** `t.telemetry` on `PluginApi` (`packages/core/src/plugin/telemetry.ts`, mirroring `KbPluginHooks` in `packages/core/src/plugin/kb.ts`):
    ```ts
    export type TelemetrySinkPlugin = Readonly<{
      id: string;
      version: string;
      exportLogs?(batch: readonly TelemetryLogBatchItem[], signal: AbortSignal): Promise<void>;
      exportMetrics?(batch: readonly TelemetryMetricSample[], signal: AbortSignal): Promise<void>;
      exportSpans?(batch: readonly TelemetrySpanItem[], signal: AbortSignal): Promise<void>;
      flush?(signal: AbortSignal): Promise<void>;
    }>;

    export type TelemetryQueryBackendPlugin = Readonly<{
      id: string;
      version: string;
      /** Invoked ONLY after Door validates PolicyGrant and injects mandatory allowedRunIds/allowGlobal. */
      queryLogs(req: ScopedExternalLogQuery, signal: AbortSignal): Promise<ExternalLogQueryResult>;
      queryFacets?(req: ScopedExternalFacetQuery, signal: AbortSignal): Promise<ExternalFacetResult>;
    }>;

    export type TelemetryPluginHooks = Readonly<{
      registerSink(sink: TelemetrySinkPlugin): void;
      registerQueryBackend(backend: TelemetryQueryBackendPlugin): void;
    }>;
    ```
- **Idle cost when disabled / overhead in Core:**
  - **Phase C plugins disabled (`Proposed`):** `0` processes, `0` timers, `0` `plugin_*` DB tables, `0` network sockets, `0` UI bundle bytes.
  - **Phase B `<Chart />` outside Dashboards (`Verified`):** lazy-loaded via `magnesium.loadCharts()` strictly when `#/plugins/dashboards` opens → **`0 KB`** downloaded on Home, Runs, Compute, Knowledge, Campaigns, Explorer, or Setup (verified in live Chromium network traces).
  - **Core Phase A/B idle overhead (zero active runs):** `0` extra containers, `0` extra runner daemons, `1` jittered 15-min retention GC task inside Control's existing `TaskScope` (`< 1 ms` no-op when empty), `0` writes when no jobs/turns/heartbeats arrive.

---

## 1. Research & prior art (Gate 2)

### 1.1 Historical Pre-Build Codebase Baseline (`2026-12-06`, before Phase A / Wave D)

> **Current `v1` state (`HEAD 3537a452`, `2026-12-09`):** Phase A (`7f4341e3`, `REQ-087`–`REQ-088`) and Phase B ([`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D `19970cff` + Wave E `5203c62c` + `30cb6867`, `REQ-089` / `REQ-104`) have now shipped on `v1`: `MIGRATIONS = 14` (`001_events`..`014_explorer_views_metrics`), `CONTROL_TABLES = 29` (plus `plugin_dashboards.dashboards` via Core bundled `packages/control/src/plugins/dashboards/`), `CORE_ACTIONS = 86` (+ `+3` Core `dashboards` plugin actions), `REST_NON_ACTION_ALLOWLIST = 41`, `portal.ts SPECIAL = 31`, `PLUGIN_UI_SLOTS = 12`, `ERGONOMIC_CLI_COMMANDS = 20`, and `EXPLORER_QUERY_KEYS = 14`. The numbered baseline below is preserved as the Gate 2 historical audit that motivated this phase.

Every file path and line number below was audited directly against live branch `v1` (`thermite@1.0.0-alpha.0`, pre-Phase-A `2026-12-06`):

1. **Why attempt logs disappear today (3 loss points + 3 correlation gaps):**
   - **Runner emission (`packages/runner/src/nats.ts:92-93`, `packages/runner/src/worker.ts:438-444, 523-532, 589-597, 668-681, 748-754`, `packages/runner/src/runtime-provisioner.ts:309-381`):** `RunnerLiveChunk` carries `{ jobId, machineId, stream: "stdout" | "stderr", data, atMs, seq }` published to NATS `LIVE` on `t.machine.<machineId>.job.<jobId>.live` (`packages/core/src/bus/subjects.ts:40-41`). Multi-step Goal jobs (`worker.ts:668-681`) prepend literal text `[step:<step.id>] ` to `data` instead of setting a structured `stepId` field.
   - **Correlation dropped in Control (`packages/control/src/server.ts:514-542`):** Although `job.dispatched` carries `attemptId`, `laneId`, `kind`, `goalId`, and `rejudgeOf` (`packages/core/src/machine/types.ts:323-325`, `reduce.ts:892-925`), and `onJobLive` already fetches `const job = record.getState().jobs[jobId]` at `server.ts:521`, lines `534-541` rebroadcast ONLY `{ jobId, machineId?, stream?, data, at }` onto `t.run.<runId>.live.job` — silently dropping `attemptId`, `laneId`, `jobKind`, `stepId`, and runner `seq`.
   - **Maintenance / system job logs dropped completely (`server.ts:521-529`):** Jobs with `jobId` prefixed `self_test:`, `prune_cache:`, or `artifact_op:` (`runId: "system"`) fail the `job?.runId` / `/^job:([^:]+):/` lookup and are discarded before buffering.
   - **`job.finished` keeps only a 240-char `tailLine` (`worker.ts:278-284`, `events.ts:46-59`):** Only a single truncated error line survives into `thermite_events`, and `job.finished` omits `attemptId` directly.
   - **Loss point #1 — Zero PG log storage:** `thermite_events` stores zero runner stdout/stderr, `prepare_runtime` logs, bootstrap logs, agent turn traces, or LLM HTTP exchanges.
   - **Loss point #2 — `RunLiveBuffer` `64 KiB` volatile cap (`packages/control/src/engine/live-buffer.ts:4-7, 222-231`):** Caps ALL non-turn entries (`turnGroup === null`, including `.job` logs) at `64 KiB` per run (`DEFAULT_LIVE_BUFFER_MAX_NON_TURN_BYTES`), evicted *first* before agent turns, within a `256 KiB` / `25`-turn / `64`-run RAM LRU — 100% lost on Control restart.
   - **Loss point #3 — NATS JetStream `LIVE` rolling window (`packages/core/src/bus/streams.ts:54-63`):** `discard: "old"`, `maxAgeNs: 1 hour`, `maxBytes: 256 MiB`, **`maxMsgsPerSubject: 1000`** (verbose builds >1,000 chunks overwrite early lines immediately), and `control-bus.ts` subscribes via live-only Core NATS `nc.subscribe` (no JetStream replay).
2. **Agent harness traces, LLM HTTP exchange capture gap & bootstrap logs (`packages/harness-libfx/src/{harness,sse-usage,anthropic-shim,guards,pg-persistence}.ts`, `packages/control/src/runtime.ts:1972-2032`, `packages/control/src/engine/bootstrap.ts:56-107`):**
   - `harness-libfx` streams `text_delta`, `reasoning_delta`, `tool_start`/`tool_end` (`<= 512`-char previews), `model_usage`, `compacted`, `provider_wait`, and `turn_end` stamped with `{ sessionId, role, laneId, attemptId }` on `t.run.<runId>.live.harness`.
   - `thermite_harness_journal` and `thermite_harness_checkpoints` (`migrations.ts:76-77`, `pg-persistence.ts:4-7`) store opaque `libfx` binary `BYTEA` frames keyed only by `session_id` — unsearchable and unqueryable by `runId`/`attemptId`/model/text.
   - **Verified live LLM HTTP middleware call graph:** All 4 Control harness creation sites route through `makeHarness(runId, forwardLiveEvents)` (`packages/control/src/runtime.ts:1972-2024`):
     - `runtime.ts:2032` — Teacher bootstrap (`runBootstrapCoordinator`, **passes `forwardLiveEvents = false`** — attaching capture to `onLiveEvent` would miss every bootstrap LLM call!).
     - `runtime.ts:2235` — Campaign scheduler (worker/planner/research/advisor); `runtime.ts:4345` — out-of-band advisor effects; `runtime.ts:4618` — rejudge engine.
   - Inside `openLibfxSession` (`packages/harness-libfx/src/harness.ts:88-111, 185-225`), the live fetch stack is:
     `createStreamErrorObserverFetch` → `createSseUsageFetch` (`sse-usage.ts:70`, which returns early on `!res.ok` or non-SSE JSON at line `74`) → `createRetryFetch` (`guards.ts:243`, which immediately calls `void res.body?.cancel()` on retryable `429`/`5xx` at `guards.ts:292`) → `createStallGuardFetch` → `route` (`createLoopbackRouteFetch` → `createAnthropicMessagesFetch` at `anthropic-shim.ts:209` → custom headers → `fetch`).
   - Because `createAnthropicMessagesFetch` sits inside `route` (`harness.ts:102`), it already translates Anthropic `/v1/messages` SSE into uniform OpenAI-shaped chunks (preserving `cache_read_input_tokens` and `cache_creation_input_tokens`) while `spec.provider.apiShape` preserves `"anthropic_messages"`. Today, none of those HTTP request/response bodies, HTTP statuses, retry attempts, or tool-call payloads are persisted — only aggregate `model_usage` counters (`harness.ts:144-147`).
   - `BootstrapLogBuffer` (`bootstrap.ts:56-107`, exposed via `runs.bootstrap_log`) keeps `500` entries in RAM only (lost on restart).
3. **Domain events, audit & boot-replay constraint (`packages/control/src/record/{migrations,writer}.ts`, `packages/control/src/door/run-data.ts:149-286`):**
   - `thermite_events` (`migrations.ts:46-50`) has indexes only on `(run_id, seq)` and `(machine_id, seq)` (no `at`, `type`, `attemptId`, or FTS index).
   - **Critical invariant (`writer.ts:116-125`):** Control executes `SELECT seq, at, payload FROM thermite_events ORDER BY seq ASC` in full on every boot to rebuild `ControlState`. **High-volume log chunks, LLM request/response payloads, or metric samples must NEVER be stored in `thermite_events`.**
   - `thermite_audit` (`migrations.ts:68`) has no `at` index and no read `ActionDef`.
4. **Existing Explorer (`packages/ui/src/app/ExplorerView.tsx`, `packages/ui/src/App.tsx:138-141, 693-698`, `packages/design-system/src/parts/explorer.tsx`):**
   - `Explorer` is already a built-in sidebar nav item (`#/explorer`, `ActivityIcon`, between `Knowledge` and `Campaigns` in `App.tsx:693-698`). `App.tsx:138-141` parses ONLY `?run=<runId>`.
   - `ExplorerView.tsx` calls ONLY `events.list({ limit: 500 })` (hard-capped at `500` rows in `run-data.ts:212`, `1000` in client Live Tail RAM via `3000ms` polling). Its `SQL` mode (`runClientSql`, `ExplorerView.tsx:1233-1316`) is a client-side JS filter over those `<= 500` in-memory rows — not server-side SQL.
   - `@iammrduncan/magnesium` ALREADY exports `M.Views` (`packages/design-system/src/parts/explorer.tsx:118-167`), `M.Histogram` (`histogram.tsx:130-574` with click & brush slicing), `M.StepChart` (`step-chart.tsx`), `M.ResponsiveDialog` (`responsive-dialog.tsx`), and `M.BesidePanel` (`beside.tsx:59-132`, `maxWidth={800}` fixed in `REQ-081`). `M.Views` is currently unused in `ExplorerView.tsx`.
5. **Run Workspace Attempt Inspector (`packages/ui/src/app/RunView.tsx:386-556, 1383-1627, 2728-2839`):**
   - Clicking an attempt in `AttemptsGridCard` opens `M.BesidePanel` (`storageKey="run-inspector"`) on `AttemptDiffPanel`, which shows `verdictSummary`, `stepResults` (with only a 240-char error tooltip), `goalChecks`, `M.DiffView`, and `Rejudge`/`Invalidate`/`Promote` — zero `Logs` tab and zero `Open in Explorer →` deep-link.
6. **Current schema, actions & deployment limits:**
   - `MIGRATIONS` (`migrations.ts:45-105`): `10` migrations (`001_events`..`010_owner_profile`), `23` `CONTROL_TABLES`; tested on both PG 18 (`pgvector/pgvector:0.8.7-pg18-trixie`) and in-process `@electric-sql/pglite@0.6.1` with `pg_trgm`.
   - `CORE_ACTIONS` (`packages/core/src/api/actions.ts:1564-1738`): `60` actions (`machines.undrain` added by `REQ-084`), with `kb.search` at `actions.ts:1692` demonstrating read-only structured `POST` queries (`ro("kb.search", "POST /kb/search|runs:read|...")`).
   - `deploy/compose.yaml:1-80`: strictly `3` services (`control`, `nats`, `db`). `runner:<id>` NKey ACL (`packages/core/src/bus/principals.ts:57-72`) already grants publish on `t.machine.<id>.job.*.live` and `t.machine.<id>.hb` (`0` NATS ACL changes required).

### 1.2 Architectural Options Comparison (Verified Licenses, Footprints & Trade-offs)

All licenses, container sizes, RAM footprints, APIs, and multi-tenant auth constraints were verified directly against upstream repositories and documentation:

| Dimension | **Option D (Recommended): Core PG 18 Chunked Store + Native Magnesium Explorer (+ Optional OTLP / Victoria Plugin)** | **Option B1: Embedded LGTM (`Grafana` + `Loki` + `Prometheus` + `Alloy`)** | **Option B2: Headless `Loki` + `Prometheus` (No Grafana UI)** | **Option C1: `VictoriaLogs` + `VictoriaMetrics` (Single-Binary)** | **Option C2: `OpenObserve` / `ClickHouse+SigNoz` / `DuckDB+Parquet`** |
| --- | --- | --- | --- | --- | --- |
| **SPDX Licenses** | **Apache-2.0** (Thermite) + **PostgreSQL License** (PG 18) + **Apache-2.0** (PGlite / OTLP) + **MIT** (`chart.js` UI) | Grafana, Loki, Tempo: **`AGPL-3.0-only`**; Prometheus, Alloy: `Apache-2.0` | Loki: **`AGPL-3.0-only`**; Prometheus: `Apache-2.0` | **`Apache-2.0`** (`VictoriaLogs`, `VictoriaMetrics`, `VictoriaTraces`) | OpenObserve: **`AGPL-3.0-only`**; ClickHouse: `Apache-2.0`; SigNoz: `MIT` core + proprietary `ee/`; DuckDB: `MIT` |
| **Fit w/ Thermite `Apache-2.0` & `decisions.md:53`** | **Clean** (zero AGPLv3 in Core) | **Conflict** (AGPL-3.0 network copyleft friction for hosted installs & embedded UI edits) | **Conflict** (`Loki` is AGPL-3.0-only) | **Clean** (`Apache-2.0` end-to-end; ideal Phase C optional backend) | OpenObserve: Conflict (AGPL-3.0); ClickHouse/SigNoz/DuckDB: Clean |
| **Extra Containers (`deploy/compose.yaml`)** | **`0`** in Core (stays 3: `control`, `nats`, `db`); optional `+1–2` via `--profile` | **`+4`** (`grafana`, `loki`, `prometheus`, `alloy`; `+5` w/ Tempo) | **`+2`** (`loki`, `prometheus`) | **`+2`** (`victoria-logs`, `victoria-metrics`) | OpenObserve `+1`; SigNoz+CH `+3–4`; DuckDB `0` (cold archive only) |
| **Extra Image Footprint (compressed)** | **`0 MB`** | **`~650–960 MB`** (`grafana` 300–510, `alloy` 150–214, `loki` 100–130, `prom` 90–110) | **`~190–240 MB`** | **`~28–32 MB`** (`vlogs` ~13.4 MB, `vmetrics` ~14–18 MB) | OpenObserve ~172 MB; ClickHouse ~200–250 MB; DuckDB ~33 MB |
| **Idle → Active RAM Footprint** | **`0 MB` extra** (shared PG 18; `~50–150 MB` working set for log/LLM indexes) | **~200–450 MB idle → `1.0–2.5+ GB` active** (Loki 300–600 MB spiking 1.5–3 GB; Alloy 150–450 MB/node) | **~100–150 MB idle → `0.5–1.5+ GB` active** | **~50–90 MB idle → `256–512 MB` active/svc** | OpenObserve `<1 GB` idle; **SigNoz+CH `4 GB` hard min / `8–32+ GB` prod** |
| **High-Cardinality `attemptId` / `jobId` / `requestId`** | **Native B-tree `(run_id, attempt_id, start_ms)` → `< 2 ms`** | **Trap:** stream labels OOM Loki; requires Loki 3 `allow_structured_metadata: true` + TSDB v13 (`run_id` still high-cardinality at 1k–10k runs) | Same Loki 3 structured-metadata constraint | **Native wide fields** (keep `attempt_id`/`job_id` out of `_stream`; Bloom + columnar) | OpenObserve/CH: strong columnar; DuckDB: **poor for live tail** (small-file fragmentation) |
| **`PolicyGrant` Per-Run / Campaign Scoping** | **100% enforced in SQL** (`deferScopeToHandler: true`, excludes `run_id IS NULL`, denies `run_worker`/`run_advisor` `403`) | **BROKEN in Grafana OSS:** label-based access control (LBAC) is paid Enterprise-only; Explore `/api/ds/query` leaks cross-run logs; iframe `SameSite=None; Secure` breaks local HTTP | **Enforceable at Door** (inject LogQL `run_id=~"..."`), but `/loki/api/v1/tail` cannot do cross-tenant filters + LogQL injection surface | **Enforceable at Door** (no built-in auth; Door injects mandatory LogsQL `run_id:in(...)`) | Separate auth/RBAC silos incompatible with `PolicyGrant` |
| **Magnesium Light/Dark OKLCH & `390px` Mobile** | **100% native** (single React app, `390px` Drawer/Sheet, left-border = selected only) | **Severe clash:** Grafana Emotion CSS-in-JS ≠ Magnesium OKLCH; modifying UI triggers AGPL §13; Explore unusable at `390px` | **100% native** (Magnesium UI over proxied HTTP) | **100% native** behind Door (plus optional `vmui` on `:9428` / Grafana datasource) | Separate third-party UIs (not Magnesium) |
| **`dev:portal` & PGlite Tests (`npm test`)** | **100% parity** (`0` containers; runs in-process) | **Broken** (requires Docker or dual backend) | **Broken** (requires Docker or dual backend) | External container (still requires Core PG fallback for tests/`dev:portal`) | External containers (except DuckDB cold export) |
| **Thin Hardware Runners** | **100% preserved** (Control ingests existing NATS `LIVE`/`hb`, `0` NATS ACL edits) | **Violated if Alloy on runners** (`150–450 MB` RAM + breaks P2P WebRTC/WSS); must push from Control anyway | Preserved if pushed from Control | Preserved if pushed centrally from Control via OTLP/HTTP | Preserved if pushed centrally from Control via OTLP/HTTP |
| **Saved Views & Editable Dashboards** | **Native declarative JSON specs in PG + `analytics.query` + `<M.Chart>`** (Phase B) + optional Victoria/Grafana via OTLP (Phase C) | Full Grafana dashboards (but disconnected auth/theme/licensing) | None built-in (still requires native Thermite dashboards) | `vmui` + PromQL/LogsQL + Grafana datasource | Separate native dashboards (disconnected auth) |

**Engineering Recommendation (Honest Verdict):** **Ship Option D (Hybrid).** Do **not** embed Grafana/Loki/Prometheus/Alloy in Core or default `deploy/compose.yaml`. Embedding Grafana OSS breaks `PolicyGrant` per-run isolation (LBAC is Enterprise-only), collides with Thermite's Apache-2.0 license (`decisions.md:53`), destroys Magnesium OKLCH/`390px` mobile cohesion, breaks zero-container `dev:portal` / PGlite tests, and adds `~650–960 MB` of images + `1.0–2.5+ GB` active RAM. Instead, Core PostgreSQL 18 compressed chunked storage + `thermite_llm_requests` handles `90%+` of autoresearch workloads (`0.5–30 GB` logs, `< 5 ms` attempt/LLM lookup) with `0` extra containers, native Saved Views & editable Dashboards powered by `analytics.query` + `<M.Chart>` deliver seamless Magnesium UX with strict `PolicyGrant` scoping, and Phase C's `PluginApi.telemetry` + zero-dep `plugins/observability-otel` + optional Apache-2.0 `--profile observability-victoria` profile gives cluster-scale deployments (`> 30 GB` hot logs, PromQL/LogsQL, or BYO Grafana) a first-class escape hatch with zero Core bloat.

### 1.2b Charting & Dashboard Grid Library Evaluation for `@iammrduncan/magnesium`

Evaluated directly against Magnesium's live stack (`react@19.3.1`, `tailwindcss@4.3.3`, OKLCH neutral tokens including alpha `--border: oklch(1 0 0 / 14%)` + semantic hex tokens in `packages/design-system/src/theme/presets/thermite.css`, strict zero-`@thermite/*` isolation in `packages/design-system`, and `npm run check:boundaries` dep hygiene):

| Library | Verified npm Ver | SPDX License | Gzipped Bundle Size | React 19 Compat | OKLCH Light/Dark Parity | Stacked Bar + Time Series + Click Drill-Down | Verdict |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`chart.js`** *(direct `<canvas>` wrapper, **no** `react-chartjs-2`)* | `4.6.2` (`@kurkle/color` v0.6+) | **`MIT`** | **`~45–55 KB`** tree-shaken (`Bar+Line+Scales+Filler+Tooltip+Legend`); `~65–70 KB` full; **`0 KB` initial load** via lazy `@iammrduncan/magnesium/charts` | **100% clean** (imperative `<canvas ref>`, `0` React wrapper dep; `react-chartjs-2@6.0.0` unnecessary) | **Native!** `@kurkle/color@0.6+` natively parses `oklch(...)` incl. alpha (`oklch(1 0 0 / 14%)`) via `getComputedStyle` + `MutationObserver` on `<html>` | Native `time_series`, `stacked_bar` (categorical & time), vertical/horizontal `bar` (`indexAxis: "y"`), crisp per-segment hover tooltips, exact `(datasetIndex, dataIndex)` `onClick` drill-down, HiDPI `60fps` Canvas 2D | **RECOMMENDED** |
| **`echarts`** (Apache ECharts) | `6.1.0` | **`Apache-2.0`** | **`~130–180 KB`** tree-shaken (`echarts/core`+Bar+Line+Grid+Tooltip+Legend+Canvas; `~170–200 KB` w/ DataZoom); `~350–370 KB` full | **100% clean** (imperative `echarts.init`) | **Gotcha:** ZRender lacks native `oklch()` parsing (`apache/echarts#20757`, `ecomfe/zrender#1154`) — defaults to black on alpha/emphasis unless shimmed to RGBA | Richest (`dataZoom` brush, heatmaps), but **~3× heavier** than Chart.js + OKLCH shim tax | Runner-up (overkill) |
| **`recharts`** | `3.11.3` | **`MIT`** | **`~85–110 KB`** tree-shaken; `~122–134 KB` full (`460–500 KB` min) | **Clean in v3** (v3 state rewrite fixed v2 `react-is` breakage) | **Native via CSS/SVG** (`fill="var(--brand-accent)"`) | Native bar/stacked/line, **but** renders `2,000–6,000+` SVG DOM nodes on multi-widget dashboards → React re-render & `390px` scroll jank + `<ResponsiveContainer>` grid flicker | Reject (SVG DOM perf & bundle weight) |
| **`uplot`** | `1.6.32` | **`MIT`** | **`~13–15 KB`** (`0` deps) | **100% clean** (imperative Canvas) | Native Canvas `ctx` (still reads `getComputedStyle` for `var(--...)`) | **Mismatch:** numeric-X time-series first — `opts.stack` exists, **but NO native string category X-axis, NO horizontal bar layout, NO per-segment floating tooltip or per-bar click hit-testing** (`cursor` snaps 1D to X-index) | Reject (fights `GROUP BY model, run_id` stacked bars & tooltips) |

- **Locked & Shipped Charting Choice (Phase B — `Verified`):** **`chart.js@^4.6.3`** (`MIT`, `~45–55 KB` gz tree-shaken) wrapped directly inside **`packages/design-system/src/charts/`** (`@iammrduncan/magnesium/charts`: `Chart.tsx`, `theme.ts`, `index.ts`; `0` `@thermite/*` imports, `0` `react-chartjs-2`). Existing bespoke `M.Histogram` (brush slicing in Explorer) and `M.StepChart` (champion frontier in RunView) remain untouched and are re-exported alongside `<Chart />`.
  - **Packaging (`check:boundaries` & `check:design` clean):** Declared as `"chart.js": "^4.6.3"` under `dependencies` in `packages/design-system/package.json` (`0` server deps), strictly behind the `"./charts": "./src/charts/index.ts"` subpath export (omitted from `packages/design-system/src/index.ts`) and exposed lazily on `ThermitePluginRuntime` via `magnesium.loadCharts: () => import("@iammrduncan/magnesium/charts")` (`packages/ui/src/app/plugin-bridge.ts:22,165`) so zero-bare-import `packages/control/src/plugins/dashboards/ui/client.mjs` loads `chart.js` strictly on demand (`0 KB` initial bundle outside `#/plugins/dashboards`).
  - **Magnesium theme craft:** Reads CSS variables via `getComputedStyle(el)` and re-themes live via `observeChartTheme` (`<html class="dark|light">` `MutationObserver` + `prefers-color-scheme`, so CSS theme plugins like `theme-dracula` apply automatically); uses `Geist Mono Variable` tabular-nums for axes/tooltips; enforces `animation: false` (calm operator UI + `prefers-reduced-motion`).
- **Locked & Shipped Grid Layout Choice — Declarative 12-Column CSS Grid vs. `react-grid-layout@2.4.0`:**
  - **Declarative 12-col CSS Grid (`grid-cols-1 md:grid-cols-12`, `colSpan: 4 | 6 | 12` = `⅓ | ½ | Full`, keyboard `←`/`→` reorder + native HTML5 drag-and-drop reorder inside `packages/control/src/plugins/dashboards/ui/client.mjs`, `0` extra grid deps, `0 KB`)** beats **`react-grid-layout@2.4.0`** (`MIT`, `~25–35 KB` gz): although RGL v2's TS/hooks rewrite fixes v1's `findDOMNode` React 19 crash, it requires per-breakpoint `(x, y, w, h)` pixel-coordinate layouts that fight flat `1px` Magnesium hairlines with drag/resize handle chrome, cause `390px` touch-scroll friction on mobile, and make CLI/MCP dashboard JSON authoring brittle compared to a simple ordered `widgets[]` array with `colSpan: 4 | 6 | 12`.

### 1.3 Empirical Probes, Scale Math & What Has NOT Been Tested Yet

**Measured directly in this repository (`node v22.23.4`, `@electric-sql/pglite@0.6.1` / `PostgreSQL 19.0 wasm32-emscripten`):**
- **PG 18 & PGlite feature parity verified:** `pg_trgm` (`OK`), `tsvector GENERATED ALWAYS ... STORED` + GIN (`OK`), `INT GENERATED ALWAYS AS (tokens_in + tokens_out) STORED` (`OK`), `PARTITION BY RANGE` (`OK`), `pglz` / `lz4` TOAST compression (`OK`). *(Migrations avoid hard `SET COMPRESSION lz4` DDL so custom PG builds without `--with-lz4` never fail; relies on PG's `default_toast_compression`.)*
- **Live PGlite 0.6.1 `analytics.query`, `thermite_llm_requests` & `plugin_dashboards` verification (`MIGRATIONS` `001..014` + `plugin_dashboards` `001_init.sql`, covered by `npm test`):**
  - `thermite_llm_requests` DDL + 6 indexes (including `total_tokens` generated column and partial indexes) + idempotent re-run: **PASS**.
  - `SUM(total_tokens) GROUP BY model_id, run_id` with `WHERE run_id = ANY($1::TEXT[])` scoped grant binding: **PASS**.
  - Ordered-set aggregates `percentile_cont(0.50)` & `percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)` + `FILTER (WHERE ttft_ms IS NOT NULL)`: **PASS** (PGlite 0.6.1 natively supports ordered-set aggregates and `FILTER`).
  - Exact 64-bit integer time-bucketing `((started_at_ms / $1::BIGINT) * $1::BIGINT)::BIGINT`: **PASS** (zero floating-point drift, zero `date_bin`/timezone pitfalls, identical behavior in PG 18 and PGlite).
  - Cross-dataset queries over `attempts` (`thermite_projections a LEFT JOIN thermite_projections r ...`) and `machines` (`thermite_metric_samples` weighted `SUM(val_sum) / NULLIF(SUM(sample_count), 0)`): **PASS**.
- **Compression & chunking benchmark (`50,000` synthetic CUDA/pytest/prepare/judge log lines, `6.60 MB` raw UTF-8, `200` chunks × `250` lines):**
  - `zlib.gzipSync` (level 6): `0.43 MB` (`15.5×`); `zlib.zstdCompressSync` (Node `22.15+` experimental): `0.25 MB` (`26.1×`); mixed realistic workloads yield `6–15×` compression.
  - PGlite query timings: `attemptId` composite B-tree lookup = **`1.06 ms`**; scoped `tsvector('simple')` GIN query = **`1.42 ms`**; heap = `32 kB` (auto-TOASTed).
  - **Critical index-size finding:** `tsvector('simple')` GIN index alone measures **`6.68 MB` (`~1.0×` raw text size)**, while `pg_trgm` GIN adds **`1.5–2.5×` raw text size**. Therefore we **explicitly omit `pg_trgm` on `thermite_log_chunks.body`**, using composite B-trees + `tsvector('simple')` GIN (with scoped chunk fallback substring match for exact punctuation/error codes). Similarly, `thermite_llm_requests` omits full-body GIN indexes on `request_body`/`response_body` JSONB (filtering uses indexed metadata columns `run_id`, `campaign_id`, `attempt_id`, `model_id`, `provider_id`, `started_at_ms`, and optional scoped substring scan).

| Autoresearch Scale | Raw Logs + LLM Metadata | Chunked Logs (`~250` lines/chunk) | Compressed Log Chunks + GIN | `thermite_llm_requests` (truncated `64 KiB` cap) | PG 18 Verdict |
| --- | --- | --- | --- | --- | --- |
| **Solo / Small** (`10–100` runs, `1k–10k` attempts, `5k–25k` LLM calls) | `0.5–5 GB` logs | `16k–160k` rows | `0.6–5.5 GB` | `~50–300 MB` (TOASTed JSONB) | **Effortless** (`< 5 ms` attempt/LLM lookup, `< 30 ms` FTS & `analytics.query`) |
| **Team / Heavy** (`100–500` runs, `10k–50k` attempts, `50k–200k` LLM calls) | `10–30 GB` logs | `300k–1M` rows | `12–35 GB` | `~0.4–1.0 GB` (capped by `1 GiB` GC ceiling) | **Solid** with `14d` GC + `2 MiB`/job cap + `64 KiB`/side LLM cap + PG 18 AIO |
| **Cluster Scale** (`1,000+` runs, `100k+` attempts) | `50–100+ GB` logs | `1.5M–3.5M` rows | `60–120+ GB` (**GIN bloat ceiling**) | `1 GiB` hot window in PG | **Handoff to Phase C:** keep short PG retention (`7–14d`), offload long retention & global search to **VictoriaLogs via OTLP plugin** |

- **Explicitly NOT tested yet (open follow-up benchmarks & Phase C):**
  - `100,000`-line / `1,000,000`-line ingest throughput & `< 100 ms` p95 `logs.query` / `logs.facets` / `analytics.query` (`p95` over `50,000` `thermite_llm_requests` rows) benchmark against real containerized PostgreSQL 18 (`pgvector/pgvector:0.8.7-pg18-trixie`).
  - Control CPU/memory overhead (`< 5%` target) under sustained multi-runner `1,000 lines/s` job streaming + concurrent LLM SSE capture + SSE Live Tail clients.
  - Real `observability-otel` OTLP/HTTP ingest round-trip against live `VictoriaLogs` (`vlogs`) / `VictoriaMetrics` (`vmetrics`) containers (Phase C, `Proposed`).

### 1.4 Verified `CREDITS.md` Attribution (Completed for Phases A & B)

Zero code was copied. Phase A added zero new runtime npm dependencies (and Phase C adds none); Phase B added **one** MIT runtime UI dependency (`chart.js@^4.6.3` in `packages/design-system/package.json`, strictly behind `@iammrduncan/magnesium/charts` + lazy `magnesium.loadCharts`). All studied specifications, systems, and charting/grid libraries below (plus `@kurkle/color` and Datadog Logs & Dashboards added in Wave D) are recorded in [`CREDITS.md`](../../../../CREDITS.md) under *Thermite v1 Unified Explorer All-Logs & First-Class LLM Tracing (Phase A)* and *Thermite v1 Explorer Saved Views, Streaming Export & Core Dashboards (Wave D)*:

| Work | By | Verified SPDX Licence | Public URL | Concise Note Recorded in `CREDITS.md` |
| --- | --- | --- | --- | --- |
| **Chart.js** *(runtime UI dep, Phase B — shipped `^4.6.3`)* | Chart.js Contributors | `MIT` | `https://github.com/chartjs/Chart.js` | Tree-shaken HTML5 Canvas charting library (`chart.js` + `@kurkle/color` MIT) wrapped inside `@iammrduncan/magnesium/charts` (`<Chart />`) and dynamically imported via `magnesium.loadCharts` for Core Dashboards (`bar`, `stacked_bar`, `line`). |
| **Apache ECharts** *(studied only)* | Apache Software Foundation | `Apache-2.0` | `https://github.com/apache/echarts` | Evaluated for Explorer Dashboard charting; skipped in favor of `chart.js` due to ~3× larger tree-shaken bundle and ZRender lack of native `oklch()` color parsing (no code copied). |
| **Recharts** *(studied only)* | Recharts Group | `MIT` | `https://github.com/recharts/recharts` | Evaluated for React 19 dashboard charting; skipped in favor of Canvas-based `chart.js` to avoid multi-thousand SVG DOM node overhead on dense multi-widget dashboards (no code copied). |
| **uPlot** *(studied only)* | Leon Sorokin | `MIT` | `https://github.com/leeoniya/uPlot` | Evaluated for lightweight Canvas time-series plotting; skipped for general dashboards due to lack of native string-category X-axes, horizontal bars, and per-segment click hit-testing (no code copied). |
| **react-grid-layout** *(studied only)* | Samuel Reed & Contributors | `MIT` | `https://github.com/react-grid-layout/react-grid-layout` | Evaluated for drag-and-drop dashboard layout; skipped in favor of a zero-dependency declarative 12-col CSS grid (`colSpan: 4 \| 6 \| 12`) for cleaner `390px` mobile stacking and MCP/CLI JSON authoring (no code copied). |
| **OpenTelemetry Protocol (`OTLP`)** | OpenTelemetry Authors (CNCF) | `Apache-2.0` | `https://github.com/open-telemetry/opentelemetry-proto` | Standard OTLP/HTTP JSON & Protobuf telemetry schema (incl. GenAI semantic conventions) studied for Thermite's `PluginApi.telemetry` / optional `observability-otel` export seam (no code copied). |
| **VictoriaLogs** | VictoriaMetrics | `Apache-2.0` | `https://github.com/VictoriaMetrics/VictoriaLogs` | Studied for high-cardinality wide-event log indexing without stream explosion, columnar/Bloom compression, native OTLP ingest (`/insert/opentelemetry/v1/logs`), and LogsQL HTTP APIs; primary candidate for optional Apache-2.0 external log plugin (no code copied). |
| **VictoriaMetrics** | VictoriaMetrics | `Apache-2.0` | `https://github.com/VictoriaMetrics/VictoriaMetrics` | Studied for low-footprint single-binary PromQL/MetricsQL storage and `/opentelemetry/api/v1/push` OTLP metrics ingestion as an optional Apache-2.0 external metrics backend (no code copied). |
| **Prometheus** | Prometheus Authors (CNCF) | `Apache-2.0` | `https://github.com/prometheus/prometheus` | Studied for time-series metric modeling and native Prometheus 3 `--web.enable-otlp-receiver` (`/api/v1/otlp/v1/metrics`) OTLP export compatibility (no code copied). |
| **Grafana** | Grafana Labs | `AGPL-3.0-only` *(core; select packages Apache-2.0/MIT)* | `https://github.com/grafana/grafana` | Studied for Explore workbench, histogram slicing, and dashboard panel layout models; evaluated and rejected for Core iframe embedding due to AGPL-3.0, multi-tenant LBAC (Enterprise-only), and Magnesium UI parity (no code copied). |
| **Grafana Loki** | Grafana Labs | `AGPL-3.0-only` | `https://github.com/grafana/loki` | Studied for stream-label vs. Loki 3 structured-metadata cardinality tradeoffs and `/otlp/v1/logs` ingestion; supported as optional external OTLP target only (no code copied). |
| **Grafana Tempo** | Grafana Labs | `AGPL-3.0-only` | `https://github.com/grafana/tempo` | Evaluated alongside LGTM for distributed OTLP trace storage; kept strictly optional/external via OTLP export (no code copied). |
| **Grafana Alloy** | Grafana Labs | `Apache-2.0` | `https://github.com/grafana/alloy` | Studied for edge collector vs. central push tradeoffs; rejected on thin hardware runners (`150–450 MB` RAM overhead) in favor of central Control OTLP export over existing NATS streams (no code copied). |
| **OpenObserve** | OpenObserve (ZincLabs) | `AGPL-3.0-only` *(core; select helpers Apache-2.0)* | `https://github.com/openobserve/openobserve` | Evaluated as a unified Rust/Parquet OTLP logs/metrics/traces engine; skipped for Core due to AGPL-3.0 relicensing and separate auth/UI, reachable via optional OTLP export (no code copied). |
| **ClickHouse** | ClickHouse, Inc. | `Apache-2.0` | `https://github.com/ClickHouse/ClickHouse` | Studied for columnar ZSTD/LZ4 log compression and sparse indexing at massive scale; too heavy in RAM for Core 3-service Compose, reachable via OTLP/SigNoz (no code copied). |
| **SigNoz** | SigNoz, Inc. | `MIT` *(core; proprietary `ee/` enterprise dirs)* | `https://github.com/SigNoz/signoz` | Evaluated as an OTel-native ClickHouse observability suite; rejected for Core due to `4 GB` min / `8–32+ GB` prod RAM footprint, reachable via optional OTLP export (no code copied). |
| **DuckDB** & **Apache Parquet** | DuckDB Foundation; Apache Software Foundation | `MIT` (`DuckDB`); `Apache-2.0` (`Parquet`) | `https://github.com/duckdb/duckdb` · `https://parquet.apache.org/` | Evaluated for cold columnar archival and analytical SQL over finished campaigns; unsuitable for live tailing due to small-file fragmentation, noted for future cold-archive export (no code copied). |

---

## 2. Key takeaways

1. **Fix correlation & capture every LLM exchange at Control's two central choke points — zero runner bloat:** Optional `stepId` on `RunnerLiveChunk` (`packages/runner/src/nats.ts`) and enriched `onJobLive` (`packages/control/src/server.ts:793`) fix attempt/prepare/system log correlation with `0` NATS ACL edits; `createLlmCaptureFetch` mounted inside `createRetryFetch` (`packages/harness-libfx/src/harness.ts:242-244`) wired via `onLlmExchange` in `makeHarness` (`packages/control/src/runtime.ts:3193-3272`) captures **every** LLM call (including Teacher bootstrap where `forwardLiveEvents = false`, `429`/`5xx` retries via `res.clone()`, and non-SSE responses) with zero streaming latency and strict auth-header/secret stripping.
2. **Store chunks & LLM exchanges outside `thermite_events` with explicit mechanical caps & pre-write scrubbing:** `thermite_log_chunks` (`2 MiB`/job **head `1.5 MiB` + rolling tail `512 KiB`**) and `thermite_llm_requests` (`observability.captureLlmPayloads: "truncated"` `64 KiB`/side default, `14d` / `1 GiB` GC, migration `012_telemetry_logs`) stay outside `thermite_events` (protecting boot replay `writer.ts:116-125`), scrub all tokens/keys/base64 images before write, and run cleanly on both PG 18 and `@electric-sql/pglite`.
3. **Replace rigid `metrics.query` with a safe allowlisted `analytics.query` (`QuerySpec`) engine + lazy `<Chart />` (`chart.js` MIT) powering Core Bundled `dashboards`:** A static allowlisted SQL compiler (`packages/control/src/telemetry/analytics.ts` — zero dynamic SQL identifiers, fixed internal aliases `g0..g2`/`m0..m5`, `$N` bindings, exact integer time-bucketing, `SET LOCAL statement_timeout`, JSONB numeric regex guard, native `percentile_cont(0.50|0.95)`, mandatory SQL `PolicyGrant` scoping) unlocks arbitrary slice-and-dice rendered via `<Chart />` (`@iammrduncan/magnesium/charts`, `chart.js@^4.6.3` MIT, exposed lazily via `magnesium.loadCharts`) inside the always-enabled Core bundled plugin `packages/control/src/plugins/dashboards/` (`core: true`, 12-col CSS grid `colSpan: 4 | 6 | 12`, dual-mode `Table` widgets).
4. **Enforce `deferScopeToHandler: true` SQL scoping everywhere:** Every multi-run telemetry/analytics read (`logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}`, `analytics.query`, `explorer.views_*`, Core plugin `dashboards.{list,save,delete}`, SSE `GET /v1/logs/live`, and streaming `POST /v1/explorer/export`) enforces `grant.scope.runIds` / `grant.scope.campaignIds` in SQL (pre-header for streaming export across explicit params AND parsed `q` chips), excludes `run_id IS NULL` (`system_log`, `thermite_audit`, shared `machines` rollups) for scoped tokens, protects `builtin = TRUE` starter dashboards transactionally (`403`), blocks `viaWebPairing` on payload export/preview, and denies `run_worker`/`run_advisor` (`403 FORBIDDEN`).
5. **Keep Explorer pure & Dashboards first-class, calm, and deeply linked:** **Explorer** (`#/explorer`, `EXPLORER_QUERY_KEYS = 14`) stays laser-focused on `Logs & Events` (7 source tabs, 9 facets, flat `Prompt / Response` & `Context ±20` inspector, persisted Saved Views, and `O(1)` streaming `POST /v1/explorer/export` + `thermite explorer export`); **Dashboards** (`#/plugins/dashboards`) lives as a first-class top-level Core bundled `nav.item` plugin (`core: true`, `0` 6th core nav slot) with `3` protected starter dashboards, `Duplicate & edit` / `+ New dashboard` / Edit mode, dual-mode `Table` widgets (`logs.query` + `analytics.query`), and click-to-drill-down straight back into `#/explorer?...` (including `?request=<id>`).

---

## 3. Contract, UX & implementation

### 3.1 Requirements Status (`docs/plan/v1/requirements.md` §5.21 & §5.23)

Synced with [`requirements.md`](../requirements.md) (`REQ-087`–`REQ-090` in §5.21, plus paired Wave D `REQ-104` in §5.23):

| ID | Wave · Goal · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-087` | `v1.1` · `Explorer All-Logs & LLM Tracing (Phase A)` · **`Implemented`** *(awaiting owner human checks)* | As a **Solo Builder** or **Multi-Machine Lab Operator**, I want Control to durably capture secret-scrubbed, correlation-tagged stdout/stderr logs for every attempt job, multi-step goal check, `prepare_runtime`, bootstrap, system maintenance job, and agent harness turn — AND every LLM HTTP request/response exchange (prompt, tool calls, response, TTFT, latency, token/cache/cost, HTTP status, retries) — in PostgreSQL 18 (with PGlite parity) under explicit size caps and retention GC, so failed attempts like `189575d6...` and the exact model exchanges behind them stay inspectable after restarts without runner sidecars or `thermite_events` bloat. | **Accept:** `RunnerLiveChunk` (`packages/runner/src/nats.ts`) adds optional `stepId` (`0` NATS ACL edits, zero runner DB/secret/sidecar coupling); `server.ts` (`onJobLive`) enriches `.job` live chunks with `{ attemptId, campaignId, laneId, jobKind, stepId, seq }` and routes `self_test:`/`prune_cache:`/`artifact_op:` to `source: "system_log"`; `createLlmCaptureFetch` mounted inside `createRetryFetch` (`packages/harness-libfx/src/harness.ts:242-244`) wired via `onLlmExchange` in `makeHarness` (`packages/control/src/runtime.ts:3193-3272`) captures bootstrap (`forwardLiveEvents = false`), worker, research, teacher, reviewer, auditor, combiner, check, and rejudge LLM calls (including `429`/`5xx` retry bodies via `res.clone()` and non-SSE responses) with zero streaming latency; `012_telemetry_logs` (`thermite_log_streams`, `thermite_log_chunks`, `thermite_llm_requests`, plus `at` indexes on `thermite_events` & `thermite_audit`) runs cleanly on both real PG 18 and `@electric-sql/pglite` without modifying `thermite_events` boot replay; pre-write Sans-I/O scrubbing (`scrubLogText` + `scrubLlmPayload`) strips auth/API-key/cookie headers, redacts secrets, and omits base64 images before storage; enforces `2 MiB`/job **head (`1.5 MiB`) + rolling tail (`512 KiB`)** log cap + configurable `observability.captureLlmPayloads` (`"metadata_only" \| "truncated" \| "full"`, default `"truncated"` `64 KiB`/side; `"full"` capped at `1 MiB`/side & rejects `viaWebPairing` `403`); runs `TaskScope` batch GC (`14d` default, `2 GiB` log ceiling, `1 GiB` LLM ceiling, never deleting active `running` runs). **Parity:** `packages/core/src/telemetry/`, `packages/runner`, `packages/harness-libfx`, `packages/control`, PG 18 + PGlite CI tests. | Field failure diagnosis (`attempt 189575d6...`, `2026-12-06`), Gate 5 Phase A (`2026-12-07`), built `2026-12-07` (`7f4341e3`), [`phases/explorer-all-logs.md`](explorer-all-logs.md) |
| `REQ-088` | `v1.1` · `Explorer All-Logs & LLM Tracing (Phase A)` · **`Implemented`** *(awaiting owner human checks)* | As a **Solo Builder**, **Delegated Operator Agent**, or **Multi-Machine Lab Operator**, I want unified `CORE_ACTIONS` (`logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}`) and an upgraded native Magnesium **Explorer** (`#/explorer`) + Prompt/Response Inspector + Attempt Inspector `Diff \| Logs` / `Open in Explorer` deep-link backed by strict `PolicyGrant` scoping, so I can search, filter, tail, and inspect any attempt log, LLM exchange, agent trace, prepare log, event, or system record identically across Web UI, REST, MCP, and CLI. | **Accept:** `CORE_ACTIONS` (`60 → 66` in Phase A; `86` total on `v1` today) adds `logs.query` (`GET /v1/logs`), `logs.facets` (`GET /v1/logs/facets`), `logs.context` (`GET /v1/logs/:entryId/context`), `attempts.logs` (`GET /v1/runs/:runId/attempts/:attemptId/logs`), `llm_requests.list` (`GET /v1/llm-requests`), and `llm_requests.get` (`GET /v1/llm-requests/:requestId`) plus SSE `GET /v1/logs/live` in `REST_NON_ACTION_ALLOWLIST` (`transport`), auto-generating REST, policy-filtered MCP, `ThermiteClient`, CLI (`thermite logs query\|facets\|context\|tail`, `thermite attempts logs`, `thermite llm-requests list\|get`), `/v1/catalog.json`, and `docs/reference/api-mcp-cli.md`; `LogSourceSchema` includes `"llm_request"` alongside `"attempt_log"`, `"agent_trace"`, `"prepare_log"`, `"domain_event"`, `"system_log"`; multi-run actions and `events.list` set `deferScopeToHandler: true` and enforce SQL `grant.scope.{runIds,campaignIds}` filtering (strictly excluding `run_id IS NULL` for scoped tokens, gating `thermite_audit` on unscoped `settings:read`, returning `403 FORBIDDEN` for `run_worker`/`run_advisor` and unauthorized/unknown IDs); `#/explorer` (`App.tsx` `EXPLORER_QUERY_KEYS = 14`: `run`, `attempt`, `job`, `step`, `source`, `stream`, `level`, `model`, `provider`, `request`, `q`, `from`, `to`, `view`) ships 7 source tabs, 9 facets (adding `Model` & `Provider`), 24-bucket `M.Histogram`, `M.BesidePanel` (`Prompt / Response` for `llm_request` rows w/ scrubbed prompt/tools/response + `M.Facts`; `Context ±20` for logs; `Fields` & `Raw JSON` for all), and SSE Live Tail; `AttemptDiffPanel` adds `Diff \| Logs` + clickable `stepResults` + `Open in Explorer`; passes Chromium `1440px`/`390px` Light & Dark checks (real PG 18 `< 100 ms` p95 benchmark remains open in M2). **Parity:** `CORE_ACTIONS` (REST/MCP/CLI/UI), `packages/ui`, [`mockups/explorer-all-logs.html`](../mockups/explorer-all-logs.html). | Field failure diagnosis (`attempt 189575d6...`, `2026-12-06`), Gate 5 Phase A (`2026-12-07`), built `2026-12-07` (`7f4341e3`), extends `REQ-031`, `REQ-032`, `REQ-040`, [`phases/explorer-all-logs.md`](explorer-all-logs.md) |
| `REQ-089` *(paired with `REQ-104`)* | `v1.2` · `Core Dashboards Plugin, Analytics, Saved Views & Streaming Export (Phase B / Wave D)` · **`Verified`** *(`2026-12-09`)* | As a **Solo Builder**, **Delegated Operator Agent**, or **Multi-Machine Lab Operator**, I want persisted Explorer Saved Views, `O(1)` streaming Explorer exports (`POST /v1/explorer/export` + `thermite explorer export`), a safe declarative `analytics.query` slice-and-dice engine, and an always-enabled Core bundled **Dashboards** plugin (`packages/control/src/plugins/dashboards/`, `nav.item` `#/plugins/dashboards`) backed by lazy `<Chart />` (`@iammrduncan/magnesium/charts` over `chart.js@^4.6.3` MIT), dual-mode `Table` widgets (`logs.query` + `analytics.query`), and 1-minute metric rollups, so I can build and edit custom widgets (e.g., *Token Usage by Model*, *p50 / p95 Request Latency*, *Last 20 LLM Requests*) via UI, CLI, or MCP and click any chart bar or row to drill into Explorer without deploying Grafana or breaking `PolicyGrant` / mobile UX. | **Accept:** Core migration `014_explorer_views_metrics` adds `thermite_explorer_views` and `thermite_metric_samples` (bounded fire-and-forget 1-min rollup writer + `LIMIT 5000` `30d` default GC) cleanly in PG 18 + PGlite; **Dashboards** ships as an always-enabled Core bundled plugin at `packages/control/src/plugins/dashboards/` (`core: true`, `BUNDLED_PLUGINS` + `requiredBundled`, server-enforced `403` disable/uninstall & `409` update, boot self-heal, anti-spoofing, `plugin_dashboards.dashboards` via `migrations/001_init.sql`, mounted at `#/plugins/dashboards` via `nav.item` with optional `?dashboard=<id>`); `CORE_ACTIONS` adds `explorer.views_{list,save,delete}` and `analytics.query` (`POST /v1/analytics/query`, `ro(...)`, `deferScopeToHandler: true`, static allowlisted SQL compiler `g0..g2`/`m0..m5`, `$N` bindings, JSONB numeric regex guard, `SET LOCAL statement_timeout = '5000ms'`, mandatory SQL `PolicyGrant` scoping) while Core `dashboards` registers `+3` plugin actions `dashboards.{list,save,delete}` (`dashboards:read`/`dashboards:write` in `POLICY_PROFILES.viewer`/`operator`, transactional `builtin = TRUE` & cross-scope `403` guards on `3` starters); `@iammrduncan/magnesium/charts` (`packages/design-system/src/charts/`, `chart.js@^4.6.3` MIT, `0` `@thermite/*` imports, native OKLCH `MutationObserver`, `animation: false`) is exposed lazily via `magnesium.loadCharts` (`0 KB` initial bundle outside Dashboards); dual-mode `Table` widgets (`DashboardWidgetSchema`: `tableMode: "query"` via `logs.query` adding `sort?: "time" \| "duration"`, comma-separated `level:error,warn`, and bounded `includeContentPreview?: boolean` `<= 240` chars honoring `captureLlmPayloads` & `viaWebPairing`; AND `tableMode: "rollup"` via `analytics.query`); Explorer stays pure `Logs & Events` with Saved Views + flat Inspector + `O(1)` streaming `POST /v1/explorer/export` (`jsonl \| csv`, `50k` rows / `100 MiB`, `Include LLM payloads`, CSV formula neutralization, Plane 1 `gitClonePath`, `thermite explorer export`). **Parity:** `CORE_ACTIONS`, Core `dashboards` `PluginApi.registerActions`, `POST /v1/explorer/export` (REST/MCP/CLI/UI), `packages/design-system`, `packages/ui`. | Owner slice-and-dice dashboard & LLM tracing direction (`2026-12-06`), Gate 5 (`2026-12-08`), built `2026-12-08` (`19970cff`), Verified `2026-12-09` (`73168b6c`), [`phases/_completed/v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D |
| `REQ-090` | `v1.2` · `Optional Observability Plugins (Phase C)` · **`Proposed`** | As a **Multi-Machine Lab Operator** or **Plugin Author**, I want a minimal additive `PluginApi.telemetry` seam powering an optional zero-dep OTLP/HTTP export plugin (`plugins/observability-otel`) and an opt-in Apache-2.0 VictoriaLogs/VictoriaMetrics Compose profile, so that high-scale clusters or teams with existing Grafana/Prometheus/Loki stacks can stream Thermite logs, metrics, and LLM GenAI spans externally while Core stays 3 containers and strictly Apache-2.0. | **Accept:** `PluginApi` adds additive `telemetry: { registerSink, registerQueryBackend }` (`0` breaking changes; `plugin-breaks.json` stays `[]`); `plugins/observability-otel` ships default-OFF under `plugins/` (`0` processes, timers, DB tables, sockets, or UI bytes when disabled), batches OTLP/HTTP JSON logs/metrics/spans (including scrubbed `thermite_llm_requests` GenAI spans) centrally from Control (`0` Alloy/sidecars on runners, works over P2P WebRTC/WSS), stores endpoint auth headers sealed via `thermite_secrets` (`auth: "owner"` `isOwnerSessionAuth` + `thermite_audit`), enforces SSRF checks on export endpoints, mounts strictly in `setup.section` (**Setup › Observability**), and documents an opt-in Apache-2.0 `--profile observability-victoria` Compose overlay (`VictoriaLogs` + `VictoriaMetrics`) plus BYO Loki/Prometheus/Grafana OTLP wiring; optional `registerQueryBackend` runs strictly behind Door `PolicyGrant` scope injection. **Parity:** `PluginApi`, `plugins/observability-otel` (`PluginApi.registerActions`, REST/MCP/CLI/UI `setup.section`). | Owner LGTM/observability study (`2026-12-06`), `decisions.md:53`, extends `REQ-043`, [`phases/explorer-all-logs.md`](explorer-all-logs.md) |

---

### 3.2 Canonical Data Model, PostgreSQL 18 / PGlite Schema & Ingestion Pipelines

#### A. Canonical Telemetry Enums (Pure Sans-I/O in `packages/core/src/telemetry/types.ts`)
- **`LogSource`:** `"attempt_log" | "llm_request" | "agent_trace" | "prepare_log" | "domain_event" | "system_log"`
  - UI display labels (`All` + 6 sources = 7 tabs): `All`, `Attempt logs`, `LLM requests`, `Agent traces`, `Prepare logs`, `Events`, `System`.
- **`LogStream`:** `"stdout" | "stderr" | "llm" | "trace" | "event" | "audit" | "system"`
- **`LogLevel`:** `"debug" | "info" | "warn" | "error"`
- **`LlmPayloadCaptureMode`:** `"metadata_only" | "truncated" | "full"` *(default `"truncated"`, `64 KiB` per side)*

#### B. Core Migration `012_telemetry_logs` (Phase A — Implemented & PG 18 / `@electric-sql/pglite` Compatible)

Sequenced in `MIGRATIONS` (`packages/control/src/record/migrations.ts:116-138`, immediately after `011_git_credentials`; adds `thermite_log_streams`, `thermite_log_chunks`, and `thermite_llm_requests` to `CONTROL_TABLES`, `24 → 27`):

```sql
-- 1. Stream-level header tracking byte caps, truncation, retention & outcome per job/session/prepare
CREATE TABLE IF NOT EXISTS thermite_log_streams (
  id TEXT PRIMARY KEY,                              -- e.g. "job:<jobId>", "session:<sessionId>", "boot:<runId>"
  source TEXT NOT NULL,                             -- 'attempt_log' | 'agent_trace' | 'prepare_log' | 'system_log'
  run_id TEXT,                                      -- NULL for system/machine maintenance jobs
  campaign_id TEXT,                                 -- denormalized for O(1) PolicyGrant campaign scoping
  attempt_id TEXT,
  job_id TEXT,
  machine_id TEXT,
  lane_id TEXT,
  outcome TEXT,                                     -- updated on job.finished / attempt.judged / turn_end
  line_count INT NOT NULL DEFAULT 0,
  total_bytes BIGINT NOT NULL DEFAULT 0,            -- raw bytes seen before cap
  kept_bytes BIGINT NOT NULL DEFAULT 0,             -- bytes stored across chunks
  dropped_bytes BIGINT NOT NULL DEFAULT 0,          -- bytes skipped between head & tail ring
  truncated BOOLEAN NOT NULL DEFAULT FALSE,
  started_at_ms BIGINT NOT NULL,
  ended_at_ms BIGINT NOT NULL,
  retained_until_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_log_streams_run_attempt
  ON thermite_log_streams (run_id, attempt_id, started_at_ms DESC)
  WHERE attempt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_log_streams_job
  ON thermite_log_streams (job_id)
  WHERE job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_log_streams_retention
  ON thermite_log_streams (retained_until_ms ASC);

-- 2. Chunked log/trace storage (<= 32 KiB / <= 250 lines per row; PG TOAST auto-compresses body)
CREATE TABLE IF NOT EXISTS thermite_log_chunks (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stream_id TEXT NOT NULL REFERENCES thermite_log_streams(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  stream TEXT NOT NULL,                             -- 'stdout' | 'stderr' | 'trace' | 'system'
  level TEXT NOT NULL DEFAULT 'info',               -- 'debug' | 'info' | 'warn' | 'error'
  run_id TEXT,
  campaign_id TEXT,
  attempt_id TEXT,
  job_id TEXT,
  step_id TEXT,
  machine_id TEXT,
  lane_id TEXT,
  seq_start BIGINT NOT NULL,                        -- 1-based line sequence within stream_id
  seq_end BIGINT NOT NULL,
  line_count INT NOT NULL,
  byte_count INT NOT NULL,
  start_ms BIGINT NOT NULL,
  end_ms BIGINT NOT NULL,
  body TEXT NOT NULL,                               -- newline-delimited scrubbed text (auto-TOASTed)
  tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', body)) STORED,
  meta JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_log_chunks_run_attempt_ms
  ON thermite_log_chunks (run_id, attempt_id, start_ms DESC, id DESC)
  WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_log_chunks_campaign_ms
  ON thermite_log_chunks (campaign_id, start_ms DESC, id DESC)
  WHERE campaign_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_log_chunks_stream_seq
  ON thermite_log_chunks (stream_id, seq_start ASC);
CREATE INDEX IF NOT EXISTS idx_log_chunks_job_seq
  ON thermite_log_chunks (job_id, seq_start ASC)
  WHERE job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_log_chunks_source_ms
  ON thermite_log_chunks (source, start_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_log_chunks_start_ms
  ON thermite_log_chunks (start_ms DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_log_chunks_tsv
  ON thermite_log_chunks USING gin (tsv);

-- 3. First-class scrubbed LLM HTTP request/response exchange ledger (TOASTed JSONB payloads, zero auth headers)
CREATE TABLE IF NOT EXISTS thermite_llm_requests (
  request_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  campaign_id TEXT,                                 -- denormalized for O(1) PolicyGrant campaign scoping
  attempt_id TEXT,
  lane_id TEXT,
  role TEXT NOT NULL,                               -- 'worker' | 'research' | 'teacher' | 'reviewer' | 'auditor' | 'combiner' | 'bootstrap' | 'check' (plus legacy 'planner' | 'advisor')
  session_id TEXT NOT NULL,
  turn_id TEXT,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  api_shape TEXT NOT NULL,                          -- 'openai_chat' | 'openai_responses' | 'anthropic_messages' | 'gateway' | 'plan'
  purpose TEXT NOT NULL DEFAULT 'agent',            -- 'agent' | 'compaction' | 'auxiliary'
  retry_attempt INT NOT NULL DEFAULT 0,             -- 0 = first try, 1+ = HTTP retry
  http_status INT,                                  -- NULL on transport/abort error
  started_at_ms BIGINT NOT NULL,
  ttft_ms INT,                                      -- NULL if error before first content token
  duration_ms INT NOT NULL,
  tokens_in INT NOT NULL DEFAULT 0,
  tokens_out INT NOT NULL DEFAULT 0,
  total_tokens INT GENERATED ALWAYS AS (tokens_in + tokens_out) STORED,
  cache_read_tokens INT NOT NULL DEFAULT 0,
  cache_write_tokens INT NOT NULL DEFAULT 0,
  reasoning_tokens INT NOT NULL DEFAULT 0,
  cost_usd DOUBLE PRECISION,
  stop_reason TEXT,
  error_message TEXT,
  payload_mode TEXT NOT NULL DEFAULT 'truncated',   -- 'metadata_only' | 'truncated' | 'full'
  request_bytes INT NOT NULL DEFAULT 0,
  response_bytes INT NOT NULL DEFAULT 0,
  request_truncated BOOLEAN NOT NULL DEFAULT FALSE,
  response_truncated BOOLEAN NOT NULL DEFAULT FALSE,
  request_body JSONB,                               -- NULL in metadata_only; scrubbed { system, messages, tools, params }
  response_body JSONB,                              -- NULL in metadata_only; scrubbed { text, reasoning, toolCalls, error }
  retained_until_ms BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_llm_requests_run_ms
  ON thermite_llm_requests (run_id, started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_llm_requests_campaign_ms
  ON thermite_llm_requests (campaign_id, started_at_ms DESC)
  WHERE campaign_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_llm_requests_attempt_ms
  ON thermite_llm_requests (attempt_id, started_at_ms DESC)
  WHERE attempt_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_llm_requests_model_ms
  ON thermite_llm_requests (model_id, started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_llm_requests_started_ms
  ON thermite_llm_requests (started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_llm_requests_retention
  ON thermite_llm_requests (retained_until_ms ASC);

-- 4. Additive time-range indexes on existing event & audit tables (0 data duplication)
CREATE INDEX IF NOT EXISTS idx_thermite_events_at
  ON thermite_events (at DESC, seq DESC);
CREATE INDEX IF NOT EXISTS idx_thermite_audit_at
  ON thermite_audit (at DESC, id DESC);
```

*Why this schema is rock-solid on both PG 18 and PGlite:*
- Zero `pg_trgm` on `thermite_log_chunks.body` and zero GIN on `thermite_llm_requests.{request_body,response_body}` (preventing `1.5–2.5×` index bloat found in §1.3).
- Zero hard `SET COMPRESSION lz4` DDL (relies on PG's `default_toast_compression`, avoiding build-flag failures).
- Zero `pg_partman` or TimescaleDB dependency (clean batch `DELETE` on `thermite_log_streams` via `idx_log_streams_retention` and `thermite_llm_requests` via `idx_llm_requests_retention`).
- `thermite_events` stays untouched for boot replay (`writer.ts:116-125`) and is read directly by `logs.query` when `source` includes `domain_event` (`0` duplication, permanent event retention); `thermite_llm_requests` is read directly when `source` includes `llm_request` AND directly by `llm_requests.{list,get}` and `analytics.query` (`0` duplication).

#### C. Core Migration `014_explorer_views_metrics` + Core Bundled Plugin Schema `plugin_dashboards.dashboards` (Phase B — Verified via [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D)

Re-sequenced in Wave D (`19970cff`, Gate 5 Decision #7 of [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md)) immediately after `013_kb_hierarchy`: Core migration **`014_explorer_views_metrics`** (`packages/control/src/record/migrations.ts:149-155`) adds ONLY `thermite_explorer_views` and `thermite_metric_samples` to `CONTROL_TABLES` (`27 → 29`), while dashboards live strictly inside the always-enabled Core bundled plugin's own PostgreSQL schema **`plugin_dashboards.dashboards`** (`packages/control/src/plugins/dashboards/migrations/001_init.sql` via `PluginSql`):

```sql
-- Core Migration 014_explorer_views_metrics (packages/control/src/record/migrations.ts:149-155)
CREATE TABLE IF NOT EXISTS thermite_explorer_views (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope_run_ids TEXT[],                             -- NULL = workspace-wide; non-NULL = scoped-token view
  scope_campaign_ids TEXT[],
  query_spec JSONB NOT NULL,                        -- ExplorerViewQuerySpecSchema
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1-minute downsampled metric rollups (~1,440 rows/machine/day = < 1 MB/month; 30d LIMIT 5000 CTE GC)
CREATE TABLE IF NOT EXISTS thermite_metric_samples (
  bucket_ms BIGINT NOT NULL,                        -- floored to 60_000 ms
  metric TEXT NOT NULL,                             -- 'gpu_util_pct' | 'gpu_mem_bytes' | 'gpu_temp_c' | 'tokens_in' | 'cost_usd' | 'attempts_count'
  scope_key TEXT NOT NULL,                          -- '<machineId>' | '<machineId>:<deviceId>' | '<runId>'
  run_id TEXT,
  campaign_id TEXT,
  machine_id TEXT,
  sample_count INT NOT NULL DEFAULT 1,
  val_sum DOUBLE PRECISION NOT NULL,
  val_min DOUBLE PRECISION NOT NULL,
  val_max DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (bucket_ms, metric, scope_key)
);

CREATE INDEX IF NOT EXISTS idx_metric_samples_run_bucket
  ON thermite_metric_samples (run_id, metric, bucket_ms DESC)
  WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_metric_samples_machine_bucket
  ON thermite_metric_samples (machine_id, metric, bucket_ms DESC)
  WHERE machine_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_metric_samples_bucket
  ON thermite_metric_samples (bucket_ms ASC);

-- Core Bundled Plugin Schema: plugin_dashboards.dashboards
-- (packages/control/src/plugins/dashboards/migrations/001_init.sql via PluginSql)
CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'workspace' CHECK (scope IN ('workspace', 'run', 'campaign')),
  scope_id TEXT,
  scope_run_ids TEXT[],
  scope_campaign_ids TEXT[],
  time_range TEXT NOT NULL DEFAULT '24h',
  version INTEGER NOT NULL DEFAULT 1,
  builtin BOOLEAN NOT NULL DEFAULT FALSE,
  widgets_json JSONB NOT NULL DEFAULT '[]'::jsonb,  -- DashboardWidgetSchema[]
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (scope = 'workspace' AND scope_id IS NULL)
    OR (scope IN ('run', 'campaign') AND scope_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_dashboards_scope
  ON dashboards (scope, scope_id);
CREATE INDEX IF NOT EXISTS idx_dashboards_updated
  ON dashboards (builtin DESC, updated_at DESC, id ASC);
```

#### D. Log Correlation Fix, Head+Tail Buffering, Pre-Write Secret Scrubbing & Retention GC
1. **Runner structured `stepId` (`packages/runner/src/nats.ts`, `worker.ts`):** Optional `stepId?: string` on `RunnerLiveChunk` (backwards-compatible with older runners; Control falls back to `parseLeadingStepId(text)` for legacy `[step:<id>] ` prefixes).
2. **Control correlation enrichment (`packages/control/src/server.ts:793` `onJobLive`):** When `onJobLive` handles `t.machine.*.job.*.live`:
   - Looks up `job = record.getState().jobs[jobId]`; derives `runId`, `campaignId = state.runs[runId]?.campaignId`, `attemptId = job?.attemptId`, `laneId = job?.laneId`, `jobKind = job?.kind`, `stepId = recObj.stepId ?? parseLeadingStepId(text)`, `seq = recObj.seq`.
   - Classifies `source`:
     - `isPrepareRuntimeJob` (`jobId.includes(":prep_") || job?.laneId === "prepare-runtime"`) → `"prepare_log"`
     - `runId && runId !== "system"` → `"attempt_log"`
     - `self_test:` / `prune_cache:` / `artifact_op:` / `runId === "system"` → `"system_log"` (with `runId: null`, no longer dropped!).
   - Forwards the enriched payload `{ jobId, machineId, runId, attemptId, laneId, jobKind, stepId, stream, seq, data, at }` to `t.run.<runId>.live.job` (so SSE clients get full correlation immediately) AND feeds Control's `LogIngestWriter`.
   - Also feeds `LogIngestWriter` from:
     - `runtime.ts` (`makeHarness` live events: `tool_start`, `tool_end`, `compacted`, `provider_wait`, `turn_end` + coalesced turn text/reasoning summaries → `source: "agent_trace"`, `stream: "trace"`).
     - `bootstrap.ts` (bootstrap harness log entries → `source: "agent_trace"`, `stream: "trace"`, `laneId: "bootstrap"`).
3. **Pre-write secret scrubbing (`packages/core/src/telemetry/redact.ts`):** Pure Sans-I/O `scrubLogText(text)` covering `Bearer <tok>`, `thm_*` (Thermite tokens/git/ml wire tokens), `hf_*`, `sk-*`/`pk-*`/`rk-*`, `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`/`github_pat_*`, `AIza*`, `AKIA*`, JWTs (`eyJ...`), PEM private keys, NATS NKey seeds (`S[A-Z2-7]{55}`), and URL userinfo credentials (`https://user:pass@host`) — applied **before** `thermite_log_chunks` insertion, SSE fan-out, and future Phase C OTLP export.
4. **Head + Tail bounded writer (`packages/control/src/telemetry/ingest.ts`):**
   - Buffers incoming scrubbed lines per `streamId` and flushes a chunk to `thermite_log_chunks` when any threshold triggers: `1,000 ms` elapsed, `32 KiB` UTF-8 buffered, `250` lines buffered, `stream`/`stepId` changes, or job/turn finishes.
   - **Per-job cap (`maxJobLogBytes`, default `2 MiB` = `2_097_152`, configurable `256 KiB..32 MiB`):**
     - **Head (`75%` = `1.5 MiB`):** flushed immediately to PostgreSQL as lines arrive.
     - **Overflow → Rolling Tail Ring (`25%` = `512 KiB`):** once `kept_bytes >= headBudget`, further chunks update a bounded `512 KiB` in-memory ring buffer per active stream (preventing runaway DB writes on `100 MiB` compiler loops!) while incrementing `dropped_bytes` / `dropped_lines`. On job finish (and periodically into a replaceable rolling tail slot if long-running), flushes an explicit synthetic marker chunk (`level: "warn"`, `meta: { synthetic: "truncation_marker", droppedBytes, droppedLines }`) followed by the `512 KiB` tail chunks, and marks `thermite_log_streams.truncated = TRUE`.
   - **Backpressure safety:** Ingest queue is bounded (`maxPendingBytes = 16 MiB` globally across Control); if PostgreSQL stalls, drops oldest non-error lines and emits one throttled `control.log_ingest_degraded` warning rather than OOMing Control or blocking `ControlRecord.dispatch()`.
5. **Retention & disk ceiling GC (`packages/control/src/telemetry/gc.ts`):**
   - Runs inside Control's `TaskScope` (`packages/control/src/lib/task-scope.ts`) every `15 min` (jittered):
     1. Deletes log streams where `retained_until_ms < nowMs` AND `run_id` is NOT in an active `status === "running"` run (in batches of `500` streams, cascading to `thermite_log_chunks`), deletes expired `thermite_llm_requests` rows (`retained_until_ms < nowMs` for non-running runs, batches of `1,000`), and deletes expired `thermite_metric_samples` (`30d` default via `gcExpiredMetricSamples` `LIMIT 5000` CTE batches).
     2. Checks `SUM(kept_bytes)` against `maxTotalLogBytes` (default `2 GiB`, configurable `128 MiB..100 GiB`) and `SUM(request_bytes + response_bytes)` against `maxTotalLlmBytes` (default `1 GiB`, configurable `64 MiB..20 GiB`); if exceeded, evicts oldest completed/closed records first until under `90%` watermark.

#### E. First-Class LLM Request/Response Capture Pipeline (`harness-libfx` → Control)

1. **Exact Interception Placement (`packages/harness-libfx/src/llm-capture.ts`, wired in `harness.ts:242-244` & `runtime.ts:3193-3272`):**
   - `createLlmCaptureFetch` mounts **inside `createRetryFetch`, immediately wrapping `createStallGuardFetch(route)`** — NOT outside `createRetryFetch` and NOT on `onLiveEvent`:
     1. **Captures every actual HTTP attempt including `429`/`5xx` retries** (`retryAttempt: 0, 1, ...`).
     2. **Captures Teacher bootstrap calls (`runtime.ts:3272` passes `forwardLiveEvents = false`):** `makeHarness(runId, forwardLiveEvents)` passes a dedicated `onLlmExchange` callback directly into `createLibfxHarnessPlugin` (`harness.ts:27`) regardless of `forwardLiveEvents`, capturing bootstrap, worker, research, teacher, reviewer, auditor, combiner, check, and rejudge (`runtime.ts:3498,6821,7226`) uniformly — and forwarding token/cost/duration rollups into `metricRollupWriter.recordLlmExchange(...)`.
     3. **Single uniform SSE reassembler for OpenAI + Anthropic + non-SSE:** Because `createAnthropicMessagesFetch` sits inside `route`, Anthropic `/v1/messages` streams arrive already normalized into OpenAI-shaped chunks (`content`, `reasoning_content`, `tool_calls`, `usage` incl. `cache_read_input_tokens` & `cache_creation_input_tokens`) while `spec.provider.apiShape` preserves `"anthropic_messages"`. Also handles OpenAI Responses SSE, Gateway/Plan SSE, **non-SSE JSON responses**, and network/abort errors (`httpStatus: null`).
     4. **Preserves retryable `429`/`5xx` error snippets:** Because `createRetryFetch` cancels retryable error bodies, `createLlmCaptureFetch` reads a bounded (`<= 16 KiB`) error snippet via `res.clone()` on `!res.ok` before returning `res`.
     5. **Zero extra streaming latency:** Uses the pass-through `TransformStream` pattern (`ctrl.enqueue(chunk)` synchronously FIRST before feeding the bounded capture accumulator); `ttftMs` records the delta to the first content/tool/reasoning chunk; DB persistence runs via Control's bounded fire-and-forget queue (`packages/control/src/telemetry/llm-store.ts`), never blocking turns or `ControlRecord.dispatch()`.
2. **Strict Auth-Header Stripping, Recursive Scrubbing & Payload Bounds:**
   - **Zero auth/secret header storage:** Request and response headers are **never** stored verbatim — strictly NEVER `authorization`, `proxy-authorization`, `x-api-key`, `api-key`, `x-goog-api-key`, `cookie`, `set-cookie`, `x-auth-token`, or `spec.provider.headers` (only the tiny safe allowlist `SAFE_LLM_HEADERS`: `x-request-id`, `anthropic-request-id`, `retry-after`).
   - **Pure Sans-I/O `scrubLlmPayload()` (`packages/core/src/telemetry/redact.ts`):** Recursively runs `scrubLogText()` on all string leaves, replaces sensitive JSON keys (`api_key`, `apiKey`, `access_token`, `refresh_token`, `password`, `secret`, `authorization`, `cookie`) with `"[REDACTED]"`, and strips base64 `image_url` / `image.source.data` blobs to `"[image omitted: <N> bytes]"`.
   - **Configurable `settings.observability.captureLlmPayloads` (`"metadata_only" | "truncated" | "full"`):**
     - **Default `"truncated"`:** Stores structured scrubbed JSONB `request_body` (`{ system, messages, tools, params }`) and `response_body` (`{ text, reasoning, toolCalls, error }`) capped at **`64 KiB` (`65_536` B) per side** (configurable `16 KiB..256 KiB` via `observability.maxLlmPayloadBytes`) using head+tail message slicing so the system prompt + newest user/tool messages + assistant response are always preserved, setting `request_truncated` / `response_truncated` and exact pre-truncation `request_bytes` / `response_bytes`.
     - **`"metadata_only"`:** Stores `request_body = NULL`, `response_body = NULL` while preserving all timing, model/provider, token/cache/cost, and HTTP status metadata.
     - **`"full"`:** Hard OOM ceiling of `1 MiB` per side (still secret-scrubbed & base64-image-stripped); escalating to `"full"` emits a `thermite_audit` row and rejects `viaWebPairing` (`403 FORBIDDEN`).
   - **Lightweight SSE streaming:** Unified SSE `GET /v1/logs/live` emits only lightweight scrubbed metadata summary frames (`source: "llm_request"`, `stream: "llm"`, never raw prompt/response bodies); clicking any LLM request row loads full scrubbed `requestBody`/`responseBody` on demand via `llm_requests.get`.

#### F. 1-Minute Metric Rollup Writer & Batched GC (Phase B — Verified via Wave D)
- **`createMetricRollupWriter` (`packages/control/src/telemetry/metrics.ts`):** Bounded fire-and-forget background queue (`maxPending = 2_048`, `flushMs = 2_000`, `flushThreshold = 256`) that never `await`s PostgreSQL inside single-writer `ControlRecord.dispatch` or heartbeat handlers; coalesces samples per `(bucket_ms, metric, scope_key)` and upserts atomically via `INSERT ... ON CONFLICT (bucket_ms, metric, scope_key) DO UPDATE`.
- Wired at `packages/control/src/server.ts:781` (`recordMachineHeartbeat`), `packages/control/src/runtime.ts:3237` (`recordLlmExchange`), and `packages/control/src/runtime.ts:6446` (`recordAttempt`), and pruned cleanly on a `30d` window via `gcExpiredMetricSamples` (`LIMIT 5000` CTE batches in `packages/control/src/telemetry/gc.ts:90-127`).

---

### 3.3 `CORE_ACTIONS`, Core `dashboards` Plugin Actions, Zod Schemas, `QuerySpec`, `DashboardWidgetSchema` & `PolicyGrant` (Gate 3 — Surface Parity)

All Core operational reads/writes are declared once in `packages/core/src/api/actions.ts` (`CORE_ACTIONS`: `+6` in Phase A `60 → 66`; `+4` in Phase B / Wave D `80 → 84`; **`86` total on `HEAD 3537a452`**), and the Core bundled `dashboards` plugin registers **`+3` plugin actions** via `PluginApi.registerActions` (`packages/control/src/plugins/dashboards/src/actions.ts`). Every action auto-generates REST (`/v1/*` or `/v1/plugins/dashboards/*`), policy-filtered MCP (`POST /mcp`), `ThermiteClient`, auto-generated CLI (`thermite ...` / `thermite plugin dashboards ...`), OpenAPI (`/v1/openapi.json`), `/v1/catalog.json`, `thermite_audit`, and [`docs/reference/api-mcp-cli.md`](../../../reference/api-mcp-cli.md).

#### Phase A Core Actions (`+6`, `60 → 66` in `7f4341e3` — Implemented)

| `ActionDef` name | HTTP / MCP / Explicit `cli.path` | `PolicyGrant` capability | `deferScopeToHandler` | Idempotent? |
| --- | --- | --- | --- | --- |
| `logs.query` | `GET /v1/logs` · `logs_query` · `thermite logs query` | `runs:read` | **Yes** *(SQL scope filter)* | Yes (`readOnly`) |
| `logs.facets` | `GET /v1/logs/facets` · `logs_facets` · `thermite logs facets` | `runs:read` | **Yes** *(SQL scope filter)* | Yes (`readOnly`) |
| `logs.context` | `GET /v1/logs/:entryId/context` · `logs_context` · `thermite logs context` | `runs:read` | **Yes** *(target row scope check)* | Yes (`readOnly`) |
| `attempts.logs` | `GET /v1/runs/:runId/attempts/:attemptId/logs` · `attempts_logs` · `thermite attempts logs` | `runs:read` | **Yes** *(`evalRunPolicy` checks `runId` & `campaignId`)* | Yes (`readOnly`) |
| `llm_requests.list` | `GET /v1/llm-requests` · `llm_requests_list` · `thermite llm-requests list` | `runs:read` | **Yes** *(SQL scope filter, metadata-only)* | Yes (`readOnly`) |
| `llm_requests.get` | `GET /v1/llm-requests/:requestId` · `llm_requests_get` · `thermite llm-requests get` | `runs:read` | **Yes** *(`evalRunPolicy` on target row; full scrubbed payload)* | Yes (`readOnly`) |

#### Phase B Core Actions (`+4`, `80 → 84` in `19970cff` Wave D — Verified)

| `ActionDef` name | HTTP / MCP / Explicit `cli.path` | `PolicyGrant` capability | `deferScopeToHandler` | Idempotent? |
| --- | --- | --- | --- | --- |
| `explorer.views_list` | `GET /v1/explorer/views` · `explorer_views_list` · `thermite explorer views` | `runs:read` | **Yes** | Yes (`readOnly`) |
| `explorer.views_save` | `POST /v1/explorer/views` · `explorer_views_save` · `thermite explorer view-save` | `runs:write` | **Yes** | Yes |
| `explorer.views_delete` | `DELETE /v1/explorer/views/:viewId` · `explorer_views_delete` · `thermite explorer view-delete` | `runs:write` | **Yes** | Yes (`destructive`) |
| **`analytics.query`** | **`POST /v1/analytics/query`** · `analytics_query` · `thermite analytics query` | `runs:read` | **Yes** *(SQL allowlist + scope filter)* | Yes (`readOnly`) |

#### Phase B Core Bundled `dashboards` Plugin Actions (`+3` via `PluginApi.registerActions` in `packages/control/src/plugins/dashboards/src/actions.ts` — Verified)

*(Replaced the original draft `explorer.dashboards_{list,save,delete}` Core actions when Dashboards shipped as an always-enabled Core bundled plugin in [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D; `"dashboards:read"` is included in `POLICY_PROFILES.viewer`, `"dashboards:write"` in `POLICY_PROFILES.operator`, and `"dashboards"` in `installedPluginPrefixes`.)*

| Plugin `ActionDef` name | HTTP / MCP / Explicit `cli.path` | `PolicyGrant` capability | `deferScopeToHandler` | Idempotent? |
| --- | --- | --- | --- | --- |
| `dashboards.list` | `GET /v1/plugins/dashboards/items` · `dashboards_list` · `thermite plugin dashboards list` | `dashboards:read` | **Yes** *(scope filter)* | Yes (`readOnly`) |
| `dashboards.save` | `POST /v1/plugins/dashboards/items` · `dashboards_save` · `thermite plugin dashboards save` | `dashboards:write` | **Yes** *(transactional `builtin` & scope guard)* | Yes |
| `dashboards.delete` | `DELETE /v1/plugins/dashboards/items/:dashboardId` · `dashboards_delete` · `thermite plugin dashboards delete` | `dashboards:write` | **Yes** *(transactional `builtin` & scope guard)* | Yes (`destructive`) |

*Why `analytics.query` uses `POST /v1/analytics/query` (`idempotent: true`, `mcp: { readOnly: true }` — matching `kb.search`):* `coerceQuery` (`packages/control/src/door/rest.ts`) supports only flat scalars and `string[]` on `GET` query strings, whereas `POST` parses nested `measures[]`, `filters[]`, and `orderBy[]` JSON cleanly via `readJsonBody` AND works natively with CLI `--measures '[...]'` / `@query.json` (`packages/cli/src/generated.ts`).

#### CLI Namespace Resolution & Ergonomic Commands (`ERGONOMIC_CLI_COMMANDS = 20`)
- **Resolved `thermite logs` vs. Compose `logs` collision (`packages/cli/src/index.ts:185-209`, `packages/cli/src/ergonomic.ts:258-261,1440-1451`):**
  - `thermite logs query|facets|context` → dispatches the generated `CORE_ACTIONS` (`logs.query`, `logs.facets`, `logs.context`).
  - `thermite logs tail` → ergonomic SSE streaming client over `GET /v1/logs/live` (`--json` NDJSON).
  - `thermite logs [control|nats|db] [-f|--follow] [--tail N]` → preserves 100% backwards-compatible Docker/Podman Compose service logs (`thermite logs --help` documents both).
- **Phase B ergonomic & plugin CLI commands (`19970cff`):**
  - **`thermite explorer export`** (`packages/cli/src/ergonomic.ts:1227-1417,1446-1451`) streams `POST /v1/explorer/export` (`--format jsonl|csv`, `--query`, `--run`, `--campaign`, `--saved-view-id`, `--since`, `--until`, `--order`, `--max-rows`, `--include-payloads`, `--out <file>`) directly to stdout or disk with backpressure and JSONL truncation-notice detection.
  - `thermite explorer views|view-save|view-delete`, `thermite analytics query`, `thermite llm-requests list|get`, `thermite attempts logs`, and dynamic `thermite plugin dashboards list|save|delete` (plus `deploy/thermite:1292` host-wrapper passthrough including `logs|llm-requests|explorer|analytics|dashboards`).

#### Transport Non-Action Routes (`REST_NON_ACTION_ALLOWLIST = 41` in `packages/control/src/door/rest.ts`, `portal.ts SPECIAL = 31`)
- **`GET /v1/logs/live`** (`bucket: "transport"`, `rest.ts:309-314`, Phase A) — Long-lived unified log/event/LLM SSE live tail. Validates caller `PolicyGrant` (`runs:read`, blocking `run_worker`/`run_advisor` with `403`) and filters every emitted SSE frame strictly against `grant.scope` before write (never pushing raw LLM request/response payloads over SSE). Backed in CLI by `thermite logs tail`.
- **`POST /v1/explorer/export`** (`bucket: "transport"`, `rest.ts:315-320`, `packages/control/src/telemetry/export.ts`, Phase B / Wave D) — Plane 2 `O(1)`-heap streaming `jsonl | csv` export: invokes `A.authenticateRequest` + `evaluatePolicy` (`runs:read`), validates explicit `runId`/`campaignId` AND parsed `q` `run:`/`campaign:` chips **before** `res.writeHead(200)`, streams in `500`-row cursor batches (`EXPORT_BATCH_SIZE = 500`) with per-batch LLM payload joins (`captureLlmPayloads === "metadata_only"` yields `null` cleanly), enforces hard `50,000`-row (`MAX_EXPORT_ROWS`) and `100 MiB` (`MAX_EXPORT_BYTES = 104_857_600`) exact UTF-8 byte caps with `drain` backpressure & `res.on("close")` abort, applies RFC 4180 CSV formula neutralization (`/^[\t\r]|^[ ]*[=+\-@]/` strictly on string cells), emits a JSONL `{ _thermiteExportNotice: "truncated", reason, rowsWritten, bytesWritten, nextCursor }` trailer on cap hit, blocks `viaWebPairing` (`403`) when `includePayloads: true`, logs `thermite_audit`, and stamps deterministic Plane 1 `gitClonePath: "/git/runs/${encodeURIComponent(runId)}.git"` on every row with `runId !== null`. Backed in CLI by `thermite explorer export`.

#### Exact Phase A Zod Input / Output Contracts (`packages/core/src/api/actions.ts`)

```ts
export const LogSourceSchema = z.enum([
  "attempt_log",
  "llm_request",
  "agent_trace",
  "prepare_log",
  "domain_event",
  "system_log",
]);
export const LogStreamSchema = z.enum(["stdout", "stderr", "llm", "trace", "event", "audit", "system"]);
export const LogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export const LlmPayloadCaptureModeSchema = z.enum(["metadata_only", "truncated", "full"]);

// 1. logs.query  (GET /v1/logs, runs:read, deferScopeToHandler: true, mcp: { readOnly: true })
export const LogsFilterBase = z.object({
  sources: z.array(LogSourceSchema).max(6).optional(),
  streams: z.array(LogStreamSchema).max(7).optional(),
  levels: z.array(LogLevelSchema).max(4).optional(),
  runId: z.string().min(1).max(128).optional(),
  campaignId: z.string().min(1).max(128).optional(),
  attemptId: z.string().min(1).max(128).optional(),
  jobId: z.string().min(1).max(200).optional(),
  stepId: z.string().min(1).max(128).optional(),
  machineId: z.string().min(1).max(128).optional(),
  laneId: z.string().min(1).max(128).optional(),
  modelId: z.string().min(1).max(128).optional(),
  providerId: z.string().min(1).max(128).optional(),
  outcome: z.string().min(1).max(64).optional(),
  // Encoded as "key:value" strings so GET coerceQuery (rest.ts:776 string[]) & CLI --exclude stream:stdout work natively with zero JSON query hacks.
  exclude: z.array(z.string().regex(/^[a-zA-Z0-9_.-]{1,32}:.{1,200}$/)).max(20).optional(),
  q: z.string().max(500).optional(),
  fromMs: z.number().int().nonnegative().optional(),
  toMs: z.number().int().nonnegative().optional(),
});

const LogsQueryInput = LogsFilterBase.extend({
  order: z.enum(["desc", "asc"]).default("desc"),
  sort: z.enum(["time", "duration"]).optional(),       // Wave D additive: duration_ms DESC for llm_request
  limit: z.number().int().min(1).max(500).default(100),
  cursor: z.string().max(256).optional(),
  includeHistogram: z.boolean().default(false),
  buckets: z.number().int().min(6).max(60).default(24),
  includeContentPreview: z.boolean().optional(),       // Wave D additive: <= 240 chars scrubbed preview (redacted under metadata_only / viaWebPairing)
});

const LogEntrySchema = z.object({
  id: z.string(),                      // "chunk:<chunkId>:<lineOffset>" | "llm:<requestId>" | "ev:<seq>" | "aud:<id>"
  atMs: z.number().int(),
  seq: z.number().int(),
  source: LogSourceSchema,
  stream: LogStreamSchema,
  level: LogLevelSchema,
  runId: z.string().nullable(),
  campaignId: z.string().nullable(),
  attemptId: z.string().nullable(),
  jobId: z.string().nullable(),
  stepId: z.string().nullable(),
  machineId: z.string().nullable(),
  laneId: z.string().nullable(),
  modelId: z.string().nullable(),
  providerId: z.string().nullable(),
  requestId: z.string().nullable(),    // non-null when source === "llm_request" (loads payload via llm_requests.get)
  outcome: z.string().nullable(),
  message: z.string(),                 // bounded <= 8 KiB per line (or compact LLM exchange summary)
  contentPreview: z.string().max(240).nullable().optional(),
  durationMs: z.number().nonnegative().nullable().optional(),
  truncated: z.boolean().optional(),   // true if parent job stream hit 2 MiB cap or LLM payload hit 64 KiB cap
  meta: z.record(z.string(), z.unknown()).optional(),
});

const HistogramBucketSchema = z.object({
  startMs: z.number().int(),
  endMs: z.number().int(),
  total: z.number().int().nonnegative(),
  normal: z.number().int().nonnegative(),
  warn: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
});

const LogsQueryOutput = z.object({
  entries: z.array(LogEntrySchema),
  nextCursor: z.string().nullable(),
  totalMatched: z.number().int().nonnegative().optional(),
  truncatedStreams: z.array(z.object({
    streamId: z.string(),
    jobId: z.string().nullable(),
    keptBytes: z.number().int().nonnegative(),
    droppedBytes: z.number().int().nonnegative(),
    retainedUntilMs: z.number().int(),
  })).optional(),
  histogram: z.array(HistogramBucketSchema).optional(),
  retentionDays: z.number().int().positive(),
  maxJobLogBytes: z.number().int().positive(),
  backend: z.enum(["pg", "external"]),
});

// 2. logs.facets  (GET /v1/logs/facets, runs:read, deferScopeToHandler: true)
const LogsFacetsInput = LogsFilterBase.extend({
  buckets: z.number().int().min(6).max(60).default(24),
  topN: z.number().int().min(1).max(50).default(12),
});
const FacetBucketSchema = z.object({ value: z.string(), label: z.string().optional(), count: z.number().int().nonnegative() });
const LogsFacetsOutput = z.object({
  totalMatched: z.number().int().nonnegative(),
  facets: z.object({
    source: z.array(FacetBucketSchema),
    stream: z.array(FacetBucketSchema),
    level: z.array(FacetBucketSchema),
    runId: z.array(FacetBucketSchema),
    attemptId: z.array(FacetBucketSchema),
    modelId: z.array(FacetBucketSchema),
    providerId: z.array(FacetBucketSchema),
    stepId: z.array(FacetBucketSchema),
    machineId: z.array(FacetBucketSchema),
    outcome: z.array(FacetBucketSchema),
  }),
  histogram: z.array(HistogramBucketSchema),
});

// 3. logs.context  (GET /v1/logs/:entryId/context, runs:read, deferScopeToHandler: true)
const LogsContextInput = z.object({
  entryId: z.string().min(1).max(128),
  before: z.number().int().min(0).max(200).default(20),
  after: z.number().int().min(0).max(200).default(20),
});
const LogsContextOutput = z.object({
  targetId: z.string(),
  streamId: z.string().nullable(),
  truncated: z.boolean(),
  droppedBytes: z.number().int().nonnegative(),
  retainedUntilMs: z.number().int().nullable(),
  lines: z.array(LogEntrySchema.extend({ isTarget: z.boolean() })),
});

// 4. attempts.logs  (GET /v1/runs/:runId/attempts/:attemptId/logs, runs:read, deferScopeToHandler: true)
// Handler resolves run = state.runs[runId] and calls evalRunPolicy(grant, actor, callerKind, "runs:read", run, nowMs)
// so BOTH runIds-scoped AND campaignIds-only grants succeed on authorized runs and receive 403 on unauthorized/unknown runs (evaluate.ts:88-93).
const AttemptsLogsInput = z.object({
  runId: z.string().min(1),
  attemptId: z.string().min(1),
  jobId: z.string().min(1).optional(),
  stepId: z.string().min(1).optional(),
  stream: z.enum(["stdout", "stderr"]).optional(),
  includeAgentTrace: z.boolean().default(false),
  tailLines: z.number().int().min(1).max(1000).optional(),
  limit: z.number().int().min(1).max(500).default(200),
  cursor: z.string().max(256).optional(),
});
const AttemptsLogsOutput = z.object({
  runId: z.string(),
  attemptId: z.string(),
  streams: z.array(z.object({
    streamId: z.string(),
    jobId: z.string().nullable(),
    source: LogSourceSchema,
    machineId: z.string().nullable(),
    outcome: z.string().nullable(),
    lineCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    keptBytes: z.number().int().nonnegative(),
    droppedBytes: z.number().int().nonnegative(),
    truncated: z.boolean(),
    retainedUntilMs: z.number().int(),
  })),
  entries: z.array(LogEntrySchema),
  nextCursor: z.string().nullable(),
  retentionDays: z.number().int().positive(),
  maxJobLogBytes: z.number().int().positive(),
});

// 5. llm_requests.list  (GET /v1/llm-requests, runs:read, deferScopeToHandler: true, metadata-only)
const LlmRequestSummarySchema = z.object({
  requestId: z.string(),
  runId: z.string(),
  campaignId: z.string().nullable(),
  attemptId: z.string().nullable(),
  laneId: z.string().nullable(),
  role: z.string(),
  sessionId: z.string(),
  turnId: z.string().nullable(),
  providerId: z.string(),
  modelId: z.string(),
  apiShape: z.string(),
  purpose: z.string(),
  retryAttempt: z.number().int().nonnegative(),
  httpStatus: z.number().int().nullable(),
  startedAtMs: z.number().int(),
  ttftMs: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  tokensIn: z.number().int().nonnegative(),
  tokensOut: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  costUsd: z.number().nullable(),
  stopReason: z.string().nullable(),
  errorMessage: z.string().nullable(),
  payloadMode: LlmPayloadCaptureModeSchema,
  requestBytes: z.number().int().nonnegative(),
  responseBytes: z.number().int().nonnegative(),
  requestTruncated: z.boolean(),
  responseTruncated: z.boolean(),
});

const LlmRequestsListInput = z.object({
  runId: z.string().min(1).max(128).optional(),
  campaignId: z.string().min(1).max(128).optional(),
  attemptId: z.string().min(1).max(128).optional(),
  laneId: z.string().min(1).max(128).optional(),
  role: z.string().min(1).max(32).optional(),
  providerId: z.string().min(1).max(128).optional(),
  modelId: z.string().min(1).max(128).optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  errorsOnly: z.boolean().default(false),
  fromMs: z.number().int().nonnegative().optional(),
  toMs: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  cursor: z.string().max(256).optional(),
});
const LlmRequestsListOutput = z.object({
  requests: z.array(LlmRequestSummarySchema),
  nextCursor: z.string().nullable(),
  captureLlmPayloads: LlmPayloadCaptureModeSchema,
  maxLlmPayloadBytes: z.number().int().positive(),
});

// 6. llm_requests.get  (GET /v1/llm-requests/:requestId, runs:read, deferScopeToHandler: true)
const LlmRequestsGetInput = z.object({ requestId: z.string().min(1).max(128) });
const LlmRequestsGetOutput = LlmRequestSummarySchema.extend({
  requestBody: z.record(z.string(), z.unknown()).nullable(),
  responseBody: z.record(z.string(), z.unknown()).nullable(),
  retainedUntilMs: z.number().int(),
});
```

#### Exact Phase B `QuerySpecSchema` (`analytics.query`) & Allowlisted SQL Compiler

Pure Sans-I/O schemas in `packages/core/src/telemetry/analytics.ts` (`zod`-only) compiled in `packages/control/src/telemetry/analytics.ts`:

```ts
export const AnalyticsDatasetSchema = z.enum(["llm_requests", "logs", "attempts", "events", "machines"]);
export const MeasureAggSchema = z.enum(["count", "sum", "avg", "min", "max", "p50", "p95"]);
export const AnalyticsDimensionSchema = z.enum([
  "model", "provider", "run_id", "campaign_id", "lane_id", "role",
  "machine_id", "source", "stream", "level", "outcome", "status", "step_id",
]);
export const AnalyticsFilterOpSchema = z.enum(["eq", "neq", "in", "not_in", "gte", "lte", "contains"]);

export const MeasureSpecSchema = z.object({
  agg: MeasureAggSchema,
  field: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).optional(),  // omitted for agg === "count"
  alias: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),             // mapped ONLY in JS (never interpolated into SQL!)
});

export const AnalyticsFilterSchema = z.object({
  field: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),             // allowlisted dimension or numeric field
  op: AnalyticsFilterOpSchema,
  value: z.union([z.string().max(200), z.number(), z.array(z.string().max(200)).min(1).max(50)]),
});

export const QuerySpecSchema = z.object({
  dataset: AnalyticsDatasetSchema,
  measures: z.array(MeasureSpecSchema).min(1).max(6),
  groupBy: z.array(AnalyticsDimensionSchema).max(3).default([]),
  timeBucketSec: z.number().int().min(60).max(86_400).optional(), // auto-widened if > 240 buckets
  filters: z.array(AnalyticsFilterSchema).max(16).default([]),
  timeRange: z.enum(["15m", "1h", "6h", "24h", "7d", "14d", "30d", "90d"]).optional(),
  fromMs: z.number().int().nonnegative().optional(),
  toMs: z.number().int().nonnegative().optional(),
  orderBy: z.array(z.object({
    field: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),           // "bucket_ms" | groupBy dim | measure alias
    dir: z.enum(["asc", "desc"]).default("desc"),
  })).max(3).default([]),
  limit: z.number().int().min(1).max(500).default(100),
});

export const AnalyticsQueryOutput = z.object({
  dataset: AnalyticsDatasetSchema,
  effectiveBucketSec: z.number().int().nullable(),
  fromMs: z.number().int(),
  toMs: z.number().int(),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
  truncated: z.boolean(),
});
```

**Per-Dataset Allowlist & Mandatory `PolicyGrant` SQL Scoping (verified against live `AttemptState` at `packages/core/src/machine/state.ts:146-168` & `Verdict`/`AttemptModelProvenance`/`UsageTotals` at `types.ts:158, 516, 584`):**

| Dataset | Backing SQL & Time Col | Allowed Dimensions | Allowed Measure Fields | Mandatory Scoped `PolicyGrant` SQL |
| --- | --- | --- | --- | --- |
| **`llm_requests`** | `thermite_llm_requests` (`started_at_ms`) | `model` (`model_id`), `provider` (`provider_id`), `run_id`, `campaign_id`, `lane_id`, `role`, `status` (`http_status::TEXT`), `outcome` (`stop_reason`) | `total_tokens`, `tokens_in`, `tokens_out`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `cost_usd`, `duration_ms`, `ttft_ms`, `request_bytes`, `response_bytes` | `run_id = ANY($s::TEXT[])` / `campaign_id = ANY($c::TEXT[])` |
| **`logs`** | `thermite_log_chunks` (`start_ms`) | `source`, `stream`, `level`, `run_id`, `campaign_id`, `lane_id`, `machine_id`, `step_id` | `line_count`, `byte_count` | `run_id IS NOT NULL AND (run_id = ANY($s::TEXT[]) / campaign_id = ANY($c::TEXT[]))` |
| **`attempts`** | `thermite_projections a LEFT JOIN thermite_projections r ON r.table_name='runs' AND r.id=a.run_id` (`WHERE a.table_name='attempts'`, `a.updated_at`) | `run_id` (`a.run_id`), `campaign_id` (`r.data->>'campaignId'`), `lane_id` (`a.data->>'laneId'`), `model` (`a.data->'model'->>'modelId'`), `provider` (`a.data->'model'->>'providerId'`), `outcome` (`a.data->'verdict'->>'outcome'`), `status` (`a.data->>'status'`) | `primary_metric`, `score`, `metric_delta`, `tokens_in`, `tokens_out`, `cost_usd` *(all JSONB text extractions cast via `safeJsonbNumber(...)` numeric regex guard)* | `a.run_id = ANY($s::TEXT[])` / `(r.data->>'campaignId') = ANY($c::TEXT[])` |
| **`events`** | `thermite_events e LEFT JOIN thermite_projections r ON r.table_name='runs' AND r.id=e.run_id` (`e.at`) | `source` (`e.type`), `run_id` (`e.run_id`), `campaign_id` (`COALESCE(r.data->>'campaignId', e.payload->>'campaignId')`), `machine_id` (`e.machine_id`), `outcome` (`COALESCE(e.payload->>'outcome', e.payload->'verdict'->>'outcome')`), `status` (`e.payload->>'status'`) | *(use `agg: "count"`)* | `e.run_id IS NOT NULL AND (e.run_id = ANY($s::TEXT[]) / COALESCE(r.data->>'campaignId', e.payload->>'campaignId') = ANY($c::TEXT[]))` |
| **`machines`** | `thermite_metric_samples` (`bucket_ms`) | `machine_id`, `source` (`metric`), `run_id`, `campaign_id`, `status` (`scope_key`) | `val_avg` (weighted `SUM(val_sum)/NULLIF(SUM(sample_count),0)`), `val_max`, `val_min`, `val_sum`, `sample_count` | Scoped tokens exclude `run_id IS NULL` shared machine rollups (consistent with `system_log`); unscoped grants see all machines |

**Zero-SQL-Injection Compiler Rules (`packages/control/src/telemetry/analytics.ts`):**
- Every table name, column expression, and aggregate template is looked up from static `const` TypeScript maps (`Record<...>`). Any dimension, filter field, or measure field not valid for the selected `dataset` fails closed with **`400 VALIDATION_ERROR`**.
- **Zero user strings ever enter SQL identifiers:** SQL selects fixed internal aliases (`bucket_ms`, `g0`, `g1`, `g2`, `m0`..`m5`), and the control handler remaps those fixed column keys back to each caller's validated `alias` (`/^[a-z][a-z0-9_]{0,31}$/`) in JavaScript after PostgreSQL returns rows.
- Every filter literal, timestamp bound, bucket size, limit, and `PolicyGrant` allowlist array binds strictly as parameterized `$N` values.
- Mechanical query guards: max span `90 days`, `timeBucketSec` auto-widened when `(toMs - fromMs) / (timeBucketSec * 1000) > 240`, `limit` `1..500`, `measures` `1..6`, `groupBy` `0..3`, `filters` `0..16`, `SET LOCAL statement_timeout = '5000ms'` inside `sql.begin(...)` (with savepoint fallback on PGlite WASM), and strict numeric regex guards (`safeJsonbNumber`) on all `attempts` JSONB casts preventing `22P02` cast errors.

#### Three Concrete Worked Examples (`analytics.query` & Dual-Mode `Table` Widgets)

1. **Worked Example (a) — *Token usage by model × run* (`type: "stacked_bar"`):**
   ```json
   {
     "dataset": "llm_requests",
     "measures": [{ "agg": "sum", "field": "total_tokens", "alias": "tokens" }],
     "groupBy": ["model", "run_id"],
     "fromMs": 1796515200000,
     "toMs": 1796601600000,
     "orderBy": [{ "field": "tokens", "dir": "desc" }],
     "limit": 100
   }
   ```
   Compiled SQL (for a run-scoped grant with `runIds = ['run_triton_mm', 'run_matmul_cpu']`):
   ```sql
   SELECT t.model_id AS g0, t.run_id AS g1, COALESCE(SUM(t.total_tokens::DOUBLE PRECISION), 0)::DOUBLE PRECISION AS m0
   FROM thermite_llm_requests t
   WHERE t.started_at_ms >= $1::BIGINT AND t.started_at_ms <= $2::BIGINT
     AND t.run_id = ANY($3::TEXT[])
   GROUP BY 1, 2
   ORDER BY m0 DESC NULLS LAST
   LIMIT $4::INT;
   ```
   *(Clicking any bar drills straight into `#/explorer?source=llm_request&model=<model>` / `#/explorer?source=llm_request&run=<runId>`.)*

2. **Worked Example (b) — *p50 & p95 LLM latency by model over time* (`type: "line"`):**
   ```json
   {
     "dataset": "llm_requests",
     "measures": [
       { "agg": "p50", "field": "duration_ms", "alias": "p50_ms" },
       { "agg": "p95", "field": "duration_ms", "alias": "p95_ms" },
       { "agg": "count", "alias": "requests" }
     ],
     "groupBy": ["model"],
     "timeBucketSec": 3600,
     "fromMs": 1796515200000,
     "toMs": 1796601600000,
     "orderBy": [{ "field": "bucket_ms", "dir": "asc" }],
     "limit": 240
   }
   ```
   Compiled SQL (exact 64-bit integer time-bucketing + PGlite-verified `percentile_cont` + `FILTER`):
   ```sql
   SELECT ((t.started_at_ms / $1::BIGINT) * $1::BIGINT)::BIGINT AS bucket_ms,
          t.model_id AS g0,
          (percentile_cont(0.50) WITHIN GROUP (ORDER BY t.duration_ms::DOUBLE PRECISION) FILTER (WHERE t.duration_ms::DOUBLE PRECISION IS NOT NULL))::DOUBLE PRECISION AS m0,
          (percentile_cont(0.95) WITHIN GROUP (ORDER BY t.duration_ms::DOUBLE PRECISION) FILTER (WHERE t.duration_ms::DOUBLE PRECISION IS NOT NULL))::DOUBLE PRECISION AS m1,
          COUNT(*)::DOUBLE PRECISION AS m2
   FROM thermite_llm_requests t
   WHERE t.started_at_ms >= $2::BIGINT AND t.started_at_ms <= $3::BIGINT
   GROUP BY 1, 2
   ORDER BY bucket_ms ASC
   LIMIT $4::INT;
   ```

3. **Worked Example (c) — *Last 20 LLM Requests* (`type: "table"`, `tableMode: "query"`, shipped in `builtin-token-llm-analytics` starter):**
   ```json
   {
     "id": "w-llm-last-20",
     "title": "Last 20 LLM Requests",
     "subtitle": "Live Explorer query · click any row to inspect payload",
     "type": "table",
     "tableMode": "query",
     "colSpan": 12,
     "explorerQuery": "source:llm_request",
     "sources": ["llm_request"],
     "rowLimit": 20,
     "rowSort": "newest",
     "columns": ["time", "source", "run", "metrics", "content"],
     "includeContentPreview": true,
     "drilldown": { "mode": "inspector", "source": "llm_request" }
   }
   ```
   Executes `logs.query({ q: "source:llm_request", sources: ["llm_request"], limit: 20, sort: "time", order: "desc", includeContentPreview: true, fromMs, toMs })`; clicking any row navigates straight to `#/explorer?request=<requestId>`, opening the scrubbed `Prompt / Response` inspector directly.

#### Shipped Phase B `DashboardSchema`, `DashboardWidgetSchema` & `ExplorerViewSchema` (`packages/core/src/telemetry/dashboards.ts`)

Persisted in `plugin_dashboards.dashboards.widgets_json` via Core bundled plugin action `dashboards.save` (`POST /v1/plugins/dashboards/items`), allowing Web UI, CLI (`thermite plugin dashboards save`), and MCP agents (`dashboards_save`) to create, clone, and edit dashboards identically:

```ts
export const DashboardWidgetTypeSchema = z.enum(["bar", "stacked_bar", "line", "stat", "table"]);
export const DashboardColSpanSchema = z.union([z.literal(4), z.literal(6), z.literal(12)]);
export const DashboardTableRowLimitSchema = z.union([z.literal(10), z.literal(20), z.literal(50), z.literal(100)]);
export const DashboardTableRowSortSchema = z.enum(["newest", "oldest", "slowest"]);
export const DashboardTableColumnSchema = z.enum(["time", "source", "run", "metrics", "content"]);

// Dual-mode Table widget mode 1: live Explorer rows via `logs.query`
export const ExplorerQueryTableWidgetSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  title: z.string().trim().min(1).max(120),
  subtitle: z.string().trim().max(160).optional(),
  type: z.literal("table"),
  tableMode: z.literal("query"),
  colSpan: DashboardColSpanSchema.default(12),
  savedViewId: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  explorerQuery: z.string().max(500).optional(),
  sources: z.array(LogSourceSchema).max(6).optional(),
  rowLimit: DashboardTableRowLimitSchema.default(20),
  rowSort: DashboardTableRowSortSchema.default("newest"),
  columns: z.array(DashboardTableColumnSchema).min(1).max(5).default(["time", "source", "run", "metrics", "content"]),
  includeContentPreview: z.boolean().optional(),
  drilldown: DashboardDrilldownSchema.optional(),
});

// Dual-mode Table widget mode 2 (`tableMode: "rollup"`) & charts/stats via `analytics.query`
export const AnalyticsDashboardWidgetSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  title: z.string().trim().min(1).max(120),
  subtitle: z.string().trim().max(160).optional(),
  type: DashboardWidgetTypeSchema,
  tableMode: z.literal("rollup").optional(),     // required when type === "table", omitted otherwise
  colSpan: DashboardColSpanSchema.default(6),
  dataset: AnalyticsDatasetSchema,
  measures: z.array(MeasureSpecSchema).min(1).max(6),
  groupBy: z.array(AnalyticsDimensionSchema).max(3).default([]),
  timeBucketSec: z.number().int().min(60).max(86_400).optional(),
  filters: z.array(AnalyticsFilterSchema).max(16).default([]),
  orderBy: z.array(AnalyticsOrderBySchema).max(3).default([]),
  limit: z.number().int().min(1).max(500).default(100),
  timeRange: AnalyticsTimeRangeSchema.optional(),
  unit: z.string().trim().min(1).max(32).optional(),
  drilldown: DashboardDrilldownSchema.optional(),
});

export const DashboardWidgetSchema = z.union([
  ExplorerQueryTableWidgetSchema,
  AnalyticsDashboardWidgetSchema,
]);
```

#### Magnesium `<Chart />` Wrapper Contract (`packages/design-system/src/charts/`, `@iammrduncan/magnesium/charts`)
- Exports `<Chart type="bar" | "line" stacked={...} indexAxis="x" | "y" labels={...} datasets={...} height={...} formatValue={...} onItemClick={({ label, datasetLabel, datasetIndex, index, value }) => void} showLegend={...} emptyText={...} />`, `buildChartConfig`, `resolveChartTheme`, and `observeChartTheme` (plus re-exports `Histogram` and `StepChart`; zero `@thermite/*` imports).
- Registers strictly tree-shaken `chart.js@^4.6.3` components (`BarController`, `BarElement`, `LineController`, `LineElement`, `PointElement`, `CategoryScale`, `LinearScale`, `Tooltip`, `Legend`, `Filler`), sets `animation: false`, reads Magnesium semantic tokens via `getComputedStyle(el)` and updates live on `<html class>` `MutationObserver` + `prefers-color-scheme`.
- Exposed lazily on `ThermitePluginRuntime` as `magnesium.loadCharts: () => import("@iammrduncan/magnesium/charts")` (`packages/ui/src/app/plugin-bridge.ts:22,165`) so zero-bare-import `packages/control/src/plugins/dashboards/ui/client.mjs` incurs `0 KB` initial bundle outside `#/plugins/dashboards`.

#### Strict `PolicyGrant`, Agent Wall & Security Proof Matrix

| Principal / Grant | `logs.{query,facets,context}`, `llm_requests.{list,get}`, `analytics.query`, `GET /v1/logs/live` & `POST /v1/explorer/export` | `attempts.logs` | `system_log` / `thermite_audit` / shared `machines` (`run_id IS NULL`) | `explorer.views_{save,delete}` & Core plugin `dashboards.{list,save,delete}` | Retention / `captureLlmPayloads: "full"` / Core `dashboards` Lifecycle / OTLP Secret |
| --- | --- | --- | --- | --- | --- |
| **`run_worker` / `run_advisor`** | **`403 FORBIDDEN`** *(unconditional)* | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** |
| **Run/Campaign-scoped `viewer`** | Authorized `runIds`/`campaignIds` ONLY (`SQL` filtered across all 5 datasets; pre-header scope check on export across explicit params + parsed `q` chips) | Authorized runs only (`403` otherwise) | **Excluded (`0` rows; `403` on direct `context`/`get`)** | `dashboards.list` allowed (`dashboards:read` in `viewer`); all view/dashboard writes **`403 FORBIDDEN`** | **`403 FORBIDDEN`** |
| **Run/Campaign-scoped `operator` / `autonomous_delegate`** | Authorized `runIds`/`campaignIds` ONLY (`SQL` filtered across all 5 datasets; `viaWebPairing` blocked `403` on export `includePayloads: true` & redacts `logs.query` `includeContentPreview`) | Authorized runs only (`evalRunPolicy` checks `runId` & `campaignId`) | **Excluded (`0` rows; `403` on direct `context`/`get`)** | Scoped views & dashboards (`dashboards:write` in `operator`) bound to grant scope only (transactional **`403`** on workspace-wide, out-of-scope, or `builtin = TRUE` rows) | **`403 FORBIDDEN`** |
| **Unscoped `viewer`** | All runs + non-audit system logs + machines | All runs | `thermite_audit` allowed (`settings:read` present); non-audit `system_log` & machines allowed | `dashboards.list` allowed; all writes **`403 FORBIDDEN`** | **`403 FORBIDDEN`** |
| **Unscoped `operator`** | All runs + system logs + machines | All runs | Allowed (`settings:read` present) | Allowed (`dashboards:write` in `operator`; cannot modify/delete `builtin = TRUE`) | **`403 FORBIDDEN`** (`settings:write` absent) |
| **Unscoped `autonomous_delegate`** | All runs + system/audit logs + machines | All runs | Allowed | Allowed (cannot modify/delete `builtin = TRUE`) | Retention & `"truncated"`/`"metadata_only"` allowed (blocked `403` via `viaWebPairing` on destructive retention or `"full"` capture); `plugins.set_enabled(dashboards, false)` **`403`** (`core: true`); OTLP secret CRUD **`403`** (`isOwnerSessionAuth`) |
| **`owner` (interactive browser session)** | Full access | Full access | Full access | Full access (starter dashboards protected by `builtin = TRUE` → use `Duplicate & edit`) | Full access (`thermite_audit` logged); `dashboards` disable/uninstall **`403`** (`core: true`), update **`409`** (bundled/core) |

- **Campaign-scoped `attempts.logs`, `llm_requests.get` & `events.list` hardening:** All three set `deferScopeToHandler: true` (matching `needs.list` / `needs.resolve` in `REQ-083`). Handlers resolve the run/request and call `evalRunPolicy(grant, actor, callerKind, "runs:read", run, nowMs)` (returning `403 FORBIDDEN` when absent or outside a scoped grant's `campaignIds`/`runIds`), preventing both false `403` rejections for valid campaign-scoped tokens and existence probing of unauthorized IDs.
- **Phase B Saved-View / Core `dashboards` transactional mutation & `core: true` guards:**
  - Scoped grants (`scope.runIds` or `scope.campaignIds`) **cannot** overwrite or delete workspace-wide views/dashboards (`scope_run_ids IS NULL AND scope_campaign_ids IS NULL`) or any view/dashboard outside their grant scope (`403 FORBIDDEN`, verified transactionally inside `saveExplorerView` & `DashboardsStore.save`). Creating a view/dashboard under a scoped grant enforces strict scope containment (no escalation to workspace-wide visibility).
  - Starter dashboards marked `builtin = TRUE` (**`Token & LLM Request Analytics`**, **`Run Reliability & Failure Triage`**, **`Compute & GPU Utilization`**) reject `dashboards.delete` and in-place `dashboards.save` overwrites with **`403 FORBIDDEN`** (*"Built-in starter dashboards cannot be modified or deleted; duplicate as a custom dashboard instead."*).
  - Core plugin lifecycle protection (`packages/control/src/runtime.ts:7513-7530`): `plugins.set_enabled("dashboards", false)` and `plugins.uninstall("dashboards")` return **`403 FORBIDDEN`**, `plugins.update("dashboards")` returns **`409 CONFLICT`**, boot self-heal forces `enabled = TRUE`, and external disk plugins have any spoofed `manifest.core` field ignored.
- **Settings & export guard (`viaWebPairing`):** Updating `observability.logRetentionDays`, `observability.maxJobLogBytes`, or escalating `observability.captureLlmPayloads` to `"full"` via `settings.update`, or calling `POST /v1/explorer/export` with `includePayloads: true`, logs to `thermite_audit` and rejects `viaWebPairing` (`403 FORBIDDEN`); `logs.query` `includeContentPreview` redacts payload snippets under `viaWebPairing`. Phase C `plugins/observability-otel` (`Proposed`) will store endpoint auth headers in `thermite_secrets` (AES-256-GCM) behind `t.route(..., { auth: "owner" })` (`isOwnerSessionAuth && !viaWebPairing`).

---

### 3.4 UX & IA Check (Gate 4)

**Gate 4 Mockups:**
- **Phase A & initial Phase B standalone mockup:** [`docs/plan/v1/mockups/explorer-all-logs.html`](../mockups/explorer-all-logs.html) *(100% offline self-contained HTML built on `@iammrduncan/magnesium` `thermite.css` Light & Dark OKLCH tokens, `1440px` & `390px` viewports, Prompt/Response inspector, and operational states)*.
- **Updated Phase B commit-pinned real-app patch mockup (`Verified & Archived` `2026-12-09`):** [`docs/plan/v1/mockups/_completed/v1-mockup-parity/`](../mockups/_completed/v1-mockup-parity/) *(`Tab 6. Explorer` pure Logs & Events + Saved Views + flat Inspector + streaming Export, and `Tab 7. Dashboards` top-level Core bundled `nav.item` plugin at `#/plugins/dashboards`)*.

#### Four Mandatory IA Questions (`docs/plan/v1/process.md` §3 Gate 4)

1. **Placement (zero 6th core nav slot):**
   - **Core sidebar stays locked** (`Home`, `Compute`, `Knowledge`, `Explorer`, divider, `Campaigns`, divider, plugin `nav.item` entries, footer `Setup` — `packages/ui/src/App.tsx`, zero sidebar theme button per `REQ-066`). **Explorer** (`#/explorer`) owns pure `Logs & Events`, LLM request/response inspection, persisted Saved Views, and Plane 2 streaming Export; **Dashboards** (`#/plugins/dashboards`) mounts cleanly as a separate top-level item via the existing `nav.item` plugin slot from the always-enabled Core bundled plugin `packages/control/src/plugins/dashboards/` (`core: true`, `Core` badge in `Setup › Plugins` with `0` Disable/Uninstall buttons).
   - **Attempt Inspector logs & deep-link** live inside the existing Run Workspace right `M.BesidePanel` (`AttemptDiffPanel`, `packages/ui/src/app/RunView.tsx`) as clean `Diff | Logs` sub-tabs + an `Open in Explorer` button (decorative `→` removed in Wave E) — zero second side panel and zero new Run Workspace top-level tabs.
   - **Phase C optional OTLP plugin config (`Proposed`):** mounts strictly in the existing `setup.section` slot (**Setup › Observability**), with `0` DOM nodes when disabled.
2. **Clutter & subtraction (what was replaced, merged, or collapsed):**
   - **Subtracted / replaced in `ExplorerView.tsx`:** Removed the `500`-row client-only ceiling and 3-second polling timer in favor of server-backed `logs.*` + SSE Live Tail, folded event-prefix tabs into the 7 unified source tabs (`All`, `Attempt logs`, `LLM requests`, `Agent traces`, `Prepare logs`, `Events`, `System`), decoupled the `All` tab badge count from active `sourceTab` (Wave E), replaced hardcoded quick filters with persisted Saved Views (`explorer.views_{list,save,delete}` + 3 built-in presets), flattened the right Inspector (`System & Messages`, `Tool Calls`, `Assistant Response`, `Context`) to remove nested box-in-box borders, replaced the client-RAM export modal with `O(1)` streaming `POST /v1/explorer/export`, and removed client-only fake `SQL` (deferring arbitrary server-side SQL to `REQ-042` `sql-explorer`).
   - **Subtracted / merged in `RunView.tsx`:** Replaced the 240-char hover tooltip on `stepResults` with clickable step rows that filter the inline `Logs` sub-tab directly; enforces max-1 primary CTA per screen, flat `1px` hairlines, and zero nested boxes-on-boxes.
   - **Collapsed on `390px` mobile:** The `224px` Facets rail collapses behind a reachable `Facets` toolbar button opening a left `P.Sheet`; the `400px` `BesidePanel` promotes to a full-height `P.Sheet`; `M.WorkbenchBar` wraps cleanly (`flex: 1 1 200px`, Wave E); the 12-col Dashboard grid collapses cleanly to 1 column (`grid-cols-1`) with `0px` horizontal overflow and `>= 16px` mobile inputs; the `+ Add widget` / `Edit widget` dialog promotes cleanly to a mobile `M.ResponsiveDialog`.
3. **One home, one word:**
   - **Single primary home for logs, traces, LLM payload inspection, Saved Views & streaming export:** **Explorer** (`#/explorer`).
   - **Single primary home for curated & custom telemetry dashboards:** **Dashboards** (`#/plugins/dashboards`, Core bundled plugin).
   - **Cross-links stay 1 line / 1 button:** Attempt Inspector (`Open in Explorer` → `#/explorer?run=<runId>&attempt=<attemptId>&source=attempt_log`), Preparing Machine (`Open in Explorer` → `#/explorer?run=<runId>&source=prepare_log`), Dashboard chart bars (`click` → `#/explorer?source=llm_request&model=<m>` / `run=<r>`), Dashboard `Last 20 LLM Requests` rows (`click` → `#/explorer?request=<requestId>` opening the scrubbed `Prompt / Response` inspector directly), and Explorer Inspector (`Attempt Diff` / `Machine`).
   - **Locked Magnesium vocabulary:** `Attempt`, `Verdict`, `Machine › Device`, `Attempt logs`, `LLM requests`, `Agent traces`, `Prepare logs`, `Events`, `System`; semantic tones use `6px` circular `M.Dot` / `M.Status`, `stderr` / HTTP `5xx` in `--wrong`, warnings / HTTP `429` in `--needs`, neutral `bg-muted/60` + first-`<td>` `inset 2px 0 0 var(--brand-accent)` ONLY on selected rows (**left-border = selected only**, `Tenet #6`, `REQ-065`).
4. **Shipped Screens & Operational States (verified across `1440×900` & `390×844` Light, Dark & `theme-dracula`):**
   - **Screen 1 — Explorer: Logs & Events (`#/explorer`, `EXPLORER_QUERY_KEYS = 14`: `run`, `attempt`, `job`, `step`, `source`, `stream`, `level`, `model`, `provider`, `request`, `q`, `from`, `to`, `view`):**
     - `M.WorkbenchBar` (`Explorer`, Saved Views `P.NativeSelect` grouping `Built-in` presets — `All activity (default)`, `Errors & warnings` (`level:error,warn`), `LLM requests & spend` — and persisted `Saved` views + Save/Delete dialogs backed by `explorer.views_{list,save,delete}`, `Live Tail` `P.Switch` with static `--good` status when ON, Time Range select `15m..30d/All`, streaming `Export` dialog backed by `POST /v1/explorer/export` with `JSONL | CSV`, `Include LLM payloads` checkbox, and copyable Plane 1 `git clone` / `thermite pull`).
     - Structured query bar (`attempt:189575d6`, `source:llm_request`, `level:error,warn`, `model:claude-sonnet-4`, `stream:stderr`, `step:goal_2`), 7 clickable source tabs (`All | Attempt logs | LLM requests | Agent traces | Prepare logs | Events | System`), stream/level filter, interactive 24-bucket `M.Histogram`, collapsible 9-facet rail (`Source`, `Stream / Level`, `Run`, `Attempt` with distinguishable suffixes, `Model`, `Provider`, `Step`, `Machine`, `Outcome`), flat hairline stream, and flat right `M.BesidePanel`:
       - For **`llm_request` rows:** defaults to **`Prompt / Response`** tab alongside `Fields` and `Raw JSON` — displaying `M.Facts` (`Model`, `Provider`, `TTFT`, `Latency`, `Tokens`, `Est. cost`, `HTTP status`, `Run`, `Attempt`, `Lane`), calm flat `1px` redaction/truncation notice (zero colored left border), scrubbed **System & Messages**, **Tool Calls Emitted**, and **Assistant Response**.
       - For **log/trace/event/system rows:** defaults to **`Context (±20)`** tab alongside `Fields` and `Raw JSON`, with `M.Facts` and single-row header actions.
   - **Screen 2 — Run Workspace Attempt Inspector (`#/runs/:runId`):**
     - Attempts table with neutral `bg-muted/60` + `inset 2px 0 0 var(--brand-accent)` on first `<td>` only while Inspector is open; right `M.BesidePanel` showing verdict callout (`border-wrong-edge`, zero colored left border), clickable `stepResults` filtering inline `Logs`, `Diff | Logs` sub-tabs, and **`Open in Explorer`** jumping live to `#/explorer?run=...&attempt=...`.
   - **Screen 3 — Core Dashboards Plugin (`#/plugins/dashboards`, optional `?dashboard=<id>`, Phase B — `Verified`):**
     - Header toolbar: Dashboard switcher + `All dashboards` directory modal, **`+ New dashboard`**, **`Duplicate & edit`** (on `builtin = TRUE` starter dashboards, respecting read-only guard), **`Edit`** toggle (on custom dashboards, revealing **`+ Add widget`**, **`Save changes`**, **`Save as…`**, **`Cancel`**, **`Delete`**), and Time Range select (`15m..30d`).
     - `3` protected `builtin = TRUE` starter dashboards (`packages/control/src/plugins/dashboards/src/starters.ts`):
       1. **`Token & LLM Request Analytics`** (`builtin-token-llm-analytics`): 3 `stat` KPIs (`Total LLM Spend`, `Total Tokens`, `p95 Request Latency`), `Token Usage by Model` (`stacked_bar`), `p50 / p95 Request Latency` (`line`), and **`Last 20 LLM Requests`** (`type: "table"`, `tableMode: "query"`, `includeContentPreview: true` — clicking any row drills straight to `#/explorer?request=<id>`).
       2. **`Run Reliability & Failure Triage`** (`builtin-run-reliability`): 3 `stat` KPIs (`Total Attempts`, `Error & Warning Lines`, `Domain Events`), `Attempt Verdicts by Run` (`stacked_bar`), `Log Volume by Stream` (`bar`), and `Recent Errors & Warnings` (`type: "table"`, `tableMode: "query"`, `explorerQuery: "level:error,warn"`).
       3. **`Compute & GPU Utilization`** (`builtin-compute-utilization`): 3 `stat` KPIs (`Mean Utilization Sample`, `Peak Observed Sample`, `Rollup Samples Collected`), `Machine Utilization Over Time` (`line`), `Peak Rollups by Machine` (`bar`), and `Machine Telemetry Snapshot` (`type: "table"`, `tableMode: "rollup"`).
     - **Edit mode & `+ Add widget` / `Edit widget` modal:** Calm flat widget toolbar (`Edit`, width toggle **`⅓ | ½ | Full`** `colSpan: 4 | 6 | 12`, drag-and-drop + keyboard `←`/`→` reorder, `Delete`); widget editor supports both **Analytics charts/stats/rollup tables** (`bar`, `stacked_bar`, `line`, `stat`, `table` with `tableMode: "rollup"`) and **Explorer query tables** (`table` with `tableMode: "query"`, saved view preset or query string, row limit `10|20|50|100`, sort `newest|oldest|slowest`, column picker incl. bounded content preview).
   - **Edge & Error States:** Attempt Failure (`189575d6`), Unified All Sources, Live Tail Active (static `--good` indicator), Truncated / Retention Notice (flat `1px` `M.Callout tone="needs"`), Empty (`M.Empty` + reset), Error / Degraded (`M.Callout tone="wrong"` + Retry), and Scoped Read-Only (`viewer` hides `System` tab, restricts `Run` facet, disables mutating Saved View / Dashboard controls).

---

### 3.5 Multi-Wave Phasing, Actual Delivered Files, LOC Bounds & Cut Order

#### Wave 1 — Phase A: Durable Log/Trace + First-Class LLM Capture, `CORE_ACTIONS` & Unified Explorer (`Implemented` `2026-12-07`, commit `7f4341e3` · awaiting owner Human Checks)

| Package / path | Single-Job Responsibility (Delivered) | Planned Est. LOC |
| --- | --- | ---: |
| `packages/core/src/telemetry/{types,redact,query,index}.ts` | Pure Sans-I/O `LogSource`/`LogStream`/`LogLevel`, hardened `scrubLogText` + recursive `scrubLlmPayload`, query chip parser, histogram bucketing, head+tail cap math (`zod`-only, `0` I/O) | `~340` |
| `packages/core/src/api/actions.ts` | Added `logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}` (`CORE_ACTIONS` `60 → 66`), `deferScopeToHandler: true` on `events.list` | `~230` |
| `packages/runner/src/{nats,worker}.ts` | Optional `stepId` on `RunnerLiveChunk` + structured `stepId` emission on multi-step Goal execution | `~25` |
| `packages/harness-libfx/src/{llm-capture,harness}.ts` | Non-blocking `createLlmCaptureFetch` mounted inside `createRetryFetch` (`harness.ts:242-244`), `res.clone()` `429`/`5xx` snippet capture, SSE & non-SSE reassembly, `onLlmExchange` callback | `~155` |
| `packages/control/src/record/migrations.ts` | Additive `012_telemetry_logs` (`thermite_log_streams`, `thermite_log_chunks`, `thermite_llm_requests`, `idx_thermite_events_at`, `idx_thermite_audit_at`) | `~105` |
| `packages/control/src/telemetry/{ingest,store,llm-store,gc,index}.ts` | Buffered chunk writer w/ `2 MiB` head+tail ring & pre-write scrub, fire-and-forget bounded `LlmExchangeStore`, SQL scoped query/facets/context/attempt-logs/LLM store, `TaskScope` retention & ceiling GC | `~795` |
| `packages/control/src/{server,runtime,engine/bootstrap}.ts` | Enriched `onJobLive` (`server.ts:793`) w/ correlation + maintenance jobs, wired `LogIngestWriter` + unconditional `onLlmExchange` in `makeHarness` (`runtime.ts:3193-3272`) + `TaskScope` GC | `~170` |
| `packages/control/src/door/{handlers,rest,portal}.ts` | Registered `logs.*`, `attempts.logs` & `llm_requests.{list,get}` handlers, added `GET /v1/logs/live` SSE transport route to `REST_NON_ACTION_ALLOWLIST` + `portal.ts` `SPECIAL` | `~205` |
| `packages/cli/src/{index,ergonomic,generated}.ts` | Disambiguated `thermite logs query\|facets\|context\|tail` ahead of Compose `logs`, added `thermite logs tail` SSE streaming workflow + `thermite attempts logs` & `thermite llm-requests list\|get` | `~115` |
| `packages/ui/src/{App.tsx,app/api.ts,app/{ExplorerView,RunView}.tsx}` | Parsed Explorer deep-link query params in `App.tsx`, rebuilt `ExplorerView.tsx` on `logs.*` + `llm_requests.get` + 7 source tabs + 9 facets + SSE Live Tail + `Prompt / Response` & `Context ±20`, added `Diff \| Logs` + clickable steps + `Open in Explorer` in `RunView.tsx` | `~640` |
| **Phase A Tests** | `packages/core/tests/telemetry.test.ts`, `packages/harness-libfx/tests/llm-capture.test.ts`, `packages/control/tests/{telemetry,logs-security,api-parity-security,portal,record}.test.ts`, `packages/cli/tests/cli.test.ts`, `packages/ui/tests/explorer-logs.test.ts` | `~1,250` |
| **Phase A Plan Bound** | **Planned: `<= 2,850` prod / `<= 1,350` test** *(actual measured LOC recorded in `## What the build changed`)* | **`~4,030`** |

#### Wave 2 — Phase B: Core `014_explorer_views_metrics`, `analytics.query`, Saved Views, Plane 2 Export & Core Bundled `dashboards` Plugin (`Delivered & Verified` `2026-12-09` via [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D, commits `19970cff`, `5203c62c`, `30cb6867`)

| Package / path | Single-Job Responsibility (Delivered in Wave D) | Wave D Plan Bound |
| --- | --- | ---: |
| `packages/core/src/telemetry/{analytics,dashboards,export,query,types,index}.ts` + `packages/core/src/{api/{actions,door},policy/profiles,plugin/manifest,registries}.ts` | Pure Sans-I/O `QuerySpecSchema`, `DashboardWidgetSchema` (dual-mode `Table` `query` + `rollup`), `ExplorerViewSchema`, `ExplorerExportRequestSchema` + RFC 4180 CSV formula neutralization + `buildPlane1GitClonePath`, `+4` Core actions (`explorer.views_{list,save,delete}`, `analytics.query`), additive `logs.query` (`sort`, comma-separated `level:a,b`, `includeContentPreview`), `core?: boolean` metadata, `dashboards:{read,write}` in `POLICY_PROFILES.{viewer,operator}` | `~1,850` *(Core/Control/CLI combined)* |
| `packages/control/src/record/migrations.ts` | Additive Core migration `014_explorer_views_metrics` (`CONTROL_TABLES` `27 → 29`: `thermite_explorer_views` + `thermite_metric_samples` + `idx_metric_samples_bucket`) | *(incl. above)* |
| `packages/control/src/telemetry/{scope,analytics,views,metrics,export,gc,store,index}.ts` + `packages/control/src/{server,runtime,door/{handlers,rest,portal}}.ts` | Shared `buildTelemetryScopeContext`, zero-SQL-injection 5-dataset `analytics.query` compiler (`SET LOCAL statement_timeout`, `safeJsonbNumber`), transactional `views.ts`, bounded fire-and-forget 1-min rollup writer (`metrics.ts`) + `LIMIT 5000` `30d` GC (`gc.ts`), Plane 2 `O(1)` streaming `POST /v1/explorer/export` (`export.ts`), `logs.query` `sort`/`level:a,b`/`includeContentPreview` | *(incl. above)* |
| `packages/control/src/plugins/dashboards/{plugin.json,migrations/001_init.sql,src/{index,actions,store,starters}.ts,ui/client.mjs}` | Always-enabled Core bundled plugin (`core: true`, `BUNDLED_PLUGINS` + `requiredBundled`, server `403`/`409`/boot self-heal/anti-spoofing), `plugin_dashboards.dashboards`, `+3` plugin actions `dashboards.{list,save,delete}`, `3` protected `builtin = TRUE` starters (`Token & LLM Request Analytics`, `Run Reliability & Failure Triage`, `Compute & GPU Utilization`), zero-bare-import ESM `ui/client.mjs` consuming lazy `magnesium.loadCharts` (`nav.item` `#/plugins/dashboards`) | `~1,550` *(Plugin + Magnesium/UI combined)* |
| `packages/design-system/{package.json,src/charts/{Chart.tsx,theme.ts,index.ts}}` | Product-agnostic `<Chart />` wrapper over tree-shaken `chart.js@^4.6.3` (`MIT`, `dependencies` in `packages/design-system/package.json`, `0` `@thermite/*` imports), OKLCH `resolveChartTheme` + `observeChartTheme` `MutationObserver`, `animation: false`, exact `onItemClick` drill-down (`@iammrduncan/magnesium/charts`) | *(incl. above)* |
| `packages/ui/src/{App.tsx,app/{plugin-bridge,api}.ts,app/ExplorerView.tsx}` + `packages/cli/src/ergonomic.ts` + `deploy/thermite` | `EXPLORER_QUERY_KEYS` (`13 → 14`: `view`), optional `query?: string` on `{ kind: "plugin" }` route & `PluginTabContext`, lazy `magnesium.loadCharts` on `ThermitePluginRuntime`, pure Explorer Saved Views + flat Inspector + streaming `ExportLogsDialog`, `thermite explorer export` (`ERGONOMIC_CLI_COMMANDS` `19 → 20`), `deploy/thermite:1292` (`+explorer\|analytics\|dashboards`) | *(incl. above)* |
| **Phase B / Wave D Tests** | `packages/core/tests/{telemetry,api,policy,registries}.test.ts`, `packages/design-system/tests/charts.test.ts`, `packages/control/tests/{explorer-analytics-export,dashboards-plugin,record,git-credentials,portal,plugin-loader,theme-plugins}.test.ts`, `packages/cli/tests/{cli,deploy}.test.ts`, `packages/ui/tests/explorer-logs.test.ts` | `<= 1,650` |
| **Phase B Plan Bounds** | **Original draft: `<= 2,300` prod / `<= 1,100` test · Re-scoped Wave D budget: `<= 3,400` prod / `<= 1,650` test** *(actual measured Wave D LOC recorded in `## What the build changed`)* | **`<= 5,050`** |

#### Wave 3 — Phase C (Optional Plugin — `Proposed`, not yet approved/built): `PluginApi.telemetry`, `plugins/observability-otel` & Victoria Compose Profile (`<= 950` prod LOC, `<= 450` test LOC)

| Package / path | Single-Job Responsibility (Proposed) | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/plugin/{telemetry,types,host}.ts` | Additive `PluginApi.telemetry` (`registerSink`, `registerQueryBackend`) + unload cleanup (`0` breaking changes) | `~110` |
| `packages/control/src/telemetry/fanout.ts` | Non-blocking batched sink fan-out from Control ingest (logs, metrics, LLM GenAI spans) + Door-scoped delegation to optional external query backend | `~140` |
| `plugins/observability-otel/{plugin.json,package.json,src/*,ui/client.mjs}` | Default-OFF zero-dep OTLP/HTTP JSON exporter (`logs`, `metrics`, `traces`) w/ SSRF validation, `auth: "owner"` sealed header storage (`thermite_secrets`), `setup.section` (**Setup › Observability**) dynamic ESM UI | `~620` |
| `deploy/compose.observability-victoria.yaml` + `plugins/observability-otel/README.md` | Opt-in Apache-2.0 VictoriaLogs + VictoriaMetrics Compose overlay + BYO Loki/Prometheus/Grafana OTLP guide | `~80` |
| **Phase C Tests** | Zero-cost disabled proof (`0` tables/timers/sockets/UI bytes), OTLP/HTTP mock-receiver batch/retry/SSRF/auth tests, `plugin-ui-css` check | `~420` |
| **Phase C Total (est.)** | **Prod: `~950` (`bound <= 950`) · Tests: `~420` (`bound <= 450`)** | **`~1,370`** |

- **Explicitly NOT in this phase (non-goals):**
  - Embedding Grafana, Loki, Tempo, Alloy, OpenObserve, ClickHouse, or SigNoz inside Core `deploy/compose.yaml` or via `<iframe>`.
  - Deploying any log-collector daemon, database, or secret onto hardware runners (`packages/runner`).
  - Full arbitrary user-typed server-side PostgreSQL SQL editor (already scoped to `REQ-042` `sql-explorer` in `v1.3`).
  - Storing logs or LLM payloads inside `thermite_events` or adding `pg_trgm` / JSONB GIN indexes on raw bodies.
  - Pixel-coordinate drag-canvas grid libraries (`react-grid-layout`) or alerting/PagerDuty/Slack notification pipelines (future optional plugins on `PluginApi.telemetry`).
- **Cut order (Phase C remaining):**
  - *Phase A & Phase B:* Already delivered (`7f4341e3`, `19970cff`, `5203c62c`, `30cb6867`) without cutting core capabilities.
  - *Phase C (`Proposed`):* Drop `registerQueryBackend` external query delegation first if LOC bound is pressured; keep `registerSink` + zero-dep `plugins/observability-otel` OTLP/HTTP export + Apache-2.0 Victoria Compose overlay.

---

## 4. Checklist (Gate 6 Verification Matrix)

**M1. Pure Sans-I/O Contracts, Schema, SQL Injection & Adversarial `PolicyGrant` Tests (`< 2 s`)**
- [x] Pure Sans-I/O tests (`packages/core/tests/telemetry.test.ts`): `scrubLogText` & `scrubLlmPayload` strip `Authorization`/`x-api-key`/`cookie` headers, redact `Bearer`, `thm_*`, `hf_*`, `sk-*`, `ghp_*`, `AKIA*`, JWTs, PEM keys, NATS `S...` seeds, URL `user:pass@`, and sensitive JSON keys, omit base64 images to `"[image omitted: <N> bytes]"`, and apply `64 KiB` head+tail message slicing cleanly; log head+tail cap preserves earliest `1.5 MiB` + latest `512 KiB`; query chip parser handles quotes, `-key:value` exclusions, and comma-separated `level:error,warn`; `QuerySpecSchema`, `DashboardWidgetSchema` (dual-mode `Table`), `ExplorerExportRequestSchema`, RFC 4180 CSV formula neutralization, and `buildPlane1GitClonePath` pass; `npm run check:boundaries` proves `packages/core/src/telemetry/` imports only `zod`.
- [x] Core migrations `012_telemetry_logs` (`thermite_log_streams`, `thermite_log_chunks`, `thermite_llm_requests` + `total_tokens` generated column) and `014_explorer_views_metrics` (`thermite_explorer_views`, `thermite_metric_samples`, `CONTROL_TABLES = 29`) plus Core plugin `packages/control/src/plugins/dashboards/migrations/001_init.sql` (`plugin_dashboards.dashboards`) migrate cleanly and re-run idempotently without touching `thermite_events` boot replay *(verified locally on `@electric-sql/pglite` in `packages/control/tests/{record,telemetry,explorer-analytics-export,dashboards-plugin,git-credentials}.test.ts` & `dev:portal`; real PostgreSQL 18 `pgvector/pgvector:0.8.7-pg18-trixie` executes in CI)*.
- [x] `analytics.query` (`QuerySpec`) allowlist & SQL-injection test suite (`packages/control/tests/explorer-analytics-export.test.ts`): verifies `SUM(total_tokens) GROUP BY model, run_id`, `percentile_cont(0.50)` / `percentile_cont(0.95)` + exact integer `timeBucketSec`, JSONB numeric regex guard (`safeJsonbNumber`), `SET LOCAL statement_timeout`, and all `5` datasets (`llm_requests`, `logs`, `attempts`, `events`, `machines`); rejects SQL-injection payloads in `alias`, `field`, `groupBy`, `orderBy`, and cross-dataset mismatches with `400 VALIDATION_ERROR`; proves zero user strings ever enter compiled SQL text *(verified on PGlite; real PG 18 runs in CI)*.
- [x] Adversarial `PolicyGrant`, export & `dashboards` security suites (`packages/control/tests/{logs-security,explorer-analytics-export,dashboards-plugin}.test.ts`): `run_worker` & `run_advisor` receive `403 FORBIDDEN` across `logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}`, `analytics.query`, `explorer.views_*`, Core plugin `dashboards.*`, `GET /v1/logs/live`, and `POST /v1/explorer/export`; run-scoped AND campaign-only-scoped tokens enforce SQL scoping and pre-header export checks (including parsed `q` `run:`/`campaign:` chips), receive `0` cross-run rows and `0` `run_id IS NULL` system/audit/shared-machine rows, and receive `403` on out-of-scope/workspace-wide view or dashboard mutations; `builtin = TRUE` starter dashboards reject `dashboards.delete` and in-place overwrite with `403`; `core: true` blocks `plugins.set_enabled("dashboards", false)` & `plugins.uninstall("dashboards")` (`403`), blocks `plugins.update("dashboards")` (`409`), self-heals on boot, and ignores spoofed external `manifest.core`; `viewer` receives `dashboards:read` (`200` on `dashboards.list`) and `403` on all view/dashboard writes; `thermite_audit` rows require unscoped `settings:read`; `viaWebPairing` is rejected `403` on destructive retention reductions, `captureLlmPayloads: "full"` escalation, and `POST /v1/explorer/export` `includePayloads: true`, and redacts `logs.query` `includeContentPreview`.
- [x] Single Action Surface & CLI dispatch parity verified (`packages/core/tests/{api,policy,registries}.test.ts`, `packages/control/tests/{api-parity-security,portal,dashboards-plugin}.test.ts`, `packages/cli/tests/{cli,deploy}.test.ts`, `node --experimental-strip-types scripts/generate-api-docs.mjs --check`): covers REST (`/v1/logs`, `/v1/logs/facets`, `/v1/logs/:id/context`, `/v1/runs/:runId/attempts/:attemptId/logs`, `/v1/llm-requests`, `/v1/llm-requests/:requestId`, `/v1/explorer/views`, `POST /v1/analytics/query`, `/v1/plugins/dashboards/items`, `GET /v1/logs/live`, `POST /v1/explorer/export`), policy-filtered MCP, `ThermiteClient`, CLI (`thermite logs query|facets|context|tail` preserving Compose `thermite logs`, `thermite attempts logs`, `thermite llm-requests list|get`, `thermite explorer views|view-save|view-delete|export`, `thermite analytics query`, `thermite plugin dashboards list|save|delete`), `deploy/thermite:1292`, `/v1/catalog.json`, OpenAPI, and [`docs/reference/api-mcp-cli.md`](../../../reference/api-mcp-cli.md).

**M2. End-to-End Pipelines, Empirical Benchmarks & Isolation Proofs**
- [x] End-to-end log & LLM capture persistence tests (`packages/control/tests/telemetry.test.ts`, `packages/harness-libfx/tests/llm-capture.test.ts`): multi-step Goal attempt job + `prepare_runtime` + `self_test:` maintenance job + Teacher bootstrap (`forwardLiveEvents = false`) + worker turn w/ `429` retry + Anthropic & OpenAI SSE calls + non-SSE error response flow through `onJobLive` & `createLlmCaptureFetch` → PostgreSQL; Control restarts (`RunLiveBuffer` cleared); `attempts.logs`, `logs.query`, and `llm_requests.{list,get}` return full scrubbed stdout/stderr, `stepId`, `Context ±20`, and scrubbed `Prompt / Response` (`0` auth headers stored, `429` retry error preserved via `res.clone()`).
- [x] Payload mode, head+tail truncation, 1-min rollup, streaming export & retention GC tests (`packages/control/tests/{telemetry,explorer-analytics-export}.test.ts`): `5 MiB` synthetic job output triggers `truncated: true` within `2 MiB` stored (`1.5 MiB` head + marker + `512 KiB` tail); `200 KiB` LLM prompt/response honors `"truncated"` (`<= 64 KiB`/side), `"metadata_only"` (`NULL`), and `"full"` (`<= 1 MiB`/side); retention GC prunes expired completed `thermite_log_streams`, `thermite_llm_requests`, and `30d` `thermite_metric_samples` (`LIMIT 5000` CTE batches) without touching active `running` runs while enforcing `2 GiB` log and `1 GiB` LLM watermarks; `POST /v1/explorer/export` streams in `500`-row batches enforcing `50,000`-row / `100 MiB` caps, JSONL truncation trailer, RFC 4180 CSV formula neutralization, and Plane 1 `gitClonePath`.
- [ ] **Empirical real-PG-18 scale & throughput benchmark gates (still open — not run yet):**
  - `100,000` log lines (`~400` chunks) + `50,000` `thermite_llm_requests` rows on real containerized PostgreSQL 18 (`pgvector/pgvector:0.8.7-pg18-trixie`): `attempts.logs` p95 `< 15 ms`, scoped `logs.query` + FTS p95 **`< 100 ms`**, `logs.facets` + 24-bucket histogram p95 **`< 100 ms`**, `analytics.query` (`SUM(total_tokens) GROUP BY model, run_id` and `p95(duration_ms)` time-bucketed) p95 **`< 100 ms`**.
  - Sustained `1,000 lines/s` job streaming + concurrent LLM SSE capture across Control: **`< 5%`** Control CPU/RSS overhead vs. baseline, `0 ms` streaming TTFT added, `0 ms` `ControlRecord.dispatch()` lock stall.
- [ ] *(Phase C — `Proposed`, not yet approved/built)* Disabled `plugins/observability-otel` proves `0` tables, `0` timers, `0` sockets, `0` UI bundle bytes; enabled plugin passes mock OTLP/HTTP receiver batching (logs + metrics + LLM GenAI spans), SSRF blocklist, `isOwnerSessionAuth` sealed header storage, and `scripts/checks/plugin-ui-css.mjs`.

**M3. Real Browser Visual Craft, Design System Isolation, Repo Checks & Docs**
- [x] `@iammrduncan/magnesium/charts` + `magnesium.loadCharts` isolation verified (`packages/design-system/tests/charts.test.ts`, `npm run check:design`, `npm run check:boundaries`, `scripts/checks/plugin-ui-css.mjs`): `0` `@thermite/*` imports in `packages/design-system`, zero-bare-import `packages/control/src/plugins/dashboards/ui/client.mjs`, live Chromium network trace confirming `0` `charts-*.js` chunk loads on `#/` and `#/explorer` with on-demand load on `#/plugins/dashboards`, and live Light/Dark/`theme-dracula` OKLCH re-theming without page reload.
- [x] Real headless Chromium Playwright inspection against built `@thermite/ui` + `scripts/dev-portal.mjs` at **`1440×900` AND `390×844`** in **Light, Dark, AND `theme-dracula`**: Phase A `24/24` (`2026-12-07`, Explorer Logs & Events + `LLM requests` + `Prompt / Response` + Run Workspace Attempt Inspector `Diff | Logs` + `Open in Explorer`) and Phase B / Wave E `78/78` parity audits (`2026-12-08`, [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) — pure Explorer Saved Views + flat Inspector + streaming `Export` dialog + `#/plugins/dashboards` starters, `Duplicate & edit`, `+ New dashboard`, dual-mode `Table` widget builder, `⅓ | ½ | Full` resize, reorder, and bar/row `?request=` drill-down): `0` console/page/HTTP errors, `0px` horizontal overflow, `>= 16px` mobile inputs, neutral selected row, and `0` static colored left borders.
- [x] Full local repo pipeline passes across Phase A (`7f4341e3`) and Wave D/E (`19970cff`..`30cb6867`): `npm run check -- --all` (`typecheck`, Biome `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `registries:check`, `test`, `build:ui`, `check:plugin-css`), `node scripts/checks/public.mjs --untracked` (`0` hits), `bash -n setup.sh deploy/thermite && sh -n join.sh`.
- [x] Same-commit docs updated for Phases A & B: regenerated [`docs/reference/api-mcp-cli.md`](../../../reference/api-mcp-cli.md), updated [`CREDITS.md`](../../../../CREDITS.md) (Phase A + Wave D tables incl. `Chart.js` & `@kurkle/color`), updated [`docs/plan/v1/requirements.md`](../requirements.md) (`REQ-087`–`REQ-090` & `REQ-104`), and updated [`docs/v1-quickstart.md`](../../../v1-quickstart.md) (auto-embedded in `packages/ui/src/portal/docs-catalog.ts` via `?raw`) and [`docs/plan/v1/site/handoffs.html`](../site/handoffs.html).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] **(Phase A — `REQ-087`–`REQ-088`, still open):** Trigger a real failing candidate attempt on a live runner, open the failed attempt in Run Workspace (`Attempts` → `Logs` tab), verify the exact `stderr` failure lines render inline, click `Open in Explorer`, switch to `LLM requests` and inspect the scrubbed `Prompt / Response` for the turn that proposed the attempt, restart `thermite-control`, reload `#/explorer`, and confirm both attempt logs and LLM requests survive restart cleanly.
- [x] **(Phase B — `REQ-089` / `REQ-104`, Verified `2026-12-09` via [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D):** Open `Explorer` (`#/explorer` — Saved Views, flat Inspector, streaming `Export` with `Include LLM payloads` + Plane 1 `git clone` cross-link) and separate top-level Core **`Dashboards`** (`#/plugins/dashboards`) on desktop (`1440px`) and phone (`390px`) in Light and Dark modes: confirm `[Built-in]` starters require `Duplicate & edit`, add/resize/reorder both an Explorer query Table widget and a rollup Chart widget, click a stacked bar and a `Last 20 LLM Requests` row (`?request=`) to drill into Explorer, and stream `CSV` / `JSONL` via `thermite explorer export`.
- [ ] **(Phase C — `REQ-090`, `Proposed` — pending separate Gate 5 approval):** If/when Phase C is approved and built, enable `plugins/observability-otel` in **Setup › Plugins**, point it at an external OTLP endpoint (e.g. `--profile observability-victoria` or BYO LGTM), confirm logs/metrics/LLM spans arrive externally, then disable the plugin and confirm `0` leftover UI chrome or background traffic.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

The 5 Gate 5 questions below were locked across Phase A (`2026-12-07`) and Phase B ([`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Decision #7, `2026-12-08`); Phase C (`REQ-090`) remains `Proposed` pending separate Gate 5 sign-off:

1. **Core observability architecture — Hybrid PG 18 + Native Explorer + Optional OTLP/Victoria Plugin (Option D) vs. Embedded LGTM (`Grafana` + `Loki` + `Prometheus` + `Alloy`)?**  
   *Locked decision:* **Option D (Hybrid)** — Core PG 18 chunked log/trace + `thermite_llm_requests` store (`0` extra containers, Apache-2.0 clean, `100%` PGlite/`dev:portal` parity, strict SQL `PolicyGrant` scoping) + pure Magnesium Explorer & Core bundled `dashboards` plugin + optional future Phase C `PluginApi.telemetry` (`plugins/observability-otel` + opt-in Apache-2.0 VictoriaLogs/VictoriaMetrics Compose profile).
2. **Charting library & dashboard layout grid — `chart.js` (`MIT`) in `@iammrduncan/magnesium/charts` + declarative 12-col CSS grid (`colSpan: 4 | 6 | 12`) vs. `echarts` / `recharts` / `react-grid-layout`?**  
   *Locked & shipped (`2026-12-08` Wave D):* **`chart.js@^4.6.3` (`MIT`, tree-shaken, lazy-loaded via `magnesium.loadCharts`, native OKLCH via `@kurkle/color@0.6+`, zero `react-chartjs-2`) + zero-dep declarative 12-col CSS grid (`⅓ | ½ | Full` + drag-and-drop & keyboard `←`/`→` reorder)** inside `packages/control/src/plugins/dashboards/ui/client.mjs`.
3. **Default LLM payload capture mode & retention caps (`observability.*` settings)?**  
   *Locked & shipped (`2026-12-07` Phase A):* **`observability.captureLlmPayloads: "truncated"` (`64 KiB` per side, auth/API-key/cookie headers stripped, secrets redacted, base64 images omitted)** alongside **`14 days` retention**, **`2 MiB` per-job log cap (`1.5 MiB` head + `512 KiB` rolling tail)**, **`2 GiB` log ceiling**, and **`1 GiB` LLM request ceiling** (all configurable via `settings.update`; never deleting active `running` runs).
4. **Build sequencing — Phase A only first, Phase A + Phase B back-to-back, or all three (A + B + C)?**  
   *Executed:* Phase A built first (`2026-12-07`, Wave 2), Phase B re-architected and built in Wave D (`2026-12-08`, [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Decision #7, Verified `2026-12-09`), Phase C (`REQ-090`) remains `Proposed` as an optional follow-up wave.
5. **Persist structured agent harness turns (`agent_trace`) & ship dedicated `attempts.logs` + `llm_requests.{list,get}` actions alongside unified `logs.query`?**  
   *Locked & shipped (`2026-12-07` Phase A):* **Yes to both** — persisted structured `agent_trace` turns (`256 KiB`/turn cap) and dedicated `attempts.logs` (`GET /v1/runs/:runId/attempts/:attemptId/logs`) + `llm_requests.{list,get}` alongside unified `logs.query` under `deferScopeToHandler: true` + `evalRunPolicy`.

- **Owner Sign-Off (Phase A):** `[x] Approved to build (Phase A)` — Owner: `Owner` · Date: `2026-12-07` · Decisions locked: Wave 2 directive approves Phase A (`REQ-087`–`REQ-088`: Option D Core PG 18 chunked log/trace + `thermite_llm_requests` store sequenced as `012_telemetry_logs` per [`goal-audit-20261206.md`](_completed/goal-audit-20261206.md) §3.5, `observability.captureLlmPayloads: "truncated"` `64 KiB`/side default, `14d` retention, `2 MiB`/job head+tail cap, persisted `agent_trace` + dedicated `attempts.logs` & `llm_requests.{list,get}`, unified Explorer & Attempt Inspector).
- **Owner Sign-Off (Phase B):** `[x] Approved, Built & Verified (Phase B via v1-mockup-parity Wave D)` — Owner: repo owner · Approved `2026-12-08` · Verified & Archived `2026-12-09` in [`phases/_completed/v1-mockup-parity.md`](_completed/v1-mockup-parity.md) (Decision #7: Core migration `014_explorer_views_metrics`, Explorer Saved Views + `analytics.query` + Plane 2 streaming `POST /v1/explorer/export` + `thermite explorer export`, and always-enabled Core bundled `packages/control/src/plugins/dashboards/` with lazy `@iammrduncan/magnesium/charts` and dual-mode `Table` widgets; `REQ-089` & `REQ-104` marked `Verified`).
- **Owner Sign-Off (Phase C):** `[ ] Pending separate Gate 5 approval` — `REQ-090` (`PluginApi.telemetry` + optional `plugins/observability-otel` + `--profile observability-victoria`) remains `Proposed`.

---

## What the build changed

*Phase A (`REQ-087`–`REQ-088`) is implemented and awaiting owner live-runner Human Checks; Phase B (`REQ-089` / `REQ-104`) was delivered and verified via [`phases/_completed/v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D; Phase C (`REQ-090`) remains `Proposed`. Keep this phase doc and [`docs/plan/v1/mockups/explorer-all-logs.html`](../mockups/explorer-all-logs.html) in place until Phase A Human Checks are completed (and Phase C disposition is decided or split out).*

- **Phase A — Plan vs. built deltas (`REQ-087`–`REQ-088`, commit `7f4341e3`, `2026-12-07`):**
  - Sequenced Phase A migration as **`012_telemetry_logs`** immediately after `011_git_credentials` (`CONTROL_TABLES`: `24 → 27`, matching [`goal-audit-20261206.md`](_completed/goal-audit-20261206.md) §3.5; exact idempotent DDL, zero `pg_trgm` on `thermite_log_chunks`, zero `SET COMPRESSION lz4`).
  - Shipped all Phase A surfaces: pure Sans-I/O `packages/core/src/telemetry/{types,redact,query,index}.ts` (`zod`-only), `CORE_ACTIONS` `60 → 66` (`logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}` + `deferScopeToHandler: true` on `events.list`), `GET /v1/logs/live` SSE transport route, `packages/runner/src/{nats,worker}.ts` structured `stepId`, `packages/harness-libfx/src/llm-capture.ts` (`createLlmCaptureFetch` mounted inside `createRetryFetch` at `harness.ts:242-244` capturing `429`/`5xx` via `res.clone()` + unconditional `onLlmExchange` including `forwardLiveEvents = false` Teacher bootstrap), `packages/control/src/telemetry/{ingest,store,llm-store,gc,index}.ts` + Control server/runtime/bootstrap/Door wiring + `scripts/dev-portal.mjs` telemetry seeding, CLI `thermite logs query|facets|context|tail` namespace disambiguation preserving Compose `thermite logs`, upgraded Explorer (`7` source tabs, `9` facets, `Prompt / Response` & `Context ±20` inspectors, SSE Live Tail), and Attempt Inspector `Diff | Logs` + clickable step filter + `Open in Explorer`.
  - Follow-on role propagation (`d464100d`, `2026-12-09`) propagated real `teacher`, `reviewer`, `auditor`, `combiner`, and `bootstrap` agent roles through `HarnessSessionSpec.role` (retaining legacy `planner`/`advisor` compatibility).
  - Phase A verification passed (`2026-12-07`): `npm run check -- --all` (`typecheck` 18/18, Biome 540 files / 0 errors, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `752` tests / `107` suites / `750` pass / `0` fail / `2` PG18-env skipped, `build:ui` 2860 modules, `check:plugin-css`), `generate-api-docs.mjs --check`, `node scripts/checks/public.mjs --untracked` (`1200` files, `0` hits), `bash -n setup.sh deploy/thermite && sh -n join.sh`, live `dev-portal.mjs` smoke, and headless Chromium Playwright `24/24` (`1440×900` & `390×844` × Light / Dark / `theme-dracula`).

- **Phase B — Plan vs. built deltas (`REQ-089` / `REQ-104`, delivered via [`phases/_completed/v1-mockup-parity.md`](_completed/v1-mockup-parity.md) Wave D `19970cff`, Wave E `5203c62c`, P1 fixes `30cb6867`, archived `73168b6c` `2026-12-09`):**
  - **Migration & table split:** Re-sequenced from draft `012_explorer_views_dashboards` to Core migration **`014_explorer_views_metrics`** (`CONTROL_TABLES` `27 → 29`: ONLY `thermite_explorer_views` + `thermite_metric_samples` + `idx_metric_samples_bucket`) while moving dashboards out of Core tables into **`plugin_dashboards.dashboards`** (`packages/control/src/plugins/dashboards/migrations/001_init.sql` via `PluginSql`, columns `scope`, `scope_id`, `scope_run_ids`, `scope_campaign_ids`, `time_range`, `version`, `builtin`, `widgets_json`).
  - **Core bundled `dashboards` plugin instead of Explorer sub-tab:** Shipped **Dashboards** as an always-enabled Core bundled plugin at **`packages/control/src/plugins/dashboards/`** (`core: true`, `BUNDLED_PLUGINS` + `requiredBundled`, server-enforced `403` on disable/uninstall & `409` on update, boot self-heal, anti-spoofing), mounted at top-level **`#/plugins/dashboards`** (`?dashboard=<id>`) via `nav.item` rather than `#/explorer?mode=dashboards`.
  - **Action surface split:** Added `+4` Core `CORE_ACTIONS` (`80 → 84` in Wave D, now **`86`** on `HEAD 3537a452` after `runs.{archive,unarchive}`: `explorer.views_{list,save,delete}` + `analytics.query`), and replaced draft `explorer.dashboards_{list,save,delete}` with **`+3` Core plugin actions** (`dashboards.{list,save,delete}` on `/v1/plugins/dashboards/items`, CLI `thermite plugin dashboards list|save|delete`, `dashboards:read`/`dashboards:write` in `POLICY_PROFILES.viewer`/`operator`).
  - **Schema & widget refinements:** Shipped `DashboardWidgetSchema` supporting `bar`, `stacked_bar`, `line`, `stat`, and **dual-mode `table`** (`tableMode: "query"` via `logs.query` with additive `sort?: "time" | "duration"`, comma-separated `level:error,warn`, and bounded `includeContentPreview?: boolean` `<= 240` chars honoring `captureLlmPayloads` & `viaWebPairing`; AND `tableMode: "rollup"` via `analytics.query`) rather than draft `viz: "kpi" | "time_series" | "stream_table"`. Default starter table is **`Last 20 LLM Requests`** (`w-llm-last-20`), clicking straight to `#/explorer?request=<requestId>`. `analytics.query` added `timeRange`, `SET LOCAL statement_timeout = '5000ms'` inside `sql.begin(...)` with PGlite savepoint fallback, and `safeJsonbNumber` JSONB regex guards on `attempts`.
  - **Charting & UI deltas:** Declared `"chart.js": "^4.6.3"` (MIT) under `dependencies` in `packages/design-system/package.json` (instead of optional peer dep `^4.6.2`), kept strictly behind `@iammrduncan/magnesium/charts` (`Chart.tsx`, `theme.ts`, `index.ts`) and dynamically loaded via `magnesium.loadCharts` on `ThermitePluginRuntime` (`0 KB` initial bundle outside `#/plugins/dashboards`, verified in Chromium network traces). `ExplorerView.tsx` implemented Saved Views via `P.NativeSelect` + Save/Delete dialogs (grouping `Built-in` presets and persisted `Saved` views, `#/explorer?view=<id>`, `EXPLORER_QUERY_KEYS = 14`) rather than `M.Views`, flattened the right Inspector, decoupled the `All` tab badge count, and replaced browser-RAM export with **`O(1)` streaming `POST /v1/explorer/export`** (`jsonl | csv`, `50,000` rows / `100 MiB`, `Include LLM payloads`, RFC 4180 CSV formula neutralization, Plane 1 `gitClonePath`) + ergonomic **`thermite explorer export`** (`ERGONOMIC_CLI_COMMANDS = 20`, `deploy/thermite:1292` updated).
  - Phase B / Wave D–E verification passed (`2026-12-08`, owner verified `2026-12-09`): `npm run check -- --all` (`1,017` pass / `0` fail / `2` pre-existing external-service skips across `157` suites; `check:plugin-css` `8` bundles / `2,475` class refs), `generate-api-docs.mjs --check`, `generate-registries.mjs --check`, `public.mjs --untracked` (`0` hits), `bash -n setup.sh deploy/thermite && sh -n join.sh`, and Headless Chromium Playwright `78/78` parity audits across `1440×900` & `390×844` in Light, Dark, and `theme-dracula`.

- **Actual LOC vs. bound:**
  - **Phase A (`7f4341e3`, telemetry & shared wiring subset):** `+12,155 / -2,682` (net `+9,473`) prod LOC (vs. `<= 2,850` draft estimate) and `+5,679 / -16` (net `+5,663`) test LOC (vs. `<= 1,350` bound) — driven by the full PG/PGlite query/facets/context/attempt-logs/LLM SQL store, head+tail ingest ring, harness SSE/non-SSE capture reassembler, `ExplorerView.tsx` server-backed rebuild, and comprehensive security/store/UI test suites. *(Combined Wave 2 commit including `git-credentials` Wave 1 was `+15,477 / -2,789` prod / `+8,291 / -16` test.)*
  - **Phase B (`19970cff`, Wave D in [`v1-mockup-parity.md`](_completed/v1-mockup-parity.md)):** `+10,844 / -302` (net `+10,542`) prod LOC (Core/CLI `+4,659 / -155` + `dashboards`/charts/UI `+6,185 / -147`, incl. `+2,988` zero-bare-import `packages/control/src/plugins/dashboards/ui/client.mjs`, `+1,015` `@iammrduncan/magnesium/charts`, and `+465` `dev-portal.mjs` telemetry seeding; vs. `<= 3,400` Wave D / `<= 2,300` original draft bound) and `+4,239 / -63` (net `+4,176`) test LOC (vs. `<= 1,650` Wave D / `<= 1,100` original bound), plus `+579 / -3` mockup harness updates.

- **Not tested / still open:**
  - Real containerized PostgreSQL 18 (`pgvector/pgvector:0.8.7-pg18-trixie`) `100,000`-line / `50,000`-LLM-row `< 100 ms` p95 & sustained `1,000 lines/s` throughput benchmarks (M2).
  - **Phase A Owner Human Check (`REQ-087`–`REQ-088`):** live failing runner attempt → inline Attempt Inspector `Logs` → `Open in Explorer` → `LLM requests` `Prompt / Response` → restart `thermite-control` durability check. Keeping `docs/plan/v1/phases/explorer-all-logs.md` and `docs/plan/v1/mockups/explorer-all-logs.html` unarchived until verified.
  - **Phase C (`REQ-090` — `Proposed`):** `PluginApi.telemetry` (`registerSink`, `registerQueryBackend`), optional default-OFF `plugins/observability-otel`, and opt-in Apache-2.0 `--profile observability-victoria` Compose overlay remain unapproved and unbuilt.
