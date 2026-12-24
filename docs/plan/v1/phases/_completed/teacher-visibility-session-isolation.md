# Teacher & Advisor Session Isolation, Live WIP Diagnostics, and Persisted Agent-Trace Hydration

**Track:** `Feature / Plugin`  
**Status:** `Completed (Archived — Gate 6 Closed)`  
**Intake (Gate 1):** Owner live-run investigation (`2026-12-18`) · Sequenced with [`web-plugin.md`](web-plugin.md) (`/grill-me` `2026-12-20`) · Shipped as `REQ-131`–`REQ-133` in [`requirements.md`](../../requirements.md) §5.30 (draft IDs `REQ-126`–`REQ-128`; refines `REQ-011`, `REQ-055`, `REQ-087`, `REQ-111`, `REQ-115`) · Wave / Goal `v1.1 / Advisor Reliability & Trace Visibility`  
**UX Mockup (Gate 4):** Combined real-app preview at `docs/plan/v1/mockups/_completed/web-plugin/` (covering cohesive `Teacher` trace hydration, `web_*`/`kb_*` tool labels, `Run Teacher` trigger, and `Setup › Web` / `Campaign › Advanced › Web` via `npm run ui:mockup` on `:5175`) · **LOC bound:** `<= 780` prod LOC + `<= 650` test LOC

- **Isolated single-shot advisor sessions (`~15×–25×` lower Teacher token burn):** Give every `teacher`, `reviewer`, `auditor`, and `combiner` invocation a unique per-round `sessionId` backed by `createInMemoryPersistence()` instead of colliding on one PostgreSQL `thermite_harness_journal` session across days — stopping multi-day `274k–364k` input-token accumulation and unbounded PG journal bloat.
- **Full Teacher & specialist tool-call history in Live Trace (surviving restarts & lane churn):** Hydrate the `Agent` view lazily per selected lane from persisted `agent_trace` via existing `logs.query` (`runs:read`), protect specialist turns from worker eviction in `RunLiveBuffer`, and merge `advisor.completed` directives/findings directly into the matching advisor turn so one Teacher round renders as one cohesive turn (tool calls → prose → directives) instead of directives-only cards.
- **WIP-aware Teacher worktree & read-only attempt/preview diagnostics:** Check out the active lane's live `wipCommitRef` (explicitly labeled in Teacher's prompt) while keeping `reviewer`/`auditor` strictly pinned to the immutable submitted `targetAttempt.commitRef`, and wire existing read-only `list_attempts` / `read_attempt_diff` / `read_attempt_logs` plus bounded `read_wip_diff` and `read_lane_preview_logs` under the existing Hidden-Evidence Wall (`excludeHiddenSteps: true`).

