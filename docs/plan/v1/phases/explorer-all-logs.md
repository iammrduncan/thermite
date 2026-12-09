# Unified Explorer All-Logs, First-Class LLM Tracing, Slice-and-Dice Dashboards & Optional OTLP Plugin

**Track:** `Phase / Architecture` *(multi-wave observability foundation: Core durable log/trace + LLM request/response persistence, unified Explorer & Attempt Inspector, flexible `analytics.query` + editable Magnesium Dashboards, and additive `PluginApi.telemetry` seam)*  
**Status:** `In Progress (Phase A — Gate 6)`  
**Intake (Gate 1):** Field attempt-diagnosis failure (`attempt 189575d6...` stdout/stderr uninspectable in Explorer & Attempt Inspector) + operator need for flexible slice-and-dice telemetry dashboards & scrubbed LLM request/response inspection · Requirements `REQ-087`–`REQ-090` *(recorded in [`requirements.md`](../requirements.md) §5.21; `REQ-087`–`REQ-088` `Accepted` for Wave 2 Phase A, `REQ-089`–`REQ-090` `Proposed` for Phases B & C)* · Wave / Goal `v1.1–v1.2 / Unified Observability Foundation`  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/explorer-all-logs.html`](../mockups/explorer-all-logs.html) *(interactive 100% offline Magnesium mockup at `1440px` & `390px`, Light & Dark, 3 screens, LLM Prompt/Response inspector, editable Dashboards & Widget Builder, and 7 operational states)* · **LOC bound:** **Phase A:** `<= 2,850` prod LOC + `<= 1,350` test LOC · **Phase B:** `<= 2,300` prod LOC + `<= 1,100` test LOC · **Phase C (Optional Plugin):** `<= 950` prod LOC + `<= 450` test LOC *(Phase A & C: `0` new runtime npm dependencies; Phase B: `+1` MIT UI dependency `chart.js@^4.6.2` wrapped strictly inside `@iammrduncan/magnesium/charts`, lazy-loaded on Dashboards tab → `0 KB` initial bundle cost)*

- **Durable attempt logs, agent traces & first-class scrubbed LLM request/response telemetry in Core PostgreSQL 18 (`REQ-087`):** Persist secret-scrubbed, head+tail bounded (`2 MiB`/job default), retention-pruned (`14d` default) log/trace chunks in `thermite_log_streams` / `thermite_log_chunks` AND every LLM HTTP exchange (bootstrap, worker, planner, research, advisor, rejudge — including `429`/`5xx` retries and non-SSE errors) in `thermite_llm_requests` (auth headers stripped, `observability.captureLlmPayloads: "truncated"` `64 KiB`/side default), fixing the missing `attemptId`/`laneId`/`stepId`/`seq` correlation in `packages/control/src/server.ts:514-542` with `0` extra containers, `0` NATS ACL changes, `0` runner DB/secret/sidecar coupling, and `100%` PGlite parity.
- **One Action Surface & unified Magnesium Explorer + Prompt/Response & Attempt Inspector (`REQ-088`):** Add `logs.{query,facets,context}`, `attempts.logs`, and `llm_requests.{list,get}` to `CORE_ACTIONS` (`60 → 66`, plus SSE `GET /v1/logs/live`) with strict `deferScopeToHandler: true` SQL `PolicyGrant` scoping (`run_worker`/`run_advisor` unconditionally `403 FORBIDDEN`), upgrading **Explorer** (`#/explorer`, zero new nav slot) with `LLM requests` (`Prompt / Response` inspector + `Model`/`Provider` facets) and adding inline `Diff | Logs` + `Open in Explorer →` deep-linking (`#/explorer?run=...&attempt=...`) directly in the Run Workspace Attempt Inspector.
- **Flexible Slice-and-Dice `analytics.query`, Editable Magnesium Dashboards (`chart.js` MIT) & Apache-2.0 Optional OTLP/Victoria Seam (`REQ-089`–`REQ-090`):** Replace rigid metric queries with a safe, allowlisted parameterized **`analytics.query`** (`POST /v1/analytics/query`, `QuerySpecSchema`: `llm_requests | logs | attempts | events | machines`, `count|sum|avg|min|max|p50|p95`, multi-dimension `groupBy`, exact integer `timeBucketSec`, mandatory SQL `PolicyGrant` scoping) powering editable declarative 12-col Magnesium Dashboards (`<M.Chart>` over `chart.js@^4.6.2`, `+ New dashboard`, `Duplicate & edit`, `+ Add widget` / `Edit widget` modal, click-to-drill-down) and `M.Views` Saved Views (Phase B), while exposing an additive `PluginApi.telemetry` seam (Phase C, `0` cost when disabled) for zero-dep OTLP/HTTP export to **VictoriaLogs/VictoriaMetrics** (Apache-2.0 opt-in Compose profile) or BYO Loki/Prometheus/Grafana — never embedding AGPL-3.0 LGTM containers or Grafana iframes into Core.

**What prompted this:**
> Attempting to diagnose why candidate attempt `189575d6...` failed revealed that Thermite has no durable per-attempt stdout/stderr log store and no way to inspect attempt logs from either the Run Workspace Attempt Inspector or Explorer — only a `64 KiB` ephemeral in-memory `RunLiveBuffer` non-turn slice (wiped on restart) and a `1h` / `1,000`-message NATS `LIVE` ring. In addition, operators need to inspect the last N LLM requests and responses sent (prompt, tool calls, response, TTFT, latency, token/cache/cost breakdown) and build/edit custom slice-and-dice dashboards (e.g., *Token usage by model × run*, *p95 latency by model over time*, *Last 50 LLM requests & responses*) directly inside Explorer.
>
> Owner direction: *"I feel like I should be able to view logs of any attempt in the explorer... do some research on how to best do that and then plan a phase for explorer-all-logs. We may need to look into something like loki/prometheus/alloy/grafana or something like that that we can embed as we need robust log/trace/event viewer and explorer... and want to save dashboards and stuff in the future."*

---

## 0. Core or plugin (Gate 3)

**Placement:** **Hybrid — Core Durable Log/Trace & LLM Exchange Store + Native Magnesium Explorer, `analytics.query` & Editable Dashboards (Phases A & B) + Optional External Telemetry Plugins behind `PluginApi.telemetry` (Phase C).**

Why this exact boundary satisfies [`README.md`](../README.md) §1, [`decisions.md`](../decisions.md) §1 & `decisions.md:53` (*"never AGPLv3"*), and `AGENTS.md` Tenets #1–#6:

1. **Every run needs durable attempt/job/prepare/agent logs AND scrubbed LLM request/response telemetry (`Core`, Phase A):** Diagnosing why a candidate build, goal check, `prepare_runtime`, or model turn failed — or inspecting what prompt, tool calls, and HTTP status an agent turn actually exchanged with its provider — is a universal daily workflow for every Solo Builder, Delegated Operator Agent (via MCP/CLI), and Multi-Machine Lab Operator. It must work out of the box on the 3-service Compose stack (`control`, `nats`, `db`), on `npm run dev:portal`, and in in-process PGlite unit tests with zero external sidecars.
2. **Saved Views, Declarative `analytics.query` & Editable Magnesium Dashboards plug directly into Core `CORE_ACTIONS` & `PolicyGrant` (`Core`, Phase B):** Wiring existing `@iammrduncan/magnesium` `M.Views`, a thin product-agnostic `<M.Chart>` wrapper over `chart.js@^4.6.2` (`MIT`, lazy-loaded via `@iammrduncan/magnesium/charts`), and declarative 12-col JSON widget dashboards over Core `analytics.query`, `logs.*`, and `llm_requests.*` keeps `PolicyGrant` run/campaign scoping, Light/Dark OKLCH parity, MCP/CLI dashboard authoring, and `390px` mobile craft intact with `0` extra containers.
3. **External observability stacks (OTLP, VictoriaLogs/VictoriaMetrics, Loki/Prometheus/Tempo/Grafana, OpenObserve, SigNoz) belong strictly behind optional `PluginApi.telemetry` plugins (`Plugin`, Phase C):** Multi-terabyte log retention, PromQL/LogQL alerting, and existing enterprise Grafana clusters are optional scale/integration workflows. Keeping them as disableable plugins avoids forcing AGPL-3.0 components (Grafana, Loki, Tempo, OpenObserve) or `4` extra containers (`~650–960 MB` images, `1.0–2.5+ GB` active RAM) onto every Thermite install.

### 0.1 Core vs. Plugin Split Matrix

| Concern | Placement | Rationale (Gate 3) |
| --- | --- | --- |
| Runner `RunnerLiveChunk` optional `stepId` + Control `server.ts:514-542` correlation (`attemptId`, `laneId`, `jobKind`, `stepId`, `seq`) + maintenance job capture | **Core (`packages/runner`, `packages/control`)** | Every run produces runner logs; zero NATS ACL changes (`runner:<id>` already publishes `t.machine.<id>.job.*.live`). |
| Pure Sans-I/O query parser, secret redactor (`scrubLogText` + `scrubLlmPayload`), head+tail byte-cap math, histogram bucketing & `QuerySpec`/`DashboardSpec` schemas (`packages/core/src/telemetry/`) | **Core (`packages/core`)** | `zod`-only, `0` I/O, shared by Control ingest, Door query/analytics handlers, CLI, and UI (`Tenet #4`). |
| PG 18 + PGlite chunked log/trace tables + first-class `thermite_llm_requests` (`011_telemetry_logs`), `createLlmCaptureFetch` (`harness-libfx`), head+tail ingest buffer, `14d` / `2 GiB` log & `1 GiB` LLM GC, `logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}`, SSE `GET /v1/logs/live` | **Core (`packages/core`, `packages/harness-libfx`, `packages/control`)** | Zero extra containers; single Action Surface (`CORE_ACTIONS`); strict auth-header stripping & `PolicyGrant` SQL scoping; full PGlite parity. |
| Upgraded Explorer (`#/explorer`) w/ `LLM requests` source + `Prompt / Response` inspector, Attempt Inspector `Diff \| Logs` + `Open in Explorer →`, rich URL deep-links (`App.tsx:138-141`) | **Core (`packages/ui`)** | Uses existing built-in Explorer nav slot (`0` new top-level nav items); consumes `@thermite/core/client` only (`Tenet #2`). |
| Thin OKLCH `<M.Chart>` wrapper over `chart.js@^4.6.2` (`MIT`, lazy subpath `@iammrduncan/magnesium/charts`) | **Core Design System (`packages/design-system`, Phase B)** | Product-agnostic (`0` `@thermite/*` imports), native OKLCH via `@kurkle/color@0.6+`, `0 KB` initial bundle outside Dashboards (`Tenet #6`). |
| Saved Views (`M.Views`), allowlisted `analytics.query` (`QuerySpec`) SQL compiler, editable 12-col Dashboards + Widget Builder, 1-minute `thermite_metric_samples` rollup (`012_explorer_views_dashboards`) | **Core (`packages/core`, `packages/control`, `packages/ui`, Phase B)** | Declarative JSON specs in PG (editable by UI, CLI & MCP); enforces `PolicyGrant` on every widget; native Magnesium OKLCH & `390px` mobile. |
| Additive `PluginApi.telemetry` (`registerSink`, `registerQueryBackend`, mirroring `t.kb`) | **Core seam (`packages/core/src/plugin`, Phase C)** | Minimal general hook plugins plug into (`0` breaking changes; `plugin-breaks.json` stays `[]`). |
| `plugins/observability-otel` (zero-dep OTLP/HTTP JSON exporter incl. GenAI LLM spans) & optional `--profile observability-victoria` (Apache-2.0 VictoriaLogs/VictoriaMetrics) / BYO LGTM docs | **Optional Plugins (`plugins/observability-*`, Phase C)** | `0` processes, `0` timers, `0` DB tables, `0` sockets, `0` UI bytes when disabled; keeps Core strictly Apache-2.0. |

- **Smallest `PluginApi` hook needed:**
  - **Phases A & B:** `None` (`PluginApi`, `PLUGIN_UI_SLOTS` (`11`), `minThermite`, and `packages/core/src/plugin/plugin-breaks.json` remain unchanged).
  - **Phase C (100% additive, `plugin-breaks.json` stays `[]`):** `t.telemetry` on `PluginApi` (`packages/core/src/plugin/telemetry.ts`, mirroring `KbPluginHooks` in `packages/core/src/plugin/kb.ts`):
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
  - **Phase C plugins disabled:** `0` processes, `0` timers, `0` `plugin_*` DB tables, `0` network sockets, `0` UI bundle bytes.
  - **Phase B `<M.Chart>` outside Dashboards:** lazy-loaded chunk on Dashboards tab → **`0 KB`** downloaded on Home, Runs, Compute, Knowledge, Campaigns, or Setup.
  - **Core Phase A idle overhead (zero active runs):** `0` extra containers, `0` extra runner daemons, `1` jittered 15-min retention GC task inside Control's existing `TaskScope` (`< 1 ms` no-op when empty), `0` writes when no jobs/turns run.

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite today — verified codebase baseline

Every file path and line number below was audited directly against live branch `v1` (`thermite@1.0.0-alpha.0`):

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

