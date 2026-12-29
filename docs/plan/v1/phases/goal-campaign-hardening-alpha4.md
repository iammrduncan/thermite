# Goal Campaign Simplification & Hardening (`v1.0.0-alpha.4`)

**Track:** `Phase / Architecture` *(multi-workstream Core Goal state machine, verification pipeline, multi-node Judge pool scheduler, loop hygiene, and durable Control-restart job re-attachment — guided by **"Tight Truth, Loose Flow"**)*  
**Status:** `Built (2026-12-29) — Awaiting Owner Human Checks` *(Gate 5 signed off `2026-12-29` — Decisions `1A · 2A · 3A · 4B` locked; W1–W5 + M6 built & verified locally; ready for owner Human Checks before archiving to `phases/_completed/`)*  
**Intake (Gate 1):** Field forensic investigation (`2026-12-27`) + Owner direction (`2026-12-28`: *"I'm tired of monkey patches. I want goal campaign to be solid."* / *"do we need more loosening than hardening? if we harden it too much the system becomes tight and brutal. We want it to work easily for anyone, not those who walk on eggshells on only the best trodden paths."*) · Refines `REQ-013`, `REQ-018`, `REQ-091`–`REQ-095`, `REQ-097`, `REQ-113`, `REQ-114`, `REQ-131`–`REQ-133` · Requirements **`REQ-168`–`REQ-172`** ([`requirements.md`](../requirements.md) §5.39) · Wave / Goal **`v1.0.0-alpha.4` Goal Campaign Reliability & Multi-Node Convergence**  
**UX Mockup (Gate 4):** `N/A — non-visual` *(zero new UI views, tabs, slots, or controls; `buildGoalProgress` projection fixes keep existing Goal progress rows honest)*  
**Verified `v1/alpha.4` Baseline (`HEAD cbbc5d6e`):** `CORE_ACTIONS = 94` · `CONTROL_TABLES = 31` (`018_campaign_drafts`) · `PLUGIN_UI_SLOTS = 14` · `BUNDLED_PLUGINS = 6` (`dashboards`, `git-sync`, `nats`, `notebooks`, `thermy`, `web`) · **LOC bound:** **W1–W4:** `<= 1,650` net prod LOC (`W1 Truthful Frontier/Audit/Progress <= 520` incl. shadow-state subtraction, `W2 Loose Goal Flow/Ideas/SessionGen <= 360`, `W3 Dynamic Multi-Pool Judge Allocator <= 480`, `W4 Scoped Reviewer-First Pipeline <= 290`) + `<= 1,300` test LOC · **W5 (Durable Restart Re-Attachment):** `<= 650` prod LOC + `<= 450` test LOC · **Deployment impact:** **Control-only update** (`0` new SQL migrations, `0` new `CORE_ACTIONS`, `0` new `PLUGIN_UI_SLOTS`, `0` new `thermite.yaml` / `RunConfig` settings, `0` new runtime npm deps, `0` Runner protocol breaking changes, `plugin-breaks.json: []`).

- **Tight truth, loose flow (design principle):** Enforce only the **3 non-negotiable truth invariants** (honest Judge/audit scoreboard, zero dead-end state-machine traps with replay parity, hardware pool isolation), while **loosening and subtracting** the rigid walls, shadow states, and single-lane bottlenecks that currently force operators and agents to walk on eggshells.
- **One honest run frontier — subtract shadow state & stop wiping review progress (W1, `REQ-168`):** Gate scoreboard/frontier advancement on Auditor clearance (with exact live-vs-replay parity), evict `held`/`declined` attempts from scoreboard/carry-forward via one Sans-I/O predicate, collapse stale per-lane shadow frontiers into **one run frontier + per-lane WIP draft**, delete dead `promotionSweepInFlightAttemptId`, and stop `filterPassedGoalIdsForReview` + `K=3` rollback from wiping cumulative 6/6 passing review fixes.
- **Forgiving Goal flow, clean idea backoff & fresh sessions on discard (W2, `REQ-169`):** Replace brittle `goalId: null` cliff edges with a natural polish/repair mode whenever all deterministic checks pass (covering review, hidden-goal, and defect fixes); park lanes only when genuinely idle/blocked; stop blocking deterministic+review goals in arbitrary `depends_on` graphs; stop `discard_wip` from spinning 3x on the same idea or resetting `noSubmitTurns`; and rotate `sessionGen` cleanly on discard (`wipHandoffNextTurn = false`, showing `recentShelved` & declined/reviewer feedback).
- **Dynamic, patient multi-pool Judge & Clean-Room scheduling (W3, `REQ-170`):** Stop pinning every lane to `judge-a` 45 minutes before submission — dynamically bind any idle eligible Judge pool (`judge-a`, `judge-b`, or single-node multi-GPU pools) at dispatch time with machine-specific leases, stop aborting healthy queued jobs when queue wait exceeds `timeoutMs`, and fix `rejudge` and multi-node `prepare_runtime` pool resolution.
- **Scoped, convergent Reviewer *before* Clean-Room & parallel-friendly lanes (W4, `REQ-171`):** Run fast Reviewer (~45s) *before* expensive uncached Clean-Room (~72m) with full campaign scope (`objective`, `device`, `editable_paths`, public `goals`, full `changedFiles`, recent epoch Reviewer findings) so out-of-scope nits become non-blocking `note`s; keep multi-lane parallel Judge submission **open** (soft sibling awareness, zero `SIBLING_ATTEMPT_IN_FLIGHT` rejection straitjacket).
- **Forgiving Control restarts (W5, `REQ-172`):** Re-attach to still-running runner Judge/Clean-Room jobs (and unread JetStream results) on Control reboot instead of firing `cancelJob("control_restarted")` and discarding long GPU evaluations.

**What prompted this:**
> Owner forensic request & architectural challenge (`2026-12-27`–`2026-12-28`) after pausing two live multi-hour GPU Goal campaigns:
> 1. *"I want you to double check these harness fixes, have carbon review them, and hydrogen. make sure your assessment is solid. I'm tired of monkey patches. I want goal campaign to be solid."*
> 2. *"the question I pose is do we need more loosening than hardening? if we harden it too much the system becomes tight and brutal. We want it to work easily for anyone, not those who walk on eggshells on only the best trodden paths."*

---

## Executive Summary & Anonymized Field Evidence

Every figure below was observed directly from live Control telemetry (`2026-12-26`–`2026-12-27`), strictly anonymized with zero hostnames, machine IDs, run IDs, repo names, or checkpoint identifiers:

| Anonymized Campaign | Topology & Config | Observed Failure Pattern | Wasted Compute / Tokens | Root Structural Cause |
| --- | --- | --- | --- | --- |
| **Campaign A** *(single-GPU Goal run, 10 public goals)* | 1 GPU node, 1 worker lane, `audit_hold` resolved as `decline` after 10/10 pass | **0 submissions, 126 shelved WIPs** over 3h (`04:57Z–07:55Z`); UI stuck at `10 / 10 goals met · 0 promoted`; `lane.goal_assigned { goalId: null }`; same queued ideas re-claimed 3x back-to-back every 6–20s; `noSubmitTurns` never triggered stagnation; worker pinned at ~204k input tokens/call on one `sessionGen` | `~9,847` total calls; 3h of 204k-token discard spin | `attempt.judged` advanced frontier before Auditor; `need.resolved(decline)` never recomputed frontier; `goalId: null` + inverted `isGoalIdeaReady` kept running unguided turns; `lane.wip_shelved` reset `noSubmitTurns: 0`; `discard_wip` released without backoff and never rotated `sessionGen` |
| **Campaign B** *(multi-node Goal run, 6 public goals, 2 with `review: true`)* | 2 GPU nodes, 2 worker lanes, 2 dedicated Judge pools (`judgeConcurrency: 2`), ~72m Judge + ~72m Clean-Room | **100% of Judge/Clean-Room jobs pinned to Judge Pool 1 (`0%` on Judge Pool 2)**; queued attempts waited 52–90m or aborted with `device_exclusively_leased`; **5 consecutive 6/6 deterministic passes** burned ~12h GPU time (Judge + Clean-Room) before Reviewer rejected each on static/out-of-target-arch diff nits; frontier never advanced past 5-goal attempt and rolled back review fixes on `K=3`; stale `lane.frontierAttemptId` desynced lanes; 3 Control restarts killed 45–70m GPU jobs (`orphaned_across_control_restart`); UI showed `4 / 6 goals met · 2 failing` despite 5 goals on frontier | `~12h` GPU Judge + Clean-Room burn across 5 rejected full passes; 100% idle second Judge GPU | Pre-turn `.find(p => p.machineId)` pinning + single-machine `execJob` + `slotWaitDeadline === timeoutMs`; Clean-Room ran before Reviewer; Reviewer lacked `objective`/`device`/`goals`/prior findings and blocked on out-of-scope nits; `filterPassedGoalIdsForReview` stripped `reviewGoalIds` on `reviewStatus === "failed"` causing `goal_regressed` + `K=3` rollback; redundant per-lane shadow frontier; Control boot sent `cancelJob("control_restarted")` |

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core (`packages/core`, `packages/control`)** — strictly following [`README.md`](../README.md) §1, [`decisions.md`](../decisions.md) §1, and `AGENTS.md` Tenets #1–#7.