**What prompted this:**
> *"Unlike `lane-1` agent view where I see agent activity, tool calls, etc., on `Teacher` I only see the directives card. Is it actually doing work and research, or is it just operating over what it sees on `lane-1`?"*  
> Investigation of a live multi-day Goal campaign confirmed Teacher *was* actively calling `read_file`, `search_files`, `kb_read`, `kb_write`, and `list_ideas` (`193` rounds / `1,014` LLM calls / `3,373` `agent_trace` chunks), but surfaced three interlocked root causes: (1) Control restarts and shared-run `RunLiveBuffer` eviction wipe advisor tool calls while `RunView` only replays `advisor.completed` directives; (2) every hourly Teacher wakeup collided on the exact same PG `sessionId`, re-sending `241+` stale messages (`274k–364k` input tokens/call; `~1.0M–1.8M` input tokens per 25-second round); and (3) Teacher's read-only worktree checked out the older submitted attempt instead of the worker's live WIP draft and lacked `read_attempt_diff` / `read_attempt_logs` / `read_wip_diff` diagnostic tools.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` — satisfies [`README.md`](../../README.md) §1 and [`decisions.md`](../../decisions.md) §1 Rules 1 and 3:
1. **Every run needs it:** Advisors (`teacher`, `reviewer`, `auditor`, `combiner`), `RunLiveBuffer`, `agent_trace` persistence, and the Run Workspace `LiveTracePanel` (`Agent` / `Events` views) are built-in Core run infrastructure across all three campaign modes (`hill_climb`, `goal`, `research`).
2. **External Teacher research tools & lifecycle hooks live in companion phase [`web-plugin.md`](web-plugin.md):** Per `/grill-me` (`2026-12-20`), this phase ships first as **Part 1 of 3** (fixing Teacher's 170k-token colliding sessions, WIP visibility, and UI trace hydration), immediately followed by bundled default-on `web` plugin (`REQ-129`–`REQ-132`) and Teacher loop triggers / Core `t.registerHook` (`REQ-133`–`REQ-134`). `AGENT_TOOL_LABELS` includes workspace, KB, idea, inspection, advisor, and `web_*`/`request_research` labels cleanly.

- **Smallest `PluginApi` hook needed:** `None` (`plugin-breaks.json` remains `[]`, `minThermite` unchanged, `0` new `CORE_ACTIONS`, `0` new `PLUGIN_UI_SLOTS`).
- **Idle cost when unused:** `0` background processes, `0` new timers, `0` new SQL tables or migrations, `0` new Runner daemon changes (**Control + UI only**). Per-lane `logs.query` hydration fires lazily only when a user opens a run/lane in the UI; in-memory `RunLiveBuffer` keeps its existing `256 KiB` / `25` turns per-run ceiling.

---

## 1. Research & prior art (Gate 2)

### 1.1 Verified Root Causes in Thermite Today

Direct inspection of `packages/{core,control,harness-libfx,ui}` and live multi-day Goal-campaign telemetry (generalized metrics below) verified **four interlocked defects**:

| ID | Exact Code Location | Verified Defect | Observed Impact |
| --- | --- | --- | --- |
| **T1** | [`packages/control/src/runtime.ts:8063`](../../../../../packages/control/src/runtime.ts#L8063), [`:8536`](../../../../../packages/control/src/runtime.ts#L8536), [`packages/control/src/engine/advisors.ts:1077`](../../../../../packages/control/src/engine/advisors.ts#L1077), [`:1137`](../../../../../packages/control/src/engine/advisors.ts#L1137), [`:1201`](../../../../../packages/control/src/engine/advisors.ts#L1201), [`packages/control/src/runtime.ts:3863`](../../../../../packages/control/src/runtime.ts#L3863) | `runAdvisorForEffect` instantiates a fresh `createAdvisorRunner(...)` on every advisor effect, resetting `let seq = 0`. `execAdvisorSession` computes `sessionId: safeSid(run.runId, sessionTag, String(++seq))`. For periodic Teacher (`attemptId === undefined`), `resolveModel` increments `seq` to `1` and `openSession` always produces `<runId>-teacher-1-2`; for lane-targeted Teacher (`attemptId` set), it always produces `<runId>-teacher-1-1`; `combiner`, `reviewer`, and `auditor` likewise collide on `-2` / `-1`. `makeHarness` defaults to `createPgHarnessPersistence(sql, spec.sessionId)` (and `thermite_harness_journal` / `thermite_harness_checkpoints` have no GC pass in [`telemetry/gc.ts`](../../../../../packages/control/src/telemetry/gc.ts)). | Every hourly Teacher wakeup reloads the entire multi-day PG session history (`241+` messages). Observed field run burned **`274k–364k` input tokens per LLM call** (`~1.0M–1.8M` input tokens per 25-second hourly round for `~1k` output tokens), with stale pre-frontier history drowning fresh diagnostics and growing PG journal tables unboundedly. |
| **T2** | [`packages/ui/src/app/RunView.tsx:4053-4077`](../../../../../packages/ui/src/app/RunView.tsx#L4053-L4077), [`packages/ui/src/app/useRunLiveStream.ts:150-199`](../../../../../packages/ui/src/app/useRunLiveStream.ts#L150-L199), [`packages/control/src/engine/live-buffer.ts:4-7,210-243`](../../../../../packages/control/src/engine/live-buffer.ts#L4-L7), [`packages/control/src/runtime.ts:3714-3793`](../../../../../packages/control/src/runtime.ts#L3714-L3793) | `RunView` hydrates `LiveTracePanel` strictly from `events.list({ runId, limit: 80 })` + the SSE `snapshot` from in-memory `RunLiveBuffer` (`25` turns / `256 KiB` per run, FIFO-evicted across *all* lanes together, wiped on every Control restart). It **never** queries persisted `agent_trace` via `logs.query`, even though `recordHarnessTraceEvent` already persists every worker & advisor `tool_start`, `tool_end`, reasoning, prose, and `turn_end` into `thermite_log_chunks` (`source = 'agent_trace'`). Additionally, `recordHarnessTraceEvent` omits `model_usage`, `callId`, and `durationMs`. | After any Control restart or once `lane-1` rotates `25` turns / `256 KiB` in `RunLiveBuffer`, every historical Teacher/Reviewer/Auditor round loses all tool calls, reasoning, and prose in the `Agent` tab — leaving only `advisor.completed` domain events (`3 directives`, `steps: []`). Operators think Teacher is doing no research even when thousands of `agent_trace` chunks exist in Explorer. |
| **T3** | [`packages/ui/src/app/agentThreadReducer.ts:2140-2218`](../../../../../packages/ui/src/app/agentThreadReducer.ts#L2140-L2218), [`packages/ui/src/app/AgentThreadView.tsx:48-122,326-432`](../../../../../packages/ui/src/app/AgentThreadView.tsx#L48-L122) | One advisor round emits **three separate entries** in the `Teacher` thread: (1) live harness turn at `t0` (tool calls + summary prose), (2) live `advisor.completed` summary milestone (`Teacher completed · 3 directives`) at `t1`, and (3) persisted domain `advisor.completed` full turn (`teacher · 3 directives` + bulleted directives) at `t1 + ~200ms`. Because the tall directives card sorts *last* and `AgentThreadView` anchors at the bottom (`defaultScrollPosition="end"`), narrow panes (`390px` inspector drawer) show only the directives block while pushing the live tool-call turn above the fold. Also `WORKER_TOOL_LABELS` only covers 7 worker-submission tools, leaving `read_file`/`search_files`/`kb_*`/`*_idea`/`submit_advisor_output` with generic `Ran <tool>` rows. | Even immediately after a fresh Teacher round (before restart/eviction), opening the `Teacher` tab lands on a screen-filling bulleted directives block with no visible tool calls unless the user knows to scroll up past a redundant milestone row. |
| **T4** | [`packages/control/src/runtime.ts:3528-3560`](../../../../../packages/control/src/runtime.ts#L3528-L3560), [`packages/control/src/engine/advisors.ts:1252-1300,1525-1571`](../../../../../packages/control/src/engine/advisors.ts#L1252-L1300), [`packages/control/src/engine/scheduler.ts:2105-2259`](../../../../../packages/control/src/engine/scheduler.ts#L2105-L2259) | `makeAdvisorExtras.buildWorkspaceTools` always checks out `targetAttempt.commitRef` (the last submitted, non-aborted attempt) and never states the checked-out commit ref in Teacher's prompt. Meanwhile, workers already receive `buildAttemptInspectionTools` (`list_attempts`, `read_attempt_diff`, `read_attempt_logs` with `excludeHiddenSteps: true` at `scheduler.ts:2105-2259`), yet `advisors.ts` does not pass them to `teacher`/`reviewer`/`auditor`, nor expose bounded live WIP diffs or recent `worker_preview` logs. | While a worker iterates in a persistent WIP draft (`draft/<laneId>`) and runs a long preview, Teacher inspects the older submitted commit, reads already-fixed code, cannot inspect an aborted attempt's diff/logs or the live draft diff, and emits hedged directives warning about already-resolved bugs. |

### 1.2 Prior Art & Existing Thermite Primitives Reused

- **Existing `createInMemoryPersistence()` in `@thermite/harness-libfx`:** Already implemented at [`packages/harness-libfx/src/index.ts:18`](../../../../../packages/harness-libfx/src/index.ts#L18) and used in production for one-shot `judge_generator` sessions in [`packages/control/src/engine/dynamic-hidden.ts:10,197`](../../../../../packages/control/src/engine/dynamic-hidden.ts#L197) — zero new persistence code needed.
- **Existing `logs.query` (`CORE_ACTIONS`) & `TelemetryStore.queryLogs`:** Already supports `runId`, `sources: ["agent_trace"]`, `laneId`, `order: "desc"`, `limit` (up to `500`), cursor pagination (`nextCursor`), and `PolicyGrant` (`runs:read` + scoped `runIds`/`campaignIds`) at [`packages/core/src/api/actions.ts:2997`](../../../../../packages/core/src/api/actions.ts#L2997) and [`packages/control/src/telemetry/store.ts:1580`](../../../../../packages/control/src/telemetry/store.ts#L1580).
- **Existing `buildAttemptInspectionTools` & `readAttemptDiff`/`readAttemptLogs`:** Already implemented at [`packages/control/src/engine/scheduler.ts:2105-2259`](../../../../../packages/control/src/engine/scheduler.ts#L2105-L2259) and [`packages/control/src/runtime.ts:4162-4196`](../../../../../packages/control/src/runtime.ts#L4162-L4196) with `resolveAttemptIdPrefix` and `excludeHiddenSteps: true` — currently wired to 4 worker/research/synthesis loops, simply omitted from `advisors.ts`.
- **Existing `@iammrduncan/magnesium/chat` `TraceSteps`:** Already supports `ToolLabelSpec` (icon, doing/done/failed labels, gist extractor), `durationMs`, folded reasoning, and `maxOutputChars` at [`packages/design-system/src/chat/trace-steps.tsx:33-39,100-240`](../../../../../packages/design-system/src/chat/trace-steps.tsx#L100-L240) — `0 LOC` changes required in `@iammrduncan/magnesium`.
- **Claude Code / OpenCode / Pi / `fx.sh` agent-stream pattern:** Cohesive per-turn blocks (collapsible tool steps → concise summary prose → structured artifact/directive footer) with lazy "Load earlier" pagination and stable per-actor history across daemon restarts (all already credited in `CREDITS.md`).

### 1.3 Spikes & Measurements

- **Live telemetry audit (`2026-12-18`):** Inspected a multi-day Goal campaign (`193` Teacher rounds, `1,014` Teacher LLM calls, `3,373` Teacher `agent_trace` rows):
  - Confirmed `run_<id>-teacher-1-2` grew monotonically across days to `274,038` input tokens on a single turn (`363,958` peak), consuming `1,368,148` input tokens across 5 calls in a single 25-second hourly wakeup (`1,046` output tokens).
  - Confirmed `logs.query({ runId, sources: ["agent_trace"], laneId: "teacher", limit: 300, order: "desc" })` returned ~10–12 complete recent Teacher rounds (`~25–30` trace lines per round) cleanly in a single fast PG query.
  - Simulated `agentThreadReducer.ts` directly under `node --experimental-strip-types` with persisted `advisor.completed` + live SSE `snapshot` and reproduced the exact 3-entry split (`live` turn at `t0` → `milestone` at `t1` → `domain` `3 directives` turn at `t1 + 223ms`).
- **Not tested yet:** Real headless Chromium verification of the unified advisor turn + lazy `Load earlier history` UX at `1440×900` and `390×844` Light/Dark (gated on Gate 4 real-app mockup + Gate 6 browser pass), and PGlite + live-Control multi-round session isolation tests (gated on Gate 5 approval).

---

## 2. Key takeaways

1. **Every advisor invocation must be an isolated, ephemeral, uniquely-identified session (`T1`):**
   - Generate `sessionId = safeSid(run.runId, sessionTag, `${nowMs.toString(36)}-${randomBytes(3).toString("hex")}`, String(++seq))` inside `execAdvisorSession` AND pass `persistence: createInMemoryPersistence()` to `harness.openSession(...)`.
   - Advisors never call `runTurn(..., { resume: true })` or `cancel("handoff")`; every wakeup receives a fresh `buildRunSummaryContext` + KB brief + tools. Switching to unique ephemeral sessions cuts per-round Teacher input tokens by `~15×–25×`, eliminates stale pre-frontier prompt pollution, stops unbounded `thermite_harness_journal` growth, and creates a clean 1:1 `sessionId` linking live SSE events, persisted `agent_trace`, `llm_requests`, and `advisor.completed`.
2. **Hydrate `Agent` view lazily per lane from persisted `agent_trace` via existing `logs.query` + protect specialist turns in `RunLiveBuffer` (`T2`):**
   - `0` new `CORE_ACTIONS` and `0` SQL migrations: enrich `recordHarnessTraceEvent` (`runtime.ts:3714-3793`) with compact structured `meta` fields (`evType`, `callId`, `toolName`, `isError`, `durationMs`, `stopReason`, plus `model_usage` totals) while keeping `body` human-readable for Explorer.
   - Build a pure Sans-I/O `rehydrateAgentTraceLogs` parser that understands **both** the new structured `meta` **and** legacy flat-line `agent_trace` entries (`[role] tool_start/tool_end`, `[role:reasoning]`, `[role:text]`, `[role] turn_end` + continuation lines, splitting legacy colliding `sessionId`s at `turn_end`), so existing runs display full historical Teacher & worker tool traces immediately after upgrade.
   - Fetch `logs.query({ runId, sources: ["agent_trace"], laneId, order: "desc", limit: 300, includeHistogram: false })` lazily per selected lane (never run-wide, so a chatty worker lane never starves Teacher's history) with an explicit quiet **`Load earlier history`** button wired to `nextCursor`.
   - Upgrade `RunLiveBuffer.#evictOldestTurn` (`live-buffer.ts`) to prefer evicting older turns from lanes with `>= 2` buffered turns before evicting the sole remaining turn of another lane (`teacher`, `reviewer`, `auditor`, sibling workers), staying inside the same `25` turns / `256 KiB` ceiling.