- **Locked Charting Choice:** **`chart.js@^4.6.2`** (`MIT`, `~45–55 KB` gz tree-shaken) wrapped directly inside **`packages/design-system/src/charts/`** (`@iammrduncan/magnesium/charts`, `<M.Chart>`, ~250 LOC, `0` `@thermite/*` imports, `0` `react-chartjs-2`). Keep existing bespoke `M.Histogram` (brush slicing in Screen 1) and `M.StepChart` (champion frontier in RunView) untouched.
  - **Packaging (`check:boundaries` & `check:design` clean):** Declare `"chart.js": "^4.6.2"` in `packages/design-system/package.json` under optional `peerDependencies` + `devDependencies` (matching existing `streamdown` & `prosemirror-*` in `packages/design-system/package.json:50-105`), and under `dependencies` in `packages/ui/package.json`. `packages/ui` imports **only** `@iammrduncan/magnesium/charts` via `React.lazy(...)` on the Dashboards tab (`0 KB` downloaded on all other views).
  - **Magnesium theme craft:** Reads CSS variables via `getComputedStyle(el)` and re-themes live on `<html class="dark|light">` `MutationObserver` + `prefers-color-scheme` (so CSS theme plugins like `theme-dracula` apply automatically); uses `Geist Mono Variable` tabular-nums for axes/tooltips; enforces `animation: false` (calm operator UI + `prefers-reduced-motion`).
- **Locked Grid Layout Choice — Declarative 12-Column CSS Grid vs. `react-grid-layout@2.4.0`:**
  - **Declarative 12-col CSS Grid (`grid-cols-1 lg:grid-cols-12 gap-3`, `colSpan: 4 | 6 | 12` = `⅓ | ½ | Full`, `↑ ↓` keyboard reorder + optional lightweight drag-reorder, `0` extra grid deps, `0 KB`)** beats **`react-grid-layout@2.4.0`** (`MIT`, `~25–35 KB` gz): although RGL v2's TS/hooks rewrite fixes v1's `findDOMNode` React 19 crash, it requires per-breakpoint `(x, y, w, h)` pixel-coordinate layouts that fight flat `1px` Magnesium hairlines with drag/resize handle chrome, cause `390px` touch-scroll friction on mobile, and make CLI/MCP dashboard JSON authoring brittle compared to a simple ordered `widgets[]` array with `colSpan: 4 | 6 | 12`.

### 1.3 Empirical Probes, Scale Math & What Has NOT Been Tested Yet

**Measured directly in this repository (`node v22.23.4`, `@electric-sql/pglite@0.6.1` / `PostgreSQL 19.0 wasm32-emscripten`):**
- **PG 18 & PGlite feature parity verified:** `pg_trgm` (`OK`), `tsvector GENERATED ALWAYS ... STORED` + GIN (`OK`), `INT GENERATED ALWAYS AS (tokens_in + tokens_out) STORED` (`OK`), `PARTITION BY RANGE` (`OK`), `pglz` / `lz4` TOAST compression (`OK`). *(Migrations avoid hard `SET COMPRESSION lz4` DDL so custom PG builds without `--with-lz4` never fail; relies on PG's `default_toast_compression`.)*
- **Live PGlite 0.6.1 `analytics.query` & `thermite_llm_requests` probes verified after running `MIGRATIONS` `001..010`:**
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

- **Explicitly NOT tested yet (gated in Gate 6 M2/M3):**
  - `100,000`-line / `1,000,000`-line ingest throughput & `< 100 ms` p95 `logs.query` / `logs.facets` / `analytics.query` (`p95` over `50,000` `thermite_llm_requests` rows) benchmark against real containerized PostgreSQL 18 (`pgvector/pgvector:0.8.7-pg18-trixie` in CI).
  - Control CPU/memory overhead (`< 5%` target) under sustained multi-runner `1,000 lines/s` job streaming + concurrent LLM SSE capture + SSE Live Tail clients.
  - Real `observability-otel` OTLP/HTTP ingest round-trip against live `VictoriaLogs` (`vlogs`) / `VictoriaMetrics` (`vmetrics`) containers (Phase C).

### 1.4 Verified `CREDITS.md` Attribution Plan (Gate 6, Same Commit)

Zero code is copied. Phase A and Phase C add zero new runtime npm dependencies; Phase B adds **one** MIT runtime UI dependency (`chart.js@^4.6.2`, wrapped strictly inside `@iammrduncan/magnesium/charts`). Every studied specification, system, and charting/grid library below will be recorded in [`CREDITS.md`](../../../../CREDITS.md) in the same commit as implementation:

| Work | By | Verified SPDX Licence | Public URL | Concise Note for `CREDITS.md` |
| --- | --- | --- | --- | --- |
| **Chart.js** *(runtime UI dep, Phase B)* | Chart.js Contributors | `MIT` | `https://github.com/chartjs/Chart.js` | Tree-shaken HTML5 Canvas charting library (`chart.js` v4.6.2 + `@kurkle/color` MIT) wrapped inside `@iammrduncan/magnesium/charts` (`<M.Chart>`) for composable Explorer Dashboard charts (`time_series`, `stacked_bar`, `bar`). |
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

1. **Fix correlation & capture every LLM exchange at Control's two central choke points — zero runner bloat:** Adding optional `stepId` on `RunnerLiveChunk` (`packages/runner/src/nats.ts:92-93`) and enriching `onJobLive` (`packages/control/src/server.ts:514-542`) fixes attempt/prepare/system log correlation with `0` NATS ACL edits; mounting `createLlmCaptureFetch` inside `createRetryFetch` (`packages/harness-libfx/src/harness.ts:195-206`) wired via `onLlmExchange` in `makeHarness` (`packages/control/src/runtime.ts:1972-2032`) captures **every** LLM call (including Teacher bootstrap where `forwardLiveEvents = false`, `429`/`5xx` retries via `res.clone()`, and non-SSE responses) with zero streaming latency and strict auth-header/secret stripping.
2. **Store chunks & LLM exchanges outside `thermite_events` with explicit mechanical caps & pre-write scrubbing:** `thermite_log_chunks` (`2 MiB`/job **head `1.5 MiB` + rolling tail `512 KiB`**) and `thermite_llm_requests` (`observability.captureLlmPayloads: "truncated"` `64 KiB`/side default, `14d` / `1 GiB` GC) stay outside `thermite_events` (protecting boot replay `writer.ts:116-125`), scrub all tokens/keys/base64 images before write, and run cleanly on both PG 18 and `@electric-sql/pglite`.
3. **Replace rigid `metrics.query` with a safe allowlisted `analytics.query` (`QuerySpec`) engine + thin `<M.Chart>` (`chart.js` MIT):** A static allowlisted SQL compiler (zero dynamic SQL identifiers, fixed internal aliases `g0..g2`/`m0..m5`, `$N` bindings, exact integer time-bucketing, native `percentile_cont(0.50|0.95)`, mandatory SQL `PolicyGrant` scoping) unlocks arbitrary slice-and-dice (*Token usage by model × run*, *p95 latency over time*, *Last 50 LLM requests & responses*) rendered via `<M.Chart>` (`@iammrduncan/magnesium/charts`, `~45–55 KB` gz tree-shaken, lazy-loaded, native OKLCH) inside a zero-dep 12-col CSS grid (`colSpan: 4 | 6 | 12`).
4. **Enforce `deferScopeToHandler: true` SQL scoping everywhere:** Every multi-run telemetry/analytics read (`logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}`, `analytics.query`, `explorer.{views,dashboards}_list`, and SSE `GET /v1/logs/live`) enforces `grant.scope.runIds` / `grant.scope.campaignIds` in SQL, excludes `run_id IS NULL` (`system_log`, `thermite_audit`, shared `machines` rollups) for scoped tokens, rejects edits/deletes of `builtin = TRUE` starter dashboards (`403`), and denies `run_worker`/`run_advisor` (`403 FORBIDDEN`).
5. **Keep Explorer calm, editable & deeply linked:** Upgrade existing `#/explorer` (zero 6th core nav item) with 7 source tabs (`All | Attempt logs | LLM requests | Agent traces | Prepare logs | Events | System`), `Prompt / Response` inspector alongside `Context (±20)`, inline Attempt Inspector `Diff | Logs` + `Open in Explorer →`, and interactive Dashboard authoring (`+ New dashboard`, `Duplicate & edit`, `+ Add widget` / `Edit widget` modal, live resize/reorder, and bar/row click-to-drill-down).

---

## 3. Contract, UX & implementation

### 3.1 Gate 1 Provisional Requirements (`docs/plan/v1/requirements.md` §5.21 — `Proposed`)

Reserved strictly after live `REQ-086` (`docs/plan/v1/requirements.md:304-313`, zero ID collisions):

| ID | Wave · Goal · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-087` | `v1.1` · `Explorer All-Logs & LLM Tracing (Phase A)` · `Proposed` | As a **Solo Builder** or **Multi-Machine Lab Operator**, I want Control to durably capture secret-scrubbed, correlation-tagged stdout/stderr logs for every attempt job, multi-step goal check, `prepare_runtime`, bootstrap, system maintenance job, and agent harness turn — AND every LLM HTTP request/response exchange (prompt, tool calls, response, TTFT, latency, token/cache/cost, HTTP status, retries) — in PostgreSQL 18 (with PGlite parity) under explicit size caps and retention GC, so failed attempts like `189575d6...` and the exact model exchanges behind them stay inspectable after restarts without runner sidecars or `thermite_events` bloat. | **Accept:** `RunnerLiveChunk` (`packages/runner/src/nats.ts:92-93`) adds optional `stepId` (`0` NATS ACL edits, zero runner DB/secret/sidecar coupling); `server.ts:514-542` enriches `.job` live chunks with `{ attemptId, campaignId, laneId, jobKind, stepId, seq }` and routes `self_test:`/`prune_cache:`/`artifact_op:` to `source: "system_log"`; `createLlmCaptureFetch` mounted inside `createRetryFetch` (`packages/harness-libfx/src/harness.ts:195-206`) wired via `onLlmExchange` in `makeHarness` (`packages/control/src/runtime.ts:1972-2032`) captures bootstrap (`forwardLiveEvents = false`), worker, planner, research, advisor, and rejudge LLM calls (including `429`/`5xx` retry bodies via `res.clone()` and non-SSE responses) with zero streaming latency; `011_telemetry_logs` (`thermite_log_streams`, `thermite_log_chunks`, `thermite_llm_requests`, plus `at` indexes on `thermite_events` & `thermite_audit`) runs cleanly on both real PG 18 and `@electric-sql/pglite` without modifying `thermite_events` boot replay (`writer.ts:116-125`); pre-write Sans-I/O scrubbing (`scrubLogText` + `scrubLlmPayload`) strips auth/API-key/cookie headers, redacts secrets, and omits base64 images before storage; enforces `2 MiB`/job **head (`1.5 MiB`) + rolling tail (`512 KiB`)** log cap + configurable `observability.captureLlmPayloads` (`"metadata_only" \| "truncated" \| "full"`, default `"truncated"` `64 KiB`/side; `"full"` capped at `1 MiB`/side & rejects `viaWebPairing` `403`); runs `TaskScope` batch GC (`14d` default, `2 GiB` log ceiling, `1 GiB` LLM ceiling, never deleting active `running` runs). **Parity:** `packages/core/src/telemetry/`, `packages/runner`, `packages/harness-libfx`, `packages/control`, PG 18 + PGlite CI tests. | Field failure diagnosis (`attempt 189575d6...`, `2026-12-06`), [`phases/explorer-all-logs.md`](explorer-all-logs.md) |
| `REQ-088` | `v1.1` · `Explorer All-Logs & LLM Tracing (Phase A)` · `Proposed` | As a **Solo Builder**, **Delegated Operator Agent**, or **Multi-Machine Lab Operator**, I want unified `CORE_ACTIONS` (`logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}`) and an upgraded native Magnesium **Explorer** (`#/explorer`) + Prompt/Response Inspector + Attempt Inspector `Diff \| Logs` / `Open in Explorer →` deep-link backed by strict `PolicyGrant` scoping, so I can search, filter, tail, and inspect any attempt log, LLM exchange, agent trace, prepare log, event, or system record identically across Web UI, REST, MCP, and CLI. | **Accept:** `CORE_ACTIONS` (`60 → 66`) adds `logs.query` (`GET /v1/logs`), `logs.facets` (`GET /v1/logs/facets`), `logs.context` (`GET /v1/logs/:entryId/context`), `attempts.logs` (`GET /v1/runs/:runId/attempts/:attemptId/logs`), `llm_requests.list` (`GET /v1/llm-requests`), and `llm_requests.get` (`GET /v1/llm-requests/:requestId`) plus SSE `GET /v1/logs/live` in `REST_NON_ACTION_ALLOWLIST` (`transport`), auto-generating REST, policy-filtered MCP, `ThermiteClient`, CLI (`thermite logs query\|facets\|context\|tail`, `thermite attempts logs`, `thermite llm-requests list\|get`), `/v1/catalog.json`, and `docs/reference/api-mcp-cli.md`; `LogSourceSchema` includes `"llm_request"` alongside `"attempt_log"`, `"agent_trace"`, `"prepare_log"`, `"domain_event"`, `"system_log"`; multi-run actions set `deferScopeToHandler: true` and enforce SQL `grant.scope.{runIds,campaignIds}` filtering (strictly excluding `run_id IS NULL` for scoped tokens, gating `thermite_audit` on unscoped `settings:read`, returning `403 FORBIDDEN` for `run_worker`/`run_advisor` and unauthorized/unknown IDs); `#/explorer` (`App.tsx:138-141` extended for `run`, `attempt`, `job`, `step`, `source`, `stream`, `level`, `model`, `provider`, `request`, `q`, `view`, `dashboard`, `from`, `to`, `mode`) ships 7 source tabs, 9 facets (adding `Model` & `Provider`), 24-bucket `M.Histogram`, `M.BesidePanel` (`Prompt / Response` for `llm_request` rows w/ scrubbed prompt/tools/response + `M.Facts`; `Context ±20` for logs; `Fields` & `Raw JSON` for all), and SSE Live Tail; `AttemptDiffPanel` adds `Diff \| Logs` + clickable `stepResults` + `Open in Explorer →`; passes `< 100 ms` p95 benchmark and Chromium `1440px`/`390px` Light & Dark checks. **Parity:** `CORE_ACTIONS` (REST/MCP/CLI/UI), `packages/ui`, [`mockups/explorer-all-logs.html`](../mockups/explorer-all-logs.html). | Field failure diagnosis (`attempt 189575d6...`, `2026-12-06`), extends `REQ-031`, `REQ-032`, `REQ-040`, [`phases/explorer-all-logs.md`](explorer-all-logs.md) |
| `REQ-089` | `v1.2` · `Slice-and-Dice Explorer Dashboards (Phase B)` · `Proposed` | As a **Solo Builder** or **Multi-Machine Lab Operator**, I want persisted Saved Views, a safe declarative `analytics.query` slice-and-dice engine, and editable native Magnesium Dashboards inside **Explorer** (`Logs & Events \| Dashboards`) backed by `<M.Chart>` (`chart.js` MIT) and 1-minute metric rollups, so I can build and edit custom widgets (e.g., *Token Usage by Model × Run*, *p95 Latency Over Time*, *Last 50 LLM Requests & Responses*) via UI, CLI, or MCP and click any chart bar or row to drill into Explorer without deploying Grafana or breaking `PolicyGrant` / mobile UX. | **Accept:** `012_explorer_views_dashboards` adds `thermite_explorer_views`, `thermite_explorer_dashboards`, and `thermite_metric_samples` (1-min downsampled rollups, `30d` default GC) cleanly in PG 18 + PGlite; `CORE_ACTIONS` (`66 → 73`) adds `explorer.views_{list,save,delete}`, `explorer.dashboards_{list,save,delete}`, and **`analytics.query`** (`POST /v1/analytics/query`, `ro(...)`, `deferScopeToHandler: true`) compiling strictly allowlisted `QuerySpecSchema` (`dataset`: `llm_requests\|logs\|attempts\|events\|machines`, `measures`: `count\|sum\|avg\|min\|max\|p50\|p95`, `groupBy` `0..3`, exact integer `timeBucketSec`, parameterized `filters`) with zero dynamic SQL identifiers, fixed internal aliases `g0..g2`/`m0..m5`, and mandatory SQL `PolicyGrant` scoping (`viewer` read-only `403` on writes; scoped grants bound to their `runIds`/`campaignIds` and denied `403` on workspace-wide or `builtin = TRUE` starter dashboard mutations); `packages/design-system/src/charts/` exports lazy-loaded `<M.Chart>` over `chart.js@^4.6.2` (`MIT`, `0` `@thermite/*` imports, native OKLCH Light/Dark, `animation: false`); Explorer wires `M.Views`, ships 3 `builtin = TRUE` starter dashboards (`Token & LLM Request Analytics`, `Run Reliability & Failure Triage`, `Compute & GPU Utilization`), declarative 12-col CSS grid (`colSpan: 4 \| 6 \| 12`), full authoring/editing UX (`+ New dashboard`, `Duplicate & edit`, `Edit dashboard`, `+ Add widget` / `Edit widget` dialog w/ live `QuerySpec` + visual preview, `⅓ \| ½ \| Full` resize, `↑ ↓` reorder, delete), and click-to-drill-down from chart bars/rows straight into Screen 1 or in-place `Prompt / Response` inspector. **Parity:** `CORE_ACTIONS` (REST/MCP/CLI/UI), `packages/design-system`, `packages/ui`. | Owner slice-and-dice dashboard & LLM tracing direction (`2026-12-06`), extends `REQ-040`, `REQ-088`, [`phases/explorer-all-logs.md`](explorer-all-logs.md) |
| `REQ-090` | `v1.2` · `Optional Observability Plugins (Phase C)` · `Proposed` | As a **Multi-Machine Lab Operator** or **Plugin Author**, I want a minimal additive `PluginApi.telemetry` seam powering an optional zero-dep OTLP/HTTP export plugin (`plugins/observability-otel`) and an opt-in Apache-2.0 VictoriaLogs/VictoriaMetrics Compose profile, so that high-scale clusters or teams with existing Grafana/Prometheus/Loki stacks can stream Thermite logs, metrics, and LLM GenAI spans externally while Core stays 3 containers and strictly Apache-2.0. | **Accept:** `PluginApi` adds additive `telemetry: { registerSink, registerQueryBackend }` (`0` breaking changes; `plugin-breaks.json` stays `[]`); `plugins/observability-otel` ships default-OFF under `plugins/` (`0` processes, timers, DB tables, sockets, or UI bytes when disabled), batches OTLP/HTTP JSON logs/metrics/spans (including scrubbed `thermite_llm_requests` GenAI spans) centrally from Control (`0` Alloy/sidecars on runners, works over P2P WebRTC/WSS), stores endpoint auth headers sealed via `thermite_secrets` (`auth: "owner"` `isOwnerSessionAuth` + `thermite_audit`), enforces SSRF checks on export endpoints, mounts strictly in `setup.section` (**Setup › Observability**), and documents an opt-in Apache-2.0 `--profile observability-victoria` Compose overlay (`VictoriaLogs` + `VictoriaMetrics`) plus BYO Loki/Prometheus/Grafana OTLP wiring; optional `registerQueryBackend` runs strictly behind Door `PolicyGrant` scope injection. **Parity:** `PluginApi`, `plugins/observability-otel` (`PluginApi.registerActions`, REST/MCP/CLI/UI `setup.section`). | Owner LGTM/observability study (`2026-12-06`), `decisions.md:53`, extends `REQ-043`, [`phases/explorer-all-logs.md`](explorer-all-logs.md) |

