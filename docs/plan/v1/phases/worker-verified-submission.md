# Unified Worker-Verified Submission Loop (`hill_climb` & `goal`)

**Track:** `Phase / Architecture` *(unified Core execution loop for `hill_climb` and `goal`, cleanly separated from `6` independent Track 1 `Fix` prerequisites `F1`–`F6`)*  
**Status:** `Built (awaiting Owner Human Checks before archiving)`  
**Date:** `2026-12-10`  
**Intake (Gate 1):** Builds on completed [`goal-audit-20261206.md`](_completed/goal-audit-20261206.md) · Proposes **`REQ-111`–`REQ-115`** *(for [`requirements.md`](../requirements.md) §5.26 at Gate 6, continuing cleanly after `REQ-110` with zero ID collisions; refines `REQ-007`, `REQ-009`, `REQ-012`, `REQ-013`, `REQ-091`, `REQ-094`, `REQ-095`)* · Wave / Goal `v1.2 / Unified Worker-Verified Submission Loop`  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/worker-verified-submission/`](../mockups/worker-verified-submission/) *(`mockup.json` + commit-pinned inline `ui.patch` + `mock.tsx`, pinned to `baseCommit = 896eb1533b1c0edbb357d95b7dabd28949c73fd3`, previewed via `npm run ui:mockup` → Phase dropdown **`Worker-Verified Submission Loop (Goal + Hill-Climb)`** at `1440px` & `390px`, Light & Dark, `4` tabs [`1. Goal · Working`, `2. Goal · Blocked`, `3. Hill-Climb · Lab Bench`, `4. Live Trace`] × `3` `laneState` toggles [`Working (2/3)`, `Ready (3/3)`, `Blocked`] — archived to `docs/plan/v1/mockups/_completed/worker-verified-submission/` at Gate 6 close-out)*  
**Verified `v1` Baseline (`HEAD` `896eb153`):** `CORE_ACTIONS = 86` · `MIGRATIONS = 014` · `DOMAIN_EVENT_TYPES = 50` · `REST_NON_ACTION_ALLOWLIST = 41` · `PLUGIN_UI_SLOTS = 12` · `plugin-breaks.json = []`  
**LOC bound:** `<= 2,800` prod LOC (`Core <= 750`, `Control <= 1,550`, `UI <= 500`; est. `~2,380` across `M1`–`M4`, excluding Track 1 `F1`–`F6` bug fixes) + `<= 1,800` test LOC (est. `~1,450`) · `0` new runtime npm dependencies · `0` SQL migrations · **Deployment impact:** **Control-only** (`0` Runner daemon upgrades, `0` DB migrations, `0` NATS ACL edits across `F1`–`F6` and `M1`–`M4`).

- **Worker Device = Lab Bench · Judge Device = Courtroom (`hill_climb` + `goal`):** Workers iterate against a persistent per-lane git draft ref (`refs/thermite/runs/<runId>/draft/<laneId>`) tracked on `LaneState`, test on their own worker/shared device via `run_experiment` (and optional walled `run_probe`), and submit to the exclusive Judge ONLY through an explicit `submit_attempt` tool gated on exact `git write-tree === lastPreview.treeHash` verification.
- **Zero Judge waste on unverified edits, dead-ends, or external blockers:** Non-submitting turn endings (`end_turn`, `turns_limit`, `wall_limit`, `token_limit`, `context_full`) auto-checkpoint WIP instead of auto-submitting; zero-diff turns never crash with `"No changes to commit"`; `discard_wip` shelves dead-ends (`refs/thermite/runs/<runId>/shelved/<laneId>/<seq>`) at `0` Judge cost; `escalate_blocker` pauses only the affected lane/goal with a deduplicated `worker_blocked` Need (`0` Judge cost); and Hill-Climb lazily caches a worker-device champion baseline (`run.worker_baseline_recorded`) to guard against clear regressions before spending paired A/B Judge blocks.
- **Goal DAG focus & conflict-free multi-lane convergence with zero UI bloat:** Goal runs support acyclic `GoalS.dependsOn` prerequisites, single-goal lane focus (`LaneState.activeGoalId`), multi-lane rebase-on-submit onto `bestFrontierAttemptId` with post-rebase preview verification, wired `laneSubmitPolicy`, and inline Lab Bench visibility inside existing Run views (`0` new Core nav slots, `0` new Run tabs, `0` new `CORE_ACTIONS`).

**What prompted this:**
> Follow-up forensic analysis of active multi-goal and optimization runs after [`goal-audit-20261206.md`](_completed/goal-audit-20261206.md) landed: even with advisory `run_experiment` and Goal Frontier in place, the scheduler's implicit turn-end auto-submit loop still sends unverified edits, truncated turns, failing subset checks, stale trees, and obvious Hill-Climb regressions onto exclusive Judge GPUs — while lacking an explicit submission gate, non-destructive WIP shelving, external-blocker escalation, heterogeneous worker-device Hill-Climb baselines, and ordered Goal dependency convergence.

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core (`packages/core`, `packages/control`, `packages/ui`)** — satisfies [`README.md`](../README.md) §1 rule 1 & [`decisions.md`](../decisions.md) §1:

1. **Every `hill_climb` and `goal` run needs this contract:** The worker edit → preview → tree-hash gate → Judge submission loop, `LaneState` WIP lifecycle, `NeedKind` (`"worker_blocked"`), Sans-I/O stagnation breaker, Goal dependency DAG, and multi-lane rebase-on-submit govern core campaign execution across all code runs.
2. **Zero plugin bloat or breaking changes:** `packages/core/src/plugin/plugin-breaks.json` stays `{"version":"1.0.0","breaks":[]}`, `PLUGIN_UI_SLOTS` stays `12`, `CORE_ACTIONS` stays `86`, and `MIGRATIONS` stays `014` (`0` new PostgreSQL tables — all new state is event-sourced in `thermite_events` / `thermite_projections` via `4` additive domain events).
3. **Zero idle cost & backward compatibility:** `research` runs and legacy event snapshots replay unchanged (`0` extra jobs, `0` extra timers, `0` extra UI DOM when lanes carry no Lab Bench fields). Campaigns without a worker/shared device or with worker preview disabled degrade cleanly to `submissionGate: "explicit_only"`.

- **Smallest `PluginApi` hook needed:** `None` (`0` breaking changes; `plugin-breaks.json` stays `[]`).
- **Idle cost when unused:** `0` processes, `0` timers, `0` new DB tables/migrations, `0` Runner changes, and `0` extra DOM nodes for runs without worker-verified metadata.

---

## 1. Gate 1 — Intake, Track Separation & Requirements

### 1.1 Problem Statement (Anonymized Live Evidence Patterns)

While [`goal-audit-20261206.md`](_completed/goal-audit-20261206.md) solved reset-to-HEAD amnesia, diagnostic truncation, build-cache isolation, and advisory `run_experiment`, the submission boundary between Worker turns and Judge execution (`packages/control/src/engine/scheduler.ts:2704-2750`) still treats the Judge device as a worker scratchpad across both `goal` and `hill_climb` campaigns:

1. **Premature turn-end auto-submit:** Every worker turn ending without `stopReason === "error" || "cancelled"` — including `end_turn`, `turns_limit`, `wall_limit`, `token_limit`, and `context_full` — unconditionally falls through to `commitTrialChanges` and `attempt.submitted` (`scheduler.ts:2704-2750`).
2. **Unverified, subset, failed, and post-error submits reach Judge:** Workers can edit files after their last `run_experiment`, skip `check`, ignore a failing target goal, or finish after a build/test error and still dispatch an exclusive Judge job.
3. **Vacuous `review: true` frontier poisoning & `carried_forward` soundness gaps:** Review-only goals with empty `run` enter `passedGoalIds` even when `reviewStatus === "skipped"` (`scheduler.ts:810-811,3848-3868`), polluting `frontierMetMask` (`goal-frontier.ts:166-171`); meanwhile `carried_forward` checks run-wide `frontierMetMask` and single-attempt `changedFiles` instead of the base attempt's verified `metMask` and cumulative `base..candidate` diff (`scheduler.ts:3405-3436`).
4. **Destructive WIP handling & `"No changes to commit"` crash:** Zero-diff exploratory turns throw `valE("No changes to commit")` (`packages/control/src/walls/worktree.ts:354`), tripping `recovery.ts:408-419`; multi-turn work has no persistent WIP ref outside `AttemptState`, and normal forward progress increments `frontierGeneration`, wiping all lane `libfx` sessions (`goal-frontier.ts:605`, `runtime.ts:5901-5915`).
5. **No clean discard or external-blocker escape hatch:** Workers hitting a Hill-Climb dead-end or a Goal missing-asset/broken-env blocker have no `discard_wip` or `escalate_blocker` tool — forcing wasted Judge trials or noisy `propose_idea` churn.
6. **Hill-Climb wasted Judge trials & heterogeneous GPU blind spot:** Without a cached worker-device baseline for the current champion, a worker previewing on a different GPU (e.g., `cuda-1` while Judge runs on `cuda-0`) cannot compute an honest relative delta, and clear regressions flow straight into expensive paired A/B Judge blocks.
7. **Goal multi-goal & multi-lane thrash:** Workers receive all unmet goals simultaneously with no dependency DAG (`dependsOn`), parallel lanes targeting distinct goals diverge onto conflicting `[A]` vs `[B]` branches without rebasing onto `bestFrontierAttemptId`, `laneSubmitPolicy` (`packages/core/src/machine/resources.ts:73`, `yaml.ts:876`) is parsed but unwired, and Teacher injects `novel: true` distractions while deterministic Goal items remain unmet (`advisors.ts:927-930,1417-1418`).

### 1.2 Explicit Separation: Track 1 Immediate `Fix` Prerequisites vs. Phase Milestones (`M1`–`M4`)

Per [`process.md`](../process.md) §2, pure correctness bugs (`F1`–`F6`) are **Track 1 `Fix`** prerequisites with failing-first tests (requiring zero Gate 5 ceremony and shipping cleanly ahead of or alongside Gate 5), whereas new workflow contracts, worker tools, DAG schemas, and UI surfaces (`M1`–`M4`) are gated strictly behind **Gate 5 Owner Sign-Off**.

#### Track 1 Immediate `Fix` Prerequisites (`F1`–`F6`)

| ID | Bug | Verified Root Cause (`HEAD` `896eb153`) | Concrete Fix |
| --- | --- | --- | --- |
| **F1** | Unreviewed `review: true` goal enters `frontierMetMask` | `packages/control/src/engine/scheduler.ts:810-811` pushes empty-`run` review goals into `passedGoalIds`; `scheduler.ts:3848-3852` sets `reviewStatus = "skipped"` when deterministic checks fail yet leaves those IDs in `passedGoalIds` → `extractGoalProgressVector` (`packages/core/src/machine/goal-frontier.ts:166-171`) trusts `passedGoalIds` unconditionally, diverging from `packages/control/src/campaigns/progress.ts:322-324`. | Exclude `reviewGoalIds` from `passedGoalIds` and `metGoalIds` whenever `reviewStatus !== "passed"` in both `scheduler.ts:3848-3868` and `extractGoalProgressVector` (`goal-frontier.ts:166-171`). |
| **F2** | `frontierGeneration++` wipes all lane `libfx` sessions on normal forward progress | `packages/core/src/machine/goal-frontier.ts:605` increments `frontierGeneration` on `runStep.action === "advance"`; `packages/control/src/runtime.ts:5901-5915` calls `bumpLaneSessionGen` whenever `curFrontierGen !== lastSeenFrontierGen` (wiping even the advancing lane's live session). | Split `RunState.frontierPinGeneration` (incremented ONLY on explicit `run.frontier_updated`, rollback, invalidation, or epoch bump) from `RunState.frontierAdvanceSeq` (normal forward progress; keep `frontierGeneration` mirrored to `frontierAdvanceSeq` for backward-compatible reads). Call `bumpLaneSessionGen` only on `frontierPinGeneration` change or forced base switch. |
| **F3** | `carried_forward` soundness Bugs A & B | `packages/control/src/engine/scheduler.ts:3405-3436` uses run-wide `preRun.frontierMetMask` instead of the actual base attempt's verified `metMask`, AND checks single-attempt `commit.changedFiles` (`worktree.ts:349-361`) instead of cumulative `git diff --name-only <carriedFromCommit>..<candidateCommit>`. | Resolve `baseMetMask` from the actual base/carried-from attempt's verified verdict (excluding unreviewed `review: true` goals per F1) AND compute cumulative `changedFiles` via bare-mirror `git diff --name-only <baseCommit> <candidateCommit>`. |
| **F4** | Truncated turns (`turns_limit` / `wall_limit` / `token_limit` / `context_full`) auto-submit to Judge | `packages/control/src/engine/scheduler.ts:2704` checks only `stopReason === "error" || stopReason === "cancelled"`, falling through to `commitTrialChanges` + `attempt.submitted` for `turns_limit`, `wall_limit`, `token_limit`, and `context_full` (`packages/harness-libfx/src/harness.ts:88-90`, `guards.ts:658-668`). | Never auto-submit on `turns_limit`, `wall_limit`, `token_limit`, or `context_full`; in Track 1 abort cleanly without Judge dispatch while preserving diagnostic detail; in `M1` auto-checkpoint to `refs/thermite/runs/<runId>/draft/<laneId>` and continue. |
| **F5** | `0s` `machine_ineligible` failure on `worker_preview` | `packages/control/src/engine/scheduler.ts:2104-2118` (`isTransientAdmissionReason`) omits `"machine_ineligible"`, causing `scheduler.ts:2241-2255` to fail in `< 1s` with `crash_infra` during brief runner reconnects/drains instead of waiting against `slotWaitDeadline` (`scheduler.ts:2165`). | Treat `"machine_ineligible"` as transiently waitable (bounded reconnect grace `min(30_000, slotWaitDeadline - now)`) when the target machine is `offline`/`draining` and NOT permanently `retired` or `degraded`. |
| **F6** | Breaker mislabeling, SSE/plan usage capture, boot orphan attempts & `activeWorkerLanes` drift | (a) `packages/core/src/machine/breakers.ts:191-214` hardcodes `kind: "build_loop"` / `pauseReason: "build_loop"` even when `build` and `check` passed (`!isBuildFailure`). (b) `packages/harness-libfx/src/sse-usage.ts:77` omits `p.response?.usage`, `llm-capture.ts:994-1002` / `sse-usage.ts:84` / `harness.ts:387` can enqueue onto a closed stream (`ERR_INVALID_STATE`), and `apiShape: "plan"` can log `usage: null` when `model.end` (`harness.ts:170-172`) has native usage. (c) `packages/control/src/runtime.ts:8099-8133` reconciles active jobs on boot without aborting/requeuing orphaned `submitted` attempts that have zero active jobs. (d) `packages/control/src/door/handlers.ts:2548-2551` counts all `run.lanes` entries with `status === "active"`, over-counting stale idle lanes after lowering `workerLanes`. | (a) Emit `kind: "goal_stalled"` / `pauseReason: "goal_stalled"` in Breaker 2 when `mode === "goal"` and `!isBuildFailure`. (b) Parse `p.response?.usage` in `sse-usage.ts:77`, guard closed-controller `enqueue` in `sse-usage.ts`, `llm-capture.ts`, and `harness.ts`, and backfill `onLlmExchange` usage from `model.end` `ev.data.usage` when capture usage is `null`. (c) Reconcile orphaned `submitted` attempts with no active job on Control boot (`runtime.ts:8099-8133`). (d) Scope `activeWorkerLanes` in `handlers.ts:2548-2551` to the active configured `workerLanes` set. |

#### Phase Milestones (`M1`–`M4`, Gated on Gate 5 Owner Sign-Off)

- **M1 — Unified WIP Draft Loop, Explicit Worker Tools & Tree-Hash Gate (`hill_climb` + `goal`):** Persistent `refs/thermite/runs/<runId>/draft/<laneId>` and `shelved/<laneId>/<seq>` refs tracked on `LaneState` (disjoint from live preview snapshot refs `wip/<laneId>/<seq>`); retire `"No changes to commit"` crash; explicit Control-brokered worker tools (`checkpoint_wip`, `submit_attempt` tree-hash admission gate, `discard_wip`, `escalate_blocker` → `NeedKind: "worker_blocked"`, `list_attempts` + `resolveAttemptIdPrefix` in `read_attempt_diff`/`read_attempt_logs`); non-submitting turn auto-checkpointing; and Sans-I/O stagnation breaker.
- **M2 — Hill-Climb Worker-Device Baseline, Regression Guard & Walled `run_probe` (`hill_climb` + shared diagnostic):** Lazy cached worker-device baseline (`run.worker_baseline_recorded`), relative delta + `workerMaxRegressionPct` soft-block (with `allowRegressionOverride` + `overrideReason`), `submissionGate` (`"verified_preview" | "explicit_only"`), and optional walled worker-device diagnostic probe (`run_probe` over existing `worker_preview` wall).
- **M3 — Goal DAG, Single-Goal Focus, Multi-Lane Rebase-on-Submit, `laneSubmitPolicy` & Watch Paths (`goal` + `hill_climb`):** `GoalS.dependsOn` acyclic DAG validation, pure Sans-I/O `selectNextGoalForLane`, `LaneState.activeGoalId`, single-goal prompts, goal-completion-bound `IdeaState`, multi-lane rebase-on-submit onto `bestFrontierAttemptId`, wiring `laneSubmitPolicy` (`await_verdict` vs `async_continue`), suppressing Goal Teacher `novel: true` distractions, and opt-in Tier 3 `buildWatchPaths`/`checkWatchPaths`.
- **M4 — Unified UI Parity, Docs, Credits & Full Verification:** Apply approved commit-pinned [`docs/plan/v1/mockups/worker-verified-submission/ui.patch`](../mockups/worker-verified-submission/ui.patch), switch Gate-4 `reqJson` passthrough in `packages/ui/src/app/api.ts` back to `client.call("runs.get" | "needs.list", ...)` (Tenet #2), update [`requirements.md`](../requirements.md) §5.26 & [`CREDITS.md`](../../../../CREDITS.md), regenerate [`docs/reference/api-mcp-cli.md`](../../../reference/api-mcp-cli.md), and run full automated + real-browser checks.

### 1.3 Proposed Requirements (`REQ-111`–`REQ-115`)

Proposed additions to [`docs/plan/v1/requirements.md`](../requirements.md) (`§5.26`, continuing cleanly after `REQ-110`; appended at Gate 6):

| ID | Wave · Goal · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-111` | `v1.2` · `Worker-Verified Submission Loop` · `Proposed` | As a **Solo Builder** or **Multi-Machine Lab Operator**, I want `hill_climb` and `goal` workers to iterate in a persistent per-lane WIP draft on their worker device and submit to the Judge only through an explicit tree-hash-verified `submit_attempt` gate (with explicit `checkpoint_wip`, `discard_wip`, and `escalate_blocker` tools), so unverified edits, truncated turns, and broken environments never waste exclusive Judge compute or crash on zero-diff turns. | **Accept:** `LaneState` tracks persistent per-lane `refs/thermite/runs/<runId>/draft/<laneId>` and `shelved/<laneId>/<seq>` refs (`AttemptStatus` unchanged; `0` SQL migrations; disjoint from existing preview refs `wip/<laneId>/<seq>` to avoid Git D/F conflicts); `submit_attempt` verifies `git write-tree === lastPreview.treeHash` (plus passing `build`, `check`, and target goal / public guards) under `submissionGate: "verified_preview"`, returning structured in-turn `NOT_READY` errors at `0` Judge cost; non-submitting turn endings (`end_turn`, `turns_limit`, `wall_limit`, `token_limit`, `context_full`) auto-checkpoint WIP without Judge dispatch; zero-diff turns never throw `"No changes to commit"`; `discard_wip` shelves dead-ends and resets worktree at `0` Judge cost; `escalate_blocker` opens a deduplicated `worker_blocked` Need (`scope: { laneId, goalId }`), pauses only the affected lane, and records `goalId` in `run.blockedGoalIds` when environment/spec-scoped; Sans-I/O stagnation breaker escalates Stage 1 → Teacher (`noSubmitTurns === 4` or `identicalPreviewErrorStreak === 3`) and Stage 2 → lane-only pause + `worker_blocked` Need (`noSubmitTurns >= 8` or `identicalPreviewErrorStreak >= 6`) with counter reset on resume (`0` hidden campaign caps). **Parity:** Additive `RunLane` / `Need` fields in `runs.get` / `needs.list` / `needs.resolve` across REST, MCP, CLI `--json`, and UI; `0` new `CORE_ACTIONS`; `run_worker` stays `403 FORBIDDEN` across Door. | [`phases/worker-verified-submission.md`](worker-verified-submission.md), refines `REQ-007`, `REQ-009`, `REQ-012`, `REQ-091` |
| `REQ-112` | `v1.2` · `Worker-Verified Submission Loop` · `Proposed` | As a **Solo Builder** running `hill_climb` campaigns on heterogeneous Worker and Judge GPUs, I want Control to lazily measure and cache a worker-device champion baseline, guard `submit_attempt` against clear worker regressions (with a documented stepping-stone override), and offer an optional walled worker-device `run_probe` diagnostic tool, so noisy near-ties and true wins reach paired A/B judging while clear regressions are caught locally on the worker GPU. | **Accept:** First `run_experiment` on a `(judgeEpoch, championCommitRef, machineId, deviceIds, caseName)` tuple measures and caches one `worker_preview` baseline via `run.worker_baseline_recorded` (bounded LRU `<= 16` on `RunState.workerBaselines`, invalidated on champion promotion or epoch bump); `run_experiment` returns direction-signed `relativeDeltaPct` against `workerBaselinePrimary`; `submit_attempt` hard-blocks non-finite metrics or public guard failures, admits improvements and noisy near-ties (`regressPct <= workerMaxRegressionPct`, default `0.05`), and soft-blocks worse regressions (`NOT_READY: WORKER_REGRESSION`) unless `allowRegressionOverride: true` + `overrideReason` (`>= 16` chars, audit-recorded); auto-degrades `submissionGate` to `"explicit_only"` when preview is disabled or no worker/shared device exists; optional `run_probe` runs strictly as `executionRole: "worker_preview"`, `includeHidden: false`, `--network=none`, blocked on `--wall host`, and NEVER updates `lastPreviewTreeHash`. **Parity:** `RunParallelismConfig.{submissionGate, workerMaxRegressionPct, workerProbe}` via `thermite.yaml`, `runs.update_config`, REST, MCP, CLI, and UI. | [`phases/worker-verified-submission.md`](worker-verified-submission.md), refines `REQ-007`, `REQ-012`, `REQ-091` |
| `REQ-113` | `v1.2` · `Worker-Verified Submission Loop` · `Proposed` | As a **Solo Builder** running multi-goal campaigns, I want explicit `dependsOn` prerequisite ordering, single-goal lane focus (`activeGoalId`), goal-completion-bound ideas, and ergonomic `list_attempts` + prefix ID lookup, so workers solve foundation goals before downstream goals without context thrash or broken inspection lookups. | **Accept:** `GoalS.dependsOn?: readonly string[]` (`depends_on` alias) validates in `parseCampaignYaml` (rejects unknown IDs, self-deps, cycles with cycle path, and public→hidden dependencies); pure Sans-I/O `selectNextGoalForLane` withholds unmet dependencies, assigns distinct unclaimed goals across parallel lanes (falling back to `competing: true` only when all eligible goals are claimed), skips `blockedGoalIds`, and defers `review: true` goals until all deterministic public goals pass; `lane.goal_assigned` records `LaneState.activeGoalId`; worker prompts spotlight the single `activeGoalId`; Goal `IdeaState` stays `claimed` (renewed on WIP/preview/submit) until Judge satisfies `targetGoalIds` or lane discards/escalates; `list_attempts` + `resolveAttemptIdPrefix` (`>= 6` chars) work in `read_attempt_diff` and `read_attempt_logs`. **Parity:** `thermite.yaml`, `campaigns.{validate,create,update}`, `runs.{get,update_campaign}`, REST, MCP, CLI, and UI. | [`phases/worker-verified-submission.md`](worker-verified-submission.md), refines `REQ-013`, `REQ-095` |
| `REQ-114` | `v1.2` · `Worker-Verified Submission Loop` · `Proposed` | As a **Multi-Machine Lab Operator**, I want parallel Goal lanes to rebase onto a newly advanced `bestFrontierAttemptId` during `submit_attempt` (and auto-shelve already-met competing drafts), `laneSubmitPolicy` to be enforced cleanly, Goal Teacher to stay focused on unmet goals, and optional `buildWatchPaths`/`checkWatchPaths` to skip redundant rebuilds without weakening clean-room promotion, so multi-lane campaigns scale linearly instead of diverging or wasting builds. | **Accept:** When `bestFrontierAttemptId !== lane.wipBaseAttemptId` during Goal `submit_attempt`, Control (a) auto-shelves and reassigns if `activeGoalId` is already met on the frontier (`NOT_READY: GOAL_ALREADY_MET_BY_FRONTIER`), or (b) performs 3-way merge/rebase onto `bestFrontierCommitRef` — returning in-turn `NOT_READY: REBASE_CONFLICT` with bounded conflict hunks on conflict, or running one automatic `worker_preview` (`build + check + activeGoalId`) on clean rebase (dispatching Judge only if green, else `NOT_READY: POST_REBASE_PREVIEW_FAILED`); `laneSubmitPolicy` (`"await_verdict"` default for Goal & 1-lane Hill-Climb; `"async_continue"` opt-in) is wired in Control's lane loop; Goal Teacher suppresses `novel: true` distractions while any deterministic goal remains unmet; opt-in Tier 3 `buildWatchPaths`/`checkWatchPaths` skip unaffected preview/incremental steps while final clean-room promotion ALWAYS runs full `build` + `check` unconditionally. **Parity:** `thermite.yaml`, `runs.{update_config,update_campaign}`, REST, MCP, CLI, and UI. | [`phases/worker-verified-submission.md`](worker-verified-submission.md), refines `REQ-013`, `REQ-094`, `REQ-095` |
| `REQ-115` | `v1.2` · `Worker-Verified Submission Loop` · `Proposed` | As a **Solo Builder**, I want existing Goal and Hill-Climb Run views and Live Trace to clearly separate Worker Lab Bench status (stage, focus goal, tree-hash gate, worker baseline delta, shelved dead-ends) from Judge verdicts and surface `worker_blocked` Needs cleanly without adding new tabs or visual clutter, so I can audit and steer lanes at a glance on desktop and mobile. | **Accept:** `0` new Core nav slots, `0` new Run tabs, `0` new Inspector tabs, `0` new plugin UI slots; `GoalSummaryMain` and `HillClimbSummaryMain` render a shared flat `1px`-hairline `Active lanes · Lab bench` band (`0` DOM when lanes lack worker-verified metadata) plus `dependsOn` sublines in Goal rows and compact `discard_wip` sub-rows in Hill-Climb; `RunNeedCard` renders `worker_blocked` Needs on stock `M.NeedCard` (uniform `1px` `border-needs-edge`, `6px` dot, `0` colored left border, `0 Judge jobs wasted`, `Dismiss` / `Resolve & resume lane`, plus `Redirect lane to other goal` strictly when `blocker.goalId` is present); `AgentThreadView` labels all 6 worker tools cleanly inside existing `TraceSteps`; UI consumes `runs.get` / `needs.list` via `@thermite/core/client` (`UI-on-Top`); verified in Chromium at `1440×900` & `390×844` Light & Dark (`0` console errors, `0px` horizontal overflow). **Parity:** `@thermite/ui` + [`docs/plan/v1/mockups/worker-verified-submission/`](../mockups/worker-verified-submission/). | [`phases/worker-verified-submission.md`](worker-verified-submission.md), `REQ-039`, `REQ-040`, `REQ-065` |