3. **Render one advisor round as one cohesive turn — never 3 stacked cards burying tool calls (`T3`):**
   - Attach optional `sessionId?: string` (and `sessionIds?: readonly string[]` for multi-teacher rounds) on `advisor.completed` (live + persisted `DomainEvent`).
   - In `agentThreadReducer.ts`, merge `advisor.completed` (`directives` / `finding`) directly onto the matching `source: "live" | "trace"` turn (by exact `sessionId`, falling back to nearest ended turn on the same specialist `laneKey` within `<= 20s` for legacy runs), suppress the redundant live summary milestone row, and fall back to a standalone `advisor.completed` turn only when no trace exists (e.g., System-1 judge or aged-out trace retention).
   - Inside `AgentTurnBlock` (`AgentThreadView.tsx`), render `TraceSteps` (with full `AGENT_TOOL_LABELS` covering workspace/KB/idea/inspection/advisor tools) → prose summary → compact flat-hairline **Directives / Finding** block (defaulting to a concise collapsible summary when `>= 2` long directives appear in compact Inspector mode, or cleanly scannable flat list with `0` colored left borders).
4. **Give Teacher honest live WIP visibility and read-only diagnostic tools without weakening the Judge or Hidden-Evidence walls (`T4`):**
   - Keep `reviewer` and `auditor` strictly pinned to immutable `targetAttempt.commitRef`.
   - For `teacher` only, prefer the target lane's (or sole active worker lane's) `wipCommitRef` when checking out its read-only worktree, falling back safely to `targetAttempt.commitRef` / frontier / epoch base, and always print `Workspace snapshot: <sha12> (<source>)` in `buildRunSummaryContext` (plus a note whenever another lane has a divergent `wipCommitRef`).
   - Reuse existing `buildAttemptInspectionTools` (`list_attempts`, `read_attempt_diff`, `read_attempt_logs` with `excludeHiddenSteps: true`) for `teacher` and `reviewer` (and `auditor` for diff/logs), plus two small read-only Teacher-only tools (`read_wip_diff` ≤ 24 KiB and `read_lane_preview_logs` ≤ 500 lines, `excludeHiddenSteps: true`). Zero write tools, zero shell/GPU execution, zero Door access.

---

## 3. Contract, UX & implementation

### Proposed requirements rows (to append to [`docs/plan/v1/requirements.md`](../../requirements.md) upon Gate 5 sign-off)

| ID | Wave · Phase · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-126` | `v1.1` · `Advisor Reliability & Trace Visibility` · `Proposed` | As a **Solo Builder** or **Multi-Machine Lab Operator**, I want every `teacher`, `reviewer`, `auditor`, and `combiner` invocation to run in an isolated ephemeral session with a unique `sessionId`, so long-running campaigns never accumulate multi-day advisor prompt history, burn millions of stale input tokens per round, or bloat PostgreSQL harness journals. | **Accept:** `execAdvisorSession` (`advisors.ts`) mints a unique per-invocation `sessionId` (`<runId>-<sessionTag>-<ts36>-<rand6>-<seq>`) across restarts and separate `createAdvisorRunner` instances, and passes `persistence: createInMemoryPersistence()` to `harness.openSession(...)` (`0` rows written to `thermite_harness_journal`/`thermite_harness_checkpoints` for advisor turns; durable PG persistence preserved for worker/research lane sessions); `advisor.completed` carries optional additive `sessionId` (and `sessionIds` on multi-teacher rounds); automated tests prove two consecutive `createAdvisorRunner` invocations on the same run receive distinct `sessionId`s and `0` prior advisor messages bleed into the second turn. **Parity:** Control engine, `llm_requests.list`, `logs.query` (`agent_trace`), `events.list`. | Owner investigation (`2026-12-18`), refines `REQ-011`, `REQ-016` |
| `REQ-127` | `v1.1` · `Advisor Reliability & Trace Visibility` · `Proposed` | As a **Solo Builder**, I want the Run Workspace `Live trace` (`Agent` view) to show full tool calls, reasoning, prose, token usage, and emitted directives for `Teacher` (and `Reviewer`/`Auditor`/workers) even after Control restarts or heavy worker activity, without burying tool calls under duplicate directive cards. | **Accept:** `recordHarnessTraceEvent` (`runtime.ts`) preserves human-readable `body` lines while recording compact structured `meta` (`evType`, `callId`, `toolName`, `isError`, `durationMs`, `stopReason`, and `model_usage` totals; `0` SQL migrations); `RunLiveBuffer` (`live-buffer.ts`) stays within `25` turns / `256 KiB` per run while preferring eviction of older turns from lanes with `>= 2` turns before evicting another lane's sole turn; pure Sans-I/O `rehydrateAgentTraceLogs` & `seedPersistedTrace` reconstruct turns from both structured `meta` and legacy flat-line `agent_trace` logs without duplicating live SSE turns; `LiveTracePanel` lazily fetches `logs.query({ runId, sources: ["agent_trace"], laneId, order: "desc", limit: 300, includeHistogram: false })` per selected lane (`0` new `CORE_ACTIONS`, `PolicyGrant` `runs:read` enforced) with `Load earlier history` cursor pagination; `advisor.completed` merges directives/findings onto the matching advisor turn (by `sessionId` or `<= 20s` legacy window) and suppresses redundant live summary milestones; `AgentThreadView` adds `AGENT_TOOL_LABELS` for workspace, KB, idea-queue, inspection, and advisor tools and renders directives in a compact flat-hairline footer (`0` colored left borders). Verified in Chromium at `1440×900` & `390×844` Light & Dark. **Parity:** `logs.query` (`CORE_ACTIONS`), `GET /v1/runs/:runId/live`, `@thermite/ui`. | Owner investigation (`2026-12-18`), refines `REQ-055`, `REQ-087`, `REQ-115` |
| `REQ-128` | `v1.1` · `Advisor Reliability & Trace Visibility` · `Proposed` | As a **Solo Builder**, I want Teacher to inspect the active worker lane's live WIP draft and read bounded attempt/preview diffs and public step logs when advising, while Reviewer/Auditor remain strictly pinned to submitted commits and hidden Judge evidence stays structurally walled off. | **Accept:** `buildWorkspaceTools` keeps `reviewer` and `auditor` strictly pinned to `targetAttempt.commitRef`, while `teacher` prefers `targetLane.wipCommitRef` (or sole active worker lane's `wipCommitRef`, falling back cleanly if absent/missing) and `buildRunSummaryContext` prints explicit `Workspace snapshot: <sha12> (<source>)`; `teacher` and `reviewer` receive existing read-only `list_attempts`, `read_attempt_diff`, and `read_attempt_logs` (`excludeHiddenSteps: true`), and `teacher` additionally receives read-only `read_wip_diff` (`<= 24 KiB`) and `read_lane_preview_logs` (`<= 500` lines, `excludeHiddenSteps: true`); `auditor` keeps existing hidden-evidence isolation (`0` `kb_write`) and receives `list_attempts`/`read_attempt_diff`/`read_attempt_logs`; adversarial tests prove Teacher and Reviewer can never read hidden goal/case logs or mutate the workspace, and `run_advisor` remains `403 FORBIDDEN` across Door. **Parity:** Control advisor runtime & `agent_trace` telemetry (`0` new `CORE_ACTIONS`). | Owner investigation (`2026-12-18`), refines `REQ-011`, `REQ-111`, `REQ-114` |

---

### 3.1 `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