---

### 3.2 Canonical Data Model, PostgreSQL 18 / PGlite Schema & Ingestion Pipelines

#### A. Canonical Telemetry Enums (Pure Sans-I/O in `packages/core/src/telemetry/types.ts`)
- **`LogSource`:** `"attempt_log" | "llm_request" | "agent_trace" | "prepare_log" | "domain_event" | "system_log"`
  - UI display labels (`All` + 6 sources = 7 tabs): `All`, `Attempt logs`, `LLM requests`, `Agent traces`, `Prepare logs`, `Events`, `System`.
- **`LogStream`:** `"stdout" | "stderr" | "llm" | "trace" | "event" | "audit" | "system"`
- **`LogLevel`:** `"debug" | "info" | "warn" | "error"`
- **`LlmPayloadCaptureMode`:** `"metadata_only" | "truncated" | "full"` *(default `"truncated"`, `64 KiB` per side)*

#### B. Core Migration `011_telemetry_logs` (Phase A — Verified PG 18 & `@electric-sql/pglite` Compatible)

Appended to `MIGRATIONS` (`packages/control/src/record/migrations.ts`, immediately after `010_owner_profile`; adds `thermite_log_streams`, `thermite_log_chunks`, and `thermite_llm_requests` to `CONTROL_TABLES`, `23 → 26`):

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
  role TEXT NOT NULL,                               -- 'worker' | 'planner' | 'research' | 'advisor' | 'check' | 'bootstrap'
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

#### C. Core Migration `012_explorer_views_dashboards` (Phase B)

Adds `thermite_explorer_views`, `thermite_explorer_dashboards`, and `thermite_metric_samples` to `CONTROL_TABLES` (`26 → 29`):

```sql
CREATE TABLE IF NOT EXISTS thermite_explorer_views (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  scope_run_ids TEXT[],                             -- NULL = workspace-wide; non-NULL = scoped-token view
  scope_campaign_ids TEXT[],
  query_spec JSONB NOT NULL,                        -- { sources, streams, levels, modelId, providerId, q, chips, window, sort, columns }
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS thermite_explorer_dashboards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  builtin BOOLEAN NOT NULL DEFAULT FALSE,
  scope_run_ids TEXT[],
  scope_campaign_ids TEXT[],
  layout_spec JSONB NOT NULL,                       -- DashboardSpec: { defaultWindow, kpis?, widgets: WidgetSpec[] }
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 1-minute downsampled metric rollups (~1,440 rows/machine/day = < 1 MB/month)
CREATE TABLE IF NOT EXISTS thermite_metric_samples (
  bucket_ms BIGINT NOT NULL,                        -- floored to 60_000 ms
  metric TEXT NOT NULL,                             -- 'gpu_util_pct' | 'gpu_mem_bytes' | 'gpu_temp_c' | 'tokens_in' | 'cost_usd' | 'attempts_count'
  scope_key TEXT NOT NULL,                          -- 'machine:<id>:dev:<d>' | 'run:<id>'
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
```

#### D. Log Correlation Fix, Head+Tail Buffering, Pre-Write Secret Scrubbing & Retention GC
1. **Runner structured `stepId` (`packages/runner/src/nats.ts:92-93`, `worker.ts:668-681`):** Add optional `stepId?: string` to `RunnerLiveChunk` (backwards-compatible with older runners; Control falls back to parsing leading `[step:<id>] ` prefix when `stepId` is absent).
2. **Control correlation enrichment (`packages/control/src/server.ts:514-542`):** When `onJobLive` handles `t.machine.*.job.*.live`:
   - Look up `job = record.getState().jobs[jobId]`; derive `runId`, `campaignId = state.runs[runId]?.campaignId`, `attemptId = job?.attemptId`, `laneId = job?.laneId`, `jobKind = job?.kind`, `stepId = recObj.stepId ?? parseLeadingStepId(text)`, `seq = recObj.seq`.
   - Classify `source`:
     - `isPrepareRuntimeJob` (`jobId.includes(":prep_") || job?.laneId === "prepare-runtime"`) → `"prepare_log"`
     - `runId && runId !== "system"` → `"attempt_log"`
     - `self_test:` / `prune_cache:` / `artifact_op:` / `runId === "system"` → `"system_log"` (with `runId: null`, no longer dropped!).
   - Forward the enriched payload `{ jobId, machineId, runId, attemptId, laneId, jobKind, stepId, stream, seq, data, at }` to `t.run.<runId>.live.job` (so SSE clients get full correlation immediately) AND feed Control's `LogIngestWriter`.
   - Also feed `LogIngestWriter` from:
     - `runtime.ts:1972-2024` (`harness` live events: `tool_start`, `tool_end`, `compacted`, `provider_wait`, `turn_end` + coalesced turn text/reasoning summaries → `source: "agent_trace"`, `stream: "trace"`; toggleable via Gate 5 Q5).
     - `bootstrap.ts:65-98` (bootstrap harness log entries → `source: "agent_trace"`, `stream: "trace"`, `laneId: "bootstrap"`).
3. **Pre-write secret scrubbing (`packages/core/src/telemetry/redact.ts`):** Elevate and harden `ExplorerView.tsx:291-301` regexes into pure Sans-I/O `scrubLogText(text)` covering `Bearer <tok>`, `thm_*` (Thermite tokens/git/ml wire tokens), `hf_*`, `sk-*`/`pk-*`/`rk-*`, `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`/`github_pat_*`, `AIza*`, `AKIA*`, JWTs (`eyJ...`), PEM private keys, NATS NKey seeds (`S[A-Z2-7]{55}`), and URL userinfo credentials (`https://user:pass@host`) — applied **before** `thermite_log_chunks` insertion, SSE fan-out, and Phase C OTLP export.
4. **Head + Tail bounded writer (`packages/control/src/telemetry/ingest.ts`):**
   - Buffers incoming scrubbed lines per `streamId` and flushes a chunk to `thermite_log_chunks` when any threshold triggers: `1,000 ms` elapsed, `32 KiB` UTF-8 buffered, `250` lines buffered, `stream`/`stepId` changes, or job/turn finishes.
   - **Per-job cap (`maxJobLogBytes`, default `2 MiB` = `2_097_152`, configurable `256 KiB..32 MiB`):**
     - **Head (`75%` = `1.5 MiB`):** flushed immediately to PostgreSQL as lines arrive.
     - **Overflow → Rolling Tail Ring (`25%` = `512 KiB`):** once `kept_bytes >= headBudget`, further chunks update a bounded `512 KiB` in-memory ring buffer per active stream (preventing runaway DB writes on `100 MiB` compiler loops!) while incrementing `dropped_bytes` / `dropped_lines`. On job finish (and periodically every `10s` into a replaceable rolling tail slot if long-running), flush an explicit synthetic marker chunk (`level: "warn"`, `meta: { synthetic: "truncation_marker", droppedBytes, droppedLines }`) followed by the `512 KiB` tail chunks, and mark `thermite_log_streams.truncated = TRUE`.
   - **Backpressure safety:** Ingest queue is bounded (`maxPendingBytes = 16 MiB` globally across Control); if PostgreSQL stalls, drop oldest non-error lines and emit one throttled `control.log_ingest_degraded` warning rather than OOMing Control or blocking `ControlRecord.dispatch()`.
5. **Retention & disk ceiling GC (`packages/control/src/telemetry/gc.ts`):**
   - Runs inside Control's `TaskScope` (`packages/control/src/lib/task-scope.ts`) every `15 min` (jittered):
     1. Deletes log streams where `retained_until_ms < nowMs` AND `run_id` is NOT in an active `status === "running"` run (in batches of `500` streams, cascading to `thermite_log_chunks`), AND deletes expired `thermite_llm_requests` rows (`retained_until_ms < nowMs` for non-running runs, batches of `1,000`).
     2. Checks `SUM(kept_bytes)` against `maxTotalLogBytes` (default `2 GiB`, configurable `128 MiB..100 GiB`) and `SUM(request_bytes + response_bytes)` against `maxTotalLlmBytes` (default `1 GiB`, configurable `64 MiB..20 GiB`); if exceeded, evicts oldest completed/closed records first until under `90%` watermark.