**Refined Existing Requirements:** `REQ-007` (reliability breakers), `REQ-009` (Hill-Climb statistical judging), `REQ-012` (live steering & worker/judge separation), `REQ-013` (Goal decomposition & verification), `REQ-091`–`REQ-095` (Goal frontier, Priority Idea Queue, worker preview, targetable multi-goal validation).

### 1.4 Hard Non-Goals, Tenet Compliance & Deployment Impact

- **Explicit Non-Goals (Not in this phase):**
  - Workers NEVER gain Judge authority, promotion authority, hidden-test visibility, or Door API/MCP access.
  - Zero new runtime npm dependencies, zero PostgreSQL SQL migrations (`014 → 014`), zero new `CORE_ACTIONS` (`86 → 86`), zero new Core nav slots (`5`), zero new Run tabs (`5`), zero breaking `PluginApi` changes (`plugin-breaks.json: []`).
  - Zero mandatory Runner daemon updates across `F1`–`F6` and `M1`–`M4` (persistent warm Runner probe containers across consecutive `run_probe` calls are explicitly deferred post-v1).
  - Never introduce hidden default turn, trial, time, or spend caps on research runs (`DROP-08` / Tenet #7).
- **Thermite v1 Tenet Compliance (All 7):**
  1. *Single Action Surface:* `CORE_ACTIONS` stays at `86`; strictly additive Zod fields on `RunLane`, `Need`, `GoalProgressSchema`, `RunParallelismConfigSchema`, `BootstrapGoalSpecS`, and `CampaignManifestPatchSchema` flow automatically to REST, MCP, CLI, OpenAPI, `/v1/catalog.json`, and `docs/reference/api-mcp-cli.md`.
  2. *UI-on-Top:* Gate 6 UI reads all additive fields exclusively through `@thermite/core/client` (`client.call("runs.get", ...)` and `client.call("needs.list", ...)`). Pure DAG validation, goal selection, and stagnation breaker logic live in `@thermite/core`.
  3. *Core + Plugins:* Core change (`0` new plugins, `0` breaking plugin API changes).
  4. *Sans-I/O Core:* `selectNextGoalForLane`, `dependsOn` DAG cycle/hidden-dep validation, `LaneState` reducers, `resolveAttemptIdPrefix`, and stagnation breakers in `packages/core/src/` import only `zod` (zero `node:*`, zero clocks/random/I/O).
  5. *Agents Never Judge & Honest Walls:* `run_experiment` and `run_probe` execute strictly with `kind: "worker_preview"`, `executionRole: "worker_preview"`, `cleanRoom: false`, `includeHidden: false`, `--network=none`, and zero hidden repos/mounts (double-enforced by Control and `packages/runner/src/worker.ts:1168-1185`). `run_worker` and `run_advisor` remain `403 FORBIDDEN` across Door/REST/MCP/plugins. Judge remains sole authority for verdicts, frontiers, and promotions.
  6. *Magnesium Design System:* Flat `1px` hairlines, tight `4/6/8px` radii, zero pill soup, zero raw Tailwind palette/arbitrary colors, and `left-border = selected only` (verified in `ui.patch`).
  7. *No Default Research Caps & No Check Ratchets:* Stagnation breaker escalates to Teacher (Stage 1) and opens a resumable lane-only `worker_blocked` Need (Stage 2, resetting counters on resume); never silently terminates a run.

#### Deployment Impact Matrix (Control-Only Rollout)

| Deliverable | Control Update? | Runner Update? | DB Migration? | Notes |
| --- | :---: | :---: | :---: | --- |
| **Track 1 Fixes (`F1`–`F6`)** | Yes | **No** | **No** | Pure Core/Control/Harness correctness fixes. |
| **M1 (WIP Ref, Worker Tools, Tree-Hash Gate, Stagnation Breaker)** | Yes | **No** | **No** | All tools brokered in-process inside Control; existing `worker_preview` job payload unchanged. |
| **M2 (Hill-Climb Worker Baseline, Regression Guard, Walled `run_probe`)** | Yes | **No** | **No** | Verified `packages/runner/src/worker.ts:1168-1185,1572-1595` already rejects `hiddenRepo`/`hiddenMounts` on `worker_preview` and executes `job.command` inside `--network=none` container with warm `:rw` cache. |
| **M3 (Goal DAG, Single-Goal Focus, Rebase-on-Submit, `laneSubmitPolicy`, Watch Paths)** | Yes | **No** | **No** | Git 3-way merge/rebase executes in Control's bare mirror; Runners receive immutable commit refs identically to today. |
| **M4 (UI Parity, Docs, Credits, E2E Verification)** | Yes (`@thermite/ui` bundle) | **No** | **No** | Zero Runner downtime, upgrades, or re-enrollment required for the entire phase. |

---

## 2. Gate 2 — Research, Verified Codebase Audit & Prior Art

### 2.1 Thermite Today — Verified Codebase Audit (`HEAD` `896eb153`)

Inspected directly on branch `v1` (`thermite@1.0.0-alpha.0`):

1. **Implicit Turn-End Auto-Submit & Worker Tool Injection (`packages/control/src/engine/scheduler.ts:2416-2490,2704-2750`):**
   - `runWorkerTrial` injects Control-brokered in-process tools (`propose_idea`, `run_experiment`, `read_attempt_diff`, `read_attempt_logs`) without exposing Door tokens (`run_worker` remains structurally denied).
   - At turn completion (`scheduler.ts:2704`), only `stopReason === "error" || "cancelled"` short-circuit; `end_turn`, `turns_limit`, `wall_limit`, `token_limit`, and `context_full` (`packages/harness-libfx/src/harness.ts:88-90`, `guards.ts:658-668`) fall through unconditionally to `commitTrialChanges` and `attempt.submitted`.
2. **Worktree Commits, Zero-Diff Crash & Ref Cleanup (`packages/control/src/walls/worktree.ts:110,349-361,806-843`, `packages/control/src/engine/recovery.ts:408-419`):**
   - `worktree.ts:354` throws `valE("No changes to commit")` on empty diffs, caught in `recovery.ts:408-419` as a trial error streak.
   - `runWipPreviewRefName` (`worktree.ts:110-112`, called at `scheduler.ts:2546`) already creates per-lane preview snapshot refs at `refs/thermite/runs/<runId>/wip/<laneId>/<seq>`, and `cleanupRunRefs` (`worktree.ts:806-843`) already enumerates and cleans all non-preserved refs under `refs/thermite/runs/<runId>/` on run close. Placing the mutable WIP draft under `refs/thermite/runs/<runId>/draft/<laneId>` avoids Git directory/file (`D/F`) ref lock collisions with live `wip/<laneId>/<seq>` preview refs.
3. **Goal Frontier, Review Goals & `carried_forward` (`packages/core/src/machine/goal-frontier.ts:166-171,605-609`, `packages/control/src/engine/scheduler.ts:810-814,3405-3436,3848-3852`, `packages/control/src/campaigns/progress.ts:322-324`, `packages/control/src/runtime.ts:5901-5915`):**
   - `scheduler.ts:810-811` marks empty-`run` review goals passed; `scheduler.ts:3848-3852` sets `reviewStatus = "skipped"` without removing them from `passedGoalIds`; `goal-frontier.ts:166-171` consumes `passedGoalIds` blindly (unlike `progress.ts:322-324`).
   - `goal-frontier.ts:605` increments `frontierGeneration` on normal `"advance"`, triggering `bumpLaneSessionGen` across all lanes (`runtime.ts:5901-5915`).
   - `scheduler.ts:3405-3436` resolves `carried_forward` from run-wide `frontierMetMask` and single-attempt `changedFiles` rather than the actual base attempt's verified `metMask` and cumulative `base..candidate` diff.
4. **Config, Schemas & Runner `worker_preview` Isolation (`packages/core/src/machine/{types,state,resources,events,breakers}.ts`, `packages/core/src/campaign/yaml.ts`, `packages/core/src/api/actions.ts`, `packages/runner/src/worker.ts`):**
   - `RunParallelismConfig` (`packages/core/src/machine/resources.ts:67-75`, re-exported at `types.ts:8`), `RunParallelismConfigSchema` (`packages/core/src/api/actions.ts:340-348`), and `yaml.ts:876` (`"laneSubmitPolicy:lane_submit_policy"`) already declare `laneSubmitPolicy`, but Control's lane loop never reads it.
   - `GoalS` (`packages/core/src/campaign/yaml.ts:599-621`), `BootstrapGoalSpecS` (`actions.ts:1113`), `GoalProgressSchema` (`actions.ts:1276-1283`), and `CampaignManifestPatchSchema` (`actions.ts:1765-1825`) define Goal fields (`watchPaths`, `review`, `hidden`, etc.) with clean extension points for `dependsOn`, `buildWatchPaths`, and `checkWatchPaths`.
   - `NeedKind` (`types.ts:105-112`), `NeedScope` (`types.ts:144-149`), `sameScope` (`state.ts:357-361`), `RunLane` (`actions.ts:1369-1373`), and `Need` (`actions.ts:1418-1425`) provide clean additive slots with zero new `CORE_ACTIONS` (`86`).
   - `packages/control/src/engine/advisors.ts:927-930,1417-1418` suppresses Goal Teacher `novel: true` only when `0` functional goals pass (bring-up mode), allowing distracting `novel: true` tasks once the first goal passes.
   - `packages/runner/src/worker.ts:1168-1185` already enforces that `executionRole === "worker_preview"` rejects `hiddenRepo`/`hiddenMounts`, and `worker.ts:1572-1595` already runs `job.command` inside the provisioned `--network=none` container with warm `:rw` cache — making `run_probe` 100% compatible with deployed Runners today.

### 2.2 Prior Art & Credits Plan

| Prior Art | Authors / Owner | License | Public Link | What Thermite Uses (Studied Only — Zero Code Copied) | `CREDITS.md` Status |
| --- | --- | --- | --- | --- | --- |
| **SWE-agent & mini-swe-agent** | Princeton NLP (Yang, Jimenez, Wettig et al.) | MIT (code); CC BY 4.0 (paper) | https://github.com/SWE-agent/SWE-agent | Explicit `submit` tool separated from exploratory edit/test turns so agents iterate in-workspace before emitting a final candidate patch. | **Already credited** ([`CREDITS.md`](../../../../CREDITS.md) line 343 — extend note in M4) |
| **OpenHands / CodeAct** | All Hands AI / OpenHands contributors | MIT | https://github.com/OpenHands/OpenHands | Explicit agent finish / blocked-state signaling and sandboxed diagnostic command execution separated from evaluation harness scoring. | **Already credited** ([`CREDITS.md`](../../../../CREDITS.md) line 343 — extend note in M4) |
| **Aider** | Paul Gauthier & contributors | Apache-2.0 | https://github.com/Aider-AI/aider | Edit → local test/lint verification → auto-commit / undo-on-dead-end git draft loop. | **Already credited** ([`CREDITS.md`](../../../../CREDITS.md) line 45 — extend note in M4) |
| **Bazel Remote Execution API (REAPI)** | Bazel Authors | Apache-2.0 | https://github.com/bazelbuild/remote-apis | Content-addressed tree/action digest verification (`git write-tree` SHA matching last verified preview tree) guaranteeing verified code equals submitted code. | **Add studied-only row in M4** |
| **Bors-ng / Merge Queue** | Bors-ng Contributors | MIT / Apache-2.0 | https://github.com/bors-ng/bors-ng | Rebase-on-submit onto moving mainline (`bestFrontierAttemptId`) + mandatory post-rebase re-verification before merging/judging. | **Add studied-only row in M4** |
| **Gerrit Code Review** | Gerrit Contributors | Apache-2.0 | https://www.gerritcodereview.com/ | Patchset/shelved-draft ref namespace (`refs/thermite/runs/.../draft/*`, `shelved/*`) distinct from promoted commits. | **Add studied-only row in M4** |

### 2.3 Empirical Status (Verified vs. Not Yet Tested)

- **Verified before Gate 5:**
  - Every file path, line citation, `CORE_ACTIONS` (`86`), `DOMAIN_EVENT_TYPES` (`50`), `MIGRATIONS` (`014`), `REST_NON_ACTION_ALLOWLIST` (`41`), `PLUGIN_UI_SLOTS` (`12`), and Runner `worker_preview` guard (`packages/runner/src/worker.ts:1168-1185,1572-1595`) verified directly against `HEAD` `896eb153`.
  - Gate 4 commit-pinned real-app patch mockup verified via `npm run ui:mockup:patch -- check`, `npm run check:design`, `npm run check:boundaries`, `node scripts/checks/public.mjs --untracked`, and real headless Chromium Playwright across `1440×900` and `390×844` Light & Dark on all `4` tabs + `Ready (3/3)` toggle + interactive Need resolution (`0` console/page/HTTP errors, `0px` horizontal overflow).
- **Explicitly NOT tested yet (verified at Gate 6 before merge):**
  - Live multi-turn `libfx` sessions calling `checkpoint_wip` → `run_experiment` → `submit_attempt` (`NOT_READY` recovery + passing commit) against Control + PGlite and real PostgreSQL 18 + NATS `2.15.1`.
  - Live multi-GPU `gpu-box-1` (`cuda-0` Judge + `cuda-1` Worker) Hill-Climb worker baseline caching and Goal 2-lane rebase-on-submit conflict + clean auto-preview flows.

---

## 3. Gate 3 — Unified Core & Engine Architecture (`hill_climb` + `goal`)

### 3.1 Worker Device (Lab Bench) vs. Judge Device (Courtroom)

```mermaid
flowchart LR
  subgraph Control["Control Service (Single Writer + Policy Wall)"]
    WT["Lane Worktree + Draft Ref (refs/.../draft/laneId)"]
    GATE["submit_attempt Tree-Hash Admission Gate"]
    REB["Goal Rebase-on-Submit (onto bestFrontierAttemptId)"]
    JUDGE_Q["Judge Dispatch Queue (Exclusive)"]
  end

  subgraph WorkerDev["Worker / Shared Device (Lab Bench)"]
    PREV["run_experiment (worker_preview, public only, --network=none)"]
    PROBE["run_probe (optional diagnostic, --network=none, no hidden mounts)"]
    WBASE["Worker Baseline Cache (Hill-Climb champion on worker GPU)"]
  end

  subgraph JudgeDev["Judge Device (Courtroom - Clean Room)"]
    EVAL["Paired A/B Blocks (Hill-Climb) / Full Goals + Hidden + Review (Goal)"]
    PROM["Statistical Judge & Frontier / Champion Promotion"]
  end

  WT -->|"edit_file / checkpoint_wip"| WT
  WT -->|"snapshot treeHash"| PREV
  WT -->|"diagnostic cmd (never satisfies gate)"| PROBE
  PREV -->|"cache champion baseline once"| WBASE
  PREV -->|"records lastPreview.treeHash + pass/metric"| GATE
  WT -->|"discard_wip -> refs/.../shelved/laneId/seq"| WT
  WT -->|"submit_attempt"| GATE
  GATE -->|"NOT_READY (0 Judge cost)"| WT
  GATE -->|"Goal: behind bestFrontierAttemptId?"| REB
  REB -->|"conflict / post-rebase fail (0 Judge cost)"| WT
  REB -->|"clean + verified"| JUDGE_Q
  GATE -->|"Hill-Climb / fresh Goal verified"| JUDGE_Q
  JUDGE_Q -->|"attempt.submitted"| EVAL
  EVAL --> PROM
```

### 3.2 Persistent Working Draft Refs & `LaneState` Model (Trade-Off Analysis)

#### Git Ref Layout (Bare Mirror in `packages/control/src/walls/worktree.ts`)

- `refs/thermite/runs/<runId>/draft/<laneId>` (`runWipDraftRefName`) — mutable per-lane working draft commit ref updated atomically on `checkpoint_wip`, `run_experiment`, rebase, or non-submitting turn end.
- `refs/thermite/runs/<runId>/shelved/<laneId>/<seq>` (`runShelvedWipRefName`) — preserved dead-end / pivoted / superseded drafts created by `discard_wip` or Goal competing-approach preemption (inspectable via git/diff, never counted as attempts).
- `refs/thermite/runs/<runId>/wip/<laneId>/<seq>` — **existing** preview snapshot ref (`runWipPreviewRefName` at `worktree.ts:110-112`, called at `scheduler.ts:2546`), retained as-is and paired with its exact `git write-tree` SHA (`treeHash`). Using a disjoint `draft/<laneId>` prefix guarantees **zero Git directory/file (`D/F`) ref lock collision** with existing `wip/<laneId>/<seq>` refs on live runs without requiring any ref migration.
- **Automatic GC cleanup:** `cleanupRunRefs` (`worktree.ts:806-843`) already enumerates `refs/thermite/runs/<runId>/` and deletes every non-preserved ref on run close — `draft/*`, `shelved/*`, and `wip/*` clean up automatically with zero leak risk.

#### Trade-Off Analysis: `LaneState` Working Fields vs. `AttemptStatus: "working"`

| Dimension | Option A *(Recommended)*: Working Fields on `LaneState` + `4` Additive Events | Option B *(Rejected)*: Add `"working"` to `AttemptStatus` |
| --- | --- | --- |
| Attempt counts, `maxAttempts`, sparklines, lineage | 100% pure — `AttemptState` remains strictly immutable Judge-submitted candidates (`AttemptStatus` unchanged). | Pollutes `state.attempts`, skews `maxAttempts`, forces filtering `"working"` out of charts, `attempts.list`, lineage, and `isTerminalAttemptStatus`. |
| Multi-turn mutation semantics | Naturally 1 mutable WIP draft per lane mapped 1:1 to `refs/.../draft/<laneId>`. | Forces mutating `AttemptState.commitRef`/`changedFiles`/`summary` in place, violating immutable-attempt assumptions. |
| SQL & Replay compatibility | 100% event-sourced on `ControlState` via optional `LaneState` fields (`0` SQL migrations; old snapshots replay untouched). | Requires new mutable attempt events or `thermite_attempts` filtering. |
| Live UI / CLI visibility | `lane.workingPhase` + `lane.lastPreview` directly surface Lab Bench status in `runs.get`. | Forces joining lanes against mutable pseudo-attempts. |

**Decision:** Keep `AttemptStatus` strictly unchanged (`"submitted" | "judged" | "held" | "promoted" | "declined" | "invalidated" | "aborted"`). Store all in-progress draft, preview, and shelved metadata on **`LaneState`** (`packages/core/src/machine/state.ts`).

#### Exact TypeScript Contracts (`packages/core/src/machine/{types,resources,state}.ts`)

```ts
export type LaneWorkingPhase =
  | "idle"
  | "working"
  | "previewing"
  | "ready"
  | "blocked"
  | "awaiting_verdict";

export type SubmissionGateMode = "verified_preview" | "explicit_only";

export type BlockerCategory =
  | "missing_asset"
  | "env_broken"
  | "impossible_spec"
  | "toolchain_error"
  | "external_dependency"
  | "other";

export type LaneLastPreview = Readonly<{
  treeHash: string;
  commitRef: string;
  outcome: JobOutcome;
  /** Projected in `runs.get`: `!lane.wipTreeHash || lane.wipTreeHash === treeHash`. */
  matchesWorktree?: boolean;
  buildPassed?: boolean;
  checkPassed?: boolean;
  passedGoalIds?: readonly string[];
  failedGoalIds?: readonly string[];
  /** Bound target goal (required in Goal mode) or claimed idea (required in Hill-Climb mode). */
  targetGoalId?: string;
  targetIdeaId?: string;
  checksPassed?: number;
  checksTotal?: number;
  primary?: number;
  baselinePrimary?: number;
  /** Direction-signed percent: > 0 always means improvement in `metricDirection`. */
  relativeDeltaPct?: number;
  guardsOk?: boolean;
  /** Projected from campaign score config in `runs.get` for accurate Hill-Climb sign/unit display. */
  metricUnit?: string;
  metricDirection?: MetricDirection;
  caseName?: string;
  machineId?: string;
  deviceLabel?: string;
  /** Projected in `runs.get` from run's judge pool & whether preview triggered Judge dispatch. */
  judgeLabel?: string;
  judgeUntouched?: boolean;
  errorHash?: string;
  at: number;
}>;

export type LaneShelvedWip = Readonly<{
  seq: number;
  ref: string;
  reason: string;
  primary?: number;
  baselinePrimary?: number;
  relativeDeltaPct?: number;
  /** Optional server-formatted metric delta summary (e.g. `"44.9 ms (+9.0%)"`). */
  metricSummary?: string;
  deviceLabel?: string;
  at: number;
}>;

export type NeedBlockerDetail = Readonly<{
  category: BlockerCategory;
  laneId?: string;
  goalId?: string;
  deviceLabel?: string;
  evidence: string;
  judgeJobsWasted: number;
  /** Eligible unblocked public goals available for operator redirect in Goal mode. */
  alternateGoalIds?: readonly string[];
}>;

export type WorkerBaselineEntry = Readonly<{
  judgeEpoch: number;
  championCommitRef: string;
  machineId: string;
  deviceIds: readonly string[];
  caseName?: string;
  primary: number;
  metrics?: Readonly<Record<string, number>>;
  measuredAt: number;
}>;
```

- **Additive optional fields on `LaneState` (`packages/core/src/machine/state.ts`) & `RunLane` (`packages/core/src/api/actions.ts:1369-1373`):**
  - Persisted on `LaneState`: `workingPhase`, `activeGoalId`, `activeGoalCompeting`, `workerDeviceLabel`, `judgeDeviceLabel`, `wipRef` (`refs/thermite/runs/<runId>/draft/<laneId>`), `wipCommitRef`, `wipTreeHash`, `wipBaseCommitRef`, `wipBaseAttemptId`, `wipSummary`, `wipTurns`, `lastPreview`, `noSubmitTurns`, `identicalPreviewErrorHash`, `identicalPreviewErrorStreak`, `shelvedCount`, `recentShelved` *(bounded ring of last `3` `LaneShelvedWip` entries)*.
  - Projected cleanly onto `RunLane` in `runs.get` (derived from `LaneState` + open `worker_blocked` Need for that lane): `workingPhase`, `activeGoalId`, `activeGoalCompeting`, `workerDeviceLabel`, `judgeDeviceLabel`, `wipCommitRef`, `wipTreeHash`, `wipTurns`, `lastPreview` *(with `matchesWorktree`, `metricUnit`, `metricDirection`, `judgeLabel`, `judgeUntouched` populated)*, `noSubmitTurns`, `shelvedCount`, `recentShelved`, `blockedNeedId`, `blockedGoalId`, `blockedReason`.
- **Additive optional fields on `RunState` (`packages/core/src/machine/state.ts`):**
  `frontierPinGeneration`, `frontierAdvanceSeq`, `workerBaselines` *(bounded LRU max `16` entries)*, `blockedGoalIds`.
- **Additive union/type extensions (`packages/core/src/machine/{types,resources,state}.ts`):**
  - `NeedKind` (`types.ts:105-112`): add `"worker_blocked"` (single unified kind across `hill_climb` and `goal`; never add a duplicate `"goal_blocked"` kind).
  - `NeedScope` (`types.ts:144-149`): add `goalId?: string`; update `sameScope` (`state.ts:357-361`) to compare `a.goalId === b.goalId`; attach optional `blocker?: NeedBlockerDetail` on `NeedState` and `need.opened`.
  - `RunParallelismConfig` (`resources.ts:67-75`, `actions.ts:340-348`): add optional Tier 1 runtime fields `submissionGate?: SubmissionGateMode`, `workerMaxRegressionPct?: number` (`>= 0 && <= 1`, default `0.05`), and `workerProbe?: boolean` (default `true` on OS-walled worker/shared devices, `false` on `--wall host`).

### 3.3 Retiring `"No changes to commit"` Crash (`hill_climb` + `goal`)

Replace the throwing path at `packages/control/src/walls/worktree.ts:354` with a pure-wrapper helper `computeWorktreeTreeState(worktreeDir, { baseCommitRef, editablePaths, manifest })` that stages allowed files into a temporary index (`GIT_INDEX_FILE`), rejects out-of-scope edits and `runtime.dockerfile`, computes `git write-tree` → `treeHash`, and collects `git diff --cached --name-only <baseCommitRef>` → `changedFiles`:

- `checkpoint_wip`: `changedFiles.length === 0` returns `{ ok: true, noop: true, treeHash, changedFiles: [] }` (`0` errors).
- `submit_attempt`: `changedFiles.length === 0` returns in-turn `{ ok: false, code: "NOT_READY", reasonCode: "NO_CHANGES", ... }` (`0` Judge cost, no crash).
- Non-submitting turn end: preserves existing `wipCommitRef` when clean (or auto-checkpoints dirty edits), increments `noSubmitTurns`, and never throws `"No changes to commit"`.

### 3.4 Explicit Control-Brokered Worker Tools (In-Process; Zero Door Access)

Injected inside `runWorkerTrial` (`packages/control/src/engine/scheduler.ts:2416-2653`) for `mode === "hill_climb" || mode === "goal"` (`list_attempts` + prefix lookup also apply to `research`):

| Tool | Inputs (`required`) | Behavior & Guarantees | Output |
| --- | --- | --- | --- |
| **`run_experiment`** *(tightened)* | **Goal:** `{ goalId, build?, check? }` (`goalId` required, must match `lane.activeGoalId`); **Hill-Climb:** `{ ideaId, caseName?, build?, check? }` (`ideaId` required, must match lane's claimed `activeIdeaId`) | Runs `worker_preview` (`--network=none`, `includeHidden: false`) on the lane's worker/shared device and binds `lane.lastPreview` to `(treeHash, targetGoalId)` (Goal) or `(treeHash, targetIdeaId)` (Hill-Climb). In Hill-Climb, if the Priority Idea Queue is empty, the worker first registers and claims its hypothesis via `propose_idea({ title, hypothesis, claimForSelf: true })` so every experiment and submission is explicitly tied to a real `ideaId`. | `{ advisory: true, treeHash, targetGoalId?, targetIdeaId?, outcome, steps?, primary?, workerBaselinePrimary?, relativeDeltaPct?, guardsOk?, gateStatus }` |
| **`checkpoint_wip`** | `{ summary, notes? }` (`summary`) | Validates `editable_paths` + `runtime.dockerfile`, commits current worktree onto `refs/thermite/runs/<runId>/draft/<laneId>`, emits `lane.wip_updated`, renews claimed idea lease. Zero-diff returns `noop: true`. | `{ ok, commitRef, treeHash, changedFiles, wipTurns, noop? }` |
| **`submit_attempt`** | **Goal:** `{ goalId, summary }` (`goalId`, `summary`); **Hill-Climb:** `{ ideaId, summary, allowRegressionOverride?, overrideReason? }` (`ideaId`, `summary`) | Runs synchronous `(treeHash, target)` admission gate (below) + Goal multi-lane rebase-on-submit (§3.7). Fails immediately in-turn (`NOT_READY`) if the worker's `run_experiment` for that exact `(treeHash, goalId)` or `(treeHash, ideaId)` failed, never ran, or was invalidated by later edits. Only on pass commits immutable `refs/thermite/runs/<runId>/attempts/<attemptId>`, emits `attempt.submitted`, clears WIP, and signals clean turn completion for immediate Judge dispatch. | `{ ok: true, accepted: true, attemptId, commitRef, treeHash, queuedForJudge: true }` OR structured `NOT_READY` (`0` Judge cost) |
| **`discard_wip`** | `{ reason, ideaId? }` (`reason`) | If worktree/WIP differs from `wipBaseCommitRef`, snapshots it to `refs/thermite/runs/<runId>/shelved/<laneId>/<seq>`, resets worktree cleanly to champion (`hill_climb`) or frontier/base (`goal`), clears `wip*` & `lastPreview`, resets stagnation streaks, marks the discarded Hill-Climb `ideaId` (or releases Goal idea) with worker-device evidence so proven dead-ends are not repeated, emits `lane.wip_shelved`. | `{ ok: true, shelvedRef, resetToCommitRef, resetToAttemptId?, judgeJobsUsed: 0 }` |
| **`escalate_blocker`** | `{ category, summary, evidence, goalId? }` (`category`, `summary`, `evidence`) | Auto-checkpoints dirty WIP, opens/deduplicates `NeedKind: "worker_blocked"` on `scope: { laneId, goalId }` (open `NeedState` items at `state.ts:170-179` are inherently non-blocking — never halting healthy sibling lanes unless `run.status === "paused"`), pauses ONLY this lane (`workingPhase: "blocked"`), adds `goalId` to `run.blockedGoalIds` for env/spec categories (`missing_asset`, `env_broken`, `impossible_spec`, `external_dependency`), populates `NeedBlockerDetail.alternateGoalIds` in Goal mode, and ends turn cleanly at `0` Judge cost. | `{ ok: true, needId, deduplicated, lanePaused: true, judgeJobsUsed: 0 }` |
| **`list_attempts`** + prefix lookup | `{ limit?, laneId?, status? }` (default `20`, max `50`) | Returns bounded recent attempts with `{ attemptId, shortId, laneId, status, summary, primary, metricDelta, passedGoalIds, frontierStage, createdAt }`. Shared `resolveAttemptIdPrefix(state, runId, rawId)` (`>= 6` chars) wired into `read_attempt_diff` & `read_attempt_logs` (exact match → unique prefix → `VALIDATION_ERROR` listing ambiguous candidates / `NOT_FOUND`). | `{ attempts: [...] }` |
| **`run_probe`** *(optional — Decision #3)* | `{ command, timeoutMs? }` (`command`) | Snapshots worktree to preview ref and dispatches an existing `kind: "worker_preview"`, `executionRole: "worker_preview"`, `cleanRoom: false`, `includeHidden: false` job with `command: ["sh", "-c", command]`, `timeoutMs = min(timeoutMs ?? 60_000, campaignTimeoutMs, 300_000)`, `--network=none`, `:ro` public mounts, `:rw` build cache (`0` Runner upgrades). Blocked when `enableWorkerPreview === false`, `parallelism.workerProbe === false`, or `--wall host`. Never runs on Judge-only devices and **NEVER updates `lane.lastPreview` or `lastPreviewTreeHash`**. Output bounded by `60 KiB` `capToolOutput`; logged in `thermite_jobs`. | `{ exitCode, durationMs, output, truncated, jobId }` |

#### `submit_attempt` Hard Tree-Hash Admission Gate

Executed synchronously before `attempt.submitted`:

1. **Worktree check:** Run `computeWorktreeTreeState`:
   - `disallowedFiles.length > 0` → `NOT_READY: OUT_OF_SCOPE_FILES`.
   - `changedFiles.length === 0` → `NOT_READY: NO_CHANGES`.
2. **Effective gate resolution:** `effectiveGate = resolveSubmissionGate(run, req)` — `"verified_preview"` whenever worker preview is enabled and a worker/shared device exists (unless explicitly set to `"explicit_only"`), auto-degrading to `"explicit_only"` otherwise.
3. **Tree-hash, target binding & check verification (when `effectiveGate === "verified_preview"`):**
   - Require `lane.lastPreview !== undefined && lane.lastPreview.treeHash === treeHash` → else `NOT_READY: STALE_OR_MISSING_PREVIEW`.
   - **Target binding check:**
     - **Goal mode:** Require `goalId === lane.activeGoalId` AND `lane.lastPreview.targetGoalId === goalId` → else `NOT_READY: TARGET_MISMATCH` (blocks previewing an already-met goal like `build` and submitting for an untested target goal).
     - **Hill-Climb mode:** Require `ideaId === lane.activeIdeaId` AND `lane.lastPreview.targetIdeaId === ideaId` → else `NOT_READY: TARGET_MISMATCH` (every experiment and submission must prove the exact claimed `ideaId`).
   - Require `lane.lastPreview.outcome === "ok"` and `buildPassed !== false` → else `NOT_READY: PREVIEW_BUILD_OR_CHECK_FAILED`.
   - If campaign defines `check`, require `lane.lastPreview.checkPassed === true` (if worker ran `run_experiment({ check: false })`, `checkPassed` is `undefined` → `NOT_READY: CHECK_NOT_VERIFIED`).
   - **Goal mode:** For deterministic public goal `goalId`, require `goalId ∈ lane.lastPreview.passedGoalIds` → else `NOT_READY: TARGET_GOAL_FAILED`.
   - **Hill-Climb mode:** Require finite `lane.lastPreview.primary` and `guardsOk !== false` → else `NOT_READY: PREVIEW_METRIC_OR_GUARD_FAILED`; compare against cached `workerBaseline.primary` (§3.6) and soft-block regressions exceeding `workerMaxRegressionPct` (`NOT_READY: WORKER_REGRESSION`) unless `allowRegressionOverride === true && overrideReason.trim().length >= 16`.
4. **Goal Multi-Lane Rebase-on-Submit:** When `run.mode === "goal"` and `run.bestFrontierAttemptId && run.bestFrontierAttemptId !== lane.wipBaseAttemptId`, run §3.7 step 5.
5. **Accept:** Commit immutable attempt ref, emit `attempt.submitted`, clear WIP, set `workingPhase` per `laneSubmitPolicy`, and dispatch Judge immediately.

**Structured `NOT_READY` return shape (never crashes turn; `0` Judge cost):**

```ts
type SubmitNotReady = Readonly<{
  ok: false;
  code: "NOT_READY";
  reasonCode:
    | "NO_CHANGES"
    | "OUT_OF_SCOPE_FILES"
    | "STALE_OR_MISSING_PREVIEW"
    | "TARGET_MISMATCH"
    | "PREVIEW_BUILD_OR_CHECK_FAILED"
    | "CHECK_NOT_VERIFIED"
    | "TARGET_GOAL_FAILED"
    | "PREVIEW_METRIC_OR_GUARD_FAILED"
    | "WORKER_REGRESSION"
    | "REBASE_CONFLICT"
    | "POST_REBASE_PREVIEW_FAILED"
    | "GOAL_ALREADY_MET_BY_FRONTIER";
  detail: string;
  nextAction: string;
  meta?: Readonly<Record<string, unknown>>;
}>;
```

### 3.5 Non-Submitting Turn Endings & Sans-I/O Stagnation Breaker

- **Turn endings without `submit_attempt` (`end_turn`, `turns_limit`, `wall_limit`, `token_limit`, `context_full`):**
  1. Never emit `attempt.submitted` and never dispatch Judge.
  2. Auto-checkpoint dirty editable changes to `refs/thermite/runs/<runId>/draft/<laneId>` (`lane.wip_updated`, `wipTurns += 1`, `noSubmitTurns += 1`).
  3. Keep worktree and `libfx` session intact across turns (on `context_full`, roll session with a compact WIP handoff block citing `wipCommitRef`, `activeGoalId`, `changedFiles`, and `lastPreview`).
  4. Inject a concise next-turn continuation prompt reminding the worker to preview with `run_experiment` and conclude via `submit_attempt`, `discard_wip`, or `escalate_blocker`.
- **Pure Sans-I/O Stagnation Breaker (`packages/core/src/machine/breakers.ts`):**
  - Tracks `LaneState.noSubmitTurns` and `LaneState.identicalPreviewErrorStreak` (incremented on `lane.wip_updated` when a failing preview repeats the prior `errorHash`; reset on passing preview, new `errorHash`, `submit_attempt`, or `discard_wip`).
  - **Stage 1 (`noSubmitTurns === 4` OR `identicalPreviewErrorStreak === 3`):** Emits `trigger_advisor` (`role: "teacher"`, `reason: "lane_stagnation"`).
  - **Stage 2 (`noSubmitTurns >= 8` OR `identicalPreviewErrorStreak >= 6`):** Pauses **only that lane** (`pauseReason: "worker_blocked"` or `"goal_stalled"`, `workingPhase: "blocked"`) and opens a deduplicated `worker_blocked` Need (`scope: { laneId, goalId }`). Resuming the lane or resolving the Need via `needs.resolve` resets `noSubmitTurns = 0` and `identicalPreviewErrorStreak = 0` (`0` hidden campaign caps).

### 3.6 Hill-Climb Worker-Device Baseline & Regression Guard

1. **Deterministic cache key:** `${judgeEpoch}:${championCommitRef}:${machineId}:${[...deviceIds].sort().join(",")}:${caseName ?? "default"}`.
2. **Lazy measurement:** On a worker lane's first `run_experiment({ caseName? })` when `run.workerBaselines?.[key]` is absent, Control runs ONE `worker_preview` job at `championCommitRef` on that lane's worker device (`0` Judge cost, warm cache) and records `run.worker_baseline_recorded` (bounded LRU max `16` entries on `RunState.workerBaselines`, invalidated automatically when `championCommitRef` or `judgeEpoch` advances).
3. **Direction-aware delta enrichment:** `run_experiment` computes signed `relativeDeltaPct` where positive = improvement (`min`: `(base - cand) / |base|`; `max`: `(cand - base) / |base|`; safely falls back to raw delta if `base === 0`) and returns `{ advisory: true, treeHash, outcome, primary, workerBaselinePrimary, relativeDeltaPct, guardsOk, guardViolations, gateStatus, note }`.
4. **Admission rule:**
   - Hard `NOT_READY` on build/check failure, non-finite primary metric, or public guard failure.
   - Admitted to Judge paired A/B blocks on improvement or noisy near-tie (`regressPct <= workerMaxRegressionPct`, default `0.05`).
   - Soft-blocked (`NOT_READY: WORKER_REGRESSION`) when `regressPct > workerMaxRegressionPct`; worker may iterate, call `discard_wip`, or submit explicitly with `allowRegressionOverride: true` + `overrideReason` (`>= 16` chars, audit-recorded) so cross-GPU hardware differences or stepping-stone edits are never permanently trapped.

### 3.7 Goal Mode Single-Goal Focus, `dependsOn` DAG, Rebase-on-Submit & `laneSubmitPolicy`

1. **`GoalS.dependsOn?: readonly string[]`** (`packages/core/src/campaign/yaml.ts:599-621`, `depends_on` alias):
   - Validated in `parseCampaignYaml`: rejects unknown goal IDs, self-dependencies, cycles (reporting exact cycle path via Kahn's topological sort / 3-color DFS), and any public (`hidden !== true`) goal depending on a `hidden: true` goal (preventing hidden-goal existence leakage to workers).
   - Omitted `dependsOn` preserves declaration order (100% backward compatible). Classified under existing Tier 3 (`judgeFields` in `diff.ts`; see Gate 5 Decision #6 for Tier 2 alternative).
2. **Pure Sans-I/O `selectNextGoalForLane`** (`packages/core/src/campaign/goal-select.ts`):
   ```ts
   export function selectNextGoalForLane(input: Readonly<{
     goals: readonly GoalS[];
     metGoalIds: readonly string[];
     laneId: string;
     activeLaneGoals: Readonly<Record<string, string>>;
     blockedGoalIds?: readonly string[];
     preferredGoalIds?: readonly string[];
   }>): Readonly<{ goalId: string; competing: boolean; readyGoalIds: readonly string[] }> | null
   ```
   - Excludes `metGoalIds`, `hidden: true`, and `blockedGoalIds`; defers `review: true` goals until all deterministic public goals are met; filters to goals whose `dependsOn` are all met; prefers unclaimed `preferredGoalIds`, then first unclaimed eligible goal (`competing: false`), falling back to highest-priority eligible goal (`competing: true`) only when all eligible goals are already claimed. Dispatches `lane.goal_assigned`.
3. **Single-Goal Focused Prompts:** `buildWorkerPrompts` shows a compact DAG status list (`met`, `active [this lane]`, `active [other lane]`, `blocked`, `waiting on: [...]`, `review`) and spotlights ONE `lane.activeGoalId` with its exact command, metric/op/target, and latest diagnostics, instructing the worker to verify `run_experiment({ goalId: activeGoalId, check: true })` before calling `submit_attempt({ goalId: activeGoalId, summary })`.
4. **Goal-Completion-Bound `IdeaState` (`packages/core/src/machine/{ideas,reduce}.ts`):** Claimed Goal ideas stay `claimed` across multi-turn WIP iterations (lease renewed on `checkpoint_wip`, `run_experiment`, `attempt.submitted`) until Judge satisfies `idea.payload.targetGoalIds` (`idea.completed`), the lane calls `discard_wip`/`escalate_blocker` or hits Stage 2 stagnation (`idea.released` / `failed`), or an operator/Teacher dismisses it.
5. **Multi-Lane Rebase-on-Submit onto `bestFrontierAttemptId`:** Checked inside Goal `submit_attempt` when `bestId = run.bestFrontierAttemptId` differs from `lane.wipBaseAttemptId`:
   - **Case A (`activeGoalId` already met on `bestFrontierAttemptId`):** Auto-shelve lane WIP to `refs/thermite/runs/<runId>/shelved/<laneId>/<seq>`, reset lane worktree onto `bestFrontierCommitRef`, reassign next eligible goal via `selectNextGoalForLane`, and return `NOT_READY: GOAL_ALREADY_MET_BY_FRONTIER` at `0` Judge cost.
   - **Case B (Distinct goal not yet met on `bestFrontierAttemptId`):** Run 3-way merge/rebase (`git merge-tree --write-tree --merge-base=<base> <frontier> <wip>` or rebase) in Control's mirror:
     - *Conflict:* Materialize conflict markers into lane worktree (updating `wipBaseCommitRef` / `wipBaseAttemptId`), invalidate `lastPreview`, and return `NOT_READY: REBASE_CONFLICT` with `conflictedFiles` and bounded hunks so the worker resolves in-turn at `0` Judge cost.
     - *Clean:* Materialize rebased commit into worktree & `draft/<laneId>`, update `wipBaseAttemptId = bestId`, and run ONE automatic `worker_preview` (`build + check + activeGoalId`) on the lane's worker device — if green, update `lastPreview.treeHash = rebasedTreeHash` and proceed directly to `attempt.submitted`; if failed, update `lastPreview` and return `NOT_READY: POST_REBASE_PREVIEW_FAILED` at `0` Judge cost.
6. **Wiring `laneSubmitPolicy` (`packages/core/src/machine/resources.ts:65,73`):**
   - `"await_verdict"` *(default for `goal` and 1-lane `hill_climb`)*: lane sets `workingPhase: "awaiting_verdict"` and waits for its Judge verdict before starting the next turn.
   - `"async_continue"` *(opt-in for multi-lane `hill_climb` or independent Goal DAG branches)*: lane immediately moves to the next unclaimed eligible goal (excluding goals with in-flight submitted attempts) or next Hill-Climb hypothesis while Judge evaluates concurrently.
7. **Goal Teacher Focus (`packages/control/src/engine/advisors.ts:927-930,1417-1418`):** Suppress `novel: true` / "propose an unexplored angle" prompts whenever `run.mode === "goal"` and ANY deterministic goal remains unmet (expanding today's `0`-goal bring-up suppression), focusing Teacher on stalled `activeGoalId`s and prerequisite blockers.
8. **Opt-in Tier 3 `buildWatchPaths` & `checkWatchPaths`:** Optional glob arrays (`build_watch_paths`/`buildWatchPaths`, `check_watch_paths`/`checkWatchPaths`) validated via `validateEditablePaths`, wired into `computeJudgeDigest`, `diff.ts` (`judgeFields`, Tier 3), `patch.ts`, and `CampaignManifestPatchSchema`. Omitted (default) always runs `build` + `check`. When configured, preview and incremental Judge may skip `build`/`check` ONLY when cumulative changed files since the verified base commit have zero glob overlap AND the base commit already verified that step; **final clean-room promotion sweep ALWAYS executes full `build` + `check` unconditionally.**

### 3.8 Exact API, Schema, Event, CLI & MCP Surface Diff (Surface Parity)

| Surface | Change (`HEAD` `896eb153`) | Backward Compatibility |
| --- | --- | --- |
| **`CORE_ACTIONS`** (`packages/core/src/api/actions.ts`) | **0 new actions** (`86 → 86`), **0 new HTTP routes**, **0 `REST_NON_ACTION_ALLOWLIST` changes** (`41 → 41`). | 100% compatible. |
| **Additive Zod Schemas** (`packages/core/src/api/actions.ts`) | `RunLane` (`:1369-1373`, returned by `runs.get`): add optional `workingPhase`, `activeGoalId`, `activeGoalCompeting`, `workerDeviceLabel`, `judgeDeviceLabel`, `wipCommitRef`, `wipTreeHash`, `wipTurns`, `lastPreview` *(matching `LaneLastPreview` in §3.2)*, `noSubmitTurns`, `shelvedCount`, `recentShelved` *(matching `LaneShelvedWip` in §3.2)*, `blockedNeedId`, `blockedGoalId`, `blockedReason`. `Need` (`:1418-1425`, returned by `needs.list` & `runs.get`): add optional `scope` (incl. `goalId`) and `blocker` (`NeedBlockerDetail` incl. `alternateGoalIds`). `GoalProgressSchema` (`:1276-1283`): add optional `dependsOn`, `activeLaneId`, `waitingOnGoalIds`, `blockedByNeedId`. `RunParallelismConfigSchema` (`:340-348`): add optional `submissionGate`, `workerMaxRegressionPct`, `workerProbe`. `BootstrapGoalSpecS` (`:1113`): add optional `dependsOn` only. Top-level `CampaignManifestPatchSchema` (`:1765-1825`): add optional top-level `buildWatchPaths` and `checkWatchPaths` (its `goals` array inherits `dependsOn` from `BootstrapGoalSpecS`). | Strictly additive optional fields; existing clients ignore unknown fields safely. |
| **`DomainEvent`** (`packages/core/src/machine/events.ts`) | **+4 additive events (`50 → 54`):** `lane.goal_assigned`, `lane.wip_updated`, `lane.wip_shelved`, `run.worker_baseline_recorded`. Additive optional `blocker` on `need.opened`. | Replay-safe; historical event logs replay identically with all new fields `undefined`. |
| **PostgreSQL 18 Schema** (`packages/control/src/record/migrations.ts`) | **0 SQL migrations (`014 → 014`).** All new state is event-sourced in `thermite_events` / `thermite_projections`. | Zero migration risk. |
| **CLI & MCP** | **0 new CLI commands.** Existing `thermite runs get`, `thermite needs list/resolve`, `thermite runs config`, and MCP tools automatically expose additive fields. Regenerate [`docs/reference/api-mcp-cli.md`](../../../reference/api-mcp-cli.md) via `npm run docs:generate`. | 100% parity via `CORE_ACTIONS`. |

### 3.9 Security & Trust Boundary Verification

- **Agents Never Judge (Tenet #5):** Internal `run_worker` and `run_advisor` principals stay structurally `403 FORBIDDEN` across REST, MCP, and plugin endpoints; all 6 new tools run in-process inside Control's worker turn harness with zero Door credentials.
- **Public-Only Offline Lab Bench:** Both `run_experiment` and `run_probe` ALWAYS set `executionRole: "worker_preview"`, `cleanRoom: false`, `includeHidden: false`, `--network=none`, and zero `hiddenRepo`/`hiddenMounts` (double-checked in Control and `packages/runner/src/worker.ts:1168-1185`). `run_probe` is disabled automatically on `--wall host` and NEVER sets `lastPreviewTreeHash`.
- **Sound Judge & Promotion Guarantees:** Worker previews never emit `Verdict`, never advance `frontierMetMask`, and never promote champions. Unreviewed `review: true` goals are excluded from `frontierMetMask` (`F1`); `carried_forward` checks the true base attempt's `metMask` and cumulative `base..candidate` diff (`F3`); and final clean-room promotion unconditionally runs full `build` + `check` + all public & hidden checks.

---

## 4. Gate 4 — UX Discovery, IA Check & Commit-Pinned Real-App Mockup

### 4.1 Four Mandatory Gate 4 IA Questions

1. **Placement:** **0 new Core nav slots**, **0 new Run tabs**, **0 new Inspector tabs**, and **0 new plugin UI slots (`PLUGIN_UI_SLOTS` stays `12`).** Every visual update mounts strictly inline inside existing **Campaigns › Run Workspace** surfaces: `Summary` (`run.summary.main` built-ins `GoalSummaryMain` & `HillClimbSummaryMain`), `M.NeedCard` (`RunNeedCard`), and `Live trace` / right-hand `BesidePanel` `Trace` (`AgentThreadView` + Magnesium `TraceSteps`).
2. **Clutter & Subtraction:**
   - Adds **1** flat `1px`-hairline `Active lanes · Lab bench` band inside `GoalSummaryMain` and `HillClimbSummaryMain` (`0` DOM when lanes have no worker-verified metadata), **1** quiet `dependsOn` mono subline inside existing Goal rows (`0` new table columns), and readable labels for the 6 explicit worker tools inside existing compact 1-line `TraceSteps` rows.
   - **Subtracts / replaces:** Replaces `GoalSummaryMain`'s collapsed `Pipeline` fold copy (`Patch → Building → Verifying → Judging`) in-place with `Lab Bench (WIP) → Worker Preview → Tree-Hash Gate → Judge` when active; keeps WIP/shelved counts as quiet right-aligned mono metadata (`2 WIP checkpoints · 1 shelved`) with zero pill soup; avoids redundant lane chips on Goal rows (`Status` column already carries `Active · lane-1`); and preserves the single flame primary CTA in the Run header.
3. **One Home, One Word:**
   - **Worker Device (Lab Bench)** state (`workingPhase`, `activeGoalId`, `lastPreview`, `wipTurns`, `shelvedCount`, `recentShelved`) lives once inside `RunSummaryViews` (never duplicated on Home or Compute).
   - **Judge Device (Courtroom)** verdicts (`StepChart`, `GoalFrontier`, `AttemptsGridCard`) stay visibly separate from unverified worker previews and locally shelved dead-ends (`discard_wip`).
   - **External blockers (`escalate_blocker`)** surface once on stock `M.NeedCard` (`kind: "worker_blocked"`) with uniform `1px` `border-needs-edge`, circular `6px` dot, zero colored left border, `0 Judge jobs wasted`, and mode-appropriate resolution actions (`Dismiss`, `Resolve & resume lane`, plus `Redirect lane to other goal` strictly when `blocker.goalId` is set in Goal mode — never leaking Goal copy onto Hill-Climb `worker_blocked` Needs).
4. **Empty, Dense & Error States:**
   - **Empty / Legacy runs:** `ActiveLanesLabStrip` renders `0` DOM when `lanes` lack worker-verified fields; `GoalSummaryMain` preserves existing wording; `dependsOn` sublines hide when omitted.
   - **Dense / Mobile (`390px`):** Mono preview lines, WIP counters, `dependsOn` lists (`break-words`), and `M.NeedCard` action buttons wrap cleanly with `0px` horizontal overflow; `BesidePanel` collapses to an on-demand mobile sheet while `Live trace` (`?tab=live`) gives full-width inspection.
   - **Error / Blocked states:** Rejected `submit_attempt` returns structured in-turn `NOT_READY` rendered in destructive ink inside `TraceSteps` (`submit_attempt · NOT_READY`, `0` Judge cost); external blockers render on `M.NeedCard` with exact `category`, worker `deviceLabel`, `evidence`, `0 Judge jobs wasted`, and one-click recovery.

### 4.2 Surface Mapping Table (Inline `ui.patch`)

| Surface / File (in `ui.patch`) | Core IA Slot | What Changes | Magnesium / Gate 4 Invariant |
| --- | --- | --- | --- |
| `packages/ui/src/app/RunSummaryViews.tsx` | `Campaigns › Run › Summary` (`run.summary.main`) | Adds shared `ActiveLanesLabStrip` (flat `1px`-hairline band: Goal shows `lane-1` stage, `focus: smoke-short`, tree-hash gate `build ✓ · check ✓ · smoke-short ✗ (2/3 checks) — Judge untouched`, quiet mono WIP/shelved counts; Hill-Climb shows worker baseline comparison `41.2 ms → 37.8 ms (-8.3%) · build ✓ · check ✓ · tree 4e91b0a verified → submitting to Judge cuda-0` + compact `discard_wip` sub-row `44.9 ms (+9.0%) · shelved on worker · 0 Judge trials burned`). Adds `dependsOn` prerequisite subline (`after: … ✓` / `waiting on: …`) and `Active · lane-1` / `Waiting` / `Blocked` / `Ready` states in Goal ledger + segmented bar + collapsed Pipeline fold. | Flat `1px` hairlines, `4/6/8px` radii, `tabular-nums`, zero nested cards, zero pill soup, zero colored/thick left borders (`left-border = selected only`), `0` DOM when empty. |
| `packages/ui/src/app/RunView.tsx` + `packages/ui/src/app/HomeView.tsx` | `Campaigns › Run › Summary` & `Home › Needs you` (`M.NeedCard`) + `?tab=` deep-link | Extends `RunNeedCard` for `worker_blocked` Needs to render `Worker blocked · <lane> · <goal>`, blocker `category`, worker device, `evidence`, and `0 Judge jobs wasted` inside `M.NeedCard`'s existing `note` prop; passes `{ goalId: need.blocker?.goalId }` to `getNeedResolutionActions` in both `RunView` and `HomeView` so Goal redirect stays scoped to Goal blockers; wires optional `initialTab` (`?tab=summary\|live\|attempts\|results\|journal`). | Reuses stock `M.NeedCard` (uniform `1px border-needs-edge`, `6px` dot, zero colored left border); keeps single flame CTA in Run header; zero new widgets on Home. |
| `packages/ui/src/app/AgentThreadView.tsx` + `packages/design-system/src/chat/trace-steps.tsx` | `Campaigns › Run › Live trace` & `BesidePanel › Trace` | Adds `WORKER_TOOL_LABELS` (`checkpoint_wip`, `run_experiment`, `run_probe`, `submit_attempt` highlighting `NOT_READY` rejections, `discard_wip`, `escalate_blocker`, `list_attempts`) and keeps `TraceTitle` `shrink-0` while `TraceDescription` truncates cleanly in narrow `BesidePanel` and `390px` viewports. | Compact 1-line `TraceSteps` rows; tool labels legible across `1440px` beside-panel and `390px` mobile. |
| `packages/ui/src/app/api.ts` + `packages/ui/src/App.tsx` | Shared UI client types & `#/runs/:runId?tab=` parser | Adds additive `LaneWorkingPhase`, `LaneLastPreview`, `LaneShelvedWip`, `RunLaneDetail`, `GoalProgressWithDeps`, and `NeedBlockerDetail` types matching §3.2 1:1, adds unified `worker_blocked` actions in `getNeedResolutionActions` (`Dismiss`, `Resolve & resume lane`, and `Redirect lane to other goal` scoped strictly to when `blocker?.goalId` is present), and parses `?tab=` in `App.tsx`. *(Gate 6 M4 requirement: `ui.patch` temporarily uses `reqJson` passthrough in `Api.getRun` / `Api.listNeeds` strictly during Gate 4 because `baseCommit`'s `packages/core` Zod schemas strip unknown keys; switch directly back to `client.call("runs.get", ...)` and `client.call("needs.list", ...)` in M4 once M1 adds those fields to `CORE_ACTIONS`, preserving Tenet #2 UI-on-Top 100%.)* | 100% UI-on-Top in Gate 6; `0` new routes or `CORE_ACTIONS`. |

### 4.3 Commit-Pinned Real-App Patch Mockup & Verification

- **Location:** [`docs/plan/v1/mockups/worker-verified-submission/`](../mockups/worker-verified-submission/) (`mockup.json`, `ui.patch`, `mock.tsx`; live `packages/` and `plugins/` remain `100%` untouched on `v1`).
- **Pinned `baseCommit`:** `896eb1533b1c0edbb357d95b7dabd28949c73fd3`.
- **Preview command:** `npm run ui:mockup` → Phase dropdown **`Worker-Verified Submission Loop (Goal + Hill-Climb)`** (`worker-verified-submission`).
- **Tabs & interactive states (100% public-safe fixtures: `gpu-box-1`, `cuda-0` Judge, `cuda-1` Worker, `sm90-kernel-qual`, `cuda-fp8-gemm`):**
  - `1. Goal · Working` (`#/runs/run_goal_sm90`) — DAG `dependsOn` checklist + `Active lanes · Lab bench` + `laneState` toggle (`Working (2/3)` | `Ready (3/3)` | `Blocked`).
  - `2. Goal · Blocked` (`#/runs/run_goal_blocked`) — `M.NeedCard` external blocker (`missing_asset`, `0 Judge jobs wasted`, interactive `Resolve & resume lane` / `Redirect lane to other goal` / `Dismiss`).
  - `3. Hill-Climb · Lab Bench` (`#/runs/run_hc_fp8`) — `StepChart` + `Guards` separated from worker-device preview baseline delta (`41.2 ms → 37.8 ms (-8.3%)`) and shelved `discard_wip` dead-end (`44.9 ms (+9.0%) · 0 Judge trials burned`).
  - `4. Live Trace` (`#/runs/run_goal_sm90?tab=live`) — full-width `TraceSteps` showing `checkpoint_wip`, `run_experiment`, rejected `submit_attempt · NOT_READY`, and accepted tree-hash-verified `submit_attempt`.
- **Gate 4 Checks Run & Passed:** `npm run ui:mockup:patch -- check`, `npm run check:design`, `npm run check:boundaries`, `node scripts/checks/public.mjs --untracked`, Vite mockup bundle build (`buildPhaseBundle`), and headless Chromium Playwright across `1440×900` & `390×844` Light & Dark on all `4` tabs + `Ready (3/3)` toggle + interactive Need resolution (`0` console/page/HTTP errors, `0px` horizontal overflow, uniform `1px` `M.NeedCard` border verified).

### 4.4 Files, Schema & Cut Line

| Package / path | Change | Est. Prod LOC |
| --- | --- | ---: |
| `packages/core/src/machine/{types,resources,state,events,reduce,breakers,ideas,goal-frontier}.ts` | `LaneWorkingPhase`, `LaneLastPreview`, `LaneShelvedWip`, `NeedBlockerDetail`, `WorkerBaselineEntry`, `NeedKind: "worker_blocked"`, `NeedScope.goalId`, `RunParallelismConfig` fields, `4` additive domain events (`50 → 54`), `LaneState` WIP/preview/shelved reducers, `resolveAttemptIdPrefix`, stagnation breaker, goal-completion-bound `IdeaState` | `~440` |
| `packages/core/src/campaign/{yaml,goal-select,diff,patch}.ts` | `GoalS.dependsOn` + cycle/unknown/hidden-dep validation, pure Sans-I/O `selectNextGoalForLane`, Tier 3 `buildWatchPaths` / `checkWatchPaths` | `~220` |
| `packages/core/src/api/actions.ts` | Strictly additive Zod fields on `RunLane`, `Need`, `GoalProgressSchema`, `RunParallelismConfigSchema`, `BootstrapGoalSpecS`, `CampaignManifestPatchSchema` (`0` new actions) | `~90` |
| `packages/control/src/walls/worktree.ts` | `computeWorktreeTreeState`, `runWipDraftRefName` (`draft/<laneId>`) & `runShelvedWipRefName` (`shelved/<laneId>/<seq>`) ref helpers (preserving existing `wip/<laneId>/<seq>` preview refs), retire `"No changes to commit"` throw, bare-mirror 3-way rebase helper | `~280` |
| `packages/control/src/engine/{scheduler,advisors,recovery}.ts` | `checkpoint_wip`, `submit_attempt` tree-hash gate, `discard_wip`, `escalate_blocker`, `list_attempts` + prefix lookup, walled `run_probe`, Hill-Climb worker baseline cache & regression guard, Goal multi-lane rebase-on-submit + auto-preview, Goal Teacher `novel: true` suppression, non-submitting turn auto-checkpointing | `~980` |
| `packages/control/src/{runtime,door/handlers,campaigns/progress}.ts` | Wire `laneSubmitPolicy`, `worker_blocked` Need resolution (`resolve`/`redirect`/`dismiss` + `blockedGoalIds` clearing), `RunLane` / `Need` / `GoalProgress` projection in `runs.get` / `needs.list` | `~260` |
| `packages/ui/src/{App.tsx,app/HomeView.tsx,app/RunSummaryViews.tsx,app/RunView.tsx,app/AgentThreadView.tsx,app/api.ts}` + `packages/design-system/src/chat/trace-steps.tsx` | Apply approved `docs/plan/v1/mockups/worker-verified-submission/ui.patch` (`7` files) and switch `Api.getRun` / `Api.listNeeds` back to `client.call(...)` | `~110` *(net on top of patch)* |
| **Total Estimated Production LOC (`M1`–`M4`)** | *(Within `<= 2,800` prod LOC bound; `0` SQL migrations, `0` Runner changes, `0` new deps)* | **`~2,380`** |

- **Schema / migrations:** `None` (`0` core migrations; `0` plugin schemas).
- **Cut order if LOC bound is pressured:** Drop first: `buildWatchPaths`/`checkWatchPaths` (saving `~140 LOC`), then `run_probe` (deferring diagnostic probe to a follow-up PR while keeping `run_experiment`, saving `~180 LOC`). **Never cut:** `LaneState` WIP draft lifecycle, explicit `submit_attempt` tree-hash admission gate, non-submitting turn auto-checkpointing, `discard_wip`, `escalate_blocker` → `worker_blocked`, Hill-Climb worker-device baseline & regression guard, Goal `dependsOn` DAG + single-goal focus + multi-lane rebase-on-submit, `laneSubmitPolicy`, and `Agents Never Judge` walls.

---

## 5. Gate 5 — Owner Decisions & Sign-Off (Hard Stop)

Please lock the `6` product/policy calls below before production implementation begins (`M1`–`M4`):

| # | Decision | Recommended Default | Alternative(s) |
| :-: | --- | --- | --- |
| **1** | **Default `submissionGate` policy** | **`(Recommended)` `"verified_preview"`** whenever a worker or shared device is available (auto-degrading cleanly to `"explicit_only"` only when preview is disabled or no worker/shared device exists), editable live as a Tier 1 `parallelism` setting without bumping `judgeEpoch`. | Default `"explicit_only"` and require opting into `"verified_preview"` per campaign. |
| **2** | **Hill-Climb worker regression guard (`workerMaxRegressionPct`)** | **`(Recommended)` Soft-block regressions worse than `5%` (`0.05`)** vs. cached worker-device baseline (`NOT_READY: WORKER_REGRESSION`), admitting improvements and noisy near-ties (`<= 5%`), with explicit `allowRegressionOverride: true` + `overrideReason` (`>= 16` chars, audit-logged) for cross-GPU or stepping-stone cases. | **A:** Hard-block any regression `> workerMaxRegressionPct` with no override. **B:** Warn-only on worker timing delta (hard-block only build/check/public-guard failures). |
| **3** | **Walled worker-device diagnostic probe (`run_probe`)** | **`(Recommended)` Ship in `M2` enabled by default (`parallelism.workerProbe: true`)** whenever an OS-walled worker/shared device exists (auto-disabled on `--wall host`), strictly offline (`--network=none`, `includeHidden: false`, never satisfies `submit_attempt` tree-hash gate, `0` Runner updates). | Default `workerProbe: false` (opt-in) or defer to a post-phase follow-up. |
| **4** | **Goal `laneSubmitPolicy` default & multi-lane rebase-on-submit** | **`(Recommended)` Default `laneSubmitPolicy: "await_verdict"`** for `goal` (and 1-lane `hill_climb`); on clean multi-lane Goal rebase-on-submit onto `bestFrontierAttemptId`, automatically run ONE fast `worker_preview` (`build + check + activeGoalId`) before queuing Judge (returning `NOT_READY` in-turn on conflict or post-rebase failure at `0` Judge cost). | Return `NOT_READY: REBASED_REVERIFY_REQUIRED` after clean rebase and let the worker explicitly call `run_experiment` + `submit_attempt` again. |
| **5** | **Stagnation breaker thresholds & `worker_blocked` pause scope** | **`(Recommended)` Stage 1 Teacher at `noSubmitTurns: 4` or `identicalPreviewErrorStreak: 3`; Stage 2 pause lane only + deduplicated `worker_blocked` Need at `noSubmitTurns: 8` or `identicalPreviewErrorStreak: 6`** (resuming resets counters; zero default campaign caps). | Pause entire run on Stage 2 or use stricter/looser turn thresholds. |
| **6** | **Goal `dependsOn` & `buildWatchPaths`/`checkWatchPaths` mutability tier** | **`(Recommended)` Optional Tier 3 (`judge`) fields:** omitted `dependsOn` preserves declaration order; omitted watch paths always run `build` + `check`; final clean-room promotion sweep unconditionally runs full `build` + `check`. | Classify `dependsOn` as Tier 2 (`scope`) so operators can reorder goal prerequisites mid-run without bumping `judgeEpoch`. |

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `repo owner` · Date: `2026-12-10` · Decisions locked: `1–6 all Recommended defaults (verified_preview default, 5% soft Hill-Climb regression guard with audited override, walled run_probe on by default, await_verdict + auto-preview on clean Goal rebase, Stage 1/2 stagnation 4/3 & 8/6 lane-only pause, Tier 3 dependsOn & buildWatchPaths/checkWatchPaths; run_experiment & submit_attempt bound to required goalId in Goal mode and required ideaId in Hill-Climb mode)`

---

## 6. Gate 6 — Milestone Build Plan, Failing-First Tests & Human Checks

### 6.1 Prerequisite Track 1 (`Fix` Commits — Ship Independently with Failing-First Tests)

- [x] **F1–F3 (`packages/core/tests/track1-goal-fixes.test.ts`, `packages/control/tests/track1-goal-fixes.test.ts`, commit `5f61ccda`):** Failing-first tests proving unreviewed `review: true` (`reviewStatus: "skipped"`) stays out of `frontierMetMask` (`F1`), `frontierAdvanceSeq` leaves live lane sessions intact while `frontierPinGeneration` bumps them (`F2`), and `carried_forward` uses actual base-attempt `metMask` + cumulative `git diff --name-only <base> <candidate>` (`F3`).
- [x] **F4–F5 (`packages/control/tests/track1-goal-fixes.test.ts`, commit `5f61ccda`):** Failing-first tests proving truncated `turns_limit`/`wall_limit`/`token_limit`/`context_full` never auto-submit to Judge (`F4`) and transient `machine_ineligible` waits up to reconnect grace instead of `0s` `crash_infra` (`F5`).
- [x] **F6 (`packages/core/tests/track1-goal-fixes.test.ts`, `packages/core/tests/default-stall-breakers.test.ts`, `packages/harness-libfx/tests/llm-capture.test.ts`, `packages/control/tests/track1-goal-fixes.test.ts`, commit `5f61ccda`):** Failing-first tests proving Goal Breaker 2 emits `goal_stalled` when `build` + `check` passed, `sse-usage.ts` parses `p.response?.usage`, closed-controller `enqueue` guards prevent `ERR_INVALID_STATE`, `model.end` backfills null capture usage, boot reconciliation cleans orphaned `submitted` attempts with `0` active jobs, and `activeWorkerLanes` scopes to active configured `workerLanes`.

### 6.2 Ordered Phase Milestones (`M1`–`M4`, After Gate 5 Sign-Off)

**M1. Unified WIP Draft Loop, Explicit Worker Tools & Tree-Hash Gate**
- [x] Core Sans-I/O reducer & stagnation breaker tests (`< 1s`, `packages/core/tests/worker-verified-submission.test.ts`, commit `08cc8dd1`): replay of `lane.wip_updated`, `lane.wip_shelved`, `worker_blocked` Need dedup on `{ laneId, goalId }`, `idea.enqueued.claimForLaneId` / `LaneState.activeIdeaId`, `noSubmitTurns` / `identicalPreviewErrorStreak` Stage 1 → Teacher & Stage 2 → lane-only pause + Need, and counter reset on resume.
- [x] Control `submit_attempt` tree-hash & target-binding gate tests (`packages/control/tests/worker-verified-submission.test.ts`, `packages/control/tests/worktree-wip-rebase.test.ts`, commits `c878c051`, `e6b88cdb`): stale edit after preview → `NOT_READY: STALE_OR_MISSING_PREVIEW`, target mismatch (`goalId` / `ideaId`) → `NOT_READY: TARGET_MISMATCH`, omitted `check` when `req.check` exists → `NOT_READY: CHECK_NOT_VERIFIED`, zero-diff → `NOT_READY: NO_CHANGES` (no crash), out-of-scope file → `NOT_READY: OUT_OF_SCOPE_FILES`, matching passing preview → `attempt.submitted` + Judge dispatch.
- [x] Control lifecycle & ergonomics tests (`packages/control/tests/worker-verified-submission.test.ts`, `packages/control/tests/worker-verified-projections.test.ts`, commits `c878c051`, `e6b88cdb`): `propose_idea({ claimForSelf: true })`, `discard_wip` shelving to `refs/.../shelved/<laneId>/<seq>` + clean worktree reset (`0` Judge jobs), `escalate_blocker` lane pause + `needs.resolve` resume/redirect, non-submitting turn auto-checkpointing (`end_turn`/`turns_limit`/`wall_limit`/`token_limit`/`context_full`), `list_attempts` + `resolveAttemptIdPrefix` in `read_attempt_diff`/`read_attempt_logs`.

**M2. Hill-Climb Worker-Device Baseline, Regression Guard & Walled `run_probe`**
- [x] Worker baseline cache tests (`packages/core/tests/worker-verified-submission.test.ts`, `packages/control/tests/worker-verified-submission.test.ts`, commits `08cc8dd1`, `e6b88cdb`): `run.worker_baseline_recorded` measured once per `(judgeEpoch, championCommitRef, machineId, deviceIds, caseName)`, reused on subsequent previews, bounded LRU `<= 16`, invalidated on champion promotion or epoch bump.
- [x] Hill-Climb regression guard tests (`packages/control/tests/worker-verified-submission.test.ts`, commit `e6b88cdb`): public guard failure → hard `NOT_READY`, noisy `<= 5%` regression → admitted, worse regression → soft-blocked (`NOT_READY: WORKER_REGRESSION`) unless `allowRegressionOverride: true` + `overrideReason` (`>= 16` chars), `submissionGate: "explicit_only"` auto-degrade when preview disabled or no worker/shared device exists.
- [x] Walled `run_probe` tests (`packages/control/tests/worker-verified-submission.test.ts`, commit `e6b88cdb`): dispatches `executionRole: "worker_preview"` with `includeHidden: false` & `--network=none`, capped at `60 KiB`, blocked on `--wall host` and Judge-only devices, never updates `lane.lastPreview` or `lastPreviewTreeHash`.

**M3. Goal DAG, Single-Goal Focus, Multi-Lane Rebase-on-Submit, `laneSubmitPolicy` & Watch Paths**
- [x] `parseCampaignYaml` DAG tests (`packages/core/tests/worker-verified-submission.test.ts`, commit `08cc8dd1`): valid `dependsOn` DAG passes; cycle rejected with exact cycle path; unknown dep rejected; self-dep rejected; public→hidden dep rejected.
- [x] Pure Sans-I/O `selectNextGoalForLane` tests (`packages/core/tests/worker-verified-submission.test.ts`, commit `08cc8dd1`): unmet deps withheld, distinct unclaimed goals assigned across parallel lanes, competing fallback when all eligible claimed, `review: true` deferred until deterministic public goals pass, `blockedGoalIds` skipped.
- [x] Multi-lane rebase-on-submit integration tests (`packages/control/tests/worktree-wip-rebase.test.ts`, `packages/control/tests/worker-verified-submission.test.ts`, commits `c878c051`, `e6b88cdb`): clean distinct-goal rebase + automatic `worker_preview` → `[A, B]` reaches Judge; merge conflict → `NOT_READY: REBASE_CONFLICT` with hunks at `0` Judge cost; post-rebase preview failure → `NOT_READY: POST_REBASE_PREVIEW_FAILED`; competing goal already met on frontier → auto-shelve + reassign (`NOT_READY: GOAL_ALREADY_MET_BY_FRONTIER`).
- [x] Policy & optimization tests (`packages/core/tests/worker-verified-submission.test.ts`, `packages/control/tests/worker-verified-projections.test.ts`, `packages/control/tests/worker-verified-submission.test.ts`, commits `08cc8dd1`, `c878c051`, `e6b88cdb`): `laneSubmitPolicy` (`await_verdict` vs `async_continue`), goal-completion-bound `IdeaState` across multi-turn WIP, Goal Teacher `novel: true` suppression while deterministic goals remain unmet, Tier 3 `buildWatchPaths`/`checkWatchPaths` (including unconditional full `build` + `check` on clean-room promotion sweep).

**M4. Unified UI Parity, Docs, Credits & Full Verification**
- [x] Apply approved `git apply --3way docs/plan/v1/mockups/worker-verified-submission/ui.patch` onto `v1`, and switch `Api.getRun` / `Api.listNeeds` in `packages/ui/src/app/api.ts` back to `@thermite/core/client` `client.call(...)` (100% Tenet #2 UI-on-Top; commit `1600c81e` + `packages/ui/tests/worker-verified-submission-ui.test.ts`).
- [x] Run full local verification suite: `npm run check -- --all` (`typecheck` 19 configs, `lint` 682 files, `check:public` 1389 files, `check:design`, `check:boundaries`, `docs:check`, `registries:check`, `npm test` `1147` pass / `0` fail / `2` pre-existing skipped across `1149` tests, `build:ui`, `check:plugin-css`), `packages/control/tests/api-parity-security.test.ts` (`6/6` pass; `run_worker` stays `403`, `CORE_ACTIONS = 86` parity), and `node scripts/checks/public.mjs --untracked` (`0` hits).
- [x] Real headless Chromium visual verification at `1440×900` & `390×844` in Light and Dark modes against live `npm run dev:portal` (`32/32` checks pass: `24/24` seeded routes across Home, Campaigns, Goal Run, Hill-Climb Run, and Live Trace + `8/8` live built Goal Lab Bench / DAG `dependsOn` / `worker_blocked` `M.NeedCard` / Hill-Climb Lab Bench & shelved `discard_wip` states; `0` console/page/HTTP errors, `0px` horizontal overflow, uniform `1px` `M.NeedCard` borders; plus live `POST /v1/campaigns/validate` Goal DAG pass & cycle rejection).
- [x] Same-commit docs & attribution updates: verify [`docs/reference/api-mcp-cli.md`](../../../reference/api-mcp-cli.md) via `npm run docs:generate` / `--check`, append `REQ-111`–`REQ-115` (`Implemented`) to [`docs/plan/v1/requirements.md`](../requirements.md) §5.26, and update [`CREDITS.md`](../../../../CREDITS.md) (extending `SWE-agent`, `OpenHands`, and `Aider` notes and adding studied-only entries for `Bazel REAPI`, `Bors-ng`, and `Gerrit Code Review`).

### 6.3 Human Verification Checks (Owner Runs Before Archiving to `phases/_completed/`)

- [ ] **Goal single-goal lab bench:** Start a multi-goal campaign with `dependsOn` on `gpu-box-1` (`cuda-0` Judge, `cuda-1` Worker); verify the worker edits and previews on `cuda-1`, receives `NOT_READY` when attempting to submit a stale/failing tree (`0` Judge jobs dispatched), and submits to `cuda-0` only when `build ✓ · check ✓ · activeGoal ✓`.
- [ ] **Goal external blocker:** Trigger an external missing-asset error on a worker device; verify `escalate_blocker` opens ONE deduplicated `worker_blocked` Need on `M.NeedCard` (uniform `1px` border, `0 Judge jobs wasted`) without crashing or pausing healthy lanes, and resolving or redirecting resumes the lane cleanly.
- [ ] **Hill-Climb lab bench & dead-end shelving:** Run a Hill-Climb campaign on `cuda-0` (Judge) + `cuda-1` (Worker); verify the worker baseline is measured once on `cuda-1`, a regressed edit is soft-blocked (`NOT_READY: WORKER_REGRESSION`) or shelved via `discard_wip` (`0` Judge trials burned), and a verified improvement submits cleanly to `cuda-0` for paired A/B confirmation.
- [ ] **Multi-lane rebase-on-submit:** Run `2` Goal lanes targeting independent goals `[A]` and `[B]`; verify lane 2 cleanly rebases onto lane 1's promoted frontier and passes post-rebase preview so Judge receives `[A, B]` instead of split-brain `[A]` vs `[B]`.
- [ ] **Control-only rollout check:** Confirm zero Runner restarts/upgrades and zero PostgreSQL migrations were required across the entire rollout.
- [ ] **Archive at close-out:** Once all Human Checks pass, archive phase doc and commit-pinned mockup together in one commit: `git mv docs/plan/v1/phases/worker-verified-submission.md docs/plan/v1/phases/_completed/worker-verified-submission.md` and `git mv docs/plan/v1/mockups/worker-verified-submission docs/plan/v1/mockups/_completed/worker-verified-submission`.

---

## What the build changed

*Filled during Gate 6 build close-out; all automated and live-portal browser checks passed — awaiting Owner Human Checks (§6.3) before archiving via `git mv docs/plan/v1/phases/worker-verified-submission.md docs/plan/v1/phases/_completed/worker-verified-submission.md` and `git mv docs/plan/v1/mockups/worker-verified-submission docs/plan/v1/mockups/_completed/worker-verified-submission`.*

- **Commits (`896eb153..HEAD` on `v1`, unpushed beyond `5f61ccda`):**
  1. `5a89416c` — `docs(plan): add Gate 5 approved worker-verified-submission phase and mockup`
  2. `5f61ccda` — `fix(engine): harden goal frontier review, session continuity, carried-forward, and telemetry (F1-F6)`
  3. `08cc8dd1` — `feat(core): add worker-verified WIP state, Goal DAG, stagnation breaker, and watch paths (M1-M3)`
  4. `1600c81e` — `feat(ui): apply worker-verified lab bench UI and restore UI-on-Top bindings (M4)`
  5. `c878c051` — `feat(control): add WIP draft/shelve/rebase worktree helpers, projections, and Goal Teacher focus`
  6. `e6b88cdb` — `feat(control): implement worker-verified submission loop, tools, and tree-hash gate (M1-M3)`
  7. Gate 6 docs commit — `docs: record worker-verified-submission requirements, credits, and Gate 6 status` (`docs/plan/v1/requirements.md`, `CREDITS.md`, `docs/plan/v1/phases/worker-verified-submission.md`)
- **Plan vs. built deltas:**
  1. **Required target binding (`goalId` / `ideaId`) + `propose_idea({ claimForSelf: true })`:** Locked in Gate 5 Sign-Off and implemented end-to-end across Core (`idea.enqueued.claimForLaneId`, `LaneState.activeIdeaId`, `LaneLastPreview.{targetGoalId,targetIdeaId}`), Control (`run_experiment` and `submit_attempt` require `goalId === lane.activeGoalId` in Goal mode and `ideaId === lane.activeIdeaId` in Hill-Climb mode; Hill-Climb workers self-claim via `propose_idea({ claimForSelf: true })` when the Priority Idea Queue is empty), and `runs.get` projections.
  2. **Additive `need.resolved.action?: "redirect"`:** Added optional `action?: "redirect"` on `need.resolved` (`packages/core/src/machine/events.ts`) so `needs.resolve` (`resolution: "override"` on a `worker_blocked` Need) clears `lane.activeGoalId`, keeps `goalId` in `run.blockedGoalIds`, resets stagnation streaks, and unpauses the lane onto another eligible goal, whereas `resolution: "resume"` clears `goalId` from `blockedGoalIds` and resumes on it.
  3. **UI-on-Top restoration (`1600c81e`):** Applied `docs/plan/v1/mockups/worker-verified-submission/ui.patch` onto `v1` and switched `Api.getRun` / `Api.listNeeds` in `packages/ui/src/app/api.ts` back from Gate 4's temporary `reqJson` passthrough to `@thermite/core/client` `client.call("runs.get" | "needs.list", ...)`, deriving `RunLaneDetail` and `GoalProgressWithDeps` directly from `CORE_ACTIONS` schemas.
  4. **Existing mock-LLM test fixture updates (`packages/control/tests/helpers/worker-submit.ts` & `packages/runner/tests/runtime.test.ts`):** Because explicit `submit_attempt` replaced implicit turn-end auto-submit across Goal and Hill-Climb runs, `22` existing test suites — including `packages/runner/tests/runtime.test.ts` (`+23 / -2`, asserting `worker_preview` runs on the real `RunnerDaemon` before `submit_attempt`) — were updated via shared helper `submitWorkerTools(...)` so scripted mock harness turns submit honestly through the real worker tools without bypassing Control's gate, with **`0` edits in `packages/runner/src/`**.
  5. **Consolidated test file naming vs. §6.1 plan placeholders:** Track 1 (`F1`–`F6`) tests were placed in `packages/core/tests/track1-goal-fixes.test.ts` (`3`), `packages/control/tests/track1-goal-fixes.test.ts` (`6`), and `packages/harness-libfx/tests/llm-capture.test.ts` (`+3` new `F6(b)` tests, `12` total in file) plus `packages/core/tests/default-stall-breakers.test.ts`; `M1`–`M4` tests were placed in `packages/core/tests/worker-verified-submission.test.ts` (`12`), `packages/control/tests/worktree-wip-rebase.test.ts` (`6`), `packages/control/tests/worker-verified-projections.test.ts` (`5`), `packages/control/tests/worker-verified-submission.test.ts` (`9`), and `packages/ui/tests/worker-verified-submission-ui.test.ts` (`6`).
- **Actual LOC vs. bound & changed files:**
  - **Track 1 (`F1`–`F6`, `5a89416c..5f61ccda`):** `+656 / -83` prod LOC (`packages/core/src/` `+66 / -13`, `packages/control/src/` `+332 / -43`, `packages/harness-libfx/src/` `+258 / -27`, `packages/runner/src/` **`+0 / -0`**) + `+2,148 / -6` test LOC (`12` new tests).
  - **Phase Milestones (`M1`–`M4`, `5f61ccda..e6b88cdb`, excluding Track 1 `F1`–`F6` and docs):** `+7,426 / -1,210` prod LOC (net `+6,216`: `packages/core/src/` `+1,368 / -49`, `packages/control/src/` `+5,307 / -1,114`, `packages/ui/src/` `+745 / -43`, `packages/design-system/src/` `+6 / -4`, `packages/runner/src/` **`+0 / -0`**) vs. the `<= 2,800` prod LOC target, plus `+6,854 / -171` test LOC (`38` new tests across `5` new test files + `packages/control/tests/helpers/worker-submit.ts` + honest worker-tool fixture updates across `22` existing test files, including `packages/runner/tests/runtime.test.ts`) vs. the `<= 1,800` test LOC target. The variance over the initial estimate reflects full in-process tool schema/validation/binding for all `8` worker tools (`propose_idea({ claimForSelf })`, `run_experiment`, `checkpoint_wip`, `submit_attempt` with all `12` structured `NOT_READY` codes, `discard_wip`, `escalate_blocker`, `list_attempts` + prefix lookup, and OS-walled `run_probe`), bare-mirror 3-way merge/rebase + conflict hunk materialization + post-rebase auto-preview, lazy Hill-Climb worker baseline caching & audited regression override, full `runs.get`/`needs.list`/`GoalProgress` projection enrichment, and complete Goal/Hill-Climb/Live Trace UI parity.
  - **Combined code diff (`896eb153..e6b88cdb`, excluding docs/mockups):** `+7,930 / -1,141` prod LOC + `+8,976 / -151` test LOC (`50` new phase tests across `8` test files: `12` Track 1 + `38` `M1`–`M4`).
  - **Invariants held:** `CORE_ACTIONS = 86` (`+0`), `MIGRATIONS = 014` (`+0`), `DOMAIN_EVENT_TYPES = 54` (`+4` additive: `run.worker_baseline_recorded`, `lane.goal_assigned`, `lane.wip_updated`, `lane.wip_shelved`), `REST_NON_ACTION_ALLOWLIST = 41` (`+0`), `PLUGIN_UI_SLOTS = 12` (`+0`), `plugin-breaks.json = []`, `0` new runtime npm dependencies.
- **Deployment impact:** **Control-only** (`0` edits in `packages/runner/src/`, `0` Runner daemon upgrades, `0` PostgreSQL migrations, `0` NATS ACL edits, `0` new `CORE_ACTIONS`).
- **Not tested / follow-ups:**
  - Verified locally (`0` failures):
    - `npm run check -- --all` (`136.17s`, `0` failures): `typecheck` (`19` configs), `lint` (`682` files), `check:public` (`1389` files, `40` patterns), `check:design`, `check:boundaries`, `docs:check`, `registries:check` (`7` templates, `18` plugins [`4` bundled]), `npm test` (`1149` tests / `181` suites: `1147` pass, `0` fail, `2` pre-existing skipped; `59/59` pass across the `8` phase test files), `build:ui` (`2881` modules), `check:plugin-css` (`9` bundles, `3520` refs).
    - `node scripts/test.mjs packages/control/tests/api-parity-security.test.ts` (`6/6` pass, `0` fail; `run_worker` `403`, `CORE_ACTIONS = 86` parity, `REST_NON_ACTION_ALLOWLIST = 41`) and `node scripts/generate-api-docs.mjs --check` (`0` drift).
    - `node scripts/checks/public.mjs --untracked` (`0` hits) + full `896eb153..HEAD` commit-message and diff public-safety audit.
    - Headless Chromium Playwright E2E against live `npm run dev:portal` (`1440×900` & `390×844` × Light & Dark): **`32/32` checks PASS** (`24/24` unmodified seeded routes `#/`, `#/campaigns`, Goal & Hill-Climb Run + `?tab=live` + `8/8` live built WVS Lab Bench / DAG `dependsOn` / `worker_blocked` `M.NeedCard` / Hill-Climb shelved `discard_wip` states; `0` console/page/HTTP errors, `0px` horizontal overflow, uniform `1px` `M.NeedCard` borders; plus live `POST /v1/campaigns/validate` DAG valid/cycle checks).
  - Remaining for Owner Human Checks (§6.3) & CI before archiving to `_completed/`: live multi-GPU hardware runs (Goal single-goal lab bench, external blocker recovery, Hill-Climb worker baseline & dead-end shelving, 2-lane rebase-on-submit), Control-only rollout check, and CI real PostgreSQL 18 + NATS `2.15.1` + full-history `gitleaks`.