**Zero new `CORE_ACTIONS`** (`88` unchanged; `REST_NON_ACTION_ALLOWLIST` unchanged; `portal.ts` `SPECIAL` unchanged). All UI hydration reuses existing `CORE_ACTIONS` through `@thermite/core/client`:

| Surface / Action | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? | Change |
| --- | --- | --- | --- | --- |
| `logs.query` *(existing, reused by UI)* | `GET /v1/logs` · `logs_query` · `thermite logs query` | `runs:read` (+ `runIds`/`campaignIds` scope) | Yes | No schema change. `LiveTracePanel` calls `logs.query({ runId, sources: ["agent_trace"], laneId, order: "desc", limit: 300, includeHistogram: false, cursor? })` lazily per selected lane. |
| `events.list` *(existing, additive event field)* | `GET /v1/events` · `events_list` · `thermite events list` | `runs:read` (+ scope) | Yes | Persisted `advisor.completed` domain events gain optional additive `sessionId?: string` and `sessionIds?: readonly string[]`. Backwards-compatible with all historical events. |
| `GET /v1/runs/:runId/live` *(existing SSE)* | SSE `event: snapshot` + `event: live` | `runs:read` (+ scope) | Yes | `RunLiveBuffer` preserves lane-fair retention within `25` turns / `256 KiB`; live `advisor.completed` payload adds optional `sessionId?: string`. |

- **Agent wall & Hidden-Evidence Wall check:**
  - Internal `run_worker` and `run_advisor` principals remain unconditionally denied (`403 FORBIDDEN`) across Door, REST, MCP, and plugin endpoints regardless of grant.
  - `teacher` and `reviewer` tools (`read_attempt_logs`, `read_lane_preview_logs`) unconditionally hardcode `excludeHiddenSteps: true` and scope strictly to the advisor's own `runId` (never accepting a caller-supplied `runId`, never reading `hiddenRepo` or `hiddenMounts`).
  - `teacher` worktree stays strictly read-only (`writeFile`/`editFile` throw `FORBIDDEN`); `teacher` receives `0` execution/shell tools (`run_probe` / `run_experiment` stay strictly worker-only).
  - `auditor` retains `0` `kb_write` tools so hidden Judge evidence cannot leak into worker-readable KB.

---

### 3.2 Detailed Technical Design

#### Pillar 1 — Isolated Ephemeral Advisor Sessions (`packages/control/src/engine/advisors.ts`, `packages/core/src/machine/events.ts`, `packages/control/src/runtime.ts`)

1. **Unique `sessionId` generation (`advisors.ts:1201`):**
   ```ts
   // Replace: sessionId: safeSid(run.runId, sessionTag, String(++seq))
   const roundNonce = `${now().toString(36)}-${randomBytes(3).toString("hex")}`;
   const sessionId = safeSid(run.runId, sessionTag, roundNonce, String(++seq));
   ```
   - Guarantees uniqueness across `teacher-1..N`, `teacher-combiner`, `adv-reviewer`, `adv-auditor`, `-repair` retries, concurrent runs, and Control restarts (even if `now()` returns the same ms in deterministic tests, `randomBytes(3)` + `++seq` prevent collision).
   - Return `sessionId: session.sessionId` from `execAdvisorSession` (`advisors.ts:1249`) so `runSingleAdvisor` and `runTeacherRound` propagate `sessionId` (and `sessionIds` when `succeeded.length > 1` or `combinerUsed`) onto both `publishLive(..., { type: "advisor.completed", ... })` and the returned `AdvisorOutput` → persisted `advisor.completed` domain event (`packages/core/src/machine/events.ts:492`, `packages/control/src/engine/scheduler.ts` `AdvisorOutput`).
2. **Ephemeral persistence (`advisors.ts:1200` + `runtime.ts:3863`):**
   - `makeHarness` (`runtime.ts:3863`) already honors `spec.persistence ?? createPgHarnessPersistence(sql, spec.sessionId)`.
   - Pass `persistence: createInMemoryPersistence()` inside `execAdvisorSession` (`advisors.ts:1200`) — mirroring `packages/control/src/engine/dynamic-hidden.ts:197` (exact same pattern, zero new `HarnessSessionSpec` fields needed because `persistence` already exists on `HarnessSessionSpec`!).
   - Verify no advisor test or flow expects PG checkpoint resume across restarts (advisors never pass `resume: true`; restart cleanup in `runtime.ts:9136` dispatches `teacher.timed_out` and re-triggers cleanly).

#### Pillar 2 — Structured `agent_trace`, Lane-Fair `RunLiveBuffer`, Lazy Per-Lane Hydration & Cohesive Turn Rendering

