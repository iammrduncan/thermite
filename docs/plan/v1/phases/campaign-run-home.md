# Campaign-Customizable Run Home & `CampaignPlugin` Overview Contract

**Track:** `Phase / Architecture`  
**Status:** `In Review (Gate 5)`  
**Intake (Gate 1):** Owner ask (`2026-12-04`) · GitHub Issue `#TBD` *(link before Gate 5 sign-off per [`process.md`](../process.md))* · Requirements `REQ-058`–`REQ-060` *(drafted in §3 below for [`requirements.md`](../requirements.md) on Gate 5 sign-off; `requirements.md` ends at `REQ-054`, while [`phases/agent-thread.md`](agent-thread.md) in Gate 5 review provisionally reserves `REQ-055`–`REQ-057`)* · Wave / Goal `v1.0 / Post-MVP Core`  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/campaign-run-home.html`](../mockups/campaign-run-home.html) *(interactive offline Light & Dark mockup at `1440×900` & `390×844` covering Goal, Deep Research, Hill Climb, Custom Plugin + Fallback, Direction A vs. B, and 5 run states)* · **LOC bound:** `<= 2,250` prod LOC (`core <= 320`, `control <= 680`, `design-system <= 300`, `ui <= 950`) + `<= 1,100` test LOC *(excluding regenerated `docs/reference/api-mcp-cli.md` and governance doc updates)*

- **Every campaign mode renders its native Run Home progress:** Goal campaigns show their configured goals, pass/fail/measuring/review states, measured readings vs. targets, and distance to completion (`X / N goals met`); Deep Research campaigns show topic, questions, hypotheses with certainty and oscillation state, verified vs. rejected quotes, archived vs. blocked sources, and rendered Markdown synthesis; Hill Climb keeps full baseline parity plus guard and secondary-metric visibility.
- **Two-tier `CampaignPlugin` overview contract with full surface parity and safe fallback:** Built-in modes (`hill_climb`, `goal`, `research`) and third-party campaign plugins plug into one additive `PluginApi.registerCampaign(c)` hook emitting a bounded, Zod-validated `RunOverview` over `CORE_ACTIONS` (REST, MCP, CLI `--json`, and Magnesium UI), with an optional mode-scoped `run.summary.main` UI slot wrapped in `<PluginErrorBoundary>` that degrades cleanly to declarative blocks and then to a mode-neutral Core fallback — never a fake `time_s (lower is better)` chart.
- **Zero SQL migrations, zero idle plugin cost, and screenshot bug fixes:** Persists per-goal check outcomes and durable research verdicts inside existing JSONB `thermite_events` / `thermite_projections` (`0` new migrations), fixes the `yaml.ts` default `time_s` leak, moves error banners inside the scrollable `BesideHost` canvas with inline recovery actions, marks error-loop pauses as `Tripped` in Breakers, and costs `0` processes, `0` timers, `0` tables, and `0 KB` UI bundle for disabled/uninstalled plugins.

**What prompted this:** Owner feedback and screenshot review of a paused Goal campaign run:
> "the home page for a run is currently only acceptable for hillclimb. Each campaign plugin should be able to modify the homepage off the runs main metric area as needed.  
> For example this attached screenshot is a goal campaign... but it doesn't list the goals or how far it is to achieving the goals etc...  
> I assume the deep research one is the same way...  
> We should get this fixed... need to do research and planing design like our process states to create a phase for this."

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core Contract + Built-in Mode Adapters on PluginApi + Optional Campaign Plugins` — satisfies all three Core rules in [`README.md`](../README.md) §1 and [`decisions.md`](../decisions.md) §1:
1. **Every run needs it:** Every run (`hill_climb`, `goal`, `research`, or custom) lands on Run Workspace › `Summary`, and every surface (Web UI, REST, MCP, CLI `--json`) needs accurate mode-specific progress rather than hill-climb-only fields.
2. **Plugins plug into it:** `CampaignPlugin` (`PluginApi.registerCampaign`), the typed `RunOverview` contract, and the mode-scoped `run.summary.main` UI slot are the smallest generic hooks that both built-in modes and future external campaign plugins plug into — honoring *"Core features run through the same hooks plugins use"* ([`docs/plan/v1/README.md:37`](../README.md), matching `git-sync` Decision #9 and `thermite-stat-judge`).
3. **Zero core coupling to optional plugins:** Core never imports or names any external campaign plugin.

- **Smallest `PluginApi` & manifest hooks needed:**
  - Additive `registerCampaign(c: CampaignPlugin): void` on `PluginApi` (`packages/core/src/plugin/types.ts`, `host.ts`).
  - Additive `"run.summary.main"` on `PLUGIN_UI_SLOTS` and optional `campaignModes?: readonly string[]` on `PluginManifest` (`packages/core/src/plugin/manifest.ts`).
  - Additive optional `goalId?: string` on `JobSpec` and `details?: Readonly<Record<string, unknown>>` on `Verdict` (`packages/core/src/machine/types.ts`).
  - **Compatibility:** 100% additive and non-breaking — `packages/core/src/plugin/plugin-breaks.json` (`breaks: []`) requires **zero** break rules; existing plugins continue working unmodified; new campaign plugins using `registerCampaign` or `run.summary.main` declare `minThermite: "1.0.0"`.
- **Idle cost when disabled/uninstalled:** `0` processes, `0` timers, `0` DB schemas/tables, `0` network sockets, and `0 KB` client UI bundle bytes. Custom campaign plugin `uiEntry` modules load lazily only when enabled (and optionally only when opening a run matching `campaignModes`).

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite today — verified codebase audit

All findings below were verified directly against branch `v1` (`thermite@1.0.0-alpha.0`):

1. **Campaign modes are 100% hardcoded in Core (no `CampaignPlugin` interface yet):**
   - `RunMode` is a closed union `"hill_climb" | "goal" | "research"` in `packages/core/src/machine/types.ts:1`, duplicated in `packages/core/src/api/actions.ts:24` and `packages/control/src/campaigns/yaml.ts:25,287`.
   - `PluginApi` (`packages/core/src/plugin/types.ts:76-81`) and `PluginHost` (`packages/core/src/plugin/host.ts:133-143,233-240`) expose `registerHarness`, `registerDevice`, `registerCompute`, `registerWall`, `registerJudge`, and `kb.*`, with no `registerCampaign`. `plugins/` (`12` directories) contains `0` campaign plugins today.
   - `packages/control/src/engine/judge.ts:241-249` switches `evalHillClimb` / `evalGoal` / `evalResearch` via ternary; `packages/control/src/engine/scheduler.ts:744-951` implements three hardcoded methods (`runHillClimbAttempt`, `runGoalAttempt`, `runResearchSession`); `packages/control/src/runtime.ts:707,1610,1942,1976` branches directly on `manifest.mode`.

2. **Exact root causes of the Goal & Research Run Home failure (backend + API data gaps):**
   - **Why Goal and Research runs show `time_s (lower is better)`:** `packages/control/src/campaigns/yaml.ts:281-299` sets `score: ScoreS.default({ metric: "time_s", direction: "min", minEffect: 0.03 })` unconditionally for **every** mode even when `scoreExplicit` is unset. `packages/control/src/door/handlers.ts:752-753` (`toRun`) blindly copies `metricName = manifest?.score?.metric` and `metricDirection = manifest?.score?.direction` onto `runs.list` and `runs.get` regardless of mode. `packages/ui/src/app/RunView.tsx:1997-1999,2457-2469` then unconditionally renders `<M.StepChart title="time_s (lower is better)" ... />`.
   - **Goal mode (`goal`) engine & API data loss:**
     - `handlers.ts:707,738-865` parses `thermite_campaigns.yaml` into `manifest` (which holds `manifest.objective`, `manifest.goals` `{ id, run, metric?, op?, value?, review? }`, and `manifest.reviewPanel`) and discards all of it from `runs.get`.
     - `scheduler.ts:841-885` (`runGoalAttempt`) runs each goal command sequentially via `execJob`, but collapses all `N` goals into two scalar flags (`verifiersPassed: 0 | 1`, `thresholdsPassed: 0 | 1`) and overwrites `primary` with whichever numeric goal executed last. `JobSpec` (`packages/core/src/machine/types.ts:121-123`) does not persist `goalId` (`goalId` exists only on transient `JobRunContext`, `scheduler.ts:25`). `evalGoal()` (`judge.ts:206-217`) outputs only `{ outcome: "pass" | "fail", score: 0 | 1, metricDelta: +ok, summary, metrics: { primary, extra: { verifiersPassed, thresholdsPassed, reviewPassed } } }`.
     - **Result:** Neither `thermite_events`, `ControlState`, nor `runs.get` retains per-goal pass/fail status, measured metric value vs. target (`actual` vs. `op value`), distance/gap, or per-goal validation state (`REQ-013`). Worse, because `evalGoal` sets `metricDelta = +ok`, `RunView.tsx:532` renders a bogus `+1.0%` delta on pass.
   - **Deep Research mode (`research`) engine & API data loss:**
     - `handlers.ts:738-865` discards `manifest.topic`, `manifest.questions`, `manifest.seeds`, and `manifest.maxRounds` from `runs.get`.
     - `RunState.hypotheses` (`packages/core/src/machine/state.ts:33`, populated by `research.round_recorded` in `breakers.ts:204-229` and projected to `thermite_projections` `table_name = 'hypotheses'`) is **never returned by `runs.get` or any `CORE_ACTIONS` action** (zero references in `packages/control/src/door/` or `packages/ui/`).
     - `scheduler.ts:890-950` (`runResearchSession`) calls `judge.evaluate(rCtx)` directly at `:934` without dispatching `attempt.submitted` or `attempt.judged`. Research runs therefore stay at `attemptsCount: 0`, `promotedCount: 0`, and lose `verifiedQuotes`, `fabricatedQuotes`, `sourcesArchived`, `blocked` seeds, and `rejectedCitations` from `ControlState` (`onRecordResearch` at `runtime.ts:1559-1591` writes only archived `source` items and the markdown `doc` report to `kb_items`, dropping `blocked` seeds and `rejectedCitations`).
     - *(Scope note: `runtime.ts:1632-1639` currently dispatches one static round `hyp-1`; full multi-round research planning is separate from surfacing real research state & progress on Run Home.)*
   - **Hill Climb mode (`hill_climb`) missing guard/secondary context:**
     - `handlers.ts:738-865` omits `manifest.objective`, `manifest.score.minEffect`, `manifest.score.equivalenceBand`, `manifest.guards`, `manifest.secondaryMetrics`, and `manifest.tertiaryMetrics`.
     - `attempts.list` (`handlers.ts:1561-1603`, `actions.ts:261-278`) strips `a.verdict?.metrics?.extra` (which holds `guardsOk`, `heldOutOk`, `pValue`, `ciLow`, `ciHigh`, `n`, and extra metric readings from `judge.ts:121-199`).

3. **Run Workspace & companion UI blind spots (`packages/ui/src/`):**
   - `RunView.tsx` (`2,779` LOC) has zero `run.mode` layout branching outside a subbar fallback label (`:2281`).
   - **Error banner & KPI strip defects visible in the user's screenshot:**
     - `modelError` / `actErr` (`RunView.tsx:2354-2378`) render **above** `<M.BesideHost>` spanning full workbench width (above the right-hand Inspector), visually detaching/clipping the recovery CTA (`Change model`) from the main canvas, whereas `visibleNeeds` (`:2400-2455`) lives inside the scrollable canvas.
     - `M.KpiStrip columns={5}` (`RunView.tsx:2289`, `packages/design-system/src/parts/kpi-strip.tsx:11-16`) crams 5 tiles across desktop (truncating `Active Lanes` hardware strings), duplicates `Champion` in both KPI Cell 1 (`:2290-2302`) and `StepChart` headline (`:2459`), and wraps into 3 stacked rows (`~210px`) on `390px` mobile.
     - `run-breakers.ts:285-345` sets `tripped: true` on error-loop pauses (`model_error`, `coordinator_error`, error reasons) but displays `value: "Paused"` instead of `value: "Tripped"`, blurring error trips with manual pauses; and `RunView.tsx:2312` hardcodes `"Noise & Breakers"` even on non-hill-climb runs with no A/A noise calibration.
   - **Theme plugin compatibility:** The user's screenshot runs `plugins/theme-dracula/theme.css`. Every new component must strictly use Magnesium semantic CSS tokens (`--background`, `--card`, `--surface-header`, `--border`, `--foreground`, `--soft`, `--quiet`, `--brand-accent`, `--good`, `--working`, `--needs`, `--wrong`, `--idle-bar`) so `theme-dracula`, `theme-high-contrast`, `theme-slate`, and Thermite Light/Dark all work automatically.
   - **Companion view blind spots:**
     - `RunView.tsx:2061-2130`: `git-sync` popover always renders in `WorkbenchBar`, even for `research` runs with no repository.
     - `RunView.tsx:428-551,2471-2476`: `AttemptsGridCard` hardcodes `"Champion lineage & recent attempts"` and `%` `Delta` column.
     - `RunView.tsx:553-695,1645-1748`: `BesidePanel` middle tab assumes git diffs + `"Promote champion"`, with no per-goal check breakdown or research quote/source/report view.
     - `RunView.tsx:2586-2756`: `Results` tab repeats `<M.StepChart>` and `"Champion & run details"` with no Goal Verification Matrix or rendered Markdown Research Report.
     - `RunView.tsx:62-89,1088-1090`: `RunJournalTab` omits a `Research` writer filter bucket (`slot === "research"` falls into unreachable `"other"`) and renders KB docs in raw monospace `<pre>` instead of Markdown. Note: `@iammrduncan/magnesium/chat`'s `Markdown` depends on `streamdown` (`packages/design-system/src/chat/markdown.tsx:2`), which is not yet declared in `packages/ui/package.json:16-29` (also flagged by `agent-thread.md`).
     - `packages/ui/src/app/ui.tsx:123-134,542-678` (`RunList` & `formatRunSidebarWord`) and `packages/ui/src/App.tsx:702-715`: Home active runs and sidebar always assume `sparkline` + `championDeltaPct` + `promoted/attempts`, dropping the segmented goal bar that existed in `docs/plan/v1/mockups/index.html:4940-4951`.

4. **Plugin UI slot mechanism, doc-vs-code drift & automated guardrails:**
   - **Slot drift:** `packages/core/src/plugin/manifest.ts:4-12` already declares **7** `PLUGIN_UI_SLOTS` (`nav.item`, `shell.corner`, `run.header.action`, `run.inspector.tab`, `knowledge.toolbar`, `setup.section`, `compute.add_machine`), while `docs/plan/v1/design-plan.md:101-108`, `docs/plan/v1/process.md:84-90,143`, and `AGENTS.md:45` still document **6** (omitting `compute.add_machine` shipped by P2P Runners).
   - **UI bridge (`packages/ui/src/app/plugin-bridge.ts:16-41,62,166-193`, `App.tsx:367-419`):** Currently wires only `"setup.section"` and `"compute.add_machine"`, with `PluginSlotContext` lacking run context (`run`, `overview`, `attempts`, `onSelectAttempt`, `onRefresh`). Enabled plugins serving `/v1/plugins/<name>/ui.js` (`{ auth: "public" }`) load via `loadModule()` using frozen `window.__THERMITE_PLUGIN_RUNTIME__` (`React`, `ReactDOM`, `magnesium.{parts,primitives}`, `client`, `registerSlot`); disabled plugins unload via `unregisterPlugin(name)`. `plugins.list` (`handlers.ts:2073-2158`, `actions.ts:361-370`) does not yet return `uiSlots` or `campaignModes`.
   - **Guardrails verified in `scripts/checks/boundaries.mjs`, `design-system.mjs`, and `generate-api-docs.mjs`:**
     - `packages/core/src/**`: `zod`-only external import; zero `node:*`, `Date.now()`, `new Date()`, `Math.random()`, `process.env`, timers, dynamic `import()`, or `fetch` (`boundaries.mjs:374-436`).
     - Package/plugin `package.json` dependency hygiene and zero cross-package relative escapes (`:441-496`).
     - `REST_NON_ACTION_ALLOWLIST` in `packages/control/src/door/rest.ts:121-266` rejects unlisted non-Door routes (`:501-642`); `generate-api-docs.mjs --check` enforces `docs/reference/api-mcp-cli.md` sync.
     - Every plugin `t.route()`/`t.socket()` must declare explicit `auth` (`:647-705`).
     - `packages/ui/src/**`: zero direct `radix-ui`/`cva` imports, zero raw Tailwind palette colors, zero arbitrary hex/oklch brackets, zero raw `<input type="checkbox">`/`<select>` (`:710-761`); `packages/design-system/src/` imports nothing from `@thermite/*` and maintains Light/Dark + `portal/theme.css` parity (`design-system.mjs:1-209`).
     - `PolicyGrant` & Agent Wall (`packages/core/src/policy/evaluate.ts:48-49`): `run_worker` / `run_advisor` always `403`; `runs:read` covers `viewer`, `operator`, `autonomous_delegate`, and `owner` with `campaignIds`/`runIds` scoping.

### 1.2 Prior art

- **Already credited in [`CREDITS.md`](../../../../CREDITS.md):**
  - [`fxbot`](https://github.com/iammrduncan/fxbot) & `@iammrduncan/magnesium` (`CREDITS.md:15`, Apache-2.0): plugin manifest (`plugin.json`), `PluginApi`, `plugin-breaks.json`, shared UI runtime bridge.
  - [Weights & Biases](https://github.com/wandb/wandb) (`CREDITS.md:187`, MIT): declarative JSON panel specifications bound to structured run data rather than untrusted imperative UI code.
  - [MLflow](https://github.com/mlflow/mlflow) / [Optuna](https://github.com/optuna/optuna) / [Ax](https://github.com/facebook/Ax) (`CREDITS.md:187`, Apache-2.0 / MIT): structured trial/objective data models.
  - [STORM](https://arxiv.org/abs/2402.14207) / [WebWeaver](https://arxiv.org/abs/2509.13312) / [PaperQA2](https://arxiv.org/abs/2409.13740) / [GRADE](https://www.bmj.com/content/336/7650/924) (`CREDITS.md:110-117`): evidence-grounded outlines, contradiction/insufficiency accounting, and 4-step certainty ratings.
- **New prior art studied (public documentation only; zero code copied — add to `CREDITS.md` in Gate 6 commit):**
  - **[VS Code Extension API — `TreeView` & `WebviewView`](https://code.visualstudio.com/api/extension-guides/tree-view)** (`microsoft/vscode`, MIT): Two-tier UI extensibility — declarative host-rendered views by default (automatic theming, accessibility, low boilerplate) paired with an escape-hatch custom view when domain visuals exceed declarative primitives.
  - **[Backstage New Frontend System — Entity Overview Extensions](https://backstage.io/docs/frontend-system/architecture/extension-overrides)** (`backstage/backstage`, CNCF, Apache-2.0): Typed overview extension points scoped by entity kind (`mode`) with deterministic override and fallback semantics.
  - **[Grafana Panel Plugin Architecture](https://grafana.com/developers/plugin-tools/tutorials/build-a-panel-plugin)** (`grafana/grafana`, AGPL-3.0 — studied from public architecture docs only; zero code copied): Separation of standardized declarative field/panel schemas from optional custom React panel components.
  - **[`streamdown`](https://github.com/vercel/streamdown)** (Vercel, Apache-2.0 — already a peer dep in `packages/design-system/package.json`): Renders Research Markdown synthesis reports cleanly via `@iammrduncan/magnesium/chat`.

### 1.3 Spikes & measurements

- Static end-to-end audit verified across `packages/{core,control,design-system,ui}` and `plugins/{p2p-webrtc,net-wireguard,theme-dracula}`.
- **Not tested yet (gated in Gate 6 M1/M2):** Real Playwright inspection at `1440×900` & `390×844` in Light, Dark, and Dracula theme plugin across Goal, Research, Hill Climb, Custom Plugin, and Error/Paused states; end-to-end Goal multi-goal attempt persistence & Research durable verdict replay under PGlite/PG 18; and `<PluginErrorBoundary>` fault-injection degradation.

---

## 2. Key takeaways

1. **Adopt the Hybrid Two-Tier Contract (Option 3):** Require every campaign mode (built-ins `hill_climb`, `goal`, `research` and external campaign plugins) to register a `CampaignPlugin` via additive `PluginApi.registerCampaign(c)` that produces a bounded, Zod-validated **`RunOverview`** (Tier 1 — guarantees 100% REST, MCP, CLI `--json`, and Magnesium UI parity with zero frontend JS required), AND expose one strictly mode-scoped, 1-of-1 **`run.summary.main`** UI slot on `plugin-bridge.ts` (Tier 2 — optional escape hatch for bespoke visualizations such as 2D Pareto frontiers, wrapped in `<PluginErrorBoundary>` falling back to Tier 1 → mode-neutral Core fallback).
2. **Fix the underlying engine and API data loss with `0` new SQL migrations:** Stop emitting default `time_s (lower is better)` on non-hill-climb runs (`yaml.ts` `scoreExplicit` + `handlers.ts`); persist per-goal outcomes on `Verdict.details` and `JobSpec.goalId` in `scheduler.ts` (`runGoalAttempt`); persist durable `attempt.submitted` / `attempt.judged` events with research evidence summary in `scheduler.ts` (`runResearchSession`); expose `RunState.hypotheses` and manifest goals/topic/questions/guards inside `RunOverview` on `runs.get` (plus a 1-line `progressSummary` on `runs.list`) — making even historical runs render their configured goals and questions immediately on upgrade.
3. **Subtract hill-climb clutter rather than piling widgets on top:** Replace `<M.StepChart>` 1-for-1 with the mode's primary overview panel; move `modelError`/`actErr` banners inside `<M.BesideHost>`'s scrollable canvas with inline recovery CTAs (`Change model`, `Resume`); show `Tripped` on error-loop pauses in Breakers; hide `git-sync` when a mode has no repository; adapt `AttemptsGridCard`, `BesidePanel`, `Results`, `Journal` (`Research` bucket + Markdown), `RunList`, and sidebar word to mode semantics; and put **Direction B (Slim `36px` Operational Rail + Unified Campaign Hero Canvas)** head-to-head against **Direction A (Mode-Adapted 4-Cell KPI Strip)** in the Gate 4 mockup for owner Gate 5 sign-off.
4. **Bring bounded plugin UI slot governance honestly into sync:** Update `design-plan.md` §3, `process.md` §3–§4 (Red Line #1), and `AGENTS.md` Tenet #2 from `6` to `8` named slots — documenting both the already-shipped `compute.add_machine` slot and the new mode-scoped, 1-of-1 `run.summary.main` slot while keeping strict per-slot caps and zero rogue plugin chrome.

---

## 3. Contract, UX & implementation

### Provisional `requirements.md` rows (add to `docs/plan/v1/requirements.md` on Gate 5 sign-off)

*(Provisional IDs `REQ-058`–`REQ-060` avoid colliding with `REQ-055`–`REQ-057` drafted in [`phases/agent-thread.md`](agent-thread.md); confirm final IDs against `requirements.md` at Gate 5 sign-off.)*

| ID | Wave · Goal · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-058` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Solo Builder** or **Delegated Operator Agent**, I want `goal`, `research`, and `hill_climb` runs to persist and expose mode-native progress (per-goal status, measured values vs. target thresholds, distance to completion, and review status for Goal; topic, questions, hypotheses with certainty/oscillation, verified/rejected quotes, archived/blocked sources, and report ID for Research; primary metric, guards, and secondary metrics for Hill Climb), so that Run Home, MCP, and CLI always show honest progress instead of a bogus `time_s` chart. | **Accept:** `handlers.ts` omits default `time_s`/`min` on non-hill-climb runs unless `scoreExplicit`; `runGoalAttempt` persists `JobSpec.goalId` and per-goal outcomes in `Verdict.details.goalChecks` (distinguishing `met`, `failing`, `running`, `pending_validation`, `unmeasured` per `REQ-013`, with `0` SQL migrations); `runResearchSession` dispatches durable `attempt.submitted`/`attempt.judged` events with `Verdict.details.research` and `runs.get` exposes `RunState.hypotheses` + KB report metadata via bounded `overview: RunOverview`; `runs.list` exposes compact `progressSummary` / `progressTone` / optional `goalProgress`; legacy runs without `Verdict.details` still render configured goals/questions from `thermite_campaigns.yaml`. **Parity:** `runs.get`, `runs.list`, `attempts.list` (`CORE_ACTIONS`: REST, policy-filtered MCP, CLI `--json`, UI). | Owner ask & screenshot (`2026-12-04`), `REQ-009`, `REQ-013`, `REQ-014`, [`phases/campaign-run-home.md`](campaign-run-home.md) |
| `REQ-059` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Plugin Author**, I want a `CampaignPlugin` overview contract (`PluginApi.registerCampaign`) producing a declarative `RunOverview` plus an optional mode-scoped `run.summary.main` UI slot with automatic error-boundary fallback, so that built-in modes and third-party campaign plugins can customize the Run Home main metric area cleanly with zero core edits and zero idle cost when disabled. | **Accept:** `PluginApi.registerCampaign(c)` registers mode summarizers in `PluginHost` (automatically cleaned up on `unload()`, additive with `0` `plugin-breaks.json` entries); built-in `hill_climb`, `goal`, and `research` adapters register through the same hook; `RunOverview` Zod schema validates bounded declarative blocks (`metric_series`, `goal_progress`, `research_progress`, `progress_list`, `fact_grid`, `table`, `callout`) rendered natively in Magnesium with `0` frontend JS needed; optional `"run.summary.main"` UI slot on `PLUGIN_UI_SLOTS` and `plugin-bridge.ts` mounts 1-of-1 strictly for matching `run.mode` inside `<PluginErrorBoundary>` falling back to Tier 1 declarative blocks → mode-neutral Core fallback; `plugins.list` returns `uiSlots` and `campaignModes`; internal `run_worker`/`run_advisor` remain `403 FORBIDDEN`; disabled plugins cost `0` processes, timers, tables, and UI bundle bytes. **Parity:** `PluginApi`, `runs.get`, `plugins.list` (REST, MCP, CLI `--json`, UI). | Owner ask (`2026-12-04`), `REQ-031`, `REQ-043`, [`phases/campaign-run-home.md`](campaign-run-home.md) |
| `REQ-060` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Solo Builder**, I want Run Workspace (`Summary`, `Results`, `Journal`, `BesidePanel`), Home `RunList`, and the sidebar to replace hill-climb-only chrome with mode-appropriate views and keep error recovery alerts aligned inside the main canvas on desktop (`1440px`), mobile (`390px`), Light, Dark, and installed theme plugins, so that I can scan progress and act on paused/failing runs in seconds. | **Accept:** `Summary` renders the campaign's native overview panel (Goal checklist + segmented progress bar + distance; Research questions/hypotheses certainty ledger + archived sources + `Read report`; Hill Climb `StepChart` + guards; Custom/Fallback) with zero `time_s` leak on non-hill-climb runs; `modelError`/`actErr` banners render inside `<M.BesideHost>`'s scrollable canvas above the Campaign Main Area with inline `Change model` / `Resume` buttons while goals/questions remain visible below; error-loop pauses display `Tripped` in Breakers; `git-sync` hides when a mode has no repo; `Results` shows Goal Verification Matrix or rendered Markdown Research Report; `Journal` adds a `Research` writer bucket and renders Markdown docs; Home `RunList` and sidebar show mode-native progress; verified in real browser at `1440×900` & `390×844` in Light, Dark, and `theme-dracula` with `0` console errors and `0px` horizontal overflow. **Parity:** `packages/ui`, `@iammrduncan/magnesium`, `CORE_ACTIONS`. | Owner ask & screenshot (`2026-12-04`), `REQ-040`, [`phases/campaign-run-home.md`](campaign-run-home.md) |

### Architectural options compared (Gate 2/3)

| Dimension | Option 1: Pure Declarative `RunOverview` | Option 2: Pure Custom Plugin UI Slot (`run.summary.main`) | **Option 3 (Recommended): Hybrid Two-Tier (`RunOverview` + Optional `run.summary.main` Override)** |
| --- | --- | --- | --- |
| **Mechanism** | `CampaignPlugin.summarizeRun(ctx) → RunOverview` rendered strictly by Core Magnesium. | Plugins ship browser ESM mounting into `run.summary.main` via `plugin-bridge.ts`. | **Tier 1 (Required/Default):** `CampaignPlugin.summarizeRun(ctx) → RunOverview` over `CORE_ACTIONS`, rendered natively in Magnesium. **Tier 2 (Optional Escape Hatch):** Mode-scoped 1-of-1 `run.summary.main` slot wrapped in `<PluginErrorBoundary>` falling back to Tier 1. |
| **REST / MCP / CLI parity (`REQ-031`)** | 100% — identical structured progress on every surface. | Broken unless a backend overview contract is built anyway. | **100%** — Tier 1 `RunOverview` is the single canonical data contract for REST, MCP, CLI, default UI, and Tier 2 custom UIs. |
| **Plugin authoring cost & Magnesium craft** | Zero JS for plugins; Light/Dark/`390px`/a11y guaranteed. | Every plugin must hand-write raw `React.createElement` ESM + mobile/theme handling. | Simple campaign plugins write **0 JS** (declarative blocks); specialized visualizations (e.g., 2D Pareto frontier, MAP-Elites grid) opt into Tier 2 `uiEntry`. |
| **Failure & uninstall resilience** | Clean mode-neutral fallback when mode unregistered. | Blank or broken view on plugin error/unload. | **3-tier fallback chain:** Tier 2 custom UI (`<PluginErrorBoundary>`) → Tier 1 declarative `RunOverview` → honest mode-neutral Core fallback (never fake `time_s`). |
| **Slot governance (`design-plan.md`)** | `0` new UI slots. | Adds 1 slot (`run.summary.main`). | Adds 1 strictly mode-scoped, 1-of-1 slot (`run.summary.main`), syncing docs from `6` → `8` slots (`+ compute.add_machine`). |

### Core Sans-I/O contracts & engine persistence

#### 1. `CampaignPlugin` & `RunOverview` (`packages/core/src/plugin/campaign.ts`, pure TS + Zod)

```ts
export const CAMPAIGN_MODE_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export type BuiltInRunMode = "hill_climb" | "goal" | "research";
export type RunOverviewTone = "good" | "working" | "needs" | "wrong" | "idle";

export type RunOverviewKpi = Readonly<{
  id: string;
  label: string;
  value: string;
  delta?: string;
  deltaTone?: RunOverviewTone | "none";
  sub?: string;
}>;

export type RunOverviewActivity = Readonly<{
  title: string;              // e.g. "Champion lineage & recent attempts" | "Recent attempts" | "Archived sources & citations"
  hint?: string;
  metricColumnLabel?: string; // e.g. "Delta" (hill_climb) | "Goals met" (goal) | "Quotes" (research)
  hideDefaultAttempts?: boolean; // true when a table/research block replaces AttemptsGridCard
}>;

// Bounded discriminated union (<= 6 blocks per RunOverview, strict item caps for REQ-033)
export type RunOverviewBlock =
  | Readonly<{
      kind: "metric_series"; // Hill climb or scalar optimization plugin
      title: string;
      metricName: string;
      unit?: string;
      direction: "min" | "max";
      baseline?: number;
      targetDeltaPct?: number;
      headline: string;
      delta?: string;
      deltaTone?: RunOverviewTone | "none";
      points: readonly {
        attemptId: string;
        seq: number;
        label: string;
        value: number;
        promoted: boolean;
        status: string;
      }[]; // max 60
      guards?: readonly {
        metric: string;
        label?: string;
        op: GuardOp;
        target: number;
        actual?: number;
        ok?: boolean;
      }[]; // max 20
      secondaryMetrics?: readonly {
        metric: string;
        label?: string;
        unit?: string;
        value?: number;
      }[]; // max 20
    }>
  | Readonly<{
      kind: "goal_progress"; // Goal campaigns (fixes user screenshot)
      title: string;
      objective?: string;
      metCount: number;
      totalCount: number;
      reviewPanel?: boolean;
      reviewStatus?: "clean" | "needs_review" | "failed" | "pending";
      validationState: "idle" | "running" | "pending_full_validation" | "complete" | "partial";
      goals: readonly {
        id: string;
        label?: string;
        command: string;
        status: "met" | "failing" | "running" | "pending_validation" | "unmeasured";
        metric?: string;
        op?: GuardOp;
        target?: number;
        actual?: number;
        progressPct?: number;    // 0..100 clamped when numeric target exists
        distanceLabel?: string;  // e.g. "-25.8 to >= 120 tok/s" | "+12ms over <= 30ms" | "exit 0"
        reviewRequired?: boolean;
        reviewStatus?: "passed" | "failed" | "pending";
        lastAttemptId?: string;
        detail?: string;
      }[]; // max 50
    }>
  | Readonly<{
      kind: "research_progress"; // Deep research campaigns
      title: string;
      topic: string;
      questions: readonly string[]; // max 30
      evidence: Readonly<{
        sourcesArchived: number;
        seedsBlocked: number;
        verifiedQuotes: number;
        rejectedQuotes: number;
        reportItemId?: string;
      }>;
      hypotheses: readonly {
        hypothesisId: string;
        status: "active" | "stalled" | "settled";
        roundsCount: number;
        latestDecision?: ResearchDecision;
        latestCertainty?: Certainty;
        latestSummary?: string;
        oscillating?: boolean;
        quotesCount?: number;
        sourcesCount?: number;
      }[]; // max 50
      sources?: readonly {
        sourceId: string;
        title: string;
        url: string;
        status: "archived" | "blocked" | "queued";
        verifiedQuotes: number;
        sha256Short?: string;
        reason?: string;
        kbItemId?: string;
      }[]; // max 40
      quotes?: readonly {
        sourceId: string;
        title: string;
        url: string;
        quote: string;
        claim?: string;
      }[]; // max 20
    }>
  | Readonly<{
      kind: "progress_list"; // Zero-JS generic checklist/progress block for 3rd-party plugins
      title: string;
      subtitle?: string;
      headline?: string;
      items: readonly {
        id: string;
        label: string;
        status: RunOverviewTone;
        statusLabel?: string;
        value?: string;
        target?: string;
        progressPct?: number;
        detail?: string;
        attemptId?: string;
      }[]; // max 50
    }>
  | Readonly<{
      kind: "fact_grid"; // Zero-JS key/value summary for 3rd-party plugins
      title: string;
      facts: readonly { label: string; value: string; tone?: RunOverviewTone }[]; // max 12
    }>
  | Readonly<{
      kind: "table"; // Zero-JS compact tabular block for 3rd-party plugins
      title: string;
      subtitle?: string;
      columns: readonly { key: string; label: string; align?: "left" | "right"; mono?: boolean }[]; // max 6
      rows: readonly {
        id: string;
        attemptId?: string;
        tone?: RunOverviewTone;
        cells: Readonly<Record<string, string>>;
      }[]; // max 40
    }>
  | Readonly<{
      kind: "callout"; // Honest empty/diagnostic note or fallback summary
      title: string;
      body: string;
      tone: RunOverviewTone;
    }>;

export type RunOverview = Readonly<{
  mode: string;
  modeLabel: string;
  pluginId: string;
  pluginVersion: string;
  headline: string;        // 1-line progress readout (e.g. "3 / 5 goals met", "1,482 tok/s (+18.4%)", "14 verified quotes")
  subtitle?: string;
  tone?: RunOverviewTone;
  hasRepository?: boolean; // false for repo-less modes like research (hides git-sync chrome)
  kpis?: readonly RunOverviewKpi[]; // max 2 (used in Direction A; omitted/collapsed in Direction B)
  activity?: RunOverviewActivity;
  blocks: readonly RunOverviewBlock[]; // max 6
}>;

export type CampaignPlugin = Readonly<{
  id: string;
  version: string;
  mode: string; // matches CAMPAIGN_MODE_RE
  label: string;
  description?: string;
  hasRepository?: boolean;
  summarizeRun(ctx: CampaignOverviewContext): RunOverview | Promise<RunOverview>;
}>;
```

- **Bounds enforcement (`REQ-033`):** Control validates `summarizeRun()` output with `RunOverviewSchema` (Zod) before returning on Door actions, clamping/rejecting oversized payloads so a misbehaving plugin cannot bloat MCP/CLI responses or crash the UI.
- **Built-in mode adapters (`packages/control/src/campaigns/modes/{hill-climb,goal,research}.ts`):** Registered at Control startup via `pluginHost.load(...)` calling `t.registerCampaign(...)` (matching `registerDefaultJudge` at `packages/control/src/engine/judge.ts:253-267`), so built-in modes and third-party campaign plugins share the exact same lookup path in `handlers.ts`. If a third-party plugin registers for a mode slug, `PluginHost` supports explicit registration (and clean revert on `unload()`).

#### 2. Engine & JSONB Event Persistence (`0` New SQL Migrations)

- **`packages/core/src/machine/types.ts`:**
  - Add optional `goalId?: string` on `JobSpec` (`:121-123`) so in-flight `goal_check` jobs are attributable to a specific goal in `ControlState.jobs` (rendering `Measuring` on that exact goal row!).
  - Add optional `details?: Readonly<Record<string, unknown>>` on `Verdict` (`:63-64`) — generic, Sans-I/O, backwards-compatible with every existing `thermite_events` replay.
- **Goal mode (`packages/control/src/engine/scheduler.ts:828-889`, `judge.ts:206-217`):**
  - Inside `runGoalAttempt`, record a structured `GoalCheckOutcome` for every goal `g` in `req.goals`: `{ goalId: g.id, command: g.run, jobOutcome: res.outcome, passed, metric?, op?, target?, actual?, detail? }`, plus pass `goalId: g.id` on `execJob`.
  - Pass `goalChecks` (and `reviewStatus`) into `evalGoal` so `Verdict.details` persists `{ goalChecks, metCount, totalCount, reviewRequired, reviewPassed }`, while keeping `metrics.extra` backwards-compatible (`verifiersPassed`, `thresholdsPassed`, `reviewPassed`).
  - Set `metricDelta` on `evalGoal` to `undefined` (not `+ok`, eliminating bogus `+1.0%` in `AttemptsGridCard`!).
  - When a legacy goal run has `0` attempts or attempts recorded before this phase, the `goal` campaign adapter reads `manifest.goals` from `thermite_campaigns.yaml` and marks them `"unmeasured"` (or reflects aggregate `verifiersPassed`/`thresholdsPassed` on older attempts) — fixing existing goal runs retroactively on upgrade!
- **Research mode (`packages/control/src/engine/scheduler.ts:890-950`, `runtime.ts:1559-1662`):**
  - Dispatch `attempt.submitted` (with `commitRef: ""`, `summary: "Research synthesis: <topic>"`, `model: turn.provenance`, `usage: turn.usage`) and `attempt.judged` with `Verdict.details.research`: `{ topic, questions, archived: [{ sourceId, title, url, sha256Short, bytes }], blocked: [{ url, reason }], verifiedCitations: [...], rejectedCitations: [...], reportRef }`.
  - `research` campaign adapter reads `run.hypotheses` (from `ControlState`), `Verdict.details.research` (from latest judged research attempt), `manifest.{topic,questions,seeds}`, and matching `kb_items` (`slot = 'records'`, `kind IN ('source', 'doc')`, `run_id = runId`) to populate `research_progress` (including `reportItemId` for one-click `Read report`!).
- **Manifest & `handlers.ts` fixes (`yaml.ts:286,298`, `handlers.ts:752-753`):**
  - In `handlers.ts` `toRun()`: populate `metricName`/`metricDirection` **only** when `mode === "hill_climb"` or `manifest?.scoreExplicit === true`.
  - Expose lightweight `progressSummary?: string`, `progressTone?: RunOverviewTone`, and optional `goalProgress?: { met: number; total: number; segments?: RunOverviewTone[] }` on `runs.list` so Home `RunList` and the sidebar show mode-native progress without fetching full `blocks[]` for every run in the list.
  - Expose `overview?: RunOverview` on `runs.get` (computed by the registered `CampaignPlugin` for `run.mode`, or clean mode-neutral fallback when unregistered).
  - Add optional `extraMetrics?: Record<string, number>` and `verdictDetails?: Record<string, unknown>` on `attempts.list` (`actions.ts:261-278`, `handlers.ts:1577-1600`) so `AttemptsGridCard` and `BesidePanel` render per-attempt goal counts (`3/5`) and guard/check details without extra queries.
  - Expose `uiSlots?: PluginUiSlot[]` and `campaignModes?: string[]` on `plugins.list` (`actions.ts:361-370`, `handlers.ts:2073-2158`).

#### 3. Tier 2 Mode-Scoped Plugin UI Slot (`run.summary.main`) & Fallback Chain

- `packages/core/src/plugin/manifest.ts:4-12`: add `"run.summary.main"` to `PLUGIN_UI_SLOTS` and optional `campaignModes?: readonly string[]` to `thermiteExt`.
- `packages/ui/src/app/plugin-bridge.ts`:
  - Extend `PluginSlotName` to include `"run.summary.main"` (and keep `"setup.section" | "compute.add_machine"`).
  - Add optional `campaignMode?: string` on `PluginSlotSpec` (required when `slot === "run.summary.main"`). Enforce **1-of-1 exclusive matching**: `RunView` selects at most one registered `run.summary.main` slot matching `run.mode` (sorted by `order`), never stacking multiple campaign hero views.
  - Extend `PluginSlotContext` with optional `runContext`:
    ```ts
    export type PluginRunSlotContext = Readonly<{
      run: Api.RunDetail;
      overview?: RunOverview;
      attempts: readonly Api.AttemptSummary[];
      openNeeds: readonly Api.NeedSummary[];
      selectedAttemptId?: string;
      onSelectAttempt: (attemptId: string) => void;
      onInspect: (target: { kind: "attempt" | "kb_item" | "custom"; id: string; title?: string; body?: string }) => void;
      onRefresh: () => void;
    }>;
    ```
  - Mount custom `run.summary.main` renderers inside `<PluginErrorBoundary>` constrained to the Main Area container (`rounded-md border bg-card`, zero second side panel, zero Core chrome mutation).
- **Deterministic 3-tier fallback chain:**
  1. Enabled plugin registered for `slot: "run.summary.main"` + `campaignMode === run.mode` → renders inside `<PluginErrorBoundary>` (with `Retry view` + fallback to Tier 1 on runtime error).
  2. `run.overview` returned by Control (built-in `hill_climb` / `goal` / `research` or zero-JS third-party `CampaignPlugin`) → renders natively via `<RunOverviewRenderer>` using `@iammrduncan/magnesium`.
  3. Unregistered mode / unloaded plugin (`run.overview` absent or generic) → renders a calm mode-neutral Core fallback (mode badge, objective/config summary, verdict `M.ShareBar`, and `Recent attempts`) — **never** `time_s (lower is better)`.

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

Zero new non-action routes in `REST_NON_ACTION_ALLOWLIST` (`packages/control/src/door/rest.ts:121-266`). All operational reads remain inside `CORE_ACTIONS` (`packages/core/src/api/actions.ts`):

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Change in this phase | Idempotent? |
| --- | --- | --- | --- | --- |
| `runs.get` *(existing)* | `GET /v1/runs/:runId` · `runs_get` · `thermite runs get` | `runs:read` *(run/campaign scoped)* | Add bounded `overview?: RunOverview`; omit default `time_s` on non-hill-climb modes unless `scoreExplicit` | Yes |
| `runs.list` *(existing)* | `GET /v1/runs` · `runs_list` · `thermite runs list` | `runs:read` *(campaign scoped)* | Add compact `progressSummary?`, `progressTone?`, `goalProgress?`; omit default `time_s` on non-hill-climb modes | Yes |
| `attempts.list` *(existing)* | `GET /v1/runs/:runId/attempts` · `attempts_list` · `thermite attempts list` | `runs:read` *(run/campaign scoped)* | Add optional bounded `extraMetrics?` and `verdictDetails?` (per-goal outcomes, guard/held-out flags) | Yes |
| `plugins.list` *(existing)* | `GET /v1/plugins` · `plugins_list` · `thermite plugins list` | `settings:read` | Add optional `uiSlots?` and `campaignModes?` metadata from manifest | Yes |
| `runs.overview` *(optional — Open Question #3)* | `GET /v1/runs/:runId/overview` · `runs_overview` · `thermite runs overview` | `runs:read` *(run/campaign scoped)* | Optional lightweight dedicated overview endpoint if approved in Gate 5 | Yes |

- **Agent wall check:** Internal `run_worker` and `run_advisor` principals hold zero Door tokens and remain unconditionally denied (`403 FORBIDDEN`) by `isInternalPrincipal` (`packages/core/src/policy/evaluate.ts:48-49`) and `assertNotInternalCaller` (defined at `packages/control/src/auth/index.ts:273`, invoked at `packages/control/src/door/rest.ts:520,640`). `CampaignPlugin.summarizeRun` is read-only and never grants write access to Judge code or worktrees. Static plugin ESM bundles served at `/v1/plugins/<name>/ui.js` keep explicit `{ auth: "public" }` (verified by `scripts/checks/boundaries.mjs:647-705`), while all run data flows strictly through `CORE_ACTIONS` under `PolicyGrant` (`viewer`, `operator`, `autonomous_delegate`, `owner`).

### UX & IA check (Gate 4)

#### 1. Core Run Chrome vs. Campaign Main Area Boundary

| Layer | Owner | Behavior & Subtraction Rules |
| --- | --- | --- |
| **Run Header (`M.WorkbenchBar`)** | **Core** | Breadcrumb, Run Title + Status (`M.Status`), Model selector, `git-sync` popover *(hidden when `overview.hasRepository === false`, e.g. `research`)*, `Live` switch, `Pause`/`Resume`, `Explorer`, `Steer` (primary CTA), `Close`. |
| **Workspace Subbar (`M.WorkbenchSubbar`)** | **Core** | Underline tabs: `Summary`, `Live trace`, `Attempts` *(hidden or swapped to `Sources` when mode has no git attempts; see Open Question #6)*, `Results`, `Journal` + right-aligned `Inspector` toggle. |
| **Operational Telemetry** | **Core** *(see Dir A vs. Dir B below)* | Active Lanes / Execution Host (`Control-hosted` for research), Breakers (`Noise & Breakers` only for `hill_climb`; `Breakers` for other modes — showing `Tripped` in `--wrong` on error-loop pauses), Usage & Cost. |
| **Alerts & `Needs you` Zone** | **Core** | **Moved inside `<M.BesideHost>`'s scrollable main canvas** directly above the Campaign Main Area (fixes the detached/clipped red banner in the user's screenshot!) with inline `Change model` + `Resume` recovery CTAs. Never hides the Campaign Main Area below it. |
| **Campaign Main Area** | **Campaign Mode / Plugin** | Replaces `<M.StepChart>` 1-for-1 on `Summary` (via Tier 1 declarative `RunOverviewBlock[]` or Tier 2 1-of-1 `run.summary.main` slot). Strictly flat `1px` hairlines inside `rounded-md border bg-card`, zero nested cards, zero pill soup, zero second side panel. |
| **Recent Activity / Lineage** | **Core shell + Campaign columns** | Hill Climb: `Champion lineage & recent attempts` (`Delta`). Goal: `Recent attempts` (`Goals met`, e.g. `3/5`). Research: `Archived sources & citations` (`Status`, `Quotes`, `Digest`). Custom: plugin `activity` config or `table` block. |
| **Footer Steer Strip** | **Core** | Mode-neutral copy: `"No active steer directives — click Steer to guide the next step"` + `Steer →` / `Edit rules →`. |
| **Right `BesidePanel` Inspector** | **Core + Campaign-aware middle tab** | Tab 1: `Live trace`. Tab 2: Context Inspector (Hill Climb: `Attempt #N diff`; Goal: `Attempt #N diff & goals` showing per-goal check readings + diff; Research: `Evidence & report` showing verbatim quote proof / archived excerpt / rendered Markdown report; Custom: selected item detail). Tab 3: `Steer & rules`. Existing `run.inspector.tab` plugins continue mounting here. |

#### 2. Two Concrete Layout Directions (A vs. B in Gate 4 Mockup)

| Dimension | **Direction A — Mode-Adapted 4-Cell KPI Strip + Bounded Main Panel** | **Direction B — Slim `36px` Operational Rail + Unified Campaign Hero Canvas *(Recommended)*** |
| --- | --- | --- |
| **Top telemetry bar** | Keeps `M.KpiStrip` above `BesideHost`, tightened from 5 to **4 cells**: 2 campaign-owned (`RunOverview.kpis`) + 2 Core (`Lanes & Breakers`, `Usage & Cost`). | **Subtracts** the tall `KpiStrip` completely! Replaces it with a single slim **`36px` Core Operational Rail** (`Lanes/Host · Breakers · Usage & Cost` in crisp inline mono `tabular-nums`, zero multi-line stat tiles). |
| **Campaign primary area** | Campaign plugin replaces only the Primary Overview Panel below the KPI strip. | Campaign plugin owns one cohesive **Unified Campaign Hero Canvas** combining its single authoritative headline (e.g. `3 / 5 goals met` + segmented bar, or `1,482 tok/s +18.4%`) directly with its primary visual. |
| **Duplication & vertical budget** | Repeats headline stat in both KPI Cell 1 and Main Panel header; consumes `~76px` desktop / `~160px` mobile before alerts & goals. | **Zero duplication.** Reclaims `~40px` desktop and **`~150px` on `390px` mobile** so the Error Banner + Goal Checklist land immediately above the fold. |
| **Plugin ergonomics** | Plugin must supply both `kpis[]` and `blocks[]`. | Plugin supplies one cohesive overview canvas; Core handles all operational chrome uniformly in the `36px` rail. |

#### 3. Four Mandatory Gate 4 IA Questions ([`process.md`](../process.md) §3)

1. **Placement (Core Nav + Bounded Plugin UI Slot Sync):**
   - Strictly inside existing **`Campaigns`** › Run Workspace (`Summary`, with matching progress projection on `Home`/`Campaigns` `RunList`, sidebar word, `Results`, and `Journal`). Zero 6th core nav item.
   - Adds **1 strictly mode-scoped, 1-of-1 exclusive** plugin UI slot — **`run.summary.main`** — bringing the documented bounded slot registry in `design-plan.md` §3, `process.md` §3–§4 (Red Line #1), and `AGENTS.md` Tenet #2 from `6` to **`8` slots** (reconciling the already-shipped `compute.add_machine` slot from P2P Runners + the new `run.summary.main` slot).
2. **Clutter & Subtraction:**
   - **Subtracted in `goal`:** Removes `time_s (lower is better)` `StepChart`, `Champion` KPI, `Champion lineage` heading, bogus `+1.0%` `Delta` column, and `"Noise"` label.
   - **Subtracted in `research`:** Removes `StepChart`, `Champion` KPI, empty `AttemptsGridCard`, `"Noise"` label, and repo-less `git-sync` header popover.
   - **Subtracted in Direction B:** Replaces the 5-cell `KpiStrip` (`76–210px`) with a single `36px` inline Operational Rail, eliminating duplicate headline readouts.
   - **Added:** 1-for-1 mode-native Primary Overview Panel (flat `1px` hairlines inside 1 outer `rounded-md border bg-card`, zero nested cards, zero prose walls, zero pill soup).
3. **One Home, One Word:**
   - **One home:** Campaign progress lives on **Run Workspace › `Summary`** (with 1-line projection on Home/Campaigns `RunList` and 1-token sidebar word). Deep diff/quote/check proof opens in **`BesidePanel`**. Final Goal Verification Matrix or full Markdown Research Report lives on **`Results`**. Raw KB notes live on **`Journal` / `Knowledge`**; event forensics in **`Explorer`**.
   - **One word:**

     | Concept | Locked Vocabulary | Scope | Retired / Banned Leakage |
     | --- | --- | --- | --- |
     | Hill-climb optimum & history | `Champion`, `Champion lineage`, `Baseline`, `A/A noise` | `hill_climb` only | Showing `Champion` / `time_s` / `A/A noise` on `goal` or `research` |
     | Goal progress & statuses | `Goal`, `Target`, `Distance`, `Met` (`met`) / `Failing` (`failing`) / `Measuring` (`running`) / `Review` (`pending_validation`) / `Pending` (`unmeasured`) | `goal` | `+1.0%` delta, `0 promoted` when goals pass |
     | Research evidence & statuses | `Topic`, `Question`, `Hypothesis`, `Certainty`, `Verified quote`, `Archived source`, `Report` | `research` | `No attempts recorded`, `Champion commit` |
     | Error-loop breaker state | `Tripped` (`--wrong`) vs. manual `Paused` (`--needs`) | All modes | Ambiguous `Paused` on error-loop trips |

4. **Empty, Active, Dense, and Error States (`1440px` & `390px`, Light, Dark & Theme Plugins):**
   - **Empty (`0` attempts):** Never shows dashed `"No measured attempts yet"` with `time_s`. Goal lists all configured `goals[]` as `Pending` with exact targets; Research lists `Topic`, `Questions` (`Open`), and `Seeds` (`Queued`); Hill Climb shows configured metric/direction & guards (`Awaiting baseline`).
   - **Active:** Live per-mode progress — Goal `3 / 5 goals met` segmented bar + current/target/distance + clickable attempt `#N`; Research `3 / 4 questions supported` + 4-segment `CERTAINTY_RANK` meter + quote/source counts + `Read report`; Hill Climb step frontier + inline guard strip.
   - **Dense (long names, `14+` goals, `15+` sources, multi-machine):** `min-w-0 truncate` + full tooltips; segmented bar switches automatically to continuous `M.UtilBar` above `12` goals; compact underline filter `All | Remaining | Met` appears only when `goals.length > 6`; on `390px` mobile, rows fold cleanly into 2 scannable lines with `0px` horizontal overflow and `BesidePanel` promotes to full-height `Sheet`.
   - **Error / Paused (exact screenshot scenario):** `M.Wrong` banner renders inside the scrollable canvas directly above the Campaign Main Area (`"Trial loop paused after 3 errors: Model turn failed: HostStreamFailed"`) with inline `Change model` + `Resume` actions; `Breakers` displays `Tripped` (`--wrong`); all configured goals/questions stay visible immediately below with last known progress.
   - **Mockup verification:** [`docs/plan/v1/mockups/campaign-run-home.html`](../mockups/campaign-run-home.html) verifies Light, Dark, and Dracula theme tokens at `1440×900` and `390×844` across all 4 campaign modes (Goal, Deep Research, Hill Climb, Custom Plugin Tier 1 + Tier 2 + ErrorBoundary Fallback), Direction A vs. Direction B, and all 5 states (`Paused / Error`, `Active`, `Empty`, `Dense`, `Completed`).

### Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/{plugin/campaign.ts,plugin/types.ts,plugin/manifest.ts,plugin/host.ts,plugin/index.ts,machine/types.ts,api/actions.ts}` | Sans-I/O `CampaignPlugin`, `RunOverview` Zod schemas (all 7 bounded blocks), `registerCampaign` on `PluginApi`/`PluginHost`, `"run.summary.main"` on `PLUGIN_UI_SLOTS` + `campaignModes`, optional `JobSpec.goalId` & `Verdict.details`, extend `runs.get` / `runs.list` / `attempts.list` / `plugins.list` schemas | `~290` |
| `packages/control/src/{campaigns/modes/{hill-climb,goal,research,index}.ts,engine/scheduler.ts,engine/judge.ts,door/handlers.ts,runtime.ts}` | Built-in `hill_climb`, `goal`, and `research` `CampaignPlugin` adapters registered via `PluginApi.registerCampaign`; per-goal check persistence in `runGoalAttempt`/`evalGoal` (drop bogus `metricDelta = +ok`); durable `attempt.submitted`/`attempt.judged` + evidence details in `runResearchSession`; fix `handlers.ts` `scoreExplicit` leak, populate `overview` on `runs.get`, `progressSummary`/`goalProgress` on `runs.list`, `extraMetrics`/`verdictDetails` on `attempts.list`, `uiSlots`/`campaignModes` on `plugins.list` | `~590` |
| `packages/design-system/src/parts/{segmented-progress.tsx,operational-rail.tsx,index.ts}` + `site/examples/*.tsx` | Shared Magnesium `SegmentedProgress` (discrete segments `<= 12` → `UtilBar` `> 12`), `CertaintyMeter` (4-segment discrete meter), and slim `36px` `OperationalRail` *(if Direction B approved)* using semantic tokens only | `~250` |
| `packages/ui/{package.json,src/index.css,src/app/{plugin-bridge.ts,RunOverviewRenderer.tsx,PluginErrorBoundary.tsx,RunView.tsx,run-breakers.ts,ui.tsx,api.ts},src/App.tsx}` | Wire mode-scoped 1-of-1 `run.summary.main` slot + `PluginRunSlotContext` on `plugin-bridge.ts`; `<PluginErrorBoundary>` + 3-tier fallback; declarative `<RunOverviewRenderer>` (all 7 blocks + inline Goal filter `> 6`); move `modelError`/`actErr` inside `<M.BesideHost>`; adapt `RunView` (`Summary`, `BesidePanel`, `Results`, `Journal` `Research` bucket + Markdown via `@iammrduncan/magnesium/chat`, hide `git-sync` when `!hasRepository`), `run-breakers.ts` (`Tripped` on error loops), `ui.tsx` (`RunList` & sidebar word); declare `streamdown` in `packages/ui/package.json` if not yet present | `~860` |
| **Production Subtotal** *(bound `<= 2,250`)* | | **`~1,990`** |
| `packages/core/tests/campaign-overview.test.ts` | Sans-I/O Zod bounds/validation, `registerCampaign` load/unload lifecycle, `PLUGIN_UI_SLOTS` / `campaignModes` manifest validation, `Verdict.details` & `JobSpec.goalId` replay backwards-compatibility | `~220` |
| `packages/control/tests/campaign-run-home.test.ts` | End-to-end Goal per-goal outcome persistence + `REQ-013` validation state, Research durable verdict + hypotheses + KB report linkage, Hill Climb guards/secondary metrics, legacy run fallback, custom `CampaignPlugin` registration & unload, `CORE_ACTIONS` REST/MCP/CLI parity, `PolicyGrant` scoping & `run_worker`/`run_advisor` `403` | `~480` |
| `scripts/checks/campaign-run-home.playwright.mjs` *(outside `packages/*/tests/**/*.test.ts` so `npm test` stays Node-only)* | Real browser verification at `1440×900` & `390×844` in Light, Dark, and `theme-dracula` across Goal (active, empty, dense 14 goals, paused-on-error), Research (hypotheses + sources + `Read report`), Hill Climb (parity + guards), and Custom Plugin (Tier 1 declarative + Tier 2 `run.summary.main` + ErrorBoundary fallback) | `~280` |
| **Test Subtotal** *(bound `<= 1,100`)* | | **`~980`** |

- **Schema / migrations:** `None (0 new SQL migrations)`. All new fields persist inside existing JSONB columns (`thermite_events.payload`, `thermite_projections.data`) and existing `thermite_campaigns.yaml` / `kb_items`.
- **Not in this phase:**
  - Full custom campaign execution / scheduler loop plugin API (`runAttempt` / YAML runner hooks for arbitrary external campaign execution engines — future phase once the `CampaignPlugin` overview contract is proven).
  - Multi-round dynamic LLM research planner rewriting `runtime.ts:1632-1639` beyond persisting and displaying real research rounds/evidence cleanly.
  - Multi-goal structured creator wizard overhaul in `CampaignsView.tsx` (`BootstrapView` and YAML already support multi-goal specs).
  - Mandatory baseline pre-run job before Attempt #1 in Goal mode (unless explicitly opted in under Open Question #5).
- **Cut order if LOC bound is pressured (up to `~280 LOC` cuttable without compromising the core fix):**
  1. Defer `Journal` Markdown rendering upgrade (keep `Research` filter bucket + `Results`/`BesidePanel` Markdown report, `~70 LOC`).
  2. Trim extra Magnesium gallery examples in `packages/design-system/site/examples/*.tsx` to minimal smoke stories (`~60 LOC`).
  3. Collapse generic Tier 1 third-party blocks from 4 (`progress_list`, `fact_grid`, `table`, `callout`) to 3 (merge `fact_grid` into `table`, `~80 LOC`).
  4. Defer Home `RunList` segmented goal bar to a follow-up while keeping `progressSummary` text (`~70 LOC`).
  - **Never cut:** `yaml.ts`/`handlers.ts` `scoreExplicit` `time_s` fix; `CampaignPlugin` + `PluginApi.registerCampaign` + bounded `RunOverview` on `runs.get`; Goal per-goal outcome persistence + Goal checklist/distance UI (including 0-attempt & paused-on-error); Research durable verdict + hypotheses/quotes/sources/report UI; mode-scoped `run.summary.main` slot + `<PluginErrorBoundary>` + 3-tier fallback; moving `modelError`/`actErr` inside `BesideHost` + `Tripped` Breakers readout; and governance doc slot sync.

---

## 4. Checklist (Gate 6)

**M1. Core logic / contract**
- [ ] Pure Sans-I/O tests (`packages/core/tests/campaign-overview.test.ts`, `packages/core/tests/machine.test.ts`, `packages/core/tests/plugin.test.ts`) pass in `< 1s`: `RunOverviewSchema` bounds/validation, `registerCampaign` load/conflict/unload, `"run.summary.main"` + `campaignModes` manifest parsing, backwards-compatible replay of legacy events without `JobSpec.goalId` / `Verdict.details`.
- [ ] Control engine & Door parity tests (`packages/control/tests/campaign-run-home.test.ts`, `packages/control/tests/api-parity-security.test.ts`, `packages/control/tests/portal.test.ts`) pass: Goal run persists per-goal readings/outcomes and distinguishes pending validation (`REQ-013`); Research run persists durable verdict + exposes `hypotheses`, archived/blocked seeds, verified/rejected quotes, and KB report ID; Hill Climb exposes guards & secondary metrics; non-hill-climb runs never leak default `time_s`; custom `CampaignPlugin` overrides overview and cleans up on unload; REST, MCP, CLI (`--json`), and `ThermiteClient` return identical `RunOverview`; `run_worker`/`run_advisor` receive `403 FORBIDDEN`.

**M2. Integration, UI & docs**
- [ ] Real browser check (`node scripts/checks/campaign-run-home.playwright.mjs`) passes at `1440×900` & `390×844` in Light, Dark, and `theme-dracula`:
  - `0` console errors, `0` page errors, `0` failed requests, `0px` horizontal overflow.
  - Goal run paused on errors shows `M.Wrong` banner inside scrollable canvas with inline `Change model` + `Resume`, `Tripped` in Breakers, AND all configured goals with targets/distances directly below (zero `time_s` chart).
  - Active/Dense Goal (`14` goals) renders segmented bar → `UtilBar` transition, `All | Remaining | Met` filter, and clicking a goal or attempt opens per-goal checks + diff in `BesidePanel`.
  - Deep Research renders questions/hypotheses certainty meters, verified/rejected quote counts, archived/blocked sources, `Read report` rendered Markdown, hides repo-less `git-sync`, and filters `Research` in `Journal`.
  - Hill Climb preserves full `StepChart` parity + inline guard readout.
  - Custom campaign plugin verifies Tier 1 zero-JS declarative blocks, Tier 2 `run.summary.main` custom component, `<PluginErrorBoundary>` degradation on throw, and `0` DOM / `0 KB` when disabled.
- [ ] All local checks pass: `npm run check -- --all` (`typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `test`, `build:ui`), `node scripts/checks/public.mjs --untracked` (`0` hits), and `node --experimental-strip-types scripts/generate-api-docs.mjs --check`.
- [ ] Docs & attribution updated in the same commit: regenerate `docs/reference/api-mcp-cli.md` via `npm run docs:generate`, sync bounded plugin UI slot count (`6 → 8`: adding `compute.add_machine` and mode-scoped `run.summary.main`) in [`docs/plan/v1/design-plan.md`](../design-plan.md) §3, [`docs/plan/v1/process.md`](../process.md) §3–§4, and `AGENTS.md`, update `plugins/README.md` (`CampaignPlugin` + `run.summary.main`), update [`CREDITS.md`](../../../../CREDITS.md) (VS Code Extension API, Backstage New Frontend System, Grafana Panel Plugin Architecture [docs only], `streamdown`), and promote `REQ-058`–`REQ-060` in [`requirements.md`](../requirements.md).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Open a real Goal campaign run (both newly created at 0 attempts / paused-on-error and mid-run with partial goals met) in Light, Dark, and an installed theme plugin (`theme-dracula`) at desktop and mobile (`390px`): confirm goals, current vs. target distances, and recovery actions are immediately clear without scrolling past dead hill-climb chrome.
- [ ] Open a real Deep Research run and a real Hill Climb run: verify Research shows questions, hypotheses certainty, verified quotes, archived sources, and readable Markdown report (no `time_s` chart, no empty attempts table); verify Hill Climb keeps full chart/lineage/diff ergonomics plus guards.
- [ ] Enable and disable a sample/test third-party campaign plugin using `run.summary.main` (and simulate a render throw): verify custom visualization mounts cleanly only on matching runs, falls back cleanly on error, and leaves zero UI chrome when disabled.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Run Home top layout — Direction A (`Mode-Adapted 4-Cell KPI Strip`) vs. Direction B (`Slim 36px Operational Rail + Unified Campaign Hero Canvas`)?**  
   *Recommended default:* **Direction B (Slim `36px` Operational Rail + Unified Campaign Hero Canvas)** — eliminates duplicate headline numbers, reclaims `~150px` on `390px` mobile so Error Banners + Goal Checklists appear immediately above the fold, and simplifies the plugin contract (plugins own one cohesive Hero Canvas while Core owns all operational telemetry). Compare side-by-side in [`docs/plan/v1/mockups/campaign-run-home.html`](../mockups/campaign-run-home.html).
2. **Extensibility model — Hybrid Two-Tier (Declarative `RunOverview` + Optional Mode-Scoped `run.summary.main` UI Slot) vs. Declarative-Only?**  
   *Recommended default:* **Hybrid Two-Tier (Option 3)** — Tier 1 declarative blocks give 100% REST/MCP/CLI parity and zero-JS ergonomics for most plugins, while the small (`~60 LOC`) Tier 2 `run.summary.main` slot with `<PluginErrorBoundary>` lets specialized campaign plugins ship custom visualizations on day one.
3. **`CORE_ACTIONS` exposure — Embed bounded `overview` in `runs.get`, add a separate `runs.overview` action, or both?**  
   *Recommended default:* **Embed bounded `overview?: RunOverview` directly in `runs.get` (plus lightweight `progressSummary` / `goalProgress` in `runs.list`) without adding a redundant action** — avoids a second HTTP round-trip on Run Workspace load and upgrades all existing REST, MCP, and CLI callers automatically; a dedicated `runs.overview` action can be added later only if lightweight overview-only polling is needed.
4. **Custom campaign mode slugs scope — Accept plugin-registered custom mode slugs in `PluginHost` / `RunOverview` now, or restrict `campaigns.create` to built-in modes until full execution `CampaignPlugin` hooks exist?**  
   *Recommended default:* **Allow `CampaignPlugin` registration for any valid mode slug (`CAMPAIGN_MODE_RE`) in `PluginHost`, `RunOverview`, and `run.summary.main` now (including overriding/extending a built-in mode's overview), while keeping `campaigns.create` execution limited to built-in modes (`hill_climb`, `goal`, `research`) until a follow-up phase adds full execution/scheduler hooks** — keeps this phase focused and within LOC bounds.
5. **Goal pre-attempt readings — Show manifest goals immediately as `Pending` (`unmeasured`) until Attempt #1 runs, or execute an automatic baseline goal-check job before Attempt #1?**  
   *Recommended default:* **Show all configured manifest goals immediately as `Pending` (`unmeasured`) with their targets/commands (which also fixes historical and paused runs with zero runner wait), and defer optional pre-attempt baseline goal evaluation to a follow-up** — avoids delaying launch or failing before workers run when baseline builds are expected to fail.
6. **Research `Attempts` tab & `git-sync` header chrome — Hide `git-sync` when `overview.hasRepository === false`, and hide or relabel the empty `Attempts` tab on `research` runs?**  
   *Recommended default:* **Hide `git-sync` whenever `overview.hasRepository === false`, and relabel/repurpose `Attempts` to `Sources` (or hide when `activity.hideDefaultAttempts === true` and sources live on `Summary` + `Results`)** — removes permanently empty git/attempt chrome from repo-less research runs.
7. **Bounded Plugin UI Slot governance update — Approve updating `design-plan.md` §3, `process.md` §3–§4 (Red Line #1), and `AGENTS.md` Tenet #2 from `6` to `8` named slots (`+ compute.add_machine` already shipped + mode-scoped 1-of-1 `run.summary.main`)?**  
   *Recommended default:* **Yes** — restores 1:1 accuracy between governance docs and `packages/core/src/plugin/manifest.ts` while preserving strict per-slot caps and zero arbitrary plugin chrome.

- **Owner Sign-Off:** `[ ] Approved to build` — Owner: `<name>` · Date: `YYYY-MM-DD` · Decisions locked: `<notes or link to decisions.md>`.

---

## What the build changed

*Fill during Gate 6 close-out before `git mv` to `docs/plan/v1/phases/_completed/campaign-run-home.md`.*
- **Plan vs. built deltas:** `<what changed during implementation and why>`.
- **Actual LOC vs. bound:** `<actual> / 2,250 prod LOC (<actual> / 1,100 test LOC)`.
- **Not tested / follow-ups:** `<anything left to human checks or deferred to #NNN>`.