#### E. First-Class LLM Request/Response Capture Pipeline (`harness-libfx` → Control)

1. **Exact Interception Placement (`packages/harness-libfx/src/llm-capture.ts`, wired in `harness.ts:195-206` & `runtime.ts:1972-2032`):**
   - Mount `createLlmCaptureFetch` **inside `createRetryFetch` (`harness.ts:206`), immediately wrapping `createStallGuardFetch(route)` (`harness.ts:195`)** — NOT outside `createRetryFetch` and NOT on `onLiveEvent`:
     1. **Captures every actual HTTP attempt including `429`/`5xx` retries** (`retryAttempt: 0, 1, ...`).
     2. **Captures Teacher bootstrap calls (`runtime.ts:2032` passes `forwardLiveEvents = false`):** `makeHarness(runId, forwardLiveEvents)` passes a dedicated `onLlmExchange` callback directly into `createLibfxHarnessPlugin` (`harness.ts:24-25`) regardless of `forwardLiveEvents`, capturing bootstrap, worker, planner, research, advisor (`runtime.ts:4345`), and rejudge (`runtime.ts:4618`) uniformly.
     3. **Single uniform SSE reassembler for OpenAI + Anthropic + non-SSE:** Because `createAnthropicMessagesFetch` sits inside `route` (`harness.ts:102`, `anthropic-shim.ts:209`), Anthropic `/v1/messages` streams arrive already normalized into OpenAI-shaped chunks (`content`, `reasoning_content`, `tool_calls`, `usage` incl. `cache_read_input_tokens` & `cache_creation_input_tokens`) while `spec.provider.apiShape` preserves `"anthropic_messages"`. Also handles OpenAI Responses SSE, Gateway/Plan SSE, **non-SSE JSON responses** (unlike `sse-usage.ts:74`), and network/abort errors (`httpStatus: null`).
     4. **Preserves retryable `429`/`5xx` error snippets (`guards.ts:292` catch):** Because `createRetryFetch` immediately cancels retryable error bodies (`void res.body?.cancel()` at `guards.ts:292`), `createLlmCaptureFetch` reads a bounded (`<= 16 KiB`) error snippet via `res.clone()` on `!res.ok` before returning `res`.
     5. **Zero extra streaming latency:** Uses the exact pass-through `TransformStream` pattern of `sse-usage.ts:82-92`: **`ctrl.enqueue(chunk)` executes synchronously FIRST** before feeding the bounded capture accumulator; `ttftMs` records the delta to the first content/tool/reasoning chunk; DB persistence runs via Control's bounded fire-and-forget queue (`maxPending = 256` / `16 MiB` RAM cap in `packages/control/src/telemetry/llm-store.ts`), never blocking turns or `ControlRecord.dispatch()`.
2. **Strict Auth-Header Stripping, Recursive Scrubbing & Payload Bounds:**
   - **Zero auth/secret header storage:** Request and response headers are **never** stored verbatim — strictly NEVER `authorization`, `proxy-authorization`, `x-api-key`, `api-key`, `x-goog-api-key`, `cookie`, `set-cookie`, `x-auth-token`, or `spec.provider.headers` (only an optional tiny safe allowlist: `x-request-id`, `anthropic-request-id`, `retry-after`).
   - **Pure Sans-I/O `scrubLlmPayload()` (`packages/core/src/telemetry/redact.ts`):** Recursively runs `scrubLogText()` on all string leaves, replaces sensitive JSON keys (`api_key`, `apiKey`, `access_token`, `refresh_token`, `password`, `secret`, `authorization`, `cookie`) with `"[REDACTED]"`, and strips base64 `image_url` / `image.source.data` blobs to `"[image omitted: <N> bytes]"`.
   - **Configurable `settings.observability.captureLlmPayloads` (`"metadata_only" | "truncated" | "full"`):**
     - **Default `"truncated"`:** Stores structured scrubbed JSONB `request_body` (`{ system, messages, tools, params }`) and `response_body` (`{ text, reasoning, toolCalls, error }`) capped at **`64 KiB` (`65_536` B) per side** (configurable `16 KiB..256 KiB` via `observability.maxLlmPayloadBytes`) using head+tail message slicing so the system prompt + newest user/tool messages + assistant response are always preserved, setting `request_truncated` / `response_truncated` and exact pre-truncation `request_bytes` / `response_bytes`.
     - **`"metadata_only"`:** Stores `request_body = NULL`, `response_body = NULL` while preserving all timing, model/provider, token/cache/cost, and HTTP status metadata.
     - **`"full"`:** Hard OOM ceiling of `1 MiB` per side (still secret-scrubbed & base64-image-stripped); escalating to `"full"` emits a `thermite_audit` row and rejects `viaWebPairing` (`403 FORBIDDEN`).
   - **Lightweight SSE streaming:** Unified SSE `GET /v1/logs/live` emits only lightweight scrubbed metadata summary frames (`source: "llm_request"`, `stream: "llm"`, never raw prompt/response bodies); clicking any LLM request row loads full scrubbed `requestBody`/`responseBody` on demand via `llm_requests.get`.

---

### 3.3 `CORE_ACTIONS`, Zod Schemas, `QuerySpec` Engine, `DashboardSpec` & `PolicyGrant` (Gate 3 — Surface Parity)

All operational reads/writes are declared once in `packages/core/src/api/actions.ts` (`CORE_ACTIONS`: `60 → 66` in Phase A; `66 → 73` in Phase B), auto-generating REST `/v1/*`, policy-filtered MCP (`POST /mcp`), `ThermiteClient`, auto-generated CLI, OpenAPI (`/v1/openapi.json`), `/v1/catalog.json`, `thermite_audit`, and [`docs/reference/api-mcp-cli.md`](../../../reference/api-mcp-cli.md).

#### Phase A Actions (`60 → 66`)

| `ActionDef` name | HTTP / MCP / Explicit `cli.path` | `PolicyGrant` capability | `deferScopeToHandler` | Idempotent? |
| --- | --- | --- | --- | --- |
| `logs.query` | `GET /v1/logs` · `logs_query` · `thermite logs query` | `runs:read` | **Yes** *(SQL scope filter)* | Yes (`readOnly`) |
| `logs.facets` | `GET /v1/logs/facets` · `logs_facets` · `thermite logs facets` | `runs:read` | **Yes** *(SQL scope filter)* | Yes (`readOnly`) |
| `logs.context` | `GET /v1/logs/:entryId/context` · `logs_context` · `thermite logs context` | `runs:read` | **Yes** *(target row scope check)* | Yes (`readOnly`) |
| `attempts.logs` | `GET /v1/runs/:runId/attempts/:attemptId/logs` · `attempts_logs` · `thermite attempts logs` | `runs:read` | **Yes** *(`evalRunPolicy` checks `runId` & `campaignId`)* | Yes (`readOnly`) |
| `llm_requests.list` | `GET /v1/llm-requests` · `llm_requests_list` · `cli.path: "thermite llm-requests list"` | `runs:read` | **Yes** *(SQL scope filter, metadata-only)* | Yes (`readOnly`) |
| `llm_requests.get` | `GET /v1/llm-requests/:requestId` · `llm_requests_get` · `cli.path: "thermite llm-requests get"` | `runs:read` | **Yes** *(`evalRunPolicy` on target row; full scrubbed payload)* | Yes (`readOnly`) |

#### Phase B Actions (`66 → 73`, replacing rigid `metrics.query` with flexible `analytics.query`)

| `ActionDef` name | HTTP / MCP / Explicit `cli.path` | `PolicyGrant` capability | `deferScopeToHandler` | Idempotent? |
| --- | --- | --- | --- | --- |
| `explorer.views_list` | `GET /v1/explorer/views` · `explorer_views_list` · `cli.path: "thermite explorer views"` | `runs:read` | **Yes** | Yes (`readOnly`) |
| `explorer.views_save` | `POST /v1/explorer/views` · `explorer_views_save` · `cli.path: "thermite explorer view-save"` | `runs:write` | **Yes** | Yes |
| `explorer.views_delete` | `DELETE /v1/explorer/views/:viewId` · `explorer_views_delete` · `cli.path: "thermite explorer view-delete"` | `runs:write` | **Yes** | Yes (`destructive`) |
| `explorer.dashboards_list` | `GET /v1/explorer/dashboards` · `explorer_dashboards_list` · `cli.path: "thermite explorer dashboards"` | `runs:read` | **Yes** | Yes (`readOnly`) |
| `explorer.dashboards_save` | `POST /v1/explorer/dashboards` · `explorer_dashboards_save` · `cli.path: "thermite explorer dashboard-save"` | `runs:write` | **Yes** | Yes |
| `explorer.dashboards_delete` | `DELETE /v1/explorer/dashboards/:dashboardId` · `explorer_dashboards_delete` · `cli.path: "thermite explorer dashboard-delete"` | `runs:write` | **Yes** | Yes (`destructive`) |
| **`analytics.query`** | **`POST /v1/analytics/query`** · `analytics_query` · `thermite analytics query` *(canonical default)* | `runs:read` | **Yes** *(SQL allowlist + scope filter)* | Yes (`readOnly`) |

*Why `analytics.query` uses `POST /v1/analytics/query` (`ro(...)`, `idempotent: true`, `mcp: { readOnly: true }` — matching `kb.search` at `packages/core/src/api/actions.ts:1692`):* `coerceQuery` (`packages/control/src/door/rest.ts:483-496`) supports only flat scalars and `string[]` on `GET` query strings, whereas `POST` parses nested `measures[]`, `filters[]`, and `orderBy[]` JSON cleanly via `readJsonBody` AND works natively with CLI `--measures '[...]'` / `@query.json` (`packages/cli/src/generated.ts:101-119`).

#### CLI Namespace Resolution (`thermite logs` vs. Compose `logs`)
- **Existing collision verified in live code (`packages/cli/src/index.ts:179-187`, `packages/cli/src/ergonomic.ts:115, 122, 148`):** `ERGONOMIC_COMMANDS` currently registers `path: ["logs"]` (*"Show Compose logs."*) and dispatches before `findGenerated(commands, g.rest)`, so bare `thermite logs query` would otherwise be hijacked as `docker compose logs query`.
- **Clean resolution:** In `packages/cli/src/index.ts:179-187` and `packages/cli/src/ergonomic.ts`, route explicit telemetry subcommands (`query`, `facets`, `context`, `tail`) ahead of the single-segment Compose `logs` lifecycle command:
  - `thermite logs query|facets|context` → dispatches the generated `CORE_ACTIONS` (`logs.query`, `logs.facets`, `logs.context`).
  - `thermite logs tail` → runs the ergonomic SSE streaming client over `GET /v1/logs/live` (`--json` NDJSON).
  - `thermite logs [control|nats|db] [-f|--follow] [--tail N]` → preserves 100% backwards-compatible Docker/Podman Compose service logs (help output documents both).
- **Explicit `cli.path`:** `llm_requests.{list,get}` sets `cli: { path: "thermite llm-requests list|get" }` and all 6 Phase B `explorer.*` actions set explicit `cli: { path: "thermite explorer ..." }` (matching `machines.prune_runtime_cache` at `actions.ts:1665` and `canonicalCliCommandPath` at `packages/cli/src/generated.ts:50-78`).

#### SSE Transport Route (`REST_NON_ACTION_ALLOWLIST` in `packages/control/src/door/rest.ts`, `+1` `transport` entry)
- `GET /v1/logs/live` (`bucket: "transport"`, `reason: "Long-lived unified log/event/LLM SSE live tail."`) — accepts optional query filters (`source`, `runId`, `attemptId`, `jobId`, `stepId`, `machineId`, `modelId`, `providerId`, `stream`, `level`, `q`), validates caller `PolicyGrant` (`runs:read`, blocking `run_worker`/`run_advisor` with `403`), and filters every emitted SSE frame strictly against `grant.scope` before write (never pushing raw LLM request/response payloads over SSE). CLI exposes `thermite logs tail` over `GET /v1/logs/live` (`--json` NDJSON).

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
  // Encoded as "key:value" strings so GET coerceQuery (rest.ts:489 string[]) & CLI --exclude stream:stdout work natively with zero JSON query hacks.
  exclude: z.array(z.string().regex(/^[a-zA-Z0-9_.-]{1,32}:.{1,200}$/)).max(20).optional(),
  q: z.string().max(500).optional(),
  fromMs: z.number().int().nonnegative().optional(),
  toMs: z.number().int().nonnegative().optional(),
});