| Concern | Placement | Workstream | Rationale (Gate 3) |
| --- | --- | :---: | --- |
| Sans-I/O attempt eligibility predicates, audit-gated frontier transitions (live + replay parity), `all_det_pass` deterministic vs. review separation, total-ordered `recomputeGoalFrontier`, collapsing per-lane shadow frontiers, deleting dead `promotionSweepInFlightAttemptId`, `buildGoalProgress` honesty | **Core (`packages/core/src/machine/`, `packages/control/src/campaigns/progress.ts`)** | **W1** | Every Goal run depends on monotonic Sans-I/O frontier truth and accurate progress projections. Zero `node:*`/clock/RNG imports in `packages/core`. |
| Graceful polish/repair mode on all-det-pass, `selectNextGoalForLane` empty-run-only review deferral, `isGoalIdeaReady` fix, frontier auto-supersede, `lane.wip_shelved` `noSubmitTurns` honesty, `IdeaState.lastReleasedByLaneId` backoff, `discard_wip` `sessionGen` rotation + `recentShelved` & `[declined]`/Reviewer prompt memory | **Core (`packages/core/src/{machine,campaign}/`, `packages/control/src/{runtime.ts,engine/scheduler.ts}`)** | **W2** | Core execution loop, Priority Idea Queue, and worker prompt memory (`0` new persisted event schemas, `0` new settings). |
| Dispatch-time dynamic multi-pool Judge / Clean-Room / Baseline / Rejudge candidate allocator, per-`(machine, pool)` lease construction, transient queue-wait vs. `timeoutMs` decoupling, multi-node `prepare_runtime`, `rejudge:*` concurrency-count fix | **Core (`packages/core/src/machine/`, `packages/control/src/{runtime.ts,engine/scheduler.ts}`)** | **W3** | Core multi-machine compute scheduling shared across Goal and Hill-Climb (preserving paired AB/BA hardware affinity in Hill-Climb). |
| Pipeline ordering (`Incremental Judge -> Reviewer -> Clean-Room -> judgeAndPromote`), extended `withPromotionSweepLock`, scoped convergent Reviewer context (`objective`, `device`, `editable_paths`, public `goals`, full `changedFiles`, prior epoch findings, blocking `defect` vs. advisory `note`), `reviewFindingSummary` in `verdict.details`, soft sibling-lane visibility | **Core (`packages/control/src/{runtime.ts,engine/scheduler.ts,engine/advisors.ts,engine/judge.ts}`)** | **W4** | Core Goal judging and advisor isolation pipeline (`REQ-093`, `REQ-095`, `REQ-114`, `REQ-133`). |
| Persisted evaluation continuation state on `JobState`/`AttemptState` + Control boot re-attachment to active runner jobs / unread JetStream `control-job-results` | **Core (`packages/core/src/machine/`, `packages/control/src/{runtime.ts,engine/scheduler.ts}`)** | **W5** | Core Control lifecycle resilience over NATS JetStream (`JOBS` / `EVENTS`). |