1. **Structured trace metadata in `recordHarnessTraceEvent` (`packages/control/src/runtime.ts:3677-3793`):**
   - Track per-`callId` start timestamps in a bounded local `Map<string, number>` (cleaned up on `tool_end` / `turn_end`, capped at `2,048` entries) to compute exact `durationMs` on `tool_end`.
   - Keep `body` text identical in human-readable format for Explorer search, while enriching `meta`:
     - `tool_start`: `{ role, sessionId, evType: "tool_start", callId: ev.callId, toolName: ev.name }`
     - `tool_end`: `{ role, sessionId, evType: "tool_end", callId: ev.callId, toolName: ev.name, isError: Boolean(ev.isError), ...(durationMs !== undefined ? { durationMs } : {}) }`
     - `reasoning_delta` flush: `{ role, sessionId, evType: "reasoning" }`
     - `text_delta` flush: `{ role, sessionId, evType: "text" }`
     - `model_usage` *(new)*: `pushHarnessTrace(..., "[<role>] model_usage <in> in / <out> out (<modelId>)", "debug", atMs)` with `{ role, sessionId, evType: "model_usage", modelId, effort, tokensIn, tokensOut, cacheReadTokens, cacheWriteTokens, costUsd, serverCompletionMs }` (level `"debug"` keeps Explorer's default `info` noise low while preserving full token/model badges on rehydration!).
     - `compacted` / `provider_wait`: `{ role, sessionId, evType: ev.type, ...(untilIso ? { untilIso } : {}) }`
     - `turn_end`: `{ role, sessionId, evType: "turn_end", stopReason: ev.stopReason, ...(ev.error ? { error: ev.error } : {}) }`
   - *Trade-off checked:* In `LogIngestWriter` (`packages/control/src/telemetry/ingest.ts:270-277`), distinct `meta` values flush separate `thermite_log_chunks` rows (`~12–18` compact rows per Teacher round, `~2–4 KB` total) — negligible compared to existing `llm_requests` payloads (`~100 KB–1 MB`) and automatically governed by existing `telemetry/gc.ts` retention (`14d` / byte ceiling).

2. **Lane-fair turn eviction in `RunLiveBuffer` (`packages/control/src/engine/live-buffer.ts`):**
   - Store `laneKey: string | null` on `InternalEntry` (derived from `data.laneId ?? data.role ?? null`) and maintain a `turnLane = new Map<number, string>()` on `RunBucket`.
   - In `#evictOldestTurn(bucket)`:
     - Count buffered turns per `laneKey`.
     - Prefer evicting the oldest `turnGroup` whose `laneKey` currently has `>= 2` buffered turns in `bucket.turnOrder`; only fall back to strict FIFO (`turnOrder[0]`) when every buffered lane has `<= 1` turn.
     - Preserves the exact `DEFAULT_LIVE_BUFFER_MAX_TURNS = 25` and `DEFAULT_LIVE_BUFFER_MAX_BYTES = 256 * 1024` bounds while ensuring a busy `lane-1` cannot wipe out `Teacher`, `Reviewer`, or `Auditor`'s latest live turn.

3. **Pure Sans-I/O `agent_trace` rehydration & `advisor.completed` merging (`packages/ui/src/app/agentThreadReducer.ts` + `rehydrateTrace.ts`):**
   - Add pure module `packages/ui/src/app/rehydrateTrace.ts` (zero React/DOM imports, runnable directly in Node under `--experimental-strip-types`):
     - `rehydrateAgentTraceLogs(entries: readonly LogEntry[], laneKey: string, caps): readonly ThreadTurn[]`
     - Orders input chronologically (`atMs ASC, seq ASC`).
     - Groups lines by `sessionId` (`meta.sessionId`); **splits a `sessionId` into a new turn immediately after each `turn_end`** so legacy runs that collided on `<runId>-teacher-1-2` reconstruct cleanly into separate hourly turns!
     - Reconstructs `ThreadTurn` (`source: "trace"`):
       - Reads structured `meta.evType` when present (`tool_start`, `tool_end`, `reasoning`, `text`, `model_usage`, `compacted`, `provider_wait`, `turn_end`).
       - Falls back to deterministic line-prefix parsing for legacy rows without `meta.evType`:
         - `/^\[([^\]:]+)\]\s+tool_start\s+(\S+)(?:\s+([\s\S]*))?$/`
         - `/^\[([^\]:]+)\]\s+tool_end\s+(\S+)(\s+\(error\))?(?:\s+([\s\S]*))?$/`
         - `/^\[([^\]:]+):reasoning\]\s*([\s\S]*)$/`
         - `/^\[([^\]:]+):text\]\s*([\s\S]*)$/`
         - `/^\[([^\]:]+)\]\s+turn_end\s+stop=(\S+)(?:\s+error=([\s\S]*))?$/`
         - Continuation lines without a `[role...]` prefix append with `\n` to the immediately preceding open `tool_end` output, `reasoning`, or `text` block (honoring `maxTextBytes`, `maxReasoningBytes`, `maxToolPreviewBytes`).
       - Marks `status: "done"` on `turn_end` (`"error"` / `"cancelled"` when `stopReason` matches) or `"interrupted"` if an older turn lacks `turn_end` while a newer turn started.
   - Add `seedPersistedTrace(state, laneKey, entries, nowMs)` in `agentThreadReducer.ts`:
     - Skips any reconstructed turn that overlaps an existing `source: "live"` turn on the same `laneKey` (matching by `sessionId` when unique, or overlapping `[startedAtMs - 2s, endedAtMs + 2s]` window for legacy colliding `sessionId`s).
     - Tracks `seenTraceTurnKeys` so repeated/paginated fetches are 100% idempotent.
     - Re-runs `attachAdvisorOutcomes(d)` so previously-seeded `advisor.completed` domain turns cleanly fold into newly hydrated `source: "trace"` turns!
   - **Cohesive `advisor.completed` merging (`agentThreadReducer.ts`):**
     - Extend `ThreadTurn` with:
       ```ts
       export type ThreadAdvisorDirective = R<{
         id?: string;
         kind: string;
         laneId?: string;
         instruction: string;
       }>;
       export type ThreadAdvisorOutcome = R<{
         findingKind?: string;
         findingSummary?: string;
         directives: readonly ThreadAdvisorDirective[];
       }>;
       // On ThreadTurn:
       source: "live" | "trace" | "domain";
       advisorOutcome?: ThreadAdvisorOutcome;
       ```
     - When `advisor.completed` (full domain event with `directives` / `finding`) arrives — or when `seedPersistedTrace` hydrates a `trace` turn matching an existing standalone `domain` `advisor.completed` turn:
       - Match target turn on `laneKey === roleName` by exact `sessionId` (or `sessionIds.includes(t.sessionId)`), else nearest `source: "live" | "trace"` turn on `laneKey` whose `endedAtMs ?? updatedAtMs` is within `[atMs - 20_000, atMs + 5_000]` and does not yet have an `advisorOutcome`.
       - Attach `advisorOutcome`, set `badge` (`3 directives` / `findingKind`), and remove/skip the redundant standalone `domain` turn and live summary `milestone` (`Teacher completed · 3 directives`) for that round.
       - Preserve standalone `advisor.completed` domain turn whenever no trace turn matches (e.g., System-1 judge with 0 LLM calls, or rounds older than `logRetentionDays`).
     - Keep `Events` view (`state.events`) recording `advisor.completed` as a domain event row unchanged so chronological event auditing stays intact.
   - **Lazy per-lane fetching & pagination (`useRunLiveStream.ts`, `LiveTracePanel.tsx`, `AgentThreadView.tsx`):**
     - Store per-lane trace pagination state in `RunLiveStore` (`traceHydrationByLane: Record<string, { loading: boolean; loaded: boolean; nextCursor: string | null; error?: string }>`).
     - When `viewMode === "agent"` and `activeAgentLane.id` changes (excluding `"control"` / `"bootstrap"`), if `!loaded && !loading`, invoke `Api.queryLogs({ runId, sources: ["agent_trace"], laneId: activeAgentLane.id, order: "desc", limit: 300, includeHistogram: false })` via `@thermite/core/client`, seed turns via `store.seedPersistedTrace(...)`, and store `nextCursor`.
     - Expose a quiet top-of-thread **`Load earlier history`** hairline button inside `AgentThreadView` strictly when `nextCursor !== null` (preserving scroll position via existing `preserveScrollOnPrepend={true}` on `MessageScrollerViewport`!).
     - Increase `DEFAULT_MAX_TURNS` per store or keep `DEFAULT_MAX_TURNS = 100` **per-lane** (instead of 100 across all lanes combined!) so loading `lane-1` turns never trims `Teacher`'s hydrated turns! *(Important detail: `trimBuffers` at `agentThreadReducer.ts:737` currently caps `d.turns.length` globally at `100`, which would evict older Teacher turns whenever `lane-1` loads earlier history! Switching `trimBuffers` to cap `maxTurns` per `laneKey` fixes that cleanly.)*

#### Pillar 3 — WIP-Aware Teacher Worktree & Read-Only Diagnostic Tools (`packages/control/src/runtime.ts`, `packages/control/src/engine/advisors.ts`, `packages/control/src/engine/scheduler.ts`)

1. **WIP-aware worktree checkout for Teacher only (`runtime.ts:3528-3560`, `advisors.ts:1252-1300`):**
   - Extend `AdvisorRunnerDeps.buildWorkspaceTools` signature cleanly:
     ```ts
     buildWorkspaceTools?: (
       run: M.RunState,
       targetAttempt: M.AttemptState | undefined,
       signal?: AbortSignal,
       opts?: R<{ role?: M.AdvisorRole; targetLaneId?: string }>,
     ) => Promise<AdvisorWorkspaceToolsHandle | null>;
     ```
   - Return `snapshotRef?: string` and `snapshotLabel?: string` on `AdvisorWorkspaceToolsHandle`.
   - Resolution rules inside `makeAdvisorExtras.buildWorkspaceTools`:
     - If `opts?.role !== "teacher"` (`reviewer` / `auditor`): **always** check out `targetAttempt?.commitRef ?? resolveGoalBaseCommitRef(...) ?? run.epochBaseCommitRef ?? "HEAD"` (immutable candidate only — never a mutable WIP draft).
     - If `opts?.role === "teacher"`:
       1. Identify configured worker lanes with a non-empty `wipCommitRef`.
       2. If `opts.targetLaneId` matches a worker lane with `wipCommitRef`, prefer that lane's `wipCommitRef` (`label: "${laneId} live WIP draft"`).
       3. Else if exactly `1` configured worker lane has a `wipCommitRef`, prefer that lane's `wipCommitRef` (`label: "${laneId} live WIP draft"`).
       4. Else (0 active WIP drafts, or `>= 2` concurrent lanes with different drafts) check out `targetAttempt?.commitRef ?? resolveGoalBaseCommitRef(...) ?? run.epochBaseCommitRef ?? "HEAD"` (`label: "attempt ${targetAttempt.attemptId}"` or `"frontier"`).
       5. If `createTrialWorktree` fails on a just-shelved `wipCommitRef`, fall back automatically to `targetAttempt?.commitRef ?? resolveGoalBaseCommitRef(...) ?? "HEAD"`.
   - Inject one explicit line into `buildRunSummaryContext` (`advisors.ts:820`) whenever `snapshotRef` is known:
     `Workspace snapshot: <sha12> (<snapshotLabel>)` (and list any other worker lanes whose `wipCommitRef` differs, reminding Teacher it can call `read_wip_diff({ laneId })`).

2. **Read-only inspection tools for Advisors (`runtime.ts`, `advisors.ts`, `scheduler.ts`):**
   - Export `buildAttemptInspectionTools` from `packages/control/src/engine/scheduler.ts:2105` (currently file-private) and hoist `readAttemptDiff` / `readAttemptLogs` out of `runCoordinator` in `runtime.ts` so `makeAdvisorExtras` shares the exact same implementations (`0` duplication).
   - Add two optional callbacks on `AdvisorRunnerDeps` (wired in `makeAdvisorExtras` for `role === "teacher"` only):
     - `readWipDiff?: (run: M.RunState, laneId: string) => Promise<unknown>` → exposes **`read_wip_diff({ laneId })`**:
       - Validates `laneId` is a configured worker lane on `run`; resolves `wipRef = lane.wipCommitRef` and `baseRef = lane.wipBaseCommitRef ?? resolveGoalBaseCommitRef(state, run, laneId) ?? run.epochBaseCommitRef ?? "HEAD"`.
       - Returns `{ laneId, baseRef, wipRef, activeGoalId, activeIdeaId, diff }` via `worktrees.readUnifiedDiff(repoId, baseRef, wipRef, 24_576)` (or `{ laneId, clean: true, diff: "" }` when no active WIP draft exists).
     - `readLanePreviewLogs?: (input: { runId: string; laneId: string; stepId?: string; stream?: "stdout" | "stderr"; tailLines?: number }) => Promise<unknown>` → exposes **`read_lane_preview_logs({ laneId, stepId?, stream?, tailLines? })`**:
       - Queries `telemetryStore.queryLogs({ runId, laneId, sources: ["attempt_log"], order: "desc", limit: tailLines, ...(stepId ? { stepId } : {}), ...(stream ? { streams: [stream] } : {}) })` with `scopeCtx` restricted strictly to `allowedRunIds: [runId]`, filtering out any `hiddenIds = getHiddenGoalIdsForRun(runId, state)` (`excludeHiddenSteps: true`).
       - Returns latest preview `jobId`, `lastPreview` metadata, and bounded chronological lines (`<= 120` default, max `500`, capped at `60 KiB` by `harness-libfx`).
   - Wire tools per role:
     - **`teacher`:** `[submitTool, ...(wsHandle?.tools ?? []), ...ideaTools, ...attemptInspectionTools(excludeHiddenSteps: true), readWipDiffTool, readLanePreviewLogsTool]`
     - **`reviewer`:** `[submitTool, ...(wsHandle?.tools ?? []), ...ideaTools, ...attemptInspectionTools(excludeHiddenSteps: true)]`
     - **`auditor`:** `[submitTool, ...(wsHandle?.tools ?? []), ...attemptInspectionTools(excludeHiddenSteps: true)]` *(auditor already receives dedicated `hiddenEvidence` in prompt; keeping `read_attempt_logs` public avoids accidental hidden-text echo into findings, or optionally allow hidden logs only for auditor — see Open Question #4)*.
     - **`combiner`:** `[combTool]` only (unchanged — synthesis only, zero workspace/KB/extension tools).

---

### 3.3 UX & IA check (Gate 4)

- **Nav / plugin slot:** Existing Core **Campaigns › Run Workspace › Live trace** (`LiveTracePanel` / `AgentThreadView`, both full-page `Live trace` tab and read-only right Inspector `Trace` tab). **Zero** new Core nav items, **zero** new Run tabs, **zero** new Inspector tabs, **zero** new plugin UI slots, **zero** modals.
- **Clutter & subtraction:**
  - **Removes** duplicate stacked cards for every advisor round (`live` turn + `Teacher completed · 3 directives` milestone + separate `3 directives` domain card collapse into **1** cohesive `AgentTurnBlock`).
  - **Replaces** generic `Ran read_file` / `Ran kb_write` / `Ran submit_advisor_output` rows with scannable 1-line `AGENT_TOOL_LABELS` rows (icon + verb + path/query/idea gist + duration).
  - **Adds** only two quiet, zero-clutter affordances:
    1. A flat `1px`-hairline **`Directives` / `Finding` block** inside an advisor turn (with compact `focus`/`avoid`/`constraint` + optional `laneId` mono labels; collapsed to a 1-line `3 directives emitted` expandable summary in narrow/compact Inspector mode when the turn already has prose + tool steps, so tool calls stay immediately visible at `390px`!).
    2. A quiet top-of-thread **`Load earlier history`** hairline button (exact visual twin of `Show earlier` in `EventsStreamView`, `0` DOM when `nextCursor === null`).
  - **Left-border = selected only:** Zero colored or thick left borders on directive items, advisor outcome boxes, or error notices — uses flat `1px` `border-border` / `border-good-edge` / `border-needs-edge` hairlines and `6px` `M.Dot` indicators only.
- **One home, one word:** Live & recent agent activity lives in **Run Workspace › Live trace (`Agent` view)**; cross-run search/export lives in **Explorer (`Logs & Events`)**; active editable rules live in **Steer & rules**. Labels match [`design-plan.md`](../../design-plan.md): `Teacher`, `Reviewer`, `Auditor`, `Combiner`, `Directives`, `Load earlier history`.
- **Empty, dense, and error states:**
  - **Empty (new run, Teacher hasn't triggered yet):** Shows existing calm `"Waiting for Teacher to start a turn"` empty box (`0` broken loading spinners once initial `logs.query` returns `[]`).
  - **Loading history (first click on `Teacher` tab after reload):** Quiet inline `"Loading trace history…"` hairline cue while `logs.query` is in flight (`< 100ms` typical).
  - **Dense (multi-day run with 100+ Teacher rounds):** Loads latest `300` trace entries (`~10–12` complete rounds) per lane immediately; `Load earlier history` fetches prior pages on demand with `preserveScrollOnPrepend={true}`; per-lane turn cap prevents `lane-1` from evicting `Teacher`.
  - **Error (`logs.query` fails or unauthorized):** Quiet non-blocking inline notice (`"Couldn't load earlier trace history — live stream and persisted milestones are still shown."`) with a `Retry` action; existing `advisor.completed` domain cards still render cleanly.
- **Real-app mockup plan (Gate 4 — before Gate 5 sign-off):**
  - Materialize `docs/plan/v1/mockups/teacher-visibility-session-isolation/` via `npm run ui:mockup:patch -- work teacher-visibility-session-isolation`, patch `AgentThreadView.tsx`, `LiveTracePanel.tsx`, `agentThreadReducer.ts`, `rehydrateTrace.ts`, `useRunLiveStream.ts` inline, and add realistic `Teacher` + `lane-1` `logs.query` (`agent_trace`) fixtures in `mock.tsx` covering:
    1. Post-restart Teacher tab with hydrated historical rounds (tool calls + summary + directives in 1 cohesive turn + `Load earlier history`),
    2. Compact `390px` Inspector `Trace › Teacher` drawer proving tool calls and prose are immediately visible without being buried under directives,
    3. Empty/first-run (`fresh-install`) and history-load-error (`attention-needed`) states.
  - Verify all 4 combinations in headless Chromium (`1440×900` & `390×844`, Light & Dark) with `0` console errors, `0` failed requests, `0px` horizontal overflow, and `npm run ui:mockup:patch -- check`.

---

### 3.4 Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/machine/events.ts` | Additive optional `sessionId?: string` and `sessionIds?: readonly string[]` on `advisor.completed` event payload | `~8` |
| `packages/control/src/engine/advisors.ts` | Unique per-round `sessionId` + `createInMemoryPersistence()` in `execAdvisorSession`; propagate `sessionId`/`sessionIds` on `advisor.completed`; pass `role`/`targetLaneId` to `buildWorkspaceTools` & print `Workspace snapshot` ref in `buildRunSummaryContext`; wire `buildAttemptInspectionTools` + Teacher `read_wip_diff` & `read_lane_preview_logs` | `~145` |
| `packages/control/src/engine/scheduler.ts` | Export `buildAttemptInspectionTools`; add optional `sessionId`/`sessionIds` on `AdvisorOutput` | `~10` |
| `packages/control/src/engine/live-buffer.ts` | Track `laneKey` per `turnGroup`; lane-fair turn eviction preferring lanes with `>= 2` turns before evicting another lane's sole turn | `~55` |
| `packages/control/src/runtime.ts` | Hoist `readAttemptDiff`/`readAttemptLogs` for `makeAdvisorExtras`; WIP-aware `buildWorkspaceTools` (Teacher-only, immutable `targetAttempt` for Reviewer/Auditor); add `readWipDiff` + `readLanePreviewLogs` (`excludeHiddenSteps: true`); enrich `recordHarnessTraceEvent` with structured `meta`, tool `durationMs`, and `model_usage` trace entries | `~140` |
| `packages/ui/src/app/rehydrateTrace.ts` *(new)* | Pure Sans-I/O `rehydrateAgentTraceLogs` supporting both structured `meta.evType` and legacy flat-line `agent_trace` logs (splitting legacy colliding `sessionId`s on `turn_end`) | `~165` |
| `packages/ui/src/app/agentThreadReducer.ts` | Add `source: "trace"`, `advisorOutcome`, `seedPersistedTrace`, `advisor.completed` turn merging + milestone suppression, and per-lane `maxTurns` trimming | `~115` |
| `packages/ui/src/app/{useRunLiveStream,LiveTracePanel,AgentThreadView}.ts/.tsx` | Lazy per-lane `logs.query` (`sources: ["agent_trace"]`) hydration + `Load earlier history` cursor pagination + retryable error notice; `AGENT_TOOL_LABELS` for workspace/KB/idea/inspection/advisor tools; compact flat-hairline `Directives` / `Finding` block inside `AgentTurnBlock` | `~140` |

- **Total estimated production LOC:** `~778` (bound `<= 780` prod LOC, `<= 650` test LOC).
- **Schema / migrations:** **`0` SQL migrations.** Structured trace metadata uses existing `thermite_log_chunks.meta JSONB`; additive `advisor.completed` fields live inside existing event JSON payloads; ephemeral advisor sessions write `0` rows to `thermite_harness_journal` / `thermite_harness_checkpoints`.
- **Deployment impact (Gate 6):** **Control only** (Control + UI). **Runners do not need updating** (`0` files under `packages/runner/`). Existing in-flight runs pick up all improvements cleanly on Control upgrade without resetting state.
- **Not in this phase:**
  - Giving Teacher shell/GPU execution tools (`run_probe` / `run_experiment`) or write access to the repository (violates core separation of advisor vs. worker roles).
  - External web search/fetch/research tools (`web_search`, `web_fetch`, `web_research`) and Teacher `t=0` kickoff / `request_research` / `t.registerHook` lifecycle hooks — owned by companion phase [`web-plugin.md`](web-plugin.md) (`REQ-129`–`REQ-134`), built immediately after this phase.
  - Backfilling or deleting existing historical rows in `thermite_harness_journal` / `thermite_harness_checkpoints` (unique per-round `sessionId`s never read old rows; a separate small `telemetry/gc.ts` pass for closed-run harness journals can follow if PG disk growth warrants it).
  - Streaming raw `lane-1` LLM conversation transcripts into Teacher's prompt (high token/prompt-injection risk; `read_wip_diff` + `read_lane_preview_logs` + `read_attempt_diff` + `read_attempt_logs` give Teacher direct ground-truth code and execution evidence instead).
- **Cut order if LOC bound is pressured:**
  1. Drop `read_lane_preview_logs` first (keep `read_wip_diff` + `list_attempts`/`read_attempt_diff`/`read_attempt_logs` + WIP-aware worktree checkout).
  2. Drop `Load earlier history` pagination button second (keep initial lazy 300-entry per-lane `logs.query` hydration).
  3. **Never cut:** Pillar 1 unique ephemeral advisor sessions (`createInMemoryPersistence()`), persisted `agent_trace` hydration (both structured & legacy parsing), cohesive `advisor.completed` turn merging, lane-fair `RunLiveBuffer` eviction, or Teacher WIP-aware worktree checkout with explicit `Workspace snapshot` prompt line.

---

## 4. Checklist (Gate 6)

**M1. Core & Control — Session Isolation, Structured Trace, Lane-Fair Buffer & WIP/Diagnostic Tools**
- [x] Failing-first tests in `packages/control/tests/advisors-bootstrap.test.ts` proving:
  - Two consecutive `createAdvisorRunner` invocations for `teacher`, `reviewer`, `auditor`, and `combiner` produce distinct `sessionId`s, pass ephemeral persistence (`0` PG journal rows written), and leak `0` prior messages across rounds.
  - `advisor.completed` carries `sessionId` (and `sessionIds` on multi-teacher rounds).
  - Teacher worktree checks out `lane.wipCommitRef` when active (falling back safely when missing/shelved) and prints `Workspace snapshot: <sha12> (<source>)`, while `reviewer` and `auditor` remain strictly pinned to `targetAttempt.commitRef`.
  - Teacher receives `list_attempts`, `read_attempt_diff`, `read_attempt_logs`, `read_wip_diff`, and `read_lane_preview_logs`; adversarial test proves hidden goal/case logs are stripped (`excludeHiddenSteps: true`) for both `teacher` and `reviewer`, write tools remain forbidden, and `run_advisor` remains `403 FORBIDDEN` on Door.
- [x] Failing-first tests in `packages/control/tests/live-steering.test.ts` proving `RunLiveBuffer` evicts older turns from a high-volume worker lane before evicting `teacher`/`reviewer`/`auditor`'s sole surviving turn while honoring the `256 KiB` / `25`-turn ceiling.
- [x] Failing-first tests verifying `recordHarnessTraceEvent` writes structured `meta` (`evType`, `callId`, `toolName`, `isError`, `durationMs`, `model_usage`) while preserving human-readable `body` lines for Explorer.

**M2. UI, Pure Reducer, Real-App Mockup & Browser Verification**
- [x] Failing-first pure Sans-I/O tests in `packages/ui/tests/agent-thread-reducer.test.ts` and `packages/ui/tests/teacher-trace-web-ui.test.ts` proving:
  - `rehydrateAgentTraceLogs` reconstructs complete tool calls (with durations & errors), reasoning, multiline prose, and usage from **both** structured `meta` and legacy flat-line `agent_trace` entries (splitting legacy colliding `sessionId`s at `turn_end`).
  - `seedPersistedTrace` deduplicates cleanly against live SSE turns without duplicating or reordering turns.
  - `advisor.completed` merges directives/findings onto matching `live` and `trace` turns (by `sessionId` and legacy `<= 20s` window), suppresses redundant summary milestones, and falls back to standalone cards when no trace exists.
  - Per-lane `maxTurns` trimming prevents worker history from evicting Teacher turns.
- [x] Applied approved Gate 4 `ui.patch` onto `v1` and wired live `Api.queryLogs` lazy per-lane hydration + `Load earlier history` cursor pagination.
- [x] Real headless Chromium check against `npm run dev:portal` (live built `packages/ui/dist/`) at `1440×900` & `390×844` in Light & Dark modes: verified `Teacher` tab lazy per-lane `logs.query` hydration (`200`), `Run Teacher` trigger + graceful `already_running` notice, `0` console/page/HTTP errors, `0px` horizontal overflow, and `0` non-selected colored left borders across all 16 surface × viewport × theme combinations.
- [x] Full fast suite verified on integrated `v1` (`733947b4`): `typecheck` (19/19), `lint` (724 files), `check:design`, `check:boundaries`, `build:ui`, `generate-api-docs --check`, `generate-registries --check`, `check:public --untracked` (1455 files, `0` hits), `bash -n setup.sh deploy/thermite && sh -n join.sh`, and `npm test` (with final clean re-run on HEAD after this doc update).
- [x] Updated `docs/plan/v1/requirements.md` (§5.30 `REQ-131`–`REQ-133`, noting draft IDs `REQ-126`–`REQ-128`).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] On a live multi-day run with existing historical Teacher rounds, open `Live trace → Teacher` (both full-page and Inspector drawer at desktop & mobile widths): confirm older pre-restart rounds immediately display their historical `read_file` / `search_files` / `kb_*` / `list_ideas` tool calls alongside prose and directives in one cohesive turn per round, and `Load earlier history` loads older rounds cleanly.
- [ ] Wait for (or trigger) a fresh Teacher round on an active run with an in-flight WIP draft: confirm `llm_requests` shows a unique per-round `sessionId` with `~10k–30k` input tokens (down from `274k+`), Teacher's `Workspace snapshot` cites the active lane's WIP commit, and Teacher can inspect `read_wip_diff` / `read_attempt_logs` cleanly.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Ephemeral in-memory persistence (`createInMemoryPersistence()`) for all advisor turns (`teacher`, `reviewer`, `auditor`, `combiner`) vs. persisting unique per-round sessions in PG?**  
   *Recommended default:* **`createInMemoryPersistence()` + unique per-round `sessionId`** — advisor turns are short single-shot rounds (`~20–60s`) that never call `resume: true` or `handoff`; in-memory persistence eliminates both cross-round token accumulation (`274k+` → `~10–25k`) and unbounded `thermite_harness_journal` table growth with `0` loss of observability (all tool calls, prose, usage, and LLM payloads still persist in `agent_trace` and `thermite_llm_requests`).
2. **How should emitted directives render inside a cohesive Teacher turn in the narrow (`390px`) Inspector drawer vs. full-page `Live trace`?**  
   *Recommended default:* **Compact expandable `Directives (N)` footer inside the turn** — expanded by default on full-page `Live trace` (and whenever a round has no trace / standalone fallback), collapsed to a 1-line `3 directives emitted` summary toggle in the compact Inspector drawer when the turn already includes tool calls + summary prose, so tool calls remain visible at first glance without scrolling past 30 lines of directives. *(We will show both expanded and collapsed states in the Gate 4 mockup so you can compare pixels directly.)*
3. **Should Teacher's `read_wip_diff` / WIP worktree checkout apply automatically for single-lane runs and `targetLaneId`-scoped triggers, while multi-lane periodic rounds stay on the frontier/target attempt and use `read_wip_diff({ laneId })` per lane?**  
   *Recommended default:* **Yes** — avoids arbitrarily picking one lane's WIP draft in multi-lane runs while giving 1-lane runs zero-extra-tool-call accuracy on the active draft, and always stamps `Workspace snapshot: <sha12> (<source>)` in the prompt so Teacher never mistakes what tree `read_file` sees.
4. **Keep `read_attempt_logs` strictly public (`excludeHiddenSteps: true`) for `auditor` too, or allow `auditor` to query hidden step logs via `read_attempt_logs`?**  
   *Recommended default:* **Keep `read_attempt_logs` public (`excludeHiddenSteps: true`) across all roles for now** — `auditor` already receives Control-curated `hiddenEvidence` (up to `8 KB`) directly in its prompt with the explicit anti-leak instruction and `0` `kb_write`; keeping `read_attempt_logs` uniformly public simplifies the Hidden-Evidence Wall invariant and avoids exposing unbounded raw hidden test stdout/commands.

- **Owner Sign-Off:** `[ ] Approved to build` — Owner: `<name>` · Date: `YYYY-MM-DD` · Decisions locked: `<pending Gate 4 mockup & Gate 5 review>`.

---

## What the build changed

*Archived to `docs/plan/v1/phases/_completed/teacher-visibility-session-isolation.md` alongside `docs/plan/v1/mockups/_completed/web-plugin/` on `2026-12-24`.*
- **Commits on `v1`:** `85035059` (Part 1 core/control/reducer), `1cd14c9b` (Hidden-Evidence Wall fix tagging Hill-Climb held-out/dynamic jobIds and stripping `:eb_<n>_ho_` epoch-baseline logs from advisor log tools), and `094c545d` (shared UI integration: `AgentThreadView.tsx`, `LiveTracePanel.tsx`, `useRunLiveStream.ts`, `api.ts`, `teacher-trace-web-ui.test.ts`, `requirements.md` §5.30).
- **Requirement ID mapping:** Shipped in [`docs/plan/v1/requirements.md`](../../requirements.md) §5.30 as **`REQ-131`–`REQ-133`** (mapped from draft IDs `REQ-126`–`REQ-128` because `REQ-126`–`REQ-130` were already occupied by §5.29 and Rule 4 forbids renumbering).
- **Plan vs. built deltas:** Implemented all three pillars with `0` SQL migrations and `0` runner changes: unique ephemeral per-round advisor sessions (`createInMemoryPersistence()`), lane-fair `RunLiveBuffer` eviction, enriched `agent_trace` `meta` + dual structured/legacy `rehydrateAgentTraceLogs`, WIP-aware Teacher worktree (`Workspace snapshot` line) with `list_attempts`/`read_attempt_diff`/`read_attempt_logs`/`read_wip_diff`/`read_lane_preview_logs`, and race-safe lazy per-lane `logs.query` hydration + `Load earlier history` + cohesive flat-hairline `AdvisorOutcomeFooter`. Hardening deltas added during build/audit: (1) tagged Hill-Climb `runHeldOutCases` & dynamic hidden jobs with `:held_out_` and filtered `:eb_<n>_ho_` logs in `isHiddenLogEntry` (`1cd14c9b`); (2) gated legacy regex parsing in `rehydrateTrace.ts` on `meta.evType` so quoted log text cannot spoof tool/turn events; (3) skipped duplicate `turn.text` rendering in `AgentThreadView` for standalone `source: "domain"` `advisor.completed` turns.
- **Actual LOC vs. bound:** Part 1 commits (`85035059` + `1cd14c9b`): `+1,741 / -187` prod LOC + `+2,196 / -2` test LOC (plus shared UI commit `094c545d` covering both phases: `+788 / -24` prod LOC + `+749` test LOC) vs. initial `<= 780` prod / `<= 650` test estimate; overage came from dual structured+legacy `rehydrateTrace.ts` (`712` LOC), hoisting/sharing advisor read-only diff/log/WIP diagnostic helpers under the Hidden-Evidence Wall in `runtime.ts`, and thorough adversarial test coverage.
- **Checks run & follow-ups:** Verified on integrated `v1` (`733947b4`) across `typecheck` (19/19), `lint` (724 files), `check:design`, `check:boundaries`, `build:ui`, `generate-api-docs --check`, `generate-registries --check`, `check:public --untracked` (1455 files), `bash -n setup.sh deploy/thermite && sh -n join.sh`, full `npm test`, and real headless Chromium inspection of live built `packages/ui/dist/` served by `scripts/dev-portal.mjs` across all 16 surface × viewport (`1440×900`, `390×844`) × theme (`Light`, `Dark`) combinations (`0` console/page/network errors, `0px` overflow, `0` disallowed left borders). Archived to `docs/plan/v1/phases/_completed/teacher-visibility-session-isolation.md` on `2026-12-24`.