const LogsQueryInput = LogsFilterBase.extend({
  order: z.enum(["desc", "asc"]).default("desc"),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: z.string().max(256).optional(),
  includeHistogram: z.boolean().default(false),
  buckets: z.number().int().min(6).max(60).default(24),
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
// so BOTH runIds-scoped AND campaignIds-only grants succeed on authorized runs and receive 403 on unauthorized/unknown runs (evaluate.ts:71-72).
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

**Per-Dataset Allowlist & Mandatory `PolicyGrant` SQL Scoping (verified against live `AttemptState` at `packages/core/src/machine/state.ts:106-122` & `types.ts:104-107, 425-427`):**

| Dataset | Backing SQL & Time Col | Allowed Dimensions | Allowed Measure Fields | Mandatory Scoped `PolicyGrant` SQL |
| --- | --- | --- | --- | --- |
| **`llm_requests`** | `thermite_llm_requests` (`started_at_ms`) | `model` (`model_id`), `provider` (`provider_id`), `run_id`, `campaign_id`, `lane_id`, `role`, `status` (`http_status::TEXT`), `outcome` (`stop_reason`) | `total_tokens`, `tokens_in`, `tokens_out`, `cache_read_tokens`, `cache_write_tokens`, `reasoning_tokens`, `cost_usd`, `duration_ms`, `ttft_ms`, `request_bytes`, `response_bytes` | `run_id = ANY($s::TEXT[])` / `campaign_id = ANY($c::TEXT[])` |
| **`logs`** | `thermite_log_chunks` (`start_ms`) | `source`, `stream`, `level`, `run_id`, `campaign_id`, `lane_id`, `machine_id`, `step_id` | `line_count`, `byte_count` | `run_id IS NOT NULL AND (run_id = ANY($s::TEXT[]) / campaign_id = ANY($c::TEXT[]))` |
| **`attempts`** | `thermite_projections a LEFT JOIN thermite_projections r ON r.table_name='runs' AND r.id=a.run_id` (`WHERE a.table_name='attempts'`, `a.updated_at`) | `run_id` (`a.run_id`), `campaign_id` (`r.data->>'campaignId'`), `lane_id` (`a.data->>'laneId'`), `model` (`a.data->'model'->>'modelId'`), `provider` (`a.data->'model'->>'providerId'`), `outcome` (`a.data->'verdict'->>'outcome'`), `status` (`a.data->>'status'`) | `primary_metric` (`(a.data->'verdict'->'metrics'->>'primary')::DOUBLE PRECISION`), `score` (`(a.data->'verdict'->>'score')::DOUBLE PRECISION`), `metric_delta` (`COALESCE((a.data->>'metricDelta')::DOUBLE PRECISION, (a.data->'verdict'->>'metricDelta')::DOUBLE PRECISION)`), `tokens_in` (`(a.data->'usage'->>'inputTokens')::DOUBLE PRECISION`), `tokens_out` (`(a.data->'usage'->>'outputTokens')::DOUBLE PRECISION`), `cost_usd` (`(a.data->'usage'->>'costUsd')::DOUBLE PRECISION`) | `a.run_id = ANY($s::TEXT[])` / `(r.data->>'campaignId') = ANY($c::TEXT[])` |
| **`events`** | `thermite_events e LEFT JOIN thermite_projections r ON r.table_name='runs' AND r.id=e.run_id` (`e.at`) | `source` (`e.type`), `run_id` (`e.run_id`), `campaign_id` (`r.data->>'campaignId'`), `machine_id` (`e.machine_id`), `outcome` (`e.payload->>'outcome'`), `status` (`e.payload->>'status'`) | *(use `agg: "count"`)* | `e.run_id IS NOT NULL AND (e.run_id = ANY($s::TEXT[]) / (r.data->>'campaignId') = ANY($c::TEXT[]))` |
| **`machines`** | `thermite_metric_samples` (`bucket_ms`) | `machine_id`, `source` (`metric`), `run_id`, `campaign_id`, `status` (`scope_key`) | `val_avg` (weighted `SUM(val_sum)/NULLIF(SUM(sample_count),0)`), `val_max`, `val_min`, `val_sum`, `sample_count` | Scoped tokens exclude `run_id IS NULL` shared machine rollups (consistent with `system_log`); unscoped grants see all machines |

**Zero-SQL-Injection Compiler Rules (`packages/control/src/telemetry/analytics.ts`):**
- Every table name, column expression, and aggregate template is looked up from static `const` TypeScript maps (`Record<...>`). Any dimension, filter field, or measure field not valid for the selected `dataset` fails closed with **`400 VALIDATION_ERROR`**.
- **Zero user strings ever enter SQL identifiers:** SQL selects fixed internal aliases (`bucket_ms`, `g0`, `g1`, `g2`, `m0`..`m5`), and the control handler remaps those fixed column keys back to each caller's validated `alias` (`/^[a-z][a-z0-9_]{0,31}$/`) in JavaScript after PostgreSQL returns rows.
- Every filter literal, timestamp bound, bucket size, limit, and `PolicyGrant` allowlist array binds strictly as parameterized `$N` values.
- Mechanical query guards: max span `90 days`, `timeBucketSec` auto-widened when `(toMs - fromMs) / (timeBucketSec * 1000) > 240`, `limit` `1..500`, `measures` `1..6`, `groupBy` `0..3`, `filters` `0..16`, `statement_timeout = '5000ms'` on PostgreSQL 18.

#### Three Concrete Worked Examples (`analytics.query` & `stream_table`)

1. **Worked Example (a) — *Token usage by model × run* (`viz: "stacked_bar"`):**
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
   SELECT model_id AS g0, run_id AS g1, COALESCE(SUM(total_tokens), 0)::DOUBLE PRECISION AS m0
   FROM thermite_llm_requests
   WHERE started_at_ms >= $1::BIGINT AND started_at_ms <= $2::BIGINT
     AND run_id = ANY($3::TEXT[])
   GROUP BY model_id, run_id
   ORDER BY m0 DESC
   LIMIT $4;
   ```
   *(Clicking any `(model, run_id)` bar segment drills straight into `#/explorer?source=llm_request&model=<model>&run=<runId>`.)*

2. **Worked Example (b) — *p50 & p95 LLM latency by model over time* (`viz: "time_series"`):**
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
   Compiled SQL (exact 64-bit integer time-bucketing + PGlite-verified `percentile_cont`):
   ```sql
   SELECT ((started_at_ms / $1::BIGINT) * $1::BIGINT)::BIGINT AS bucket_ms,
          model_id AS g0,
          percentile_cont(0.50) WITHIN GROUP (ORDER BY duration_ms)::DOUBLE PRECISION AS m0,
          percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::DOUBLE PRECISION AS m1,
          COUNT(*)::DOUBLE PRECISION AS m2
   FROM thermite_llm_requests
   WHERE started_at_ms >= $2::BIGINT AND started_at_ms <= $3::BIGINT
   GROUP BY 1, 2
   ORDER BY bucket_ms ASC
   LIMIT $4;
   ```

3. **Worked Example (c) — *Last 50 LLM requests & responses* (`viz: "stream_table"`, `limit: 50`):**
   ```json
   {
     "id": "w_last_50_llm",
     "title": "Last 50 LLM Requests & Responses",
     "colSpan": 12,
     "viz": "stream_table",
     "query": {
       "kind": "stream",
       "dataset": "llm_requests",
       "filter": {},
       "limit": 50
     },
     "drilldownTarget": { "mode": "inspector", "source": "llm_request" }
   }
   ```
   Executes `llm_requests.list({ limit: 50, fromMs, toMs })` (metadata-only, fast); clicking any row fetches `llm_requests.get({ requestId })` and opens the `M.BesidePanel` **`Prompt / Response`** inspector right in place (plus `Open in Explorer →`).

#### Exact Phase B `DashboardSpecSchema` & `WidgetSpecSchema` (`packages/core/src/telemetry/dashboards.ts`)

Persisted in `thermite_explorer_dashboards.layout_spec` via `explorer.dashboards_save` (`POST /v1/explorer/dashboards`), allowing Web UI, CLI (`thermite explorer dashboard-save`), and MCP agents (`explorer_dashboards_save`) to create, clone, and edit dashboards identically:

```ts
export const WidgetVizSchema = z.enum(["kpi", "time_series", "stacked_bar", "bar", "table", "stream_table"]);

export const WidgetQuerySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("analytics"), spec: QuerySpecSchema }),
  z.object({
    kind: z.literal("stream"),
    dataset: z.enum(["llm_requests", "logs"]),
    filter: LogsFilterBase.default({}),
    limit: z.number().int().min(1).max(200).default(50),
  }),
]);

export const DrilldownTargetSchema = z.object({
  mode: z.enum(["logs", "inspector"]).default("logs"),
  source: LogSourceSchema.optional(),
  passDimensions: z.array(AnalyticsDimensionSchema).max(3).optional(),
});

export const WidgetSpecSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  title: z.string().min(1).max(120),
  subtitle: z.string().max(160).optional(),
  colSpan: z.union([z.literal(4), z.literal(6), z.literal(12)]).default(6),  // ⅓ | ½ | Full on 12-col CSS grid
  viz: WidgetVizSchema,
  query: WidgetQuerySchema,
  drilldownTarget: DrilldownTargetSchema.optional(),
});

export const DashboardSpecSchema = z.object({
  defaultWindow: z.enum(["15m", "1h", "6h", "24h", "7d", "14d", "30d"]).default("24h"),
  widgets: z.array(WidgetSpecSchema).min(0).max(24),
});
```

#### Magnesium `<M.Chart>` Wrapper Contract (`packages/design-system/src/charts/`, `@iammrduncan/magnesium/charts`)
- Exports `<Chart type="time_series" | "stacked_bar" | "bar" labels={...} series={...} unit={...} height={...} onSegmentClick={({ seriesKey, label, index }) => void} />` (~250 LOC total, zero `@thermite/*` imports).
- Registers strictly tree-shaken `chart.js` components (`BarController`, `LineController`, `BarElement`, `LineElement`, `PointElement`, `CategoryScale`, `LinearScale`, `Filler`, `Tooltip`, `Legend`), sets `animation: false`, reads Magnesium semantic tokens (`--brand-accent`, `--working`, `--good`, `--needs`, `--wrong`, `--idle-bar`, `--grid`, `--muted-foreground`, `--popover`, `--popover-foreground`, `--border`) via `getComputedStyle(el)` and updates on `<html class>` `MutationObserver` + `prefers-color-scheme`.

#### Strict `PolicyGrant`, Agent Wall & Security Proof Matrix

| Principal / Grant | `logs.{query,facets,context}`, `llm_requests.{list,get}`, `analytics.query` & `GET /v1/logs/live` | `attempts.logs` | `system_log` / `thermite_audit` / shared `machines` (`run_id IS NULL`) | `explorer.{views,dashboards}_{save,delete}` | Retention / `captureLlmPayloads: "full"` / OTLP Secret |
| --- | --- | --- | --- | --- | --- |
| **`run_worker` / `run_advisor`** | **`403 FORBIDDEN`** *(unconditional)* | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** |
| **Run/Campaign-scoped `viewer`** | Authorized `runIds`/`campaignIds` ONLY (`SQL` filtered across all 5 datasets) | Authorized runs only (`403` otherwise) | **Excluded (`0` rows; `403` on direct `context`/`get`)** | **`403 FORBIDDEN`** (`runs:write` required) | **`403 FORBIDDEN`** |
| **Run/Campaign-scoped `operator` / `autonomous_delegate`** | Authorized `runIds`/`campaignIds` ONLY (`SQL` filtered across all 5 datasets) | Authorized runs only (`evalRunPolicy` checks `runId` & `campaignId`) | **Excluded (`0` rows; `403` on direct `context`/`get`)** | Scoped views/dashboards bound to grant scope only (`403` on workspace-wide, out-of-scope, or `builtin` rows) | **`403 FORBIDDEN`** |
| **Unscoped `viewer`** | All runs + non-audit system logs + machines | All runs | `thermite_audit` allowed (`settings:read` present); non-audit `system_log` & machines allowed | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** |
| **Unscoped `operator`** | All runs + system logs + machines | All runs | Allowed (`settings:read` present) | Allowed (cannot modify/delete `builtin = TRUE`) | **`403 FORBIDDEN`** (`settings:write` absent) |
| **Unscoped `autonomous_delegate`** | All runs + system/audit logs + machines | All runs | Allowed | Allowed (cannot modify/delete `builtin = TRUE`) | Retention & `"truncated"`/`"metadata_only"` allowed (blocked `403` via `viaWebPairing` on destructive retention or `"full"` capture); OTLP secret CRUD **`403`** (`isOwnerSessionAuth`) |
| **`owner` (interactive browser session)** | Full access | Full access | Full access | Full access (starter dashboards protected by `builtin = TRUE` → use `Duplicate & edit`) | Full access (`thermite_audit` logged) |

- **Campaign-scoped `attempts.logs`, `llm_requests.get` & `events.list` hardening (`packages/core/src/api/actions.ts:1569`, `evaluate.ts:71-72`):** All three set `deferScopeToHandler: true` (matching `needs.list` / `needs.resolve` in `REQ-083`). Handlers resolve the run/request and call `evalRunPolicy(grant, actor, callerKind, "runs:read", run, nowMs)` (returning `403 FORBIDDEN` when absent or outside a scoped grant's `campaignIds`/`runIds`), preventing both false `403` rejections for valid campaign-scoped tokens and existence probing of unauthorized IDs.
- **Phase B Saved-View / Dashboard mutation & `builtin` guards:**
  - Scoped grants (`scope.runIds` or `scope.campaignIds`) **cannot** overwrite or delete workspace-wide views/dashboards (`scope_run_ids IS NULL AND scope_campaign_ids IS NULL`) or any view/dashboard outside their grant scope (`403 FORBIDDEN`). Creating a view/dashboard under a scoped grant binds `scope_run_ids` / `scope_campaign_ids` strictly to the caller's grant scope (no escalation to workspace-wide visibility).
  - Starter dashboards marked `builtin = TRUE` (**`Token & LLM Request Analytics`**, **`Run Reliability & Failure Triage`**, **`Compute & GPU Utilization`**) reject `explorer.dashboards_delete` and in-place `explorer.dashboards_save` overwrites with **`403 FORBIDDEN`** (*"Built-in starter dashboards cannot be modified or deleted; duplicate as a custom dashboard instead."*).
- **Settings guard (`viaWebPairing`):** Updating `observability.logRetentionDays`, `observability.maxJobLogBytes`, or escalating `observability.captureLlmPayloads` to `"full"` via `settings.update` logs to `thermite_audit` and rejects `viaWebPairing` (`403 FORBIDDEN`). Phase C `plugins/observability-otel` endpoint auth headers live strictly in `thermite_secrets` (AES-256-GCM) behind `t.route(..., { auth: "owner" })` (`isOwnerSessionAuth`), matching `machinelearning-models` (`REQ-073`) and `AGENTS.md` Tenet #5.

---

### 3.4 UX & IA Check (Gate 4)

**Interactive HTML Mockup:** [`docs/plan/v1/mockups/explorer-all-logs.html`](../mockups/explorer-all-logs.html) *(100% offline self-contained HTML built verbatim on `@iammrduncan/magnesium` `thermite.css` Light & Dark OKLCH tokens, `1440px` & `390px` viewports, all 3 screens, Prompt/Response inspector, live Dashboard Editor & Widget Builder, and all 7 operational states).*

#### Four Mandatory IA Questions (`docs/plan/v1/process.md` §3 Gate 4)

1. **Placement (zero new top-level nav slot):**
   - **Core sidebar stays locked** (`Home`, `Compute`, `Knowledge`, `Explorer`, divider, `Campaigns`, footer `Setup` — `packages/ui/src/App.tsx:673-711`, zero sidebar theme button per `REQ-066`). All unified log browsing, LLM request/response inspection, saved views, and editable native dashboards live inside the existing **Explorer** (`#/explorer`) route.
   - **Attempt Inspector logs & deep-link** live inside the existing Run Workspace right `M.BesidePanel` (`AttemptDiffPanel`, `packages/ui/src/app/RunView.tsx:1383-1627`) as clean `Diff | Logs` sub-tabs + an `Open in Explorer →` button — zero second side panel and zero new Run Workspace top-level tabs.
   - **Phase C optional OTLP plugin config** mounts strictly in the existing `setup.section` slot (**Setup › Observability**), with an optional quiet status indicator (`OTLP · VictoriaLogs`) inside Explorer Dashboards only when the plugin is enabled (`0` DOM nodes when disabled).
2. **Clutter & subtraction (what gets replaced, merged, or collapsed):**
   - **Subtracted / replaced in `ExplorerView.tsx`:** Removes the misleading `500`-row client-only ceiling, removes the 3-second polling timer in favor of SSE Live Tail, folds the 6 event-prefix tabs (`INDEX_DEFS`) into the 7 unified source tabs (`All`, `Attempt logs`, `LLM requests`, `Agent traces`, `Prepare logs`, `Events`, `System`), replaces hardcoded `QUICK_FILTERS` with persisted `M.Views` Saved Views, and demotes client-only fake `SQL` (deferring arbitrary server-side SQL to `REQ-042` `sql-explorer`) so the query bar stays single-purpose and calm.
   - **Subtracted / merged in `RunView.tsx`:** Replaces the unreadable 240-char hover tooltip on `stepResults` (`RunView.tsx:1530`) with clickable step rows that filter the inline `Logs` sub-tab directly; keeps one primary CTA per screen, flat `1px` hairlines, and zero nested boxes-on-boxes.
   - **Collapsed on `390px` mobile:** The `224px` Facets rail collapses behind a compact `Facets (N)` toolbar button opening a left `P.Sheet`; the `400px` `BesidePanel` promotes to a full-height `P.Sheet`; the 12-col Dashboard grid collapses cleanly to 1 column (`grid-cols-1`) with `0px` horizontal overflow and `>= 16px` inputs; the `+ Add widget` / `Edit widget` modal promotes to a bottom/full `M.ResponsiveDialog` sheet.
3. **One home, one word:**
   - **Single primary home for deep telemetry exploration, LLM request tracing & dashboards:** **Explorer** (`#/explorer`).
   - **Cross-links stay 1 line / 1 button:** Attempt Inspector (`Open in Explorer →` → `#/explorer?run=<runId>&attempt=<attemptId>&source=attempt_log`), Preparing Machine (`Open in Explorer →` → `#/explorer?run=<runId>&source=prepare_log`), Dashboard chart bars (`click` → `#/explorer?source=llm_request&model=<m>&run=<r>`), Dashboard `Last 50 LLM Requests` rows (`click` → in-place `Prompt / Response` inspector + `Open in Explorer →`), and Explorer Inspector (`Attempt Diff →` / `Machine →`).
   - **Locked Magnesium vocabulary:** `Attempt`, `Verdict`, `Machine › Device`, `Attempt logs`, `LLM requests`, `Agent traces`, `Prepare logs`, `Events`, `System`; semantic tones use `6px` circular `M.Dot` / `M.Status`, `stderr` / HTTP `5xx` in `--wrong`, warnings / HTTP `429` in `--needs`, neutral `bg-muted/60` + first-`<td>` `inset 2px 0 0 var(--brand-accent)` ONLY on selected rows (**left-border = selected only**, `Tenet #6`, `REQ-065`).
4. **All 3 Screens & 7 Operational States (1:1 parity between this doc & `mockups/explorer-all-logs.html`):**
   - **Screen 1 — Explorer: Logs & Events (`#/explorer`):**
     - `M.WorkbenchBar` (`Explorer`, `Logs & Events | Dashboards` mode toggle, `M.Views` Saved View switcher + `Save view`, `Live Tail` `.mg-switch` with static `--good` dot when ON, Time Range `.mg-select` `15m..14d/All`, `Export` JSON/NDJSON).
     - Structured query bar (`attempt:189575d6`, `source:llm_request`, `model:claude-sonnet-4`, `stream:stderr`, `step:goal_2`), 7 clickable source tabs (`All | Attempt logs | LLM requests | Agent traces | Prepare logs | Events | System`), stream/level filter, interactive 24-bucket `M.Histogram`, collapsible 9-facet rail (`Source`, `Stream / Level`, `Run`, `Attempt`, `Model`, `Provider`, `Step`, `Machine`, `Outcome`), flat hairline stream (`Time`, `Source`, `Scope / Step`, `Message`), and right `M.BesidePanel`:
       - For **`llm_request` rows:** defaults to **`Prompt / Response`** tab alongside `Fields` and `Raw JSON` — displaying `M.Facts` (`Model`, `Provider`, `TTFT`, `Latency`, `Tokens (in / out / cache read)`, `Est. cost`, `HTTP status`, `Run`, `Attempt`, `Lane`), calm flat `1px` notice `"Authorization & API keys stripped before storage · Truncated at 64 KiB"` (zero colored left border), scrubbed **System & Messages**, **Tool Calls Emitted**, and **Assistant Response**.
       - For **log/trace/event/system rows:** defaults to **`Context (±20)`** tab alongside `Fields` and `Raw JSON`, with `M.Facts` and single-row header actions (`Attempt Diff →`, `+ Attempt`, `+ Job`, `Machine →`).
   - **Screen 2 — Run Workspace Attempt Inspector (`#/runs/run_triton_mm`):**
     - Attempts table with failed attempt `189575d6` selected (neutral `bg-muted/60` + `inset 2px 0 0 var(--brand-accent)` on first `<td>`); right `M.BesidePanel` showing verdict callout (`Invalid`, flat `1px` `border-wrong-edge`, zero colored left border), clickable `stepResults` (`build` Pass, `check` Pass, `goal_1` Pass, `goal_2` Fail `exit 134`), `Diff | Logs` sub-tabs showing the failing `stderr` traceback inline, and prominent **`Open in Explorer →`** jumping live to Screen 1 pre-filtered to `attempt:189575d6`.
   - **Screen 3 — Explorer: Dashboards & Live Widget Builder (`#/explorer?mode=dashboards`, Phase B):**
     - Header toolbar: Dashboard switcher `.mg-select` (`Token & LLM Request Analytics` default, `Run Reliability & Failure Triage`, `Compute & GPU Utilization`, plus custom dashboards), **`+ New dashboard`**, **`Duplicate & edit`** (on `builtin = TRUE` starter dashboards, respecting read-only guard!), **`Edit dashboard`** toggle (on custom dashboards, revealing **`+ Add widget`**, **`Save changes`**, **`Cancel`**, **`Delete dashboard`**), Time Range `.mg-select`, and quiet optional `OTLP · VictoriaLogs` status badge (Phase C enabled only).
     - Default **`Token & LLM Request Analytics`** starter dashboard:
       - Top flat `M.KpiStrip` (`Total Tokens`, `Cache Read Hit`, `Est. Spend`, `LLM p95 Latency`).
       - **`Token Usage by Model × Run`** (`colSpan: 6`, `stacked_bar`): multi-series Magnesium chart with hover tooltip + **click any model/run bar segment → drills straight into Screen 1 pre-filtered to `source:llm_request model:<m> run:<r>`**.
       - **`LLM Latency (p50 / p95) & Requests`** (`colSpan: 6`, `time_series`): multi-line p50/p95 latency & volume chart.
       - **`Last 50 LLM Requests & Responses`** (`colSpan: 12`, `stream_table`, `limit: 50`): `Time`, `Model`, `Run`, `Tokens`, `TTFT / Latency`, `Status` — clicking any row opens `M.BesidePanel` **`Prompt / Response`** inspector right in place + `Open in Explorer →`.
     - **Edit mode & `+ Add widget` / `Edit widget` modal (`M.ResponsiveDialog`):**
       - Every widget in Edit mode shows a calm flat toolbar: `Edit`, width toggle **`⅓ | ½ | Full`** (`colSpan: 4 | 6 | 12`, resizing the 12-col grid live), **`↑` / `↓`** reorder, and **`Delete`**.
       - Modal fields (zero raw `<select>` / `<input type="checkbox">`): `Title`, `Dataset` (`llm_requests | logs | attempts | events | machines`), `Metric / Aggregation` (`Sum(total_tokens) | Sum(cost_usd) | Count | p95(duration_ms) | p50(duration_ms) | Avg(ttft_ms) | Raw stream`), `Group by` (up to 2 dimensions in picker from dataset-valid allowlist), `Filter query`, `Visualization` (`stacked_bar | time_series | bar | kpi | table | stream_table`), `Width` (`⅓ (4 col) | ½ (6 col) | Full (12 col)`), plus **live `QuerySpec` JSON preview** and **live visual preview** → **`Save widget`** renders live on canvas.
   - **Edge & Error States:**
     1. `Attempt Failure (189575d6)` — failing CUDA/Triton step `goal_2` (`exit 134`, `stderr` traceback) + linked LLM calls.
     2. `Unified All Sources` — interleaved `attempt_log`, `llm_request`, `agent_trace`, `prepare_log`, `domain_event`, and `system_log` across runs & machines.
     3. `Live Tail Active` — `.mg-switch` ON, static `--good` dot (zero pulsing animation), streaming incoming lines smoothly.
     4. `Truncated / Retention Notice` — flat `1px` `M.Callout tone="needs"` (zero colored left border): `"Job log truncated at 2 MiB per-job cap (earliest 1.5 MiB + latest 512 KiB kept) · Retention 14d"` (and `"Authorization & API keys stripped before storage · Truncated at 64 KiB"` on truncated LLM exchanges).
     5. `Empty` — `M.Empty` (`"No logs match these filters"` + `Reset filters` CTA; first-run `"No logs recorded yet"`).
     6. `Error / Degraded` — flat `1px` `M.Callout tone="wrong"` (zero colored left border) with exact failure sentence + `Retry` button.
     7. `Scoped Read-Only` — run-scoped `viewer` grant hides `System` tab, restricts `Run` facet to granted runs, and disables `Save view`, `+ New dashboard`, `Duplicate & edit`, `Edit dashboard`, and `+ Add widget` with clear read-only affordance.

---

### 3.5 Clean Multi-Wave Phasing, File Plan, LOC Bounds & Cut Order

#### Wave 1 — Phase A: Durable Log/Trace + First-Class LLM Capture, `CORE_ACTIONS` & Unified Explorer (`<= 2,850` prod LOC, `<= 1,350` test LOC)

| Package / path | Single-Job Responsibility | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/telemetry/{types,redact,query,index}.ts` | Pure Sans-I/O `LogSource`/`LogStream`/`LogLevel`, hardened `scrubLogText` + recursive `scrubLlmPayload` (auth-header strip, secret redact, base64 image omit, `64 KiB` head+tail slice), query chip parser, histogram bucketing, head+tail cap math (`zod`-only, `0` I/O) | `~340` |
| `packages/core/src/api/actions.ts` | Add `logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}` (`CORE_ACTIONS` `60 → 66`), add `deferScopeToHandler: true` on `events.list` | `~230` |
| `packages/runner/src/{nats,worker}.ts` | Optional `stepId` on `RunnerLiveChunk` + emit structured `stepId` on multi-step Goal execution (`worker.ts:668-681`) | `~25` |
| `packages/harness-libfx/src/{llm-capture,harness}.ts` | Non-blocking `createLlmCaptureFetch` mounted inside `createRetryFetch` (`harness.ts:195-206`), `res.clone()` `429`/`5xx` snippet capture (`guards.ts:292`), SSE & non-SSE reassembly, `onLlmExchange` callback (`~140` LOC) | `~155` |
| `packages/control/src/record/migrations.ts` | Additive `011_telemetry_logs` (`thermite_log_streams`, `thermite_log_chunks`, `thermite_llm_requests`, `idx_thermite_events_at`, `idx_thermite_audit_at`) | `~105` |
| `packages/control/src/telemetry/{ingest,store,llm-store,gc,index}.ts` | Buffered chunk writer w/ `2 MiB` head+tail ring & pre-write scrub, fire-and-forget bounded `LlmExchangeStore` (`captureLlmPayloads`, `64 KiB` cap), SQL scoped `queryLogs`/`queryFacets`/`getLogContext`/`getAttemptLogs`/`listLlmRequests`/`getLlmRequest`, `TaskScope` retention & `2 GiB` log / `1 GiB` LLM ceiling GC | `~795` |
| `packages/control/src/{server,runtime,engine/bootstrap}.ts` | Enrich `onJobLive` (`server.ts:514-542`) w/ `attemptId`/`campaignId`/`laneId`/`jobKind`/`stepId`/`seq` + maintenance jobs, wire `LogIngestWriter` + `onLlmExchange` in `makeHarness` (`runtime.ts:1972-2032`, capturing bootstrap even with `forwardLiveEvents = false`) + `TaskScope` GC | `~170` |
| `packages/control/src/door/{handlers,rest}.ts` | Register `logs.*`, `attempts.logs` & `llm_requests.{list,get}` handlers, add `GET /v1/logs/live` SSE transport route to `REST_NON_ACTION_ALLOWLIST` with per-frame `PolicyGrant` filtering (lightweight metadata for `llm_request`) | `~205` |
| `packages/cli/src/{index,ergonomic}.ts` | Disambiguate `thermite logs query\|facets\|context\|tail` ahead of single-segment Compose `logs` (`ergonomic.ts:115,148`), add ergonomic `thermite logs tail` SSE streaming workflow (`--json` NDJSON) + `thermite attempts logs` & `thermite llm-requests list\|get` | `~115` |
| `packages/ui/src/{App.tsx,app/{api,ExplorerView,RunView}.tsx}` | Parse full Explorer deep-link query params in `App.tsx:138-141`, upgrade `ExplorerView.tsx` to `logs.{query,facets,context}` + `llm_requests.get` + 7 source tabs (`LLM requests`) + 9 facets (`Model`/`Provider`) + SSE Live Tail + `Prompt / Response` & `Context ±20` inspector, add `Diff \| Logs` sub-tabs + clickable steps + `Open in Explorer →` in `RunView.tsx` | `~640` |
| **Phase A Tests** | Pure Sans-I/O scrub/`scrubLlmPayload`/query/cap tests, `createLlmCaptureFetch` SSE + `429`/`5xx` retry + bootstrap capture tests, PG 18 & PGlite migration/query/head+tail/GC tests, `PolicyGrant` cross-run/scoped/`run_worker` adversarial proofs, REST/MCP/CLI parity, `< 100 ms` `100k`-line benchmark, Playwright `1440px`/`390px` Light/Dark | `~1,250` |
| **Phase A Total (est.)** | **Prod: `~2,780` (`bound <= 2,850`) · Tests: `~1,250` (`bound <= 1,350`)** *(incl. `~350` LLM capture/storage/scrubbing + `~150` `llm_requests` actions/CLI + `~80` UI Prompt/Response inspector)* | **`~4,030`** |

#### Wave 2 — Phase B: `analytics.query` (`QuerySpec`), `<M.Chart>` (`chart.js` MIT), Saved Views & Editable Dashboards (`<= 2,300` prod LOC, `<= 1,100` test LOC)

| Package / path | Single-Job Responsibility | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/telemetry/{analytics,dashboards}.ts` + `packages/core/src/api/actions.ts` | Pure Sans-I/O `QuerySpecSchema`, `DashboardSpecSchema`, `WidgetSpecSchema`, `explorer.{views,dashboards}_{list,save,delete}` & **`analytics.query`** (`POST /v1/analytics/query`, `CORE_ACTIONS` `66 → 73`) | `~340` |
| `packages/control/src/record/migrations.ts` | Additive `012_explorer_views_dashboards` (`thermite_explorer_views`, `thermite_explorer_dashboards`, `thermite_metric_samples`) | `~55` |
| `packages/control/src/telemetry/analytics.ts` | Allowlisted 5-dataset parameterized `QuerySpec` SQL compiler (zero dynamic SQL identifiers, fixed internal aliases `g0..g2`/`m0..m5`, exact integer `timeBucketSec`, `percentile_cont(0.50\|0.95)`, mandatory SQL `PolicyGrant` scoping) | `~360` |
| `packages/control/src/telemetry/{views,metrics}.ts` + `packages/control/src/door/handlers.ts` | Views/dashboards CRUD + 3 `builtin = TRUE` starter dashboards (`Token & LLM Request Analytics`, `Run Reliability & Failure Triage`, `Compute & GPU Utilization`), 1-min rollup writer (`machine.heartbeat` & `usage.recorded`), `30d` metric GC, scoped & `builtin` mutation guards | `~355` |
| `packages/design-system/src/charts/{Chart,theme,index}.ts` + `package.json` | Thin product-agnostic `<M.Chart>` wrapper over tree-shaken `chart.js@^4.6.2` (`MIT`, optional peer dep, `0` `@thermite/*` imports), OKLCH `getComputedStyle` + `MutationObserver`, `animation: false`, exact `onSegmentClick` drill-down (`@iammrduncan/magnesium/charts`) | `~250` |
| `packages/ui/src/app/{ExplorerView,ExplorerDashboards,WidgetBuilderDialog}.tsx` | Wire unused `M.Views` (`explorer.tsx:118-167`), `Logs & Events \| Dashboards` switcher, lazy-loaded `<M.Chart>`, declarative 12-col CSS grid (`colSpan: 4 \| 6 \| 12`), `+ New dashboard` / `Duplicate & edit` / `Edit dashboard` / `⅓ \| ½ \| Full` / `↑ ↓` reorder / delete, `+ Add widget` / `Edit widget` `M.ResponsiveDialog` w/ live `QuerySpec` & visual preview, bar click-to-drill-down & in-place `Prompt / Response` inspector | `~850` |
| **Phase B Tests** | `QuerySpec` allowlist & SQL-injection adversarial tests across all 5 datasets, PGlite + PG 18 `SUM`/`p50`/`p95`/time-bucket tests, views/dashboards CRUD + scope + `builtin = TRUE` `403` guards, `<M.Chart>` Magnesium isolation (`check:design` & `check:boundaries`), Playwright `1440px`/`390px` Light/Dark authoring/resize/reorder/drill-down checks | `~1,050` |
| **Phase B Total (est.)** | **Prod: `~2,210` (`bound <= 2,300`) · Tests: `~1,050` (`bound <= 1,100`)** *(incl. `~550` `QuerySpec` engine + `~250` `<M.Chart>` + `~850` Widget Builder/Editor)* | **`~3,260`** |

#### Wave 3 — Phase C (Optional Plugin): `PluginApi.telemetry`, `plugins/observability-otel` & Victoria Compose Profile (`<= 950` prod LOC, `<= 450` test LOC)

| Package / path | Single-Job Responsibility | Est. LOC |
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
- **Cut order if LOC bound is pressured:**
  - *Phase A:* Drop `thermite_audit` union into `system_log` and CLI `thermite logs tail` SSE shortcut first; keep full PG 18 chunked log capture + `thermite_llm_requests` capture (`createLlmCaptureFetch` + `scrubLlmPayload`), `server.ts:514-542` correlation fix, `logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}`, `PolicyGrant` SQL scoping, unified Explorer w/ `Prompt / Response` inspector, and Attempt Inspector `Diff | Logs` + `Open in Explorer →`.
  - *Phase B:* Drop optional drag-reorder handle first (keep `↑ ↓` keyboard reorder + `⅓ | ½ | Full` width resize + `+ New dashboard` / `Duplicate & edit` / `+ Add widget` dialog + `analytics.query` + `<M.Chart>` + 3 starter dashboards + `M.Views`).
  - *Phase C:* Drop `registerQueryBackend` external query delegation first; keep `registerSink` + zero-dep `plugins/observability-otel` OTLP/HTTP export + Apache-2.0 Victoria Compose overlay.

---

## 4. Checklist (Gate 6 Verification Matrix)

**M1. Pure Sans-I/O Contracts, Schema, SQL Injection & Adversarial `PolicyGrant` Tests (`< 2 s`)**
- [x] Pure Sans-I/O tests (`packages/core/tests/telemetry.test.ts`): `scrubLogText` & `scrubLlmPayload` strip `Authorization`/`x-api-key`/`cookie` headers, redact `Bearer`, `thm_*`, `hf_*`, `sk-*`, `ghp_*`, `AKIA*`, JWTs, PEM keys, NATS `S...` seeds, URL `user:pass@`, and sensitive JSON keys, omit base64 images to `"[image omitted: <N> bytes]"`, and apply `64 KiB` head+tail message slicing cleanly; log head+tail cap preserves earliest `1.5 MiB` + latest `512 KiB`; query chip parser handles quotes & `-key:value` exclusions safely; `npm run check:boundaries` proves `packages/core/src/telemetry/` imports only `zod`.
- [ ] `011_telemetry_logs` (incl. `thermite_llm_requests` + `total_tokens` generated column) and Phase B `012_explorer_views_dashboards` migrate cleanly and re-run idempotently on **both** `@electric-sql/pglite` (`npm test` & `dev:portal`) AND real PostgreSQL 18 (`pgvector/pgvector:0.8.7-pg18-trixie` in CI) without touching `thermite_events` boot replay.
- [ ] `analytics.query` (`QuerySpec`) allowlist & SQL-injection test suite (`packages/control/tests/analytics-query.test.ts`): verifies all 3 worked examples (`SUM(total_tokens) GROUP BY model, run_id`, `percentile_cont(0.50)` / `percentile_cont(0.95)` + exact integer `timeBucketSec`, and `attempts` / `logs` / `events` / `machines` datasets) live on PGlite & PG 18; rejects SQL-injection payloads in `alias`, `field`, `groupBy`, `orderBy`, and cross-dataset mismatched dimensions/fields with `400 VALIDATION_ERROR`; proves zero user strings ever enter compiled SQL text.
- [ ] Adversarial `PolicyGrant` contract suite (`packages/control/tests/logs-security.test.ts`): `run_worker` & `run_advisor` receive `403 FORBIDDEN` across `logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}`, `analytics.query`, `explorer.*`, and `GET /v1/logs/live`; run-scoped AND **campaign-only-scoped** tokens receive `200` on authorized `attempts.logs` / `llm_requests.{list,get}` / `analytics.query` / `logs.{query,facets}` and `403` on unauthorized/unknown IDs; scoped tokens receive `0` cross-run rows, `0` `run_id IS NULL` system/audit/shared-machine rows, `403` on out-of-scope `logs.context`/`llm_requests.get`, and **`403` when attempting to overwrite/delete workspace-wide (`scope_* IS NULL`) or out-of-scope saved views/dashboards**; `builtin = TRUE` starter dashboards reject `explorer.dashboards_delete` and in-place overwrite with **`403`**; `viewer` receives `403` on view/dashboard mutations; `thermite_audit` rows require unscoped `settings:read`; `viaWebPairing` is rejected `403` on destructive retention reductions and `captureLlmPayloads: "full"` escalation.
- [ ] Single Action Surface & CLI dispatch parity verified across REST (`/v1/logs?exclude=stream:stdout`, `/v1/logs/facets`, `/v1/logs/:id/context`, `/v1/runs/:runId/attempts/:attemptId/logs`, `/v1/llm-requests`, `/v1/llm-requests/:requestId`, `POST /v1/analytics/query`), policy-filtered MCP (`tools/list` + `tools/call`), `ThermiteClient`, CLI (`thermite logs query --exclude stream:stdout` routes to `logs.query` AND `thermite logs control --dry-run` still routes to Compose; `thermite attempts logs`; `thermite llm-requests list|get`; `thermite analytics query`; explicit Phase B `thermite explorer views|view-save|dashboards|dashboard-save|...`), `/v1/catalog.json`, OpenAPI, and `node scripts/generate-api-docs.mjs --check`.

**M2. End-to-End Pipelines, Empirical Benchmarks & Isolation Proofs**
- [x] End-to-end log & LLM capture persistence test: multi-step Goal attempt job (`build` → `check` → `goal_1` → failing `goal_2` `exit 134`) + `prepare_runtime` + `self_test:` maintenance job + Teacher bootstrap (`forwardLiveEvents = false`) + worker turn w/ `429` retry + Anthropic & OpenAI SSE calls + non-SSE error response flow through `onJobLive` & `createLlmCaptureFetch` → PostgreSQL; Control restarts (`RunLiveBuffer` cleared); `attempts.logs`, `logs.query`, and `llm_requests.{list,get}` return full scrubbed stdout/stderr, `stepId`, `Context ±20`, and scrubbed `Prompt / Response` (`0` auth headers stored, `429` retry error preserved via `res.clone()`).
- [x] Payload mode, head+tail truncation & retention GC tests: `5 MiB` synthetic job output triggers `truncated: true` within `2 MiB` stored (`1.5 MiB` head + marker + `512 KiB` tail); `200 KiB` LLM prompt/response under `"truncated"` stores `<= 64 KiB`/side with `request_truncated = TRUE`, under `"metadata_only"` stores `NULL` bodies, under `"full"` caps at `1 MiB`/side; retention GC prunes expired completed runs for both `thermite_log_streams` and `thermite_llm_requests` without touching active `running` runs and enforces `maxTotalLogBytes` (`2 GiB`) and `maxTotalLlmBytes` (`1 GiB`) watermarks.
- [ ] **Empirical benchmark gates (recorded honestly in `## What the build changed`):**
  - `100,000` log lines (`~400` chunks) + `50,000` `thermite_llm_requests` rows on real PostgreSQL 18: `attempts.logs` p95 `< 15 ms`, scoped `logs.query` + FTS p95 **`< 100 ms`**, `logs.facets` + 24-bucket histogram p95 **`< 100 ms`**, `analytics.query` (`SUM(total_tokens) GROUP BY model, run_id` and `p95(duration_ms)` time-bucketed) p95 **`< 100 ms`**.
  - Sustained `1,000 lines/s` job streaming + concurrent LLM SSE capture across Control: **`< 5%`** Control CPU/RSS overhead vs. baseline, `0 ms` streaming TTFT added, `0 ms` `ControlRecord.dispatch()` lock stall.
- [ ] *(Phase C)* Disabled `plugins/observability-otel` proves `0` tables, `0` timers, `0` sockets, `0` UI bundle bytes; enabled plugin passes mock OTLP/HTTP receiver batching (logs + metrics + LLM GenAI spans), SSRF blocklist, `isOwnerSessionAuth` sealed header storage, and `scripts/checks/plugin-ui-css.mjs`.

**M3. Real Browser Visual Craft, Design System Isolation, Repo Checks & Docs**
- [ ] `@iammrduncan/magnesium/charts` isolation verified: `npm run check:design` & `npm run check:boundaries` pass with `0` `@thermite/*` imports in `packages/design-system`, `packages/ui` imports charts strictly via `@iammrduncan/magnesium/charts` (lazy chunk verified absent from Home/Runs initial bundle in Vite build manifest), `chart.js` Light/Dark OKLCH re-theming works live without page reload.
- [ ] Real headless Chromium Playwright inspection against live `scripts/dev-portal.mjs` at **`1440×900` AND `390×844`** in **Light AND Dark** modes across Screen 1 (Explorer Logs & Events + `LLM requests` tab + `Prompt / Response` inspector + `Model`/`Provider` facets + all states), Screen 2 (Run Workspace Attempt Inspector `Diff | Logs` + live `Open in Explorer →` deep-link), and Screen 3 (Phase B `Token & LLM Request Analytics` + stacked bar click-to-drill-down + `Last 50 LLM Requests` in-place `Prompt / Response` inspector + `Duplicate & edit` + `+ New dashboard` + `+ Add widget` live preview & canvas render + `⅓ | ½ | Full` resize + `↑ ↓` reorder + delete): assert `0` console errors, `0` page errors, `0` failed requests, `0px` horizontal overflow, `>= 16px` mobile inputs, neutral selected row (`!= --brand-accent-tint`), and left-border = selected only (`0` colored left borders on static callouts/cards).
- [x] Full local repo pipeline passes: `npm run check -- --all` (`typecheck`, Biome `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `test`, `build:ui`, `check:plugin-css`), `node scripts/checks/public.mjs --untracked` (`0` hits), `bash -n setup.sh deploy/thermite && sh -n join.sh`.
- [ ] Same-commit docs updated: regenerate `docs/reference/api-mcp-cli.md` (`npm run docs:generate`), update `CREDITS.md` (§1.4 verified table incl. `Chart.js`), update `docs/plan/v1/requirements.md` (`REQ-087`–`REQ-090`), and update `docs/v1-quickstart.md` / `packages/ui/src/portal/docs-catalog.ts`.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Trigger a real failing candidate attempt on a live runner, open the failed attempt in Run Workspace (`Attempts` → `Logs` tab), verify the exact `stderr` failure lines render inline, click `Open in Explorer →`, switch to `LLM requests` and inspect the scrubbed `Prompt / Response` for the turn that proposed the attempt, restart `thermite-control`, reload `#/explorer`, and confirm both attempt logs and LLM requests survive restart cleanly.
- [ ] Open Explorer **Dashboards** on desktop (`1440px`) and phone (`390px`) in Light and Dark modes: inspect `Token & LLM Request Analytics`, click a model/run bar to verify drill-down into Screen 1, click a row in `Last 50 LLM Requests & Responses` to inspect its prompt/response in place, then click `Duplicate & edit` → `+ Add widget` → resize `⅓ | ½ | Full` → reorder → save and reload to confirm persistence.
- [ ] *(Phase C, if enabled)* Enable `plugins/observability-otel` in **Setup › Plugins**, point it at an external OTLP endpoint (e.g. `--profile observability-victoria` or BYO LGTM), confirm logs/metrics/LLM spans arrive externally, then disable the plugin and confirm `0` leftover UI chrome or background traffic.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

Zero production code will be written until the owner locks these 5 open calls and signs off below:

1. **Core observability architecture — Hybrid PG 18 + Native Explorer + Optional OTLP/Victoria Plugin (Option D) vs. Embedded LGTM (`Grafana` + `Loki` + `Prometheus` + `Alloy`)?**  
   *Recommended default:* **Option D (Hybrid)** — Core PG 18 chunked log/trace + `thermite_llm_requests` store (`0` extra containers, Apache-2.0 clean, `100%` PGlite/`dev:portal` parity, strict SQL `PolicyGrant` scoping) + Native Magnesium Explorer & Editable Dashboards + optional Phase C `PluginApi.telemetry` (`plugins/observability-otel` + opt-in Apache-2.0 VictoriaLogs/VictoriaMetrics Compose profile & BYO Grafana OTLP docs). *(Alternative: embed headless Loki + Prometheus or full LGTM in Compose — introduces AGPL-3.0, `+2–4` containers, `~650–960 MB` images, broken Grafana OSS per-run `PolicyGrant` isolation, and breaks zero-container `dev:portal`.)*
2. **Charting library & dashboard layout grid — `chart.js@^4.6.2` (`MIT`) in `@iammrduncan/magnesium/charts` + declarative 12-col CSS grid (`colSpan: 4 | 6 | 12`) vs. `echarts` / `recharts` / `react-grid-layout`?**  
   *Recommended default:* **`chart.js@^4.6.2` (`MIT`, `~45–55 KB` gz tree-shaken, lazy-loaded, native OKLCH via `@kurkle/color@0.6+`, zero `react-chartjs-2`) + zero-dep declarative 12-col CSS grid (`⅓ | ½ | Full` + `↑ ↓` reorder)** — cleanest OKLCH parity, `0 KB` initial bundle outside Dashboards, `60fps` Canvas rendering, clean `390px` 1-col stacking, and trivial JSON authoring for CLI/MCP. *(Alternative: `echarts@6.1.0` Apache-2.0 for heavier brush/heatmap charts at ~3× bundle cost + OKLCH shim, or `react-grid-layout@2.4.0` MIT for freeform `(x, y, w, h)` canvas dragging at the cost of mobile/hairline ergonomics.)*
3. **Default LLM payload capture mode & retention caps (`observability.*` settings)?**  
   *Recommended default:* **`observability.captureLlmPayloads: "truncated"` (`64 KiB` per side, auth/API-key/cookie headers stripped, secrets redacted, base64 images omitted)** alongside **`14 days` retention**, **`2 MiB` per-job log cap (`1.5 MiB` head + `512 KiB` rolling tail)**, **`2 GiB` log ceiling**, and **`1 GiB` LLM request ceiling** (all configurable via `settings.update`; never deleting active `running` runs). *(Alternative: `"metadata_only"` default for minimal disk/privacy footprint until operators explicitly opt into `"truncated"` or `"full"`.)*
4. **Build sequencing — Phase A only first, Phase A + Phase B back-to-back, or all three (A + B + C)?**  
   *Recommended default:* **Approve Phase A + Phase B back-to-back (build & verify Phase A first, then Phase B immediately), keeping Phase C as an approved follow-up wave** — immediately fixes attempt-log diagnosis (`189575d6...`) + scrubbed LLM tracing and delivers slice-and-dice editable Dashboards in Explorer without delaying Core on external OTLP containers. *(Alternative: Phase A only first, deferring `analytics.query` & Editable Dashboards to a separate Gate 5 review.)*
5. **Persist structured agent harness turns (`agent_trace`) & ship dedicated `attempts.logs` + `llm_requests.{list,get}` actions alongside unified `logs.query`?**  
   *Recommended default:* **Yes to both** — persist structured `agent_trace` turns (capped at `256 KiB`/turn, solving `thermite_harness_journal`'s opaque `BYTEA` unsearchability) and ship dedicated `attempts.logs` (`GET /v1/runs/:runId/attempts/:attemptId/logs`) + `llm_requests.{list,get}` alongside unified `logs.query`, giving Run Workspace, Prompt/Response Inspector, MCP agents, and CLI ergonomic endpoints under `deferScopeToHandler: true` + `evalRunPolicy`. *(Alternative: keep `agent_trace` ephemeral in `RunLiveBuffer` and route all reads through `logs.query` only.)*

- **Owner Sign-Off:** `[x] Approved to build (Phase A)` — Owner: `Owner` · Date: `2026-12-07` · Decisions locked: Wave 2 directive approves Phase A (`REQ-087`–`REQ-088`: Option D Core PG 18 chunked log/trace + `thermite_llm_requests` store sequenced as `012_telemetry_logs` per [`goal-audit-20261206.md`](_completed/goal-audit-20261206.md) §3.5, `observability.captureLlmPayloads: "truncated"` `64 KiB`/side default, `14d` retention, `2 MiB`/job head+tail cap, persisted `agent_trace` + dedicated `attempts.logs` & `llm_requests.{list,get}`, unified Explorer & Attempt Inspector). Phase B (`REQ-089`) and Phase C (`REQ-090`) remain follow-up waves pending separate build approval.

---

## What the build changed

*Fill during Gate 6 close-out before `git mv` to `docs/plan/v1/phases/_completed/explorer-all-logs.md` (and `git mv docs/plan/v1/mockups/explorer-all-logs.html docs/plan/v1/mockups/_completed/explorer-all-logs.html`).*
- **Plan vs. built deltas (Wave 2 — Phase A · `REQ-087`–`REQ-088`, `2026-12-07`):**
  - Sequenced Phase A migration cleanly as `012_telemetry_logs` immediately after `011_git_credentials` (`CONTROL_TABLES`: `23 → 27`, matching [`goal-audit-20261206.md`](_completed/goal-audit-20261206.md) §3.5; exact idempotent DDL, zero `pg_trgm` on `thermite_log_chunks`, zero `SET COMPRESSION lz4`).
  - Shipped all Phase A surfaces: pure Sans-I/O `packages/core/src/telemetry/` (`zod`-only), `CORE_ACTIONS` `60 → 66` (`logs.{query,facets,context}`, `attempts.logs`, `llm_requests.{list,get}` + `deferScopeToHandler: true` on `events.list`), `GET /v1/logs/live` SSE transport route, `packages/runner/src/{nats,worker}.ts` structured `stepId`, `packages/harness-libfx/src/llm-capture.ts` (`createLlmCaptureFetch` mounted inside `createRetryFetch` capturing `429`/`5xx` via `res.clone()` + unconditional `onLlmExchange` including `forwardLiveEvents = false` Teacher bootstrap), `packages/control/src/telemetry/{ingest,store,llm-store,gc,index}.ts` + Control server/runtime/bootstrap/Door wiring + `scripts/dev-portal.mjs` telemetry seeding, CLI `thermite logs query|facets|context|tail` namespace disambiguation preserving Compose `thermite logs`, upgraded Explorer (`7` source tabs, `9` facets, `Prompt / Response` & `Context ±20` inspectors, SSE Live Tail), and Attempt Inspector `Diff | Logs` + clickable step filter + `Open in Explorer →`.
  - Independent verification checks passed (`2026-12-07`): `npm run check -- --all` (`typecheck` 18/18, Biome 540 files / 0 errors, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `752` tests / `107` suites / `750` pass / `0` fail / `2` PG18-env skipped, `build:ui` 2860 modules, `check:plugin-css`), `generate-api-docs.mjs --check`, `node scripts/checks/public.mjs --untracked` (`1200` files, `0` hits), `bash -n setup.sh deploy/thermite && sh -n join.sh`, live `dev-portal.mjs` smoke, and headless Chromium Playwright `24/24` (`1440×900` & `390×844` × Light / Dark / `theme-dracula`: `0` console/page/network errors, `0px` horizontal overflow, `>= 16px` mobile inputs, `0` static left-border violations).
- **Actual LOC vs. bound:**
  - Combined Wave 2 (`git-credentials` Wave 1 + `explorer-all-logs` Phase A): `+15,477 / -2,789` (net `+12,688`) prod LOC; `+8,291 / -16` (net `+8,275`) test LOC.
  - Phase A telemetry & shared wiring subset: `+12,155 / -2,682` (net `+9,473`) prod LOC (exceeds `<= 2,850` draft estimate due to full PG/PGlite query/facets/context/attempt-logs/LLM SQL store, head+tail ingest ring, harness SSE/non-SSE capture reassembler, and `ExplorerView.tsx` server-backed rebuild) and `+5,679 / -16` (net `+5,663`) test LOC (exceeds `<= 1,350` bound due to full Sans-I/O, harness capture, store/GC, adversarial `PolicyGrant`, CLI, and UI test suites).
- **Not tested / follow-ups:**
  - Real containerized PostgreSQL 18 `100,000`-line / `50,000`-LLM-row `< 100 ms` p95 & `1,000 lines/s` sustained throughput benchmarks (M2, CI PG 18).
  - Phase B (`REQ-089`: `014_explorer_views_dashboards`, `analytics.query`, `<M.Chart>` / `chart.js`, Saved Views, Editable Dashboards) and Phase C (`REQ-090`: `PluginApi.telemetry`, `plugins/observability-otel`, Victoria Compose profile) remain pending separate approval/waves.
  - Owner Human Checks pending before moving phase doc & mockup to `_completed/`.
