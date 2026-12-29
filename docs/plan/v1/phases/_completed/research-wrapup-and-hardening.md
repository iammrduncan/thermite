# Research Wrap-Up, Live Clock Sync & Oscillation Escalation (`research-wrapup-and-hardening`)

**Track:** `Phase / Architecture` *(Single-action-surface `runs.wrap_up`, live `run.campaign_updated` Research clock/target sync, honest Judge-owned `lastProgressAt`, non-blocking persistent oscillation escalation + Teacher backoff, durable synthesis citation hydration, and Research run wrap-up & Need UX)*  
**Status:** `Completed (Archived — Gate 6 Closed)` *(Gate 5 approved `1A, 2A, 3A, 4B`; M1–M3 landed in `1eaa16b3`; archived to `phases/_completed/` and `mockups/_completed/` on `2026-12-29`)*  
**Intake (Gate 1):** Issue [`#150`](https://github.com/iammrduncan/thermite/issues/150) *(cross-referenced with [`#149`](https://github.com/iammrduncan/thermite/issues/149))* · Proposes provisional **`REQ-173`–`REQ-176`** in [`requirements.md`](../../requirements.md) *(next free IDs after `REQ-168`–`REQ-172` landed in `5a5e31c0`; coordinate sequential renumbering at Gate 6 with sibling `v1/alpha.4` Gate 5 draft [`ui-responsiveness.md`](../ui-responsiveness.md))* · Wave / Goal **`v1.0.0-alpha.4` Campaign Reliability & Hardening**  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/_completed/research-wrapup-and-hardening/`](../../mockups/_completed/research-wrapup-and-hardening/) (`mockup.json` + commit-pinned inline `ui.patch` + `mock.tsx`, previewed via `npm run ui:mockup` in Light & Dark at `1440px` and `390px`) · **LOC bound:** `<= 1,150` prod LOC (`M1 Core Sans-I/O & Action Surface <= 320`, `M2 Control Handlers, Synthesis Hydration & Runtime <= 360`, `M3 Core UI & Thermy Integration <= 470`) + `<= 750` test LOC  
**Verified `v1/alpha.4` Baseline (`HEAD` `5a5e31c0`):** `CORE_ACTIONS = 94 → 95` (`+1` `runs.wrap_up`) · `CONTROL_TABLES = 31` (`0` SQL migrations) · `PLUGIN_UI_SLOTS = 14` (`0` new slots) · `BUNDLED_PLUGINS = 6` · **Deployment impact:** **Control + UI + CLI + bundled Thermy plugin** (`0` Runner changes, `0` new containers, `0` new runtime npm deps, `plugin-breaks.json: []`).

- **Graceful operator wrap-up from `running` or `paused` Research runs (`runs.wrap_up`):** One first-class action across REST (`POST /v1/runs/:runId/wrap-up`), MCP (`runs_wrap_up`), CLI (`thermite runs wrap-up`), Thermy (`thermite_runs_wrap_up`), and the Research run header lets operators finish a plateaued run (`drain` current round or stop `immediate`), preserve all verified citations across pauses/restarts, run `runResearchSynthesis()`, and emit the final report and handoff.
- **Tight truth on Research progress & live edits:** `runs.update_campaign` immediately syncs `research.min_duration_ms`, `research.no_progress_cooldown_ms`, `research.target_grade`, and per-question targets into the live `researchProgressClock` / `researchQuestions` without wiping earned Judge grades, and worker self-reported `certainty` oscillation can no longer reset `lastProgressAt` to defeat `no_progress_cooldown_ms`.
- **Loose flow without hidden caps or silent 1,000-round loops:** Following **`CONVENTIONS.md` ("Tight truth, loose flow")** and Tenet #7 (zero hidden default caps), default Research runs back off redundant oscillation Teacher triggers and surface a **non-blocking** advisory `research_oscillation` Need after repeated unproductive Teacher cycles — with explicit `"Keep researching"`, `"Accept grade & settle"`, and `"Wrap up & synthesize"` actions in both `RunNeedCard` and Thermy Inbox.

**What prompted this:**
> Issue [`#150`](https://github.com/iammrduncan/thermite/issues/150): *"A long-running Research run whose questions plateau below `target_grade` (e.g. two questions stuck at `solid` for 1,100+ rounds and > 4 hours since `lastProgressAt`) has no way for an operator to gracefully wrap up and run final synthesis (`runResearchSynthesis()`), and editing `research.no_progress_cooldown_ms` / `research.min_duration_ms` mid-run via `runs.update_campaign` is silently ignored by the live `researchProgressClock`."*  
> Owner follow-up (`2026-12-29`): *"based on changes just gon in for simplify and harden goal campaign. Check our issue 150 make sure it is still good to go. plan it out and do a phase based of issue 150."*

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core (`packages/core`, `packages/control`, `packages/cli`, `packages/ui`) + targeted updates inside bundled Control plugin `thermy` (`packages/control/src/plugins/thermy/`)** — following [`README.md`](../../README.md) §1, [`decisions.md`](../../decisions.md) §1, and `AGENTS.md` Tenets #1–#7.

- **Why Core:** Research is a first-class core campaign mode owned by `@thermite/core`'s Sans-I/O reducer (`reduce.ts`, `breakers.ts`), `@thermite/core/api`'s `CORE_ACTIONS` registry, `@thermite/control`'s Research coordinator & synthesis engine (`runtime.ts`, `scheduler.ts`), and `@thermite/ui`'s `RunView` / `RunSummaryViews`. Every Research campaign needs live config sync, honest progress accounting, durable citation hydration, and graceful wrap-up.
- **Why bundled `thermy` touches only its own files:** `defaultInboxActions` (`packages/control/src/plugins/thermy/src/index.ts`), tool status labels (`ui/client.mjs`), and `skills/inspect-run/SKILL.md` live inside the `thermy` plugin boundary. Core UI (`packages/ui/src/`) never imports or names `thermy`.
- **Smallest `PluginApi` hook needed:** `None` (`PLUGIN_UI_SLOTS` stays `14`, `packages/core/src/plugin/plugin-breaks.json` stays `[]`).
- **Idle cost when disabled/uninstalled:** `0` processes, `0` timers, `0` DB tables/migrations, `0` background loops. Adds one optional scalar field (`wrapUpReason`) on `ResearchProgressClock`, one optional boolean (`advisory`) on `NeedState`, and one optional integer (`oscillationTeacherCycles`) on `HypothesisState` — zero runtime overhead on Hill-Climb or Goal runs.

---

## 1. Research & prior art (Gate 2)

### 1.1 Verification Against Post-Goal-Hardening `v1/alpha.4` (`HEAD 5a5e31c0`)

Commit `5a5e31c0` (`feat(core,control): simplify and harden Goal campaigns (REQ-168..172)`) explicitly left Research untouched ([`goal-campaign-hardening-alpha4.md`](goal-campaign-hardening-alpha4.md#L47)) and codified **"Tight truth, loose flow"** in [`CONVENTIONS.md`](../../../../../CONVENTIONS.md#L96): *strictly enforce facts that protect truth, verification, and replay parity, while relaxing friction that slows or blocks human-in-the-loop progress.*

Re-auditing the entire Research lifecycle on `HEAD 5a5e31c0` confirmed **all 3 defects in Issue `#150` remain open** and uncovered **4 additional defects/edge cases (`R2`, `R4`, `R5a/b`, `R6`)** that must be fixed together so wrap-up works reliably in real runs:

| ID | Verified `HEAD 5a5e31c0` Location | Observed Failure Mode | Design Rule Violated |
| --- | --- | --- | --- |
| **`R1`** | `packages/core/src/campaign/diff.ts:294-306, 339-349`<br>`packages/control/src/door/handlers.ts:5359-5380`<br>`packages/core/src/machine/reduce.ts:1114-1161, 1314-1474` | `diff.ts` advertises `research.minDurationMs` and `research.noProgressCooldownMs` as Tier-2 `scope` live-editable fields (and `research.targetGrade` / `research.questions` as Tier-3 `judge` fields), so `runs.update_campaign` succeeds and increments `campaignRevision` — yet `handlers.ts` omits all `research.*` values from `run.campaign_updated` and `reduce.ts` only initializes `researchProgressClock` / `researchTargetGrade` / `researchQuestions` in `case "run.created"`. Adding `no_progress_cooldown_ms` or lowering `target_grade` mid-run silently does nothing. | Tight truth (silent no-op on committed config revision) |
| **`R2`** | `packages/core/src/machine/breakers.ts:578-584`<br>`packages/core/src/machine/reduce.ts:3063-3089` | `evaluateResearchRound()` computes `certaintyImproved = !stalled && (prevLast === undefined || CERTAINTY_RANK[certainty] > CERTAINTY_RANK[prevLast.certainty])` and resets `researchProgressClock.lastProgressAt = ctx.now`. On graded Research runs (`researchQuestions.length > 0`), a worker alternating self-reported certainty (`medium -> high -> medium -> high`) resets `lastProgressAt` forever even when independent Reviewer `research.grade_updated` stays flat at `solid`, defeating `no_progress_cooldown_ms`. | Tenet #5 ("Agents never judge"); Tight truth |
| **`R3`** | `packages/core/src/machine/breakers.ts:532-568`<br>`packages/core/src/machine/reduce.ts:3333-3345`<br>`packages/core/tests/default-stall-breakers.test.ts:400-540, 756-825` | When `oscillationRounds` is omitted (`explicitOsc === undefined`), `evaluateResearchRound()` emits `teacher.triggered (reason: "research_oscillation")` on **every** oscillating round indefinitely (subject only to `advisorCooldownMs`), burning hundreds of Teacher LLM calls across 1,000+ rounds with zero operator signal. Conversely, `reduce.ts:3333` unconditionally sets `hypothesis.status = "stalled"` whenever `need.opened (kind: "research_oscillation")` fires, which is why `default-stall-breakers.test.ts:479` forbids opening a stalling Need by default under Tenet #7. | Tenet #7 (no hidden default caps) + Loose flow (operator visibility without hard-stopping) |
| **`R4`** | `packages/ui/src/app/api.ts:1470-1553`<br>`packages/control/src/plugins/thermy/src/index.ts:175-224`<br>`packages/ui/src/app/RunView.tsx:4179-4185` | Neither `getNeedResolutionActions()` nor Thermy's `defaultInboxActions()` has a `case "research_oscillation":` branch. Both fall through to bare `[{ resolution: "dismiss", label: "Dismiss" }]`, hiding `"resume"` ("Keep researching") completely and obscuring that `"dismiss"` actually **settles** the hypothesis (`reduce.ts:898-900`). `RunNeedCard` also prints raw `"research_oscillation"` as its title. | Loose flow / UX clarity (`design-plan.md`) |
| **`R5`** | `packages/core/src/api/actions.ts:4993-5013`<br>`packages/core/src/machine/events.ts:500-505`<br>`packages/control/src/runtime.ts:5500-5516, 5840-5850, 9652-9666` | **No operator wrap-up surface** (`runs.wrap_up` does not exist; `runs.pause`/`runs.close` exit early at `runtime.ts:5841`, skipping `runResearchSynthesis()`). Even when `research.wrap_up_requested` fires today: (a) `computeDesiredResearchTopology()` (`runtime.ts:5500-5516`) ignores `wrapUpRequestedAt` and still returns active lanes instead of `[]`; (b) `runtime.ts:9653` ignores paused runs, so an operator who paused a spinning run cannot wrap it up without manually resuming and risking extra worker rounds; (c) `events.ts:502` lacks `"operator_requested"` and `"drain" | "immediate"` mode. | Tenet #1 (Single Action Surface) + Loose flow |
| **`R6`** | `packages/control/src/runtime.ts:2580-2595, 5357-5400, 5634-5639, 5863-5870` | `epochSeeds.citations` is stored only in process memory (`researchEpochCache`) during live worker turns. On Control restart or after pause/resume (when `seedsHydrated` runs), `hydrateArchivedResearchSourcesFromKb()` restores `epochSeeds.archived`, **but `epochSeeds.citations` remains `[]`**, even though every round's verified citations are persisted in PostgreSQL event state on `run.hypotheses[*].history[*].verifiedCitations` (`scheduler.ts:8705`). Wrapping up a paused or restarted run feeds `0` lane citations into `runResearchSynthesis()`. | Tight truth (durable verified citations across restarts & pauses) |
| **`R7`** | `packages/control/src/runtime.ts:5856-5913`<br>`packages/ui/src/app/RunView.tsx:1231-1260`<br>`packages/ui/src/app/RunSummaryViews.tsx:1713-1738`<br>`packages/ui/src/app/agentThreadReducer.ts:2840-2859` | `runtime.ts:5861,5910` hardcodes `completionReason: "research_completed"` even when wrapped up by `no_progress_cooldown` or `operator_requested`. `classifyRunNeedStatus()` renders `"Running"` instead of `"Wrapping up"` while `wrapUpRequestedAt` is set, and `agentThreadReducer.ts:2842` does not format `"operator_requested"`. | Tight truth (honest completion provenance & UI state) |

### 1.2 Prior Art & Consistency Within Thermite

- **Goal Campaign Hardening (`5a5e31c0`, `REQ-168`–`REQ-172`):** Adopted **"Tight truth, loose flow"** — separating Judge-owned state from worker heuristics, fixing replay parity, and replacing opaque breaker cards with explicit operator choices. This phase applies that exact discipline to Research mode.
- **Explicit Need Action Labels (`RunView.tsx` & `thermy/src/index.ts`, `audit_hold` / `worker_blocked`):** Earlier alpha.3/alpha.4 improvements replaced ambiguous `Approve`/`Decline` labels with explicit outcome phrases (`"Override hold & allow attempt"`, `"Decline attempt & continue"`). We apply the same clarity to `research_oscillation` (`"Keep researching"`, `"Accept grade & settle"`, plus `"Wrap up & synthesize"`).
- **Existing `research.wrap_up_requested` plumbing (`REQ-099`, `p2-core.test.ts:531-826`, `p2-control.test.ts:1057-1290`):** Non-terminal `research.wrap_up_requested` already exists in the event log, reducer, `ExplorerView`, `agentThreadReducer`, and `RunSummaryViews` clock bar. Extending it with `"operator_requested"` + `mode` avoids inventing a duplicate wrap-up mechanism and keeps replay 100% deterministic.

### 1.3 Spikes / Measurements & What Was Not Tested Yet

- **Verified by static inspection & replay trace (not yet executed as modified code — Gate 5 hard stop):**
  - Confirmed `canBumpEpoch` (`reduce.ts:1334`) is `false` for active Research runs before synthesis (0 attempts, `championAttemptId === undefined`), meaning Tier-3 `research.targetGrade` edits do **not** spuriously bump `judgeEpoch` or wipe earned evidence mid-run.
  - Confirmed `resumeResearchClock` (`breakers.ts:386-395`) preserves `wrapUpRequestedAt` across `paused -> running` transitions, allowing `runs.wrap_up` on a paused run to persist `research.wrap_up_requested` first and then dispatch `run.status_changed -> "running"` so the coordinator enters synthesis with `0` additional worker rounds.
  - Confirmed `runtime.ts:5656` ignores lane aborts when `handle.draining || laneSignal.aborted`, so `"immediate"` wrap-up can cancel in-flight worker turns cleanly without tripping `blockRun("research_lane_error")`.
  - Confirmed `packages/core/tests/default-stall-breakers.test.ts:400-540, 756-825` only runs 3 rounds (1 Teacher trigger) for default oscillation and explicitly replays legacy pre-fix stalling `need.opened (research_oscillation)` logs. Adding `advisory?: boolean` preserves 100% historical replay parity.
- **Not yet tested (deferred to Gate 6):** End-to-end PGlite + real coordinator tests for `runs.wrap_up` (`drain`, `immediate`, `paused -> synthesis`, post-restart citation hydration) and live Playwright verification against `dev:portal`.

---

## 2. Key takeaways

1. **Tight truth, loose flow governs every choice here:** Never let workers game `lastProgressAt` or self-settle questions (tight truth), never drop verified citations across pause/restart (tight truth), never silently hard-stop Research runs on a hidden default cap (Tenet #7), and always give operators a clean 1-click escape hatch to synthesize from either `running` or `paused` state (loose flow).
2. **Extend `research.wrap_up_requested` instead of inventing a parallel lifecycle state:** Keeping `research.wrap_up_requested` non-terminal and adding `reason: "operator_requested"` + `mode?: "drain" | "immediate"` + `wrapUpReason` on `ResearchProgressClock` preserves `RunStatus` invariants, replay determinism, and all existing `REQ-099` tests.
3. **Separate "advisory escalation" from "hard hypothesis stall":** Adding optional `advisory?: boolean` on `need.opened` / `NeedState` allows persistent default oscillation (after 3 unproductive Teacher cycles + round-cadence Teacher backoff) to notify the operator in RunView and Thermy Inbox **without** setting `hypothesis.status = "stalled"`, while keeping explicit `oscillationRounds: N` hard-stalling and historical log replay 100% unchanged.
4. **Hydrate persisted verified citations before synthesis:** Rebuilding `epochSeeds.citations` from `run.hypotheses[*].history[*].verifiedCitations` closes a real data-loss hole whenever a Research run is paused or Control restarts prior to `runResearchSynthesis()`.
5. **Traps & over-tightening explicitly rejected:**
   - *Rejected:* Auto-stopping or stalling Research runs by default after N rounds or M hours when `oscillationRounds` / `no_progress_cooldown_ms` are unset — violates Tenet #7 (No Default Research Caps).
   - *Rejected:* Wiping existing Judge grades when an operator lowers `research.target_grade` via `runs.update_campaign` — operators lower target grade specifically to accept earned `solid` evidence and wrap up cleanly.
   - *Rejected:* Allowing `runs.wrap_up` on Hill-Climb or Goal runs — those modes have distinct completion/promotion contracts (`goal_achieved`, `promotions.approve`, `runs.close`). Return `409 CONFLICT` with a clear message.
   - *Rejected:* Adding a new `RunStatus` enum value (`"wrapping_up"`) — `researchProgressClock.wrapUpRequestedAt !== undefined` already models this orthogonally across running/resumed states without breaking every status switch across Core, CLI, SDK, and plugins.

---

## 3. Contract, UX & implementation

### 3.1 Proposed Requirements (for Gate 6 update to `docs/plan/v1/requirements.md`)

| Req ID *(provisional)* | Summary |
| --- | --- |
| **`REQ-173`** | **Operator Research Wrap-Up (`runs.wrap_up`):** First-class `CORE_ACTIONS` action (`POST /v1/runs/:runId/wrap-up`, MCP `runs_wrap_up`, CLI `thermite runs wrap-up`, Thermy `thermite_runs_wrap_up`, Research Run header UI) supporting `"drain"` (default) and `"immediate"` modes on both `running` and `paused` Research runs, upgrading in-flight `"drain"` → `"immediate"` idempotently, stopping new rounds via `computeDesiredResearchTopology() -> []`, executing `runResearchSynthesis()`, and recording accurate completion reason (`operator_wrap_up` / `no_progress_cooldown` / `research_completed`). |
| **`REQ-174`** | **Live Research Campaign Sync & Honest Progress Clock:** `runs.update_campaign` / `run.campaign_updated` live-syncs `research.minDurationMs`, `research.noProgressCooldownMs`, `research.targetGrade`, and `research.questions` into `researchProgressClock` / `researchQuestions` without erasing preserved Judge grades (settling questions that meet a lowered target and clearing their oscillation Needs). On graded Research runs, `lastProgressAt` advances strictly on Judge grade improvements (never worker `certainty` oscillation); on unstructured runs, `certaintyImproved` uses a strict high-water max certainty. |
| **`REQ-175`** | **Durable Synthesis Citations Across Pause & Restart:** Research coordinator hydrates `epochSeeds.citations` and `epochSeeds.citationsByHypothesis` from persisted `run.hypotheses[*].history[*].verifiedCitations` (deduped by `sourceId + quote`) on seed hydration and immediately prior to `runResearchSynthesis()`, ensuring zero citation loss after pause/resume or Control restart. |
| **`REQ-176`** | **Non-Blocking Research Oscillation Escalation, Teacher Backoff & Actionable Need UX:** Under default config (`oscillationRounds` unset), oscillation Teacher triggers back off across rounds (`3 -> 6 -> 12 -> 24` round cadence) and open a **non-blocking** advisory `research_oscillation` Need (`advisory: true`, keeping `hypothesis.status = "active"`) after `3` unproductive Teacher cycles without Judge grade improvement. `RunNeedCard` and Thermy Inbox render explicit `"Keep researching"` (`resume`), `"Accept grade & settle"` (`dismiss`), and `"Wrap up & synthesize"` (`runs.wrap_up`) controls. |

### 3.2 `core/api` Actions, Events & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| **`runs.wrap_up`** *(new; `94 → 95`)* | `POST /v1/runs/:runId/wrap-up` · `runs_wrap_up` · `thermite runs wrap-up <runId>` | `runs:write` *(run-scoped)* | Yes (`idempotencyKey` + domain idempotency; `"drain"` → `"immediate"` upgrade supported) |
| **`runs.update_campaign`** *(existing)* | `PATCH /v1/runs/:runId/campaign` · `runs_update_campaign` · `thermite runs update-campaign <runId>` | `runs:write` *(Tier-2 `scope`)* / `runs:edit_judge` *(Tier-3 `judge`)* | Yes |
| **`runs.get`** *(existing)* | `GET /v1/runs/:runId` · `runs_get` · `thermite runs get <runId>` | `runs:read` *(exposes additive `researchProgressClock.wrapUpReason` + `need.advisory`)* | Yes (read-only) |

#### Exact `runs.wrap_up` Input / Output Schema (`packages/core/src/api/actions.ts`, depth <= 3)

```ts
// Input (all fields carry .describe(...) for OpenAPI/MCP/CLI parity)
const rwI = z.object({
  runId: idStr.describe("Target Research run ID to wrap up and synthesize."),
  mode: z
    .enum(["drain", "immediate"])
    .optional()
    .describe(
      'Wrap-up mode: "drain" (default) finishes any in-flight worker round before synthesis; "immediate" aborts in-flight worker turns and synthesizes immediately.',
    ),
  reason: z
    .string()
    .trim()
    .max(500)
    .optional()
    .describe("Optional operator rationale recorded in the event log and audit trail."),
  idempotencyKey: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional client idempotency key for safe retries."),
});

// Output
const rwO = z.object({
  runId: idStr.describe("Wrapped-up Research run ID."),
  status: RunStatusSchema.describe("Current run status after requesting wrap-up."),
  wrapUpRequestedAt: uInt.describe("Unix epoch ms when wrap-up was requested."),
  wrapUpReason: z
    .enum(["target_grades_met", "no_progress_cooldown", "operator_requested"])
    .describe("Trigger reason recorded on researchProgressClock."),
  mode: z.enum(["drain", "immediate"]).describe("Effective wrap-up drain mode."),
  alreadyRequested: z
    .boolean()
    .describe("True when wrap-up had already been requested prior to this call."),
  resumedFromPause: z
    .boolean()
    .describe("True when a paused Research run was resumed directly into synthesis."),
});
```

#### Additive Persisted Event & State Extensions (`packages/core/src/machine/`)
- `events.ts`:
  - `research.wrap_up_requested`: widen `reason` to `"target_grades_met" | "no_progress_cooldown" | "operator_requested"`; add optional `mode?: "drain" | "immediate"`, `note?: string`, `actor?: ActorRef`.
  - `run.campaign_updated`: add optional `researchMinDurationMs?: number | null`, `researchNoProgressCooldownMs?: number | null`, `researchTargetGrade?: T.AnswerGrade | null`, `researchQuestions?: readonly T.ResearchQuestionSpec[]`.
  - `need.opened`: add optional `advisory?: boolean` (when `true`, `research_oscillation` does **not** set `hypothesis.status = "stalled"`).
- `types.ts` / `state.ts`:
  - `ResearchProgressClock`: add optional `wrapUpReason?: "target_grades_met" | "no_progress_cooldown" | "operator_requested"` and `wrapUpMode?: "drain" | "immediate"`.
  - `NeedState`: add optional `advisory?: boolean`.
  - `HypothesisState`: add optional `oscillationTeacherCycles?: number` and `lastOscillationTeacherRound?: number`.
- **Agent wall check:** Internal `run_worker` and `run_advisor` principals are structurally denied (`403 FORBIDDEN`) on `runs.wrap_up`, `runs.update_campaign`, and `needs.resolve` across REST, MCP, and Door. Workers still cannot emit `research.wrap_up_requested`, cannot mutate `researchProgressClock`, and can no longer reset `lastProgressAt` via self-reported `certainty` on graded Research runs. Every operator `runs.wrap_up` emits a `thermite_audit` record.

### 3.3 UX & IA Check (Gate 4)

- **Nav / plugin slot:** Zero new nav slots (`5` core nav items unchanged) and zero new plugin UI slots (`14` unchanged). All UI additions live inside existing Research Run chrome (`RunView.tsx`, `RunSummaryViews.tsx`, `RunNeedCard`, and Thermy Inbox actions).
- **Clutter & subtraction:**
  - Hill-Climb and Goal runs see **0** new buttons or chrome.
  - Research runs gain **one** contextual topbar action (`Wrap up` when `status === "running" | "paused"`, transitioning to `Synthesize now` while draining an active round so the operator can escalate `drain -> immediate` without opening a second menu), plus a clean Magnesium confirmation modal (`WrapUpDialog`) explaining `drain` vs `immediate`.
  - Raw `"research_oscillation"` card headers and cryptic lone `"Dismiss"` buttons are replaced with plain-English titles (`"Research oscillating"`) and self-explanatory buttons (`"Keep researching"`, `"Accept grade & settle"`, `"Wrap up & synthesize"`), matching the `audit_hold` clarity standard.
- **One home, one word:**
  - Term locked: **`Wrap up`** (verb on button/action) → **`Wrapping up`** (live header status pill) → **`Synthesize`** (what wrap-up produces). Never mix with `"Finish"`, `"Force complete"`, or `"Stop & report"`.
  - Left-border rule respected: zero colored or thick left borders on static cards, banners, `RunNeedCard`, or dialog option cards (selected wrap-up mode card uses uniform `1px` `border-brand-accent bg-chosen` + circular radio indicator).
- **Real-app mockup verification:** Verified via `npm run ui:mockup` (`docs/plan/v1/mockups/research-wrapup-and-hardening/`) in Light & Dark modes at `1440×900` and `390×844` across 5 interactive states (`running`, `oscillating-advisory`, `wrapping-up-drain`, `paused`, and `stalled-explicit`) plus Thermy Inbox parity, with 0 console errors, 0 failed requests, and 0px horizontal overflow.

### 3.4 Files, Schema & Cut Line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/machine/types.ts` & `state.ts` & `events.ts` | Additive `wrapUpReason` / `wrapUpMode` on `ResearchProgressClock`, `advisory` on `NeedState` / `need.opened`, `oscillationTeacherCycles` / `lastOscillationTeacherRound` on `HypothesisState`, `operator_requested` + `mode` on `research.wrap_up_requested`, `research*` sync fields on `run.campaign_updated` | `~65` |
| `packages/core/src/machine/breakers.ts` | Honest `lastProgressAt` (Judge-only when `researchQuestions` exist; high-water max certainty otherwise); round-cadence Teacher backoff (`3/6/12/24`); non-blocking advisory `research_oscillation` escalation after `3` unproductive Teacher cycles | `~95` |
| `packages/core/src/machine/reduce.ts` | Live `research.*` sync in `case "run.campaign_updated"` (preserving grades, auto-settling questions meeting lowered target, auto-resolving superseded oscillation Needs); `advisory` guard in `case "need.opened"`; reset `oscillationTeacherCycles` on grade improvement, `need.resolved(resume)`, and `run.status_changed(running)`; store `wrapUpReason`/`wrapUpMode` in `research.wrap_up_requested` | `~110` |
| `packages/core/src/api/actions.ts` | Register `runs.wrap_up` (`CORE_ACTIONS` `94 -> 95`); expose optional `wrapUpReason` / `wrapUpMode` on `ResearchProgressClockSchema` and `advisory` on `NeedSummarySchema` | `~50` |
| `packages/control/src/door/handlers.ts` | Implement `runs.wrap_up` handler (`running` & `paused`, idempotent `"drain"`/`"immediate"`, `409` on non-Research/terminal/bootstrap, `thermite_audit`); attach `research*` fields in `runs.update_campaign`; pass `advisory` on `needs.list` / `runs.get` | `~145` |
| `packages/control/src/runtime.ts` | Return `[]` in `computeDesiredResearchTopology` when `wrapUpRequestedAt !== undefined`; hydrate `epochSeeds.citations` & `citationsByHypothesis` from persisted `run.hypotheses[*].history[*].verifiedCitations`; handle `mode === "immediate"` abort in `research.wrap_up_requested` listener; propagate accurate `completionReason` (`operator_wrap_up` / `no_progress_cooldown` / `research_completed`) | `~130` |
| `packages/control/src/engine/scheduler.ts` | Ensure `runResearchLane` aborts cleanly on immediate wrap-up signal without emitting bogus partial rounds or `INTERNAL` error noise; surface `wrapUpReason` context in synthesis prompt | `~45` |
| `packages/ui/src/app/api.ts`, `RunView.tsx`, `RunSummaryViews.tsx`, `HomeView.tsx`, `agentThreadReducer.ts`, `run-breakers.ts`, `research-wrapup.tsx` | `Wrap up` / `Synthesize now` Research topbar button (`>= 640px`, plus `…` overflow menu on all viewports) + `WrapUpDialog` modal; `"Wrapping up"` status pill; enriched Research clock bar (`Last grade progress` + wrap-up reason); `"Breakers: Advisory"` for non-blocking oscillation (`run-breakers.ts`); explicit `research_oscillation` NeedCard title, `Non-blocking` / `Hypothesis stalled` badge & action buttons (`Accept grade & settle`, `Keep researching`, `Wrap up & synthesize`); `"operator_requested"` event copy | `~320` |
| `packages/ui/src/mockup/{scenarios.ts,mock-control.ts}` | Add `runs.wrap_up` stub and `wrapUpReason` / `advisory` support in mockup harness | `~45` |
| `packages/control/src/plugins/thermy/{src/index.ts,ui/client.mjs,skills/inspect-run/SKILL.md}` | Add `case "research_oscillation":` to `defaultInboxActions`, add `runs_wrap_up` tool label in `client.mjs`, and document `thermite_runs_wrap_up` in `inspect-run/SKILL.md` | `~55` |
| Tests (`packages/core/tests/`, `packages/control/tests/`, `packages/ui/tests/`) | Sans-I/O reducer/breaker/replay tests, Door security & parity tests, Control runtime `drain`/`immediate`/`paused`/restart-citation-hydration integration tests, UI & mockup harness tests | `~650` |

- **Schema / migrations:** `None` (`CONTROL_TABLES = 31`; all new state fields are additive JSON event-log fields with full backward replay parity).
- **Not in this phase:**
  - Changing Hill-Climb or Goal lifecycle/completion semantics.
  - Fixing Thermy chat streaming duplicate-turn / stuck-`Thinking…` UX (tracked separately in Issue [`#149`](https://github.com/iammrduncan/thermite/issues/149) and [`ui-responsiveness.md`](../ui-responsiveness.md)).
  - Adding automatic Research round/time/spend caps by default (explicitly forbidden by Tenet #7).
- **Cut order if LOC bound is pressured:** Drop `Last progress` relative timestamp enrichment in `RunSummaryViews.tsx` and the inline `"Wrap up & synthesize"` shortcut button inside `RunNeedCard` first; **never** cut `runs.wrap_up` (`drain`/`immediate`/`paused`), `run.campaign_updated` live sync, honest `lastProgressAt`, persisted citation hydration, or explicit `research_oscillation` Need action labels.

### 3.5 Docs, Screenshots & Registries Impact

| Surface | Impact |
| --- | --- |
| **Canonical Guides (`docs/`)** | Update Research mode campaign guide (`docs/how-to/` / `docs/explanation/campaign-modes.md` as applicable) to document `runs.wrap_up` (`drain` vs `immediate`, paused runs), live `no_progress_cooldown_ms` / `target_grade` edits, and non-blocking oscillation alerts. |
| **Package & Plugin `README.md`s** | Update `packages/control/src/plugins/thermy/README.md` if action/inbox notes list handled Need kinds; no new packages or plugins. |
| **Portal & Thermy Manifest (`docs/manifest.json`)** | `None` (no new doc pages or Dockerfile root dirs). |
| **Screenshots (`docs/assets/screenshots/`)** | Run `npm run docs:screenshots -- --filter research` if any documented Research run screenshot captures the updated Research topbar/clock bar; verify `check:docs` zero orphans & byte budgets. |
| **Registries & API Docs** | Run `npm run docs:generate` to regenerate [`docs/reference/api-mcp-cli.md`](../../../../reference/api-mcp-cli.md) for `runs.wrap_up` (`CORE_ACTIONS` `94 -> 95`); `registries:generate -- --check` expected clean. |

---

## 4. Checklist (Gate 6)

**M1. Core Sans-I/O contract & `CORE_ACTIONS`**
- [x] Pure Sans-I/O tests in `packages/core/tests/research-wrapup-hardening.test.ts` prove:
  - `run.campaign_updated` live-syncs `minDurationMs`, `noProgressCooldownMs` (including `null` clear), `targetGrade`, and `researchQuestions` while preserving existing Judge grades and auto-settling questions meeting a lowered target.
  - Adding `no_progress_cooldown_ms` mid-run triggers `research.wrap_up_requested (reason: "no_progress_cooldown", mode: "drain")` on the next `clock.tick` once elapsed.
  - Worker `certainty` bouncing (`medium -> high -> medium -> high`) does **not** reset `lastProgressAt` on graded Research runs, and uses strict high-water max certainty on unstructured runs (`3A`).
  - Default oscillation (`oscillationRounds` unset) backs off Teacher cadence (`3/6/12/24`) and opens **non-blocking** advisory `research_oscillation` Need (`advisory: true`, `hypothesis.status === "active"`) on cycle `3` (`2A`); historical stalling `need.opened(research_oscillation)` logs still replay identically (`default-stall-breakers.test.ts`).
  - `research.wrap_up_requested` with `reason: "operator_requested"` and `mode: "drain" | "immediate"` replays identically.
- [x] Unified `core/api` parity verified for `runs.wrap_up` across REST, policy-filtered MCP, `ThermiteClient`, CLI, OpenAPI, `/v1/catalog.json`, website `/api/runs/wrap-up/`, and `run_worker`/`run_advisor` `403 FORBIDDEN` denial.

**M2. Control runtime, synthesis durability & Door handlers**
- [x] Control integration tests (`packages/control/tests/research-wrapup-hardening.test.ts`) prove:
  - `runs.wrap_up` (`mode: "drain"`) stops new worker rounds (`computeDesiredResearchTopology -> []`), completes the active round, runs `runResearchSynthesis()`, commits/records handoff with `completionReason: "operator_wrap_up"`, and marks run `completed`.
  - `runs.wrap_up` (`mode: "immediate"`) aborts an in-flight worker round cleanly without tripping `research_lane_error`, runs `runResearchSynthesis()`, and completes the run; upgrading in-flight `"drain"` → `"immediate"` works idempotently.
  - `runs.wrap_up` on a **`paused`** Research run resumes directly into synthesis (`0` additional worker rounds) and hydrates all persisted `run.hypotheses[*].history[*].verifiedCitations` into `runResearchSynthesis()` even after a simulated Control restart (cold `researchEpochCache`).
  - `runs.wrap_up` rejects Hill-Climb, Goal, `completed`, `closed`, and `bootstrapping` runs with `409 CONFLICT`, and emits `thermite_audit` rows on operator wrap-up.

**M3. UI, Thermy & docs verification**
- [x] Implemented approved Decision `4B` UI (`Wrap up & synthesize` / `Synthesize now` / `Synthesizing…` in Research `…` overflow menu + `Wrap up & synthesize` on `research_oscillation` `RunNeedCard`, zero extra topbar button), wired 100% through `client.call("runs.wrap_up", ...)`, updated bundled `thermy` (`defaultInboxActions`, `client.mjs` tool label, `inspect-run/SKILL.md`), and synced `packages/ui/src/mockup/mock-control.ts` and `docs/plan/v1/mockups/research-wrapup-and-hardening/ui.patch`.
- [x] Live Playwright Chromium check against freshly built `@thermite/ui` + Control (`packages/ui/dist/`) at `1440×900` & `390×844` in Light & Dark modes: `0` console errors, `0` page errors, `0` failed requests, `0px` horizontal overflow; verified `0` topbar wrap-up buttons (`4B`), `Non-blocking` NeedCard badge + 3 actions, `Breakers: Advisory`, `WrapUpDialog` via `…` menu, and live `POST /v1/runs/:runId/wrap-up` transition to `Wrap-up requested · Requested by operator`.
- [x] Full local pipeline passed: `npm run check -- --all` (18-config `typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `registries:check`, `check:docs`, full test suite, `build:ui`, `check:plugin-css`, `build:website` [237 pages, 151 API actions]), `node scripts/checks/public.mjs --untracked` (`1491 files`, `0` hits), and `node scripts/mockup-patch.mjs check` (`2 active, 9 archived`).
- [x] Regenerated [`docs/reference/api-mcp-cli.md`](../../../../reference/api-mcp-cli.md), updated [`docs/explanation/campaign-modes.md`](../../../../explanation/campaign-modes.md), [`docs/how-to/use-knowledge-and-web-research.md`](../../../../how-to/use-knowledge-and-web-research.md), [`docs/reference/campaign-yaml.md`](../../../../reference/campaign-yaml.md), and marked `REQ-173`–`REQ-176` as `Implemented` in [`requirements.md`](../../requirements.md).

**Human checks (owner runs before archiving to `phases/_completed/` and `mockups/_completed/`)**
- [ ] Trigger **Wrap up** (`drain` and `immediate`) on a live multi-round Research run (and on a paused Research run) and confirm synthesis produces a complete report + handoff containing prior verified quotes.
- [ ] Edit `research.no_progress_cooldown_ms` or lower `research.target_grade` mid-run via Config sheet / YAML and confirm the live Research clock bar updates immediately and wraps up once elapsed/met.
- [ ] Verify a `research_oscillation` Need in both the Run view and Thermy Inbox reads clearly and performs the expected action on click (`Keep researching`, `Accept grade & settle`, `Wrap up & synthesize`).

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Wrap-up default mode & paused-run support:**
   - **1A *(Recommended)*:** `runs.wrap_up` defaults to `mode: "drain"` (finish current round cleanly, then synthesize), offers `mode: "immediate"` (abort active round now and synthesize), allows upgrading an in-flight `drain` → `immediate` with a `Synthesize now` button, and supports calling `runs.wrap_up` directly on **`paused`** Research runs (hydrating persisted verified citations + archived sources and running synthesis with `0` extra worker rounds).
   - **1B:** Support `running` runs only in `"drain"` mode (require operator to resume manually before wrapping up a paused run).
2. **Default persistent oscillation escalation (when `oscillationRounds` is unset):**
   - **2A *(Recommended)*:** Back off oscillation Teacher triggers (`3 -> 6 -> 12 -> 24` round cadence) and after **`3` consecutive unproductive oscillation Teacher cycles** with zero Judge grade improvement, open a **non-blocking advisory** `research_oscillation` Need (`advisory: true`, keeping `hypothesis.status = "active"` — zero hidden caps!) with `"Keep researching"`, `"Accept grade & settle"`, and `"Wrap up & synthesize"` actions in RunView & Thermy Inbox.
   - **2B:** Apply Teacher backoff only (`0` default Needs ever opened unless user explicitly sets `oscillationRounds` in YAML); rely on Research clock / `no_progress_cooldown_ms` and manual `"Wrap up"`.
3. **Research progress clock (`lastProgressAt`) truth rule:**
   - **3A *(Recommended)*:** On graded Research runs (`researchQuestions.length > 0`), advance `lastProgressAt` **only** on Judge truth (`research.grade_updated` strict grade gain, approved new question, or run resume) — never on worker self-reported `certainty` oscillation. On legacy unstructured Research runs, require strict high-water max certainty.
   - **3B:** Keep worker `certaintyImproved` advancing `lastProgressAt` on graded runs too, but switch it to a high-water max certainty per hypothesis so `medium <-> high` bouncing stops resetting it.
4. **Research topbar `"Wrap up"` placement:**
   - **4A *(Recommended)*:** Dedicated **`Wrap up`** button right next to `Pause`/`Resume` in the topbar on Research runs only (transitions to `Synthesize now` while draining; zero buttons added to Hill-Climb/Goal runs).
   - **4B:** Place **`Wrap up & synthesize`** inside the `…` overflow menu only (next to `Close run`), keeping the Research topbar identical to Hill-Climb/Goal.

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `iammrduncan` · Date: `2026-12-29` · Decisions locked: `1A, 2A, 3A, 4B` *(drain default + immediate + paused wrap-up; non-blocking advisory `research_oscillation` Need after 3 unproductive Teacher cycles with `3->6->12->24` round backoff; Judge-only `lastProgressAt` on graded Research runs + high-water certainty on unstructured runs; `Wrap up & synthesize` in the `…` overflow menu only, keeping Research topbar identical to Hill-Climb/Goal)*.

---

## What the build changed

*Built `2026-12-29` on `v1/alpha.4` (`1eaa16b3`) following Gate 5 sign-off (`1A, 2A, 3A, 4B`). Archived to `docs/plan/v1/phases/_completed/research-wrapup-and-hardening.md` and `docs/plan/v1/mockups/_completed/research-wrapup-and-hardening/` on `2026-12-29`.*
- **Plan vs. built deltas:**
  - Honored Gate 5 override **`4B`**: placed `Wrap up & synthesize` (`Synthesize now` / `Synthesizing…`) strictly inside the Research `…` overflow menu (plus the shortcut button on `research_oscillation` `RunNeedCard`), keeping the Research topbar identical to Hill-Climb/Goal; updated `docs/plan/v1/mockups/research-wrapup-and-hardening/ui.patch` & `mockup.json` to match.
  - Caught and fixed a genuine synthetic-event replay ordering bug in `packages/core/src/machine/reduce.ts` (`fin()`): when both a synthetic event (`teacher.triggered`, lower `seq`) and a synthetic Need (`need.opened`, higher `seq`) fired on the same `research.round_recorded` turn, `stored` emitted `synNeeds` before `synEvents`, causing `replay()` to skip the lower-`seq` `teacher.triggered`. Sorting `stored` by ascending `seq` guarantees strict replay order across all events.
  - Handled parked stalled-Research wrap-up in `packages/control/src/runtime.ts`: when all hypotheses had previously stalled under explicit `oscillationRounds` (coordinator exited at `anyStalled`), `research.wrap_up_requested` now invokes `startRunLoop()` directly so synthesis runs immediately.
  - Tightened `runs.wrap_up` Zod `.describe(...)` copy and `inspect-run/SKILL.md` wording to stay within Thermy's `<= 64 KiB` Door tool budget and `<= 2.8 KiB` skill budget, and kept `"Wrap-up requested"` prefix in `RunSummaryViews.tsx` (`"Wrap-up requested · Requested by operator"`) for full UI test compatibility.
- **Actual LOC vs. bound:** `~939 / 1,150 prod LOC` (`packages/core`, `packages/control`, `packages/ui`, bundled `thermy`) + `~1,181 new test LOC` across 3 dedicated test suites (`packages/core/tests/research-wrapup-hardening.test.ts`, `packages/control/tests/research-wrapup-hardening.test.ts`, `packages/ui/tests/research-wrapup-ui.test.ts`).
- **Not tested / follow-ups:** Real multi-hour LLM Research run wrap-up and live Control deployment verification remain in the owner Human Checks above; Thermy streaming chat duplicate-turn UX stays tracked in Issue [`#149`](https://github.com/iammrduncan/thermite/issues/149).