- **Smallest `PluginApi` hook needed:** `None` (`packages/core/src/plugin/plugin-breaks.json` stays `[]`; `PLUGIN_UI_SLOTS` unchanged at `14`; `CORE_ACTIONS` unchanged at `94`; `CONTROL_TABLES` unchanged at `31`).
- **Idle cost when unused / on non-Goal modes:** `0` extra processes, `0` extra timers, `0` new DB tables, `0` UI bundle bytes. Hill-Climb inherits multi-pool Judge scheduling and clean `rejudge` pool precedence at zero overhead; Research is untouched.
- **No default research caps (`AGENTS.md` Tenet #7):** Removing `slotWaitDeadline === timeoutMs` eliminates an accidental hidden queue cap without introducing any turn, trial, time, or spend cap.

---

## 1. Research, Codebase Audit & Independent Reviews (Gate 2)

This phase doc synthesizes direct source inspection across `packages/core` and `packages/control` (`HEAD cbbc5d6e`), **two independent adversarial engineering reviews** (`Gemini Carbon (High)` on state machine, replay parity, and invariants; `Gemini Hydrogen (High)` on multi-node scheduling, verification pipeline, and systems races), and a **first-principles "Tight Truth, Loose Flow" subtraction pass** to ensure Goal mode becomes *easier and more forgiving*, not more rigid.

### 1.1 Verified Defect Inventory (`G4-01`–`G4-15`)

| ID | Workstream | Verified `file:line` Citations | Exact Mechanism |
| --- | :---: | --- | --- |
| **`G4-01`** | W1 | `packages/core/src/machine/reduce.ts:2376-2432, 3123-3150, 3212-3249`; `packages/core/src/machine/breakers.ts:607-645`; `packages/core/src/machine/goal-frontier.ts:904-949` | `attempt.judged` calls `GF.evaluateGoalJudgedOnRun` *before* `B.pushAdvisor(..., "auditor")`, advancing `frontierAttemptId`/`bestFrontierAttemptId`/`frontierStage: "pass"`/`frontierMetMask` to 100% while `pendingAudits` or `audit_hold` is open (causing sibling lanes to hit `GOAL_ALREADY_MET_BY_FRONTIER` and auto-shelve valid WIP onto the un-audited commit). When `need.resolved(decline)` sets `att.status = "declined"`, `recomputeGoalFrontierAfterInvalidation` is never called, stranding the run at `10/10 met` (`goalId: null`). |
| **`G4-02`** | W1 | `goal-frontier.ts:788, 942-949, 1094, 1143`; `scheduler.ts:3599, 5000-5016, 5358-5365, 6155, 6178, 7322-7395`; `runtime.ts:1735, 7801`; `progress.ts:242-279` | **12 distinct status-leak sites** fail to check `"declined"`, `"held"`, `pendingNeedId`, or `pendingAudits` — including `runGoalAttempt` carrying forward goals without re-running them from a declined gaming attempt, `buildWatchPaths` skipping builds on declined bases, `discard_wip` failing to fall back to `epochBaseCommitRef`, `buildGoalProgress` flipping declined goals to `"met"`, and `formatRecentRunnerFeedback` printing `att_xyz [pass]` for declined attempts. |
| **`G4-03`** | W1 | `scheduler.ts:1357-1384`; `goal-frontier.ts:207-238, 303-315, 355-395` | Partial attempts (`reviewStatus === "skipped"`) retain deterministic+review goals (`ram-offload`) in `passedGoalIds` so `depends_on` unlocks (`goal-progress-frontier-honesty.test.ts:125-290`). Once an attempt passes **all** deterministic goals and Reviewer fails (`reviewStatus === "failed"`), `filterPassedGoalIdsForReview` strips **all `reviewGoalIds`**, shrinking `metGoalIds` (e.g., `5 -> 4`, or `5 -> 0` under `reviewPanel: true`). `compareGoalProgress` tests `isGoalSuperset` before `candRank > baseRank`, classifying `all_det_pass` as **`goal_regressed`** and triggering `K=3` rollback that wipes cumulative review fixes back to the pre-review frontier. |
| **`G4-04`** | W1 | `goal-frontier.ts:390-421, 951-1019, 1066-1078`; `runtime.ts:1874-1895, 1987` | Redundant per-lane shadow frontier (`lane.frontier*`) fights `run.frontier*`: (1) `recomputeGoalFrontierAfterInvalidation` folds non-transitive `isGoalSuperset` in insertion order (an early 1-goal attempt `["A"]` beats a 4-goal branch `["B","C","D","E"]`) and omits `stepResults`; (2) `bestFor([])` populates baseline `frontierStage`/`frontierMetMask` onto `LaneState`, causing `trackFromLane` (`hasLaneFrontier = true`) to shadow a strictly better `run.frontierAttemptId`; (3) `resolveGoalBaseAttemptId(run, laneId)` returns stale `lane.frontierAttemptId` over `run.bestFrontierAttemptId` even when `lane.wipHeadAttemptId === undefined`; (4) `buildWorkerPrompts` prints `lane.frontierMetMask` in the header while printing `run.frontierMetMask` in the Goal DAG. |
| **`G4-05`** | W1 | `packages/control/src/campaigns/progress.ts:242-279, 324-335, 395-405` | `buildGoalProgress` computes `revSt` solely from `latest` and uses it inside `isFrontierMet` for `frontierAtt`, so a review failure on `latest` retroactively flips already-met `frontierAtt` deterministic+review goals to `"failing"` (`4/6 met · 2 failing` despite 5 goals on frontier). Also fails to exclude `"declined"` attempts. |
| **`G4-06`** | W2 | `packages/core/src/machine/reduce.ts:1955-1982` | `case "lane.wip_shelved"` unconditionally resets `noSubmitTurns: 0` on every `discard_wip`, blinding `evaluateLaneStagnationBreaker` and periodic stagnation Teacher rescues across 126 consecutive discards. |
| **`G4-07`** | W2 | `packages/control/src/runtime.ts:7576-7635, 7689-7785`; `packages/core/src/campaign/goal-select.ts:406-445` | (1) When `selectNextGoalForLane` returns `null`, `runLaneLoop` still claims arbitrary ideas (`isGoalIdeaReady` returns `true` when `goalReadySet.size === 0`) and runs unguided turns with `goalId: null` (even while waiting on `pendingAudits`, manual `promotions.approve`, or `blockedGoalIds`); (2) `selectNextGoalForLane` withholds *all* `g.review === true` goals until `allDetPublicMet`, deadlocking if any deterministic+review goal is a `depends_on` prerequisite of a `review: false` goal. |
| **`G4-08`** | W2 | `packages/control/src/engine/scheduler.ts:5358-5435, 5862-5899, 6609-6638, 7234-7261`; `packages/core/src/machine/ideas.ts:253-299`; `packages/control/src/runtime.ts:1816-2035, 8084-8140` | (1) In Goal mode, `discard_wip` emits `idea.released { infra: false }` without retry/lane backoff in `selectNextIdea`, so the same lane immediately re-claims the exact same idea 3x back-to-back until `"stalled"`; worker-authored dead-end ideas and already-met Goal ideas are not dismissed/superseded; (2) `runGoalAttempt`/`runHillClimbAttempt` drop `turn.sessionRotateNeeded` on `"discarded"`/`"escalated"`, and `runtime.ts:8084` never calls `bumpLaneSessionGen` on `discard_wip`, pinning sessions at ~204k input tokens/call; (3) `buildWorkerPrompts` never renders `lane.recentShelved`. |
| **`G4-09`** | W3 | `packages/control/src/runtime.ts:657-667, 1229-1239, 5676, 5773-5818, 7369-7495`; `packages/control/src/engine/scheduler.ts:3073-3360, 6534` | (1) `laneJudgePreferredMid` picks `.find(p => p.machineId)` (`judge-a`) for every lane before the worker LLM turn even starts, overriding `sortMachinesByLoad` (`100%` to `judge-a`, `0%` to `judge-b`); (2) `buildJobResourceLeaseResult` statically picks `orderedPools[0]` on single-node multi-GPU judge pools; (3) `execJob` polls one frozen `(machineId, resourceLease)` until `slotWaitDeadline = now() + Math.max(timeoutMs, 60_000)` aborts healthy queued attempts as `timeout`; (4) `scopedRecord.dispatch` preserves stale `poolId`/`deviceIds` if a pre-built lease changes machines; (5) Hill-Climb drains Judge GPUs before the worker LLM turn starts. |
| **`G4-10`** | W3 | `packages/core/src/machine/breakers.ts:242-269`; `packages/core/src/machine/state.ts:289, 1166-1215`; `packages/control/src/engine/scheduler.ts:3140-3160, 6900-7030`; `packages/control/src/runtime.ts:6358-6375` | (1) `rejudgeAttempt`/`scheduleRejudgeJob` uses `selectEligibleMachine` + `getAllocationForMachine`, ignoring `role: "judge"` pool precedence (can select worker-only machines or mix worker+judge `deviceIds`), and `execJob` double-counts `rejudge:*` placeholder jobs plus their inner `job:*` jobs toward `judgeConcurrencyLimit`; (2) `prepare_runtime` only prepares `[machine]` when pools omit per-pool `machineId`, leaving failover nodes un-prepared. |
| **`G4-11`** | W4 | `packages/control/src/engine/scheduler.ts:2572, 6092, 7668-7975`; `packages/core/src/machine/state.ts:113` | `runGoalAttempt` runs uncached Clean-Room (~72m GPU time) *before* Reviewer (~45s LLM call) even though Reviewer is barred from hidden results (`advisors.ts:472`). `withPromotionSweepLock` releases before Reviewer and `judgeAndPromote`, allowing overlapping sweeps, while `promotionSweepInFlightAttemptId` is checked/cleared in 5 places and never set anywhere. |
| **`G4-12`** | W4 | `packages/control/src/engine/advisors.ts:850-1260`; `packages/control/src/engine/scheduler.ts:7886, 7952-8007`; `packages/control/src/engine/judge.ts:527`; `packages/core/src/machine/reduce.ts:3049-3078` | `buildRunSummaryContext` omits `manifest.objective`, `manifest.device`, `manifest.editable_paths`, public `manifest.goals`, full `changedFiles`/`diff --stat` (24 KiB truncation), and prior epoch Reviewer findings; `roleInstructions("reviewer", "goal")` treats every minor/out-of-target-arch nit as a blocking `defect`; Reviewer `finding.summary` is dropped from `verdict.details`, and unscoped sibling Reviewer passes wipe active Reviewer directives. |
| **`G4-13`** | W4 | `packages/control/src/runtime.ts:1875-2025`; `packages/control/src/engine/scheduler.ts:5015-5205` | Multi-lane workers lack soft awareness of what sibling lanes already submitted or what Reviewer just flagged on a sibling attempt — causing blind duplicate work on stale trees without needing a hard single-file lock. |
| **`G4-14`** | W5 | `packages/control/src/runtime.ts:3500-3565, 10695-10715` | Because `runGoalAttempt` and `pendingJobs` exist only in Control RAM, Control boot aborts `submitted` attempts (`orphaned_across_control_restart`) and sends `cancelJob(..., "control_restarted")` on first runner heartbeat — killing healthy in-flight 45–70m Judge/Clean-Room GPU jobs whenever Control restarts. |
| **`G4-15`** | W1 | `packages/control/src/runtime.ts:8936-8955` | `onPersistedEvents` pins `refs/thermite/runs/<runId>/lanes/<laneId>/frontier` on `attempt.judged` even when Auditor immediately moves the attempt to `"held"` (`audit_hold`). |

### 1.2 Traps & Over-Tightening Explicitly Rejected

1. **Over-tightening Trap — Adding `NOT_READY: SIBLING_ATTEMPT_IN_FLIGHT` hard rejection in `submit_attempt`:** With multi-pool Judge dispatch working (`judge-a` + `judge-b`) and Reviewer running in ~45s before Clean-Room, blocking `lane-1` from submitting while `lane-2` runs forces an idle second Judge GPU to sit unused for 40–70m if `lane-2`'s attempt is doomed. **Use soft sibling visibility in prompts, never a hard submission lock.**
2. **Over-tightening Trap — Keeping redundant per-lane shadow frontiers (`lane.frontier*`) and stacking fast-forward rules on top:** Half of `G4-04` exists only because `LaneState` keeps a second frontier that goes stale behind `run.frontier*`. **Subtract the shadow frontier**: one shared run frontier + each lane's working draft (plus explicit operator `pinnedBaseAttemptId` only when manually pinned).
3. **Over-tightening Trap — Rejecting user YAML configs for `depends_on` / review combinations when making `selectNextGoalForLane` forgiving solves it:** Deferring only empty-run review-only goals (`!g.run.trim()`) makes arbitrary deterministic+review `depends_on` DAGs work naturally without forcing users to memorize hidden YAML constraints (only warn/reject genuinely impossible empty-run cycles).
4. **Monkey-Patch Trap — Round-robin `laneJudgePreferredMid` at turn start:** Still deadlocks when one pool runs a 72m Clean-Room while another is free, breaks when `workerLanes != judgePools`, and leaks stale `poolId`/`deviceIds` through `scopedRecord.dispatch` (`runtime.ts:5773-5818`). Fix via dispatch-time candidate pool admission.
5. **Monkey-Patch Trap — Blindly parking lanes whenever `selectNextGoalForLane` returns `null`:** When all `publicGoals` pass Clean-Room but a **`hidden: true` goal fails** (`scheduler.ts:7761-7809`), `frontierMetMask` holds 100% of `publicGoals` and `selectNextGoalForLane` returns `null` — blind parking would deadlock every hidden-goal campaign!
6. **Monkey-Patch Trap — Unconditionally emitting `idea.dismissed` on `discard_wip` in Goal mode:** A worker discarding a messy local edit would permanently destroy `owner`, `teacher`, or `clean-room-gate` urgent ideas on try #1.
7. **Monkey-Patch Trap — Setting `wipHandoffNextTurn = true` when rotating `sessionGen` on `discard_wip`:** `runtime.ts:1932` prints *"your draft edits are already loaded in the worktree"*, contradicting disk state after reset. Always use `wipHandoffNextTurn = false` + render `lane.recentShelved`.
8. **Monkey-Patch Trap — Only deferring frontier on `pendingAudits` OR only rolling back on `need.resolved(decline)`:** Manual `need.opened(audit_hold)` on a paused run has no `pendingAudits` (`runtime.test.ts:1966-1989`), while active `pendingAudits` corrupts sibling lanes before `need.opened` fires. Both belong in one invariant with exact live-vs-replay parity (evict on live `aud.run` + `case "need.opened"`, never `aud.replayRun`).
9. **Monkey-Patch Trap — Skipping `cancelJob("control_restarted")` on boot without durable job re-attachment:** Without persisting evaluation continuation state and re-attaching `pendingJobs`, finished runner jobs would leave attempts stranded in `"submitted"` forever.

---

## 2. "Tight Truth, Loose Flow" — Architecture & Design Contracts

### 2.0 Tight vs. Loose Boundary Table

| Keep **Tight** (3 Non-Negotiable Truth Invariants) | **Loosen & Subtract** (Remove Brittleness & Eggshell Rules) |
| --- | --- |
| **1. Honest scoreboard & Judge integrity:** Agents never judge; un-audited, `held`, `declined`, or `gaming` attempts never claim `10/10 met` or poison carry-forward; Clean-Room verifies before final promotion. | **Subtract dead & shadow state:** Delete dead `promotionSweepInFlightAttemptId`; collapse redundant `lane.frontier*` shadow state into **one run frontier + per-lane WIP draft** (honoring explicit operator `pinnedBaseAttemptId` only). |
| **2. Zero impossible state-machine dead ends & exact replay parity:** Declining `audit_hold` never strands a run at `10/10 met · goalId: null`; live state matches persisted `replay()` bit-for-bit. | **Loosen Reviewer & `K=3` rollback:** Run scoped Reviewer (~45s) *before* Clean-Room (~72m); treat style/out-of-target-arch nits as non-blocking `note`s; never roll back `all_det_pass` cumulative review-fix chains on `K=3`. |
| **3. Hardware pool isolation:** Judge pools stay separate from Worker pools; Hill-Climb paired AB/BA legs stay on one device. | **Loosen scheduling, multi-lane flow & restarts:** Bind any idle Judge pool dynamically at dispatch time; never kill healthy queued jobs on `timeoutMs`; keep parallel multi-lane submission open (soft visibility, zero `SIBLING_ATTEMPT_IN_FLIGHT` rejection); degrade gracefully into polish/repair mode when all deterministic checks pass; re-attach active runner jobs across Control restarts. |

### 2.1 W1 (`REQ-168`) — One Honest Frontier, Audit-Gated Truth & `all_det_pass` Separation

```mermaid
stateDiagram-v2
    [*] --> Submitted: attempt.submitted
    Submitted --> JudgedPartial: attempt.judged (fail / partial)
    JudgedPartial --> FrontierUpdated: evaluateGoalJudgedOnRun\n(single run frontier; keeps detCmdGoalIds at all_det_pass)
    Submitted --> PendingAudit: attempt.judged (pass)\npushAdvisor(auditor) FIRST\n[scoreboard NOT advanced yet]
    PendingAudit --> AuditCleared: auditor clean|note OR\naudit.timed_out(proceed)
    AuditCleared --> FrontierPass: evaluateGoalJudgedOnRun\n+ attempt.promoted -> goal_achieved
    PendingAudit --> Held: auditor defect|gaming OR\naudit_timeout(hold) OR need.opened
    Held --> FrontierEvicted: recomputeGoalFrontier\n(total-ordered ranking; zero lane shadow)
    Held --> ApprovedUnpromoted: need.resolved(approve|override)\n-> evaluateGoalJudgedOnRun (park until promotions.approve)
    Held --> Declined: need.resolved(decline)\n-> evict from scoreboard (always)\n-> gaming: reset base; defect: surface commit + finding clearly
```

1. **Centralized Sans-I/O Eligibility Predicates (`packages/core/src/machine/goal-frontier.ts`):**
   - `isUsableAttemptBase(run, att, opts?: { requireSameEpoch?: boolean })`: returns `true` iff `att.runId === run.runId`, `att.status !== "invalidated" && att.status !== "aborted" && att.status !== "declined" && att.status !== "held"`, `att.pendingNeedId === undefined`, `run.pendingAudits[att.attemptId] === undefined`, and (when `requireSameEpoch`) effective `judgeEpoch === (run.judgeEpoch ?? 1)`. *(Allows `"judged"` and `"promoted"` — never conflate with `isTerminalAttemptStatus`, which includes `"promoted"`.)*
   - `isGoalFrontierEligibleAttempt(run, att)`: `isUsableAttemptBase(run, att, { requireSameEpoch: true }) && att.verdict !== undefined`.
   - Wire all 12 leak sites (`G4-02`) through these two predicates (including `runGoalAttempt` carry-forward & `buildWatchPaths`, `resolveGoalBaseCommitRef`, `resolveGoalExecutionBase`, `submit_attempt` rebase, `discard_wip` fallback to `epochBaseCommitRef ?? "HEAD"`, `resolveCachedDeterministicBaseline`, `applyGoalFrontierPin`, `buildGoalProgress`, and `formatRecentRunnerFeedback`).

2. **Audit-Gated Scoreboard with Exact Live-vs-Replay Parity (`reduce.ts` + `breakers.ts`):**
   - In `case "attempt.judged"`: call `B.pushAdvisor(r, { role: "auditor", ... })` **before** `GF.evaluateGoalJudgedOnRun`. Skip `GF.evaluateGoalJudgedOnRun` while `r.pendingAudits[tid] !== undefined` (and skip `worktrees.pinFrontierRef` in `runtime.ts` while `pendingAudits[tid]` or `status === "held"`). Keep synthetic `idea.completed` on `attempt.judged` intact (preserving `p1-core.test.ts:469`).
   - **Audit clearance -> advance frontier:** Call `GF.evaluateGoalJudgedOnRun(r, att, att.verdict, findGoalAttemptStepResults(...))` in:
     1. `case "advisor.completed"` (`role === "auditor" && wasPendingAudit && !aud.syntheticNeed`);
     2. `audit.timed_out` with `action === "proceed"` (in **both** live `evaluateAuditTimeouts` and persisted `case "audit.timed_out"`);
     3. `case "need.resolved"` when `rel === true` (`approve | override | resume`) on `audit_hold | audit_timeout | approval`.
   - **Hold / Decline -> evict from scoreboard:** Call `GF.recomputeGoalFrontierAfterInvalidation(stateWithUpdatedAttempt, r, tid)` in:
     1. Live `aud.run` in `evaluateAuditFinding` (`breakers.ts`) and live `evaluateAuditTimeouts` hold branch — **never** in `aud.replayRun`;
     2. `case "need.opened"` when `hold === true` (`audit_hold | audit_timeout | approval`) — exact `+1` parity between live and replay;
     3. `case "need.resolved"` when `rel === false` (`decline | dismiss`) and `att` transitions to `"declined"`.
   - **Looser defect vs. gaming recovery:** Scoreboard always evicts any declined attempt (never claims `10/10 met` or carries forward goals from it). For **`gaming`** declines, workers strictly reset to the prior clean frontier. For non-gaming **`defect`** declines, workers receive the declined attempt ID, exact Auditor finding, and git ref in `formatRecentRunnerFeedback` so they can inspect (`read_attempt_diff`) and salvage valid work cleanly instead of starting blind (and operators can optionally pin any commit via `runs.set_frontier`).

3. **Subtract Per-Lane Shadow Frontiers & Fix `recomputeGoalFrontier` (`goal-frontier.ts`):**
   - **One run frontier, per-lane WIP drafts:** Stop writing independent `lane.frontierAttemptId` / `lane.frontierStage` / `lane.frontierMetMask` / `lane.frontierProximity` shadow tracks on `LaneState` (`resolveGoalBaseAttemptId(run, laneId)` becomes simply: `lane.pinnedBaseAttemptId ?? run.pinnedBaseAttemptId ?? lane.wipHeadAttemptId ?? run.bestFrontierAttemptId ?? run.frontierAttemptId ?? run.epochBaseAttemptId`). Every idle/unpinned lane automatically builds on the single best run frontier — deleting the entire class of stale-lane-branch and `trackFromLane` shadowing bugs (`G4-04`) instead of adding synchronization code! *(Keep optional legacy fields readable on `LaneState` for backwards-compatible deserialization of old persisted snapshots.)*
   - Replace the insertion-order partial-order fold in `recomputeGoalFrontierAfterInvalidation`'s `bestFor` with deterministic total ranking over `surviving` (filtered by `isGoalFrontierEligibleAttempt` + `isGoalSuperset(vec.metGoalIds, baseMask)`): `(goalStageRank DESC, metGoalIds.length DESC, thresholdProximity DESC, latestJudgedAt DESC, attemptId ASC)`, always passing `findGoalAttemptStepResults`.
   - Delete dead `promotionSweepInFlightAttemptId` references (`state.ts`, `scheduler.ts`, `reduce.ts`, `goal-frontier.ts`).

4. **Separate Deterministic Pass from Review Sign-Off at `all_det_pass` (`scheduler.ts`, `goal-frontier.ts`, `progress.ts`):**
   - In `filterPassedGoalIdsForReview` (`scheduler.ts:1357`) and `extractGoalProgressVector` (`goal-frontier.ts:207`): when `!blockedByBuild && checkPassed !== false && cleanRoomDiverged !== true && hiddenPassed !== false`, **retain passing deterministic+review goals (`g.run.trim().length > 0`) in `passedGoalIds` even when `reviewStatus === "failed"` or `"pending"`** (empty-run review-only goals remain excluded until `reviewStatus === "passed"` AND Clean-Room passes). `verdict.outcome` stays `"fail"` via `reviewPassed = 0`, and `goalStage` advances to `"all_det_pass"`.
   - In `evaluateGoalFrontierStep`: when both `current.frontierStage === "all_det_pass"` and `candidate.progress.stage === "all_det_pass"` with zero deterministic goal regressions (`isGoalSuperset(candMask, baseMask)`), **do not trip `K=3` rollback** — keep advancing `wipHeadAttemptId` onto the latest clean `all_det_pass` commit so review refinements accumulate naturally!
   - In `buildGoalProgress` (`progress.ts`): exclude `a.status === "declined"`, compute `frontierRevSt` from `frontierAtt` (not `latest`), and gate `isFrontierMet` on `frontierRevSt` so `latest`'s review failure never hides already-met deterministic progress on `frontierAtt` while still showing review-failing goals honestly.

### 2.2 W2 (`REQ-169`) — Forgiving Goal Flow, Idea Backoff & Fresh Discard Sessions

1. **Graceful All-Det-Pass Polish Mode (Replacing Brittle `goalId: null` Limbo):**
   - Fix `selectNextGoalForLane` (`goal-select.ts:406-445`):
     - Defer `g.review === true` behind `allDetPublicMet` **only when `!g.run?.trim()`** (empty-run review-only goals) so deterministic+review goals work anywhere in any `depends_on` DAG.
     - Accept optional `frontierStage?: GoalFrontierStage` (or `reviewCleared?: boolean`): when `frontierStage !== "pass"`, `g.review === true` goals remain selectable for review-refinement focus even after their deterministic command has passed.
   - In `runtime.ts` (before claiming an idea or incrementing `claimedAttempts`), handle `goalSel === null` with one clean, forgiving rule:
     - **Park lane (`0` LLM calls, `0` claimed ideas)** ONLY when there is genuinely nothing for a worker to do: (a) `championAttemptId !== undefined`, (b) an audit-cleared `outcome === "pass"` (`status === "judged"`) attempt awaits manual `promotions.approve`, (c) a full-pass attempt is in `pendingAudits` or active `clean_room` sweep, or (d) unmet public goals remain and 100% of them are blocked by `blockedGoalIds` (or transitively `dependsOn` blocked goals).
     - **Keep working in polish/repair mode** whenever all `publicGoals` are deterministically met and `championAttemptId === undefined` because of a hidden-goal Clean-Room failure (`hiddenPassed === false`), empty `goals: []`, or pending review/audit polish — with a clear prompt explaining the exact remaining hurdle instead of a blank `goalId: null` prompt!
2. **Low-Friction Idea Queue & `discard_wip` Hygiene (`reduce.ts`, `ideas.ts`, `scheduler.ts`, `runtime.ts`):**
   - Fix `isGoalIdeaReady` (`runtime.ts:7586`): when `goalReadySet.size === 0`, don't claim goal-targeted ideas whose targets are already met (only allow untargeted/repair ideas like `clean_room_hidden_failure`).
   - Auto-supersede obsolete queued Goal ideas: when audit-cleared `run.frontierMetMask` advances in `reduce.ts`, transition queued Goal ideas whose non-empty `targetGoalIds` are fully satisfied (deterministic + review cleared where required) to `status: "superseded", dismissedReason: "target_goals_met_on_frontier"`.
   - In `discard_wip` (`scheduler.ts:5358-5435`): reset cleanly via `resolveGoalBaseCommitRef` (falling back to `epochBaseCommitRef ?? "HEAD"`); dismiss `provenance.producerKind === "worker"` or already-satisfied Goal ideas; release external (`owner`/`teacher`/`system`) ideas with `lastReleasedByLaneId: prev.claimedByLaneId` (`reduce.ts:62-84`) and sort `(sameLaneRetry asc, releaseRetries asc)` in `selectNextIdea` (`ideas.ts:253-299`) so untouched ideas and sibling lanes run before a discarding lane retries.
   - In `case "lane.wip_shelved"` (`reduce.ts:1955-1982`): reset `noSubmitTurns: 0` **only** when `e.clearActiveGoal === true` (frontier superseded the lane's goal) — **not** on worker-initiated `discard_wip` dead-ends so stagnation Teacher rescue still fires! Keep `identicalPreviewErrorStreak: 0` on reset.
3. **Clean Session Rotation & Prompt Memory (`scheduler.ts`, `runtime.ts`):**
   - Forward `sessionRotateNeeded` and `sessionRotateReason` on **all** non-submitted returns of `runWorkerTrial` -> `runGoalAttempt` / `runHillClimbAttempt`.
   - Always call `bumpLaneSessionGen(runId, laneId)` on `res.turnOutcome === "discarded"` with **`wipHandoffNextTurn = false`**!
   - Surface `lane.recentShelved` (seq, reason, delta, ref) in `buildWorkerPrompts`, and surface `[declined]` + Auditor finding/resolution note + `reviewFindingSummary` in `formatRecentRunnerFeedback`.

### 2.3 W3 (`REQ-170`) — Dynamic, Patient Multi-Pool Judge & Clean-Room Allocator

```mermaid
flowchart LR
  Lane["Worker Lane Loop<br/>(bound ONLY to workerMachine + workerPreviewLease)"] -->|"submit_attempt"| Eval["evaluateSubmitted()"]
  Eval --> Alloc["acquireJudgeCandidate(role: judge | clean_room | baseline | rejudge)"]
  Alloc --> Pools["resolvePoolPrecedence(pools, { role: 'judge' })<br/>All eligible (machine, pool) pairs"]
  Pools --> Probe["Per-candidate live lease + admission check:<br/>buildJobResourceLeaseResult(candMachine, candPool)<br/>canAdmitJobOnMachine + allocateCpuSetForJob"]
  Probe -->|"Immediate hit (prefer idle warm cache for judge;<br/>any idle pool for clean_room)"| Dispatch["job.dispatched<br/>deadlineAt = now() + timeoutMs<br/>(starts AFTER slot acquisition)"]
  Probe -->|"All candidates transiently busy"| Wait["Wait patiently on runSignal<br/>(NO abort on exec timeoutMs while healthy candidates exist)"]
  Wait --> Probe
```

1. **Decouple worker turns from Judge binding (`runtime.ts:7369-7495`, `scheduler.ts:6534`):**
   - `runLaneLoop` resolves ONLY `workerMachine` / `workerPreviewLease` before starting the worker turn. Never pre-pick a Judge machine or drain Judge GPUs before the worker LLM finishes editing.
   - `prepare_runtime` (`runtime.ts:6358`) prepares **all** eligible machines matching the run's device and pools (including unpinned multi-machine pools).
2. **Dynamic Candidate Selection in `execJob` (`scheduler.ts:3073-3360`, `runtime.ts:5773-5818`):**
   - Resolve candidate `(machine, pool, deviceIds, resourceLease)` tuples **at dispatch time** via `resolvePoolPrecedence(pools, { role: "judge" })` and `buildJobResourceLeaseResult` per candidate (fixing both multi-node `judge-a`/`judge-b` AND single-node multi-GPU judge pools, and ensuring `scopedRecord.dispatch` never inherits another machine's `poolId`/`deviceIds`).
   - For incremental `judge` (`!cleanRoom`), prefer a warm `:rw` `buildCache` machine **only if immediately admissible**, failing over instantaneously to any idle peer judge pool.
   - For `clean_room` (zero `:rw` caches, whole-GPU exclusive), take any immediately admissible judge pool with whole-GPU exclusive lease constraints built for that machine.
   - For Hill-Climb `measureInterleaved`, acquire ONE admissible `(machine, deviceIds, resourceLease)` at measurement start and hold it constant across all paired AB/BA blocks (apples-to-apples hardware parity).
   - Route `rejudgeAttempt` / `executeRejudgeJob` (`breakers.ts:242`, `scheduler.ts:6900`) and epoch baselines (`runtime.ts:5676, 6614`) through the exact same role-aware Judge candidate selector, and exclude `rejudge:*` placeholder jobs from `judgeConcurrencyLimit`.
3. **Patient Queue Waiting (`scheduler.ts:3099`):**
   - Start `deadlineAt = now() + timeoutMs` **only once `job.dispatched` succeeds**.
   - While all candidate judge pools are transiently busy (`device_exclusively_leased:*`, `judge_concurrency_busy`, `cpuset_*`) and at least one eligible candidate machine is online/healthy (or within reconnect grace), wait patiently on `ctx.runSignal` without aborting queued submissions on `execTimeoutMs` (`REQ-018` + Tenet #7). Fail fast only when `ctx.runSignal` aborts, run status leaves `"running"`, or zero eligible candidate machines remain past reconnect grace.

### 2.4 W4 (`REQ-171`) — Scoped Reviewer-First Pipeline & Parallel-Friendly Multi-Lane Flow

1. **Pipeline Order (`scheduler.ts:7668-7975`):**
   - **New order:** `Incremental Judge (allPublicMet?)` → **`Reviewer` (`goal_review_panel`, if `reviewRequired`)** → **`withPromotionSweepLock` { `Uncached Clean-Room` → `judgeAndPromote` (incl. `awaitPendingAudit`) }**.
   - Reviewer rejection skips Clean-Room completely (`0` Clean-Room GPU burn), persists `reviewFindingSummary` in `verdict.details`, and immediately feeds actionable findings back to workers.
   - If Reviewer passes (`clean` / `note`) and Clean-Room subsequently fails a public or hidden goal, keep `reviewStatus = "passed"` (honest), set `cleanRoomVerified = false`, `cleanRoomDiverged` / `hiddenPassed = false`, `verdict.outcome = "fail"`, gate `filterPassedGoalIdsForReview`'s empty-run `reviewOnlyPassed` strictly on `allDetCleanOk` (`!blockedByBuild && checkPassed !== false && cleanRoomVerified !== false && hiddenPassed !== false`), and enqueue the urgent diagnostic idea as today.
2. **Loosen Reviewer from Unbounded Nitpicker to Scoped Quality Gate (`advisors.ts`, `reduce.ts`, `scheduler.ts`):**
   - Inject safe campaign contract into `buildRunSummaryContext` for Reviewer (and Auditor): `manifest.objective`, `manifest.device`, `manifest.editable_paths`, and non-hidden `manifest.goals` (`id`, `run`, threshold, `review`).
   - Include full `target.changedFiles` + `diff --stat` alongside the 24 KiB `cumulativeDiff` excerpt, plus the last 5 epoch Reviewer findings (`attemptId`, `kind`, `severity`, `summary`) so ephemeral Reviewer sessions (`REQ-131`) don't oscillate.
   - Update `roleInstructions("reviewer", "goal")` AND gate `ok` in `scheduler.ts`:
     - Reserve blocking `defect` for **in-scope functional bugs, regressions, stubs/bypasses, or missing requirements on the target device/objective**; style nits, unused fields, and out-of-target-arch paths use non-blocking `kind: "note"`.
     - Treat `finding.kind === "defect" && finding.severity === "low"` as non-blocking (advisory feedback persisted in directives/summary, never vetoing a 6/6 passing submission on a low-severity nit — see Gate 5 Open Question #3).
   - Scope Reviewer directives by default to `targetAttempt.laneId` so a clean pass on a sibling lane cannot wipe active Reviewer guidance, and persist `reviewFindingSummary` in `verdict.details`.
3. **Parallel-Friendly Multi-Lane Awareness (No Hard Submission Lock):**
   - Do **not** add a `NOT_READY: SIBLING_ATTEMPT_IN_FLIGHT` hard wall — with multi-pool Judge dispatch and fast Reviewer-before-Clean-Room, 2 lanes with 2 Judge GPUs can evaluate competing approaches in parallel cleanly.
   - Instead, surface **soft sibling context** in `buildWorkerPrompts` (any active `submitted` / `held` sibling attempt's `attemptId`, `laneId`, `targetGoalIds`, and summary, plus the latest epoch Reviewer finding across lanes) so a sibling lane naturally builds on fresh findings rather than repeating an already-flagged bug blindly.

### 2.5 W5 (`REQ-172`) — Durable Judge & Clean-Room Job Re-Attachment Across Control Restarts

1. **Minimal Durable Evaluation State (zero new SQL migrations — stored in `thermite_projections` via existing `job.dispatched` / `AttemptState`):**
   - Persist an additive evaluation continuation descriptor on non-preview `JobState` (`evalStage: "goal_judge" | "goal_clean_room" | "hill_climb_measure" | "baseline" | "rejudge"`, plus goal selection snapshot: `selectedGoalIds`, `carriedForwardGoalIds`, `reviewStatus?`, `baseCommitRef`, `commitRef`, `judgeDigest`, `campaignRevision`, `judgeEpoch`).
2. **Control Boot Re-Attachment (`runtime.ts:3500-3565, 10695-10715`):**
   - On boot, instead of immediately aborting `submitted` attempts that still have a non-finished `job` on a connected/reconnecting runner, track them in `reattachingJobs` for a bounded runner-heartbeat grace window (`bootGraceMs`).
   - When the runner heartbeat confirms `hb.activeJobs.includes(jid)` — or a `JobResultMessage` for `jid` is already pending in JetStream `control-job-results` — **re-attach** a waiter in `pendingJobs` and resume the post-job continuation (`evaluateGoalSteps` → Reviewer → Clean-Room → `judgeAndPromote`) rather than sending `rawBus.cancelJob(machineId, jid, "control_restarted")`!
   - Still cancel/orphan cleanly when: (a) the job is an ephemeral `worker_preview` (`preview:*`) whose worker turn died with Control, (b) the runner reports it is *not* running `jid` and no result exists in JetStream, or (c) the runner fails to heartbeat within boot grace.

---

## 3. Contract, Files, Cut Line & Docs Impact

### 3.1 `core/api` Actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| *None added (`CORE_ACTIONS` unchanged at `94`)* | Existing `/v1/*`, `/mcp`, `ThermiteClient`, and CLI inherit accurate `runs.get`/`runs.list` Goal progress and `attempts.list` `verdict.details` | Unchanged (`PolicyGrant` profiles untouched) | N/A |

- **Agent wall check:** Internal `run_worker` and `run_advisor` principals remain unconditionally denied (`403 FORBIDDEN`) across Door, REST, MCP, and plugins. Reviewer remains structurally barred from hidden checks/evidence (`advisors.ts:472`) even when moved before Clean-Room. Judge snapshots remain read-only outside worker worktrees.

### 3.2 Files, Schema & Cut Line

| Package / path | Workstream | Change (single-job responsibility) | Est. Net LOC |
| --- | :---: | --- | ---: |
| `packages/core/src/machine/goal-frontier.ts` | W1 | `isUsableAttemptBase` / `isGoalFrontierEligibleAttempt`; collapse per-lane shadow frontier to single run frontier + WIP draft; `all_det_pass` `detCmdGoalIds` preservation + non-rollback review refinement; total-ordered `bestFor` with `stepResults`; delete dead `promotionSweepInFlightAttemptId` refs | `~180` *(net after subtracting shadow track)* |
| `packages/core/src/machine/reduce.ts` & `breakers.ts` | W1, W2, W4 | Audit-gated frontier transitions (live-vs-replay parity); evict on `held`/`declined`; auto-supersede met Goal ideas; `lane.wip_shelved` `noSubmitTurns` honesty; `lastReleasedByLaneId` on non-infra release; lane-scoped Reviewer directive replacement; `rejudge` judge-pool selector | `~270` |
| `packages/core/src/machine/ideas.ts` & `packages/core/src/campaign/goal-select.ts` | W1, W2 | `lastReleasedByLaneId` + `(sameLaneRetry, releaseRetries)` backoff in `selectNextIdea`; `frontierStage` review-refinement selection & empty-run-only review deferral in `selectNextGoalForLane` | `~110` |
| `packages/control/src/campaigns/progress.ts` | W1 | Exclude `declined` attempts; compute `frontierRevSt` from `frontierAtt` (not `latest`) inside `isFrontierMet` | `~70` |
| `packages/control/src/engine/scheduler.ts` | W1, W2, W3, W4 | Centralized eligibility checks on carry-forward/watchPaths/rebase/discard/cached-baseline; `filterPassedGoalIdsForReview` `all_det_pass` + Clean-Room gate; dynamic multi-pool Judge/Clean-Room/Rejudge candidate admission + patient queue waiting; Reviewer-before-Clean-Room + extended `withPromotionSweepLock`; delete dead `promotionSweepInFlightAttemptId`; forward `sessionRotateNeeded` on all non-submitted returns; `discard_wip` smart dismiss vs. release | `~550` |
| `packages/control/src/engine/advisors.ts` & `judge.ts` | W4 | Inject `objective`, `device`, `editable_paths`, public `goals`, full `changedFiles`/`diff --stat`, and recent epoch Reviewer findings; scope Reviewer `defect` vs. `note` rubric; persist `reviewFindingSummary` in `verdict.details` | `~200` |
| `packages/control/src/runtime.ts` | W1, W2, W3, W4 | Decouple worker turn startup from Judge machine pinning; wire `resolveJudgeCandidates` + multi-node `prepare_runtime`; graceful all-det-pass polish vs. park check + `isGoalIdeaReady` fix; rotate `sessionGen` on `discard_wip` (`wipHandoffNextTurn = false`); render `recentShelved`, `[declined]`/`reviewFindingSummary`, and soft sibling in-flight awareness in prompts; skip frontier ref pin on `pendingAudits`/`held` | `~270` |
| `packages/core/src/machine/{types,state,reduce}.ts` & `packages/control/src/{runtime,engine/scheduler}.ts` | **W5** | Durable evaluation continuation descriptor on `JobState`/`AttemptState`; boot re-attachment to active runner jobs / unread JetStream results instead of `cancelJob("control_restarted")` | `~650` |
| `packages/{core,control}/tests/*.test.ts` | W1–W5 | Failing-first regression suites covering `G4-01`–`G4-15`, live-vs-replay parity, multi-node concurrency, and restart re-attachment | `~1,750` |
| `CONVENTIONS.md` | M6 | Add behavioral **"Tight truth, loose flow"** rule under `Code Design & Engineering Discipline`: keep core truth/isolation invariants strict, and prefer loosening or subtracting brittle guards, shadow state, and narrow happy-path walls over stacking new locks or `NOT_READY` rejections | `~6` |

- **Schema / migrations:** `0` SQL migrations (`CONTROL_TABLES` unchanged at `31`). All new state fields are additive inside existing `thermite_projections` / `thermite_events` JSON payloads with full backwards compatibility for existing runs.
- **Not in this phase:**
  - Changing Runner container execution, build-cache volume mechanics, or `wall-container` CLI flags.
  - Adding new user-facing `thermite.yaml` knobs (`slotWaitTimeoutMs`, `reviewerBeforeCleanRoom`, `ideaCooldownMs`), new `NOT_READY` submission walls, or new UI chrome.
  - Re-attaching dead worker LLM sessions mid-`worker_preview` across Control restarts (workers already have durable `draft/<laneId>` WIP refs + PG `libfx` checkpoints).
  - Changing Hill-Climb statistical judging math or Research synthesis logic.
- **Delivery sequence (locked by Gate 5 `4B`):** Build **W1–W5 together in one pass** (in atomic, test-first milestone commits M1→M5 + M6 docs/conventions) before rolling a single Control deployment that includes durable Control-restart job re-attachment. If W5 JetStream edge cases pressure the LOC bound, note the delta explicitly under `## What the build changed`.

### 3.3 Docs, Screenshots & Registries Impact

| Surface | Impact (`None` if N/A) |
| --- | --- |
| **Canonical Guides (`docs/`) & Conventions** | Update `CONVENTIONS.md` (`Code Design & Engineering Discipline`: codify **"Tight truth, loose flow"** alongside code minimalism), `docs/how-to/allocate-compute-and-gpu-pools.md` (dynamic multi-pool Judge & Clean-Room dispatch + patient queue waiting), and `docs/explanation/architecture.md` / `docs/reference/campaign-yaml.md` (Goal verification order: Incremental Judge → Scoped Reviewer → Clean-Room → Auditor; single run frontier & non-rollback `all_det_pass` review polish) |
| **Package & Plugin `README.md`s** | `None` *(no public exports or plugin contracts broken)* |
| **Portal & Thermy Manifest (`docs/manifest.json`)** | `None` *(existing pages updated in place)* |
| **Screenshots (`docs/assets/screenshots/`)** | `None` *(non-visual)* |
| **Registries & API Docs** | Verify `npm run docs:generate -- --check` and `npm run registries:generate -- --check` (`0` action/registry diffs expected) |

---

## 4. Checklist (Gate 6)

**M1. W1 — One Honest Frontier, Audit-Hold, `all_det_pass` & `progress.ts` (`REQ-168`)**
- [x] Failing-first Sans-I/O reducer tests prove: (a) `attempt.judged(pass)` defers frontier advance while `pendingAudits` is open and sibling lanes do not auto-shelve WIP onto the un-audited commit; (b) `audit_hold` + `need.resolved(decline)` rolls back scoreboard frontier to the highest-ranked surviving attempt (not insertion-order inferior branch); (c) live vs. `replay()` matches bit-for-bit (`frontierGeneration`, `frontierPinGeneration`, `audit_timeout`); (d) `need.resolved(approve)` advances frontier and `runtime.test.ts` manual `promotions.approve` stays green; (e) idle unpinned `lane-1` builds directly on `run.bestFrontierAttemptId` (no stale `lane.frontierAttemptId` pinning).
- [x] Failing-first tests prove `review: true` / `reviewPanel: true`: `5/6 (review skipped) -> 6/6 det + review failed` advances `check_ok_partial_goals -> all_det_pass` (never `goal_regressed`), accumulates `>= 4` review refinement attempts without `K=3` rollback, keeps `selectNextGoalForLane` targeting unreviewed goals, and keeps `buildGoalProgress` honest using `frontierRevSt`.
- [x] Failing-first tests prove `"declined"` / `"held"` attempts cannot carry forward goals in `runGoalAttempt`, skip builds via `watchPaths`, seed cached baselines, or display `[pass]` in worker feedback.

**M2. W2 — Forgiving Goal Flow, `discard_wip`, Idea Backoff & `sessionGen` (`REQ-169`)**
- [x] Failing-first tests prove: `0` LLM turns when waiting on `pendingAudits`, manual `promotions.approve`, or `blockedGoalIds`, **while hidden-goal Clean-Room failure (`hiddenPassed === false`) and `all_det_pass` polish still dispatch productive worker turns**.
- [x] Failing-first tests prove: 4 consecutive worker-initiated `discard_wip` turns keep incrementing `noSubmitTurns` (stagnation rescue fires), rotate `sessionGen` with `wipHandoffNextTurn === false`, inject `lane.recentShelved` into `buildWorkerPrompts`, dismiss worker-authored/met ideas, and deprioritize released external ideas so the same lane never re-claims 3x back-to-back.
- [x] Failing-first tests prove mid-DAG deterministic+review `depends_on` schedules naturally with zero deadlock.

**M3. W3 — Dynamic Multi-Pool Judge, Clean-Room, Baseline & Rejudge Allocator (`REQ-170`)**
- [x] Failing-first multi-machine tests prove: (a) 2-node (`judge-a` + `judge-b`, `judgeConcurrency: 2`) AND single-node 2-GPU judge pools dispatch concurrent Judge and Clean-Room jobs across both pools (`1` job each, machine-specific `poolId`/`deviceIds`/`cpusetCpus`, `0` slot-wait timeouts); (b) queued Judge waiting longer than `timeoutMs` behind healthy active Judge jobs does NOT abort with `timeout`, and `deadlineAt` starts on `job.dispatched`; (c) `rejudgeAttempt` respects `role: "judge"` pools and never double-counts `rejudge:*` placeholders; (d) Hill-Climb AB/BA blocks execute on the exact same machine; (e) multi-node unpinned `prepare_runtime` prepares all eligible machines.

**M4. W4 — Scoped Reviewer-First Pipeline & Soft Sibling Awareness (`REQ-171`)**
- [x] Failing-first tests prove: (a) `allPublicMet` + blocking Reviewer `defect` runs `0` Clean-Room jobs (`cleanRoomCalled === 0`, `reviewerCalled === 1`), persists `reviewFindingSummary` in `verdict.details`, and surfaces it in `formatRecentRunnerFeedback`; (b) Reviewer `clean`/`note` (and `low`-severity non-blocking feedback if locked in §5 #2) -> Clean-Room hidden/public failure yields `verdict.outcome === "fail"`, `cleanRoomVerified === false`, never promotes, and never credits empty-run review-only goals; (c) `buildRunSummaryContext` supplies `objective`, `device`, `editable_paths`, public `goals`, full `changedFiles`, and prior epoch Reviewer findings while keeping hidden evidence structurally absent (`0` leaks); (d) 2 lanes with 2 Judge GPUs can submit and judge concurrently while seeing soft sibling in-flight/review context in prompts.

**M5. W5 — Durable Control-Restart Job Re-Attachment (`REQ-172`)**
- [x] Failing-first integration test proves: Control restarts while a runner is actively executing a `judge` or `clean_room` job -> Control does NOT send `cancelJob("control_restarted")` -> runner finishes and publishes `JobResultMessage` -> Control re-attaches and completes Reviewer/Clean-Room/`judgeAndPromote` cleanly, while orphaned `preview:*` jobs and crashed-runner jobs still cancel cleanly after boot grace.

**M6. Verification Bar & Docs**
- [x] `< 2 min` checks pass: `npm run check` (`typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `registries:check`, `check:docs`, `test`) and `node scripts/checks/public.mjs --untracked` (`0` hits).
- [x] `CONVENTIONS.md` updated (`Code Design & Engineering Discipline`: **"Tight truth, loose flow"** behavioral simplicity rule alongside minimal plain TypeScript).
- [x] Canonical docs updated in the same commit (`docs/how-to/allocate-compute-and-gpu-pools.md`, `docs/explanation/architecture.md`, `docs/reference/campaign-yaml.md`) and `npm run build:website` passes.
- [x] Linked `REQ-168`–`REQ-172` entries added and updated in [`requirements.md`](../requirements.md).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Resume a single-GPU Goal campaign after declining an `audit_hold`: verify scoreboard rolls back cleanly, worker receives clear Auditor finding + declined diff ref (not `goalId: null`), and makes real forward progress.
- [ ] Run a 2-node / 2-judge-pool Goal campaign (`judgeConcurrency: 2`): verify both Judge GPUs receive concurrent Judge/Clean-Room jobs, Reviewer runs before Clean-Room without blocking on out-of-target-arch nits, and 2 lanes operate smoothly in parallel.
- [ ] Restart Control mid-Judge on a live runner (W5): verify the runner completes its active Judge job without `control_restarted` cancellation and Control records the verdict cleanly.

---

## 5. Open Questions & Owner Sign-Off (Gate 5 — Locked `2026-12-29`)

1. **Collapse per-lane shadow frontiers (`lane.frontier*`) into one shared run frontier + per-lane WIP drafts (preserving explicit operator `lane.pinnedBaseAttemptId` only)?**  
   *Locked (`1A`):* **Yes — collapse to one run frontier** — eliminates stale-lane branching (`G4-04`) and `trackFromLane` shadowing by deleting redundant state rather than adding synchronization complexity.
2. **Reviewer blocking threshold (`kind: "defect"` vs. `severity`):**  
   *Locked (`2A`):* **Only `gaming` or `medium`/`high`/`critical` in-scope `defect` blocks promotion; `low`-severity `defect` and all `note`s stay advisory** — stops perfectionist nitpicks from vetoing passing 6/6 GPU runs while still blocking real bugs and gaming.
3. **Working base after declining an `audit_hold` (`gaming` vs. non-gaming `defect`):**  
   *Locked (`3A`):* **Always evict declined attempts from the scoreboard & carry-forward; reset working base to the prior clean frontier on `gaming` (never build on cheated code), while on non-gaming `defect` declines clearly surface the declined commit SHA, diff ref, and Auditor finding so workers can fix the defect directly without re-deriving all prior work from scratch (and operators can pin any base via `runs.set_frontier`)** — protects integrity without throwing away hours of honest work over a 1-line numerical bug.
4. **Delivery sequence for W5 (Control-restart job re-attachment):**  
   *Locked (`4B`):* **Build W1–W5 together in one pass before rolling** — single Control deployment includes durable Control-restart job re-attachment alongside the core Goal state-machine, loop-hygiene, multi-pool Judge, and Reviewer-first fixes.

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `Owner` · Date: `2026-12-29` · Decisions locked: **`1A · 2A · 3A · 4B`** *(build W1–W5 + `CONVENTIONS.md` update in one pass)*.

---

## What the build changed

*Built on `v1/alpha.4` (`2026-12-29`), awaiting owner Human Checks before `git mv` to `docs/plan/v1/phases/_completed/goal-campaign-hardening-alpha4.md`.*
- **Plan vs. built deltas:**
  - **Graceful Control shutdown detachment added for W5 (`ControlShutdownDetachError`):** Testing real `bootControlRuntime` restarts uncovered that graceful `rt.close()` (SIGTERM / `docker compose restart control`) previously aborted `waitForJobResult` and immediately wrote `job.finished(cancelled)` + `attempt.aborted(cancelled)` before exit. Added `detachOnShutdown` + `ControlShutdownDetachError` so durable jobs (`evalContinuation !== undefined`) remain `"running"` / `"submitted"` across both graceful restarts and abrupt crashes while keeping `jobToken` / `hiddenJobToken` valid until `job.finished`.
  - **W5 continuation scope:** Implemented full durable re-attachment for `goal_judge`, `goal_clean_room`, and `goal_baseline` (all multi-hour Goal GPU jobs), while preserving legacy `control_restarted` cancellation for jobs without `evalContinuation` (keeping `control.test.ts` `HIGH-08`/`HIGH-10` orphan reconciliation intact). Hill-Climb multi-leg `measureInterleaved` / `rejudge` restart re-attachment was deferred as a clean follow-up.
  - **W2 `buildWorkerPrompts` Polish / Verification Repair Mode:** Added `focusIsPolishFallback` so hidden-goal polish turns (where `assignedGoalId` falls back to the last public goal ID to satisfy `submit_attempt({ goalId })`) still render the `Polish / Verification Repair Mode:` spotlight with the exact `run_experiment`/`submit_attempt` target ID.
  - **W3 `rejudge:*` placeholder isolation:** Added `selectJudgeMachineAndPool` in `packages/core/src/machine/resources.ts` (avoiding circular `state.ts` imports), attached GPU `resourceLease` only when GPU devices are present on `rejudge:*` (so CPU-pinned `rejudge:*` placeholders never trigger false `cpuset_unpinned_conflict` against concurrent pinned workers), and exempted a `rejudge:*` placeholder from blocking its own child legs in `reduce.ts`.
  - **Superseded test expectations updated:** Updated `packages/{core,control}/tests/track1-goal-fixes.test.ts` (for `REQ-168` `all_det_pass` retention of `rev-cmd` and `1A` shadow-frontier removal) and `packages/core/tests/worker-verified-submission.test.ts` (for `REQ-169` preserved `noSubmitTurns` on worker-initiated `lane.wip_shelved`).
  - **Deployment impact verified:** Control-only (`0` new SQL migrations, `0` new `CORE_ACTIONS`, `0` new `PLUGIN_UI_SLOTS`, `0` new `thermite.yaml`/`RunConfig` knobs, `0` new runtime npm deps, `0` Runner/UI/CLI changes).
- **Actual LOC vs. bound:**
  - **Production (`packages/core/src`, `packages/control/src`, 14 files):** `+3,331 / -728` = **`+2,603` net prod LOC** vs. combined W1–W5 bound of `2,300` (`+303` net LOC over estimate, driven primarily by W5's `completeReattachedGoalJob` + `resumeReattachedJobFn` + graceful-shutdown detachment alongside W3's per-candidate `execJob` loop and W4's extended `withPromotionSweepLock`).
  - **Tests (7 new W1–W5 test files):** `3,937` LOC (`packages/core/tests/goal-hardening-w{1,2}.test.ts` + `packages/control/tests/goal-hardening-w{1,2,3,4,5}.test.ts`), covering all 15 defects (`G4-01`–`G4-15`), live-vs-replay parity, multi-node concurrency, and full two-process Control restart re-attachment.
  - **Docs & Conventions:** Updated `CONVENTIONS.md`, `docs/how-to/allocate-compute-and-gpu-pools.md`, `docs/explanation/architecture.md`, `docs/reference/campaign-yaml.md`, and `docs/plan/v1/requirements.md` (`REQ-168`–`REQ-172` marked `Implemented`).
- **Not tested / follow-ups:**
  - **Owner Human Checks (3 items in §4)** remain to be verified on live GPU runners before archiving this phase doc to `docs/plan/v1/phases/_completed/`.
  - **Optional follow-up:** Extend `JobEvalContinuation` re-attachment to Hill-Climb `measureInterleaved` / `rejudge` jobs if multi-hour Hill-Climb runs experience frequent mid-leg Control restarts.
