# Campaign-Customizable Run Home & `CampaignPlugin` Progress Contract

**Track:** `Phase / Architecture`  
**Status:** `Completed & Verified (2026-12-09)` *(Built 2026-12-04; deployed & archived 2026-12-09)*  
**Intake (Gate 1):** Owner ask (`2026-12-04`) · GitHub Issue `#TBD` *(link before Gate 6 merge per [`process.md`](../../process.md))* · Requirements `REQ-062`–`REQ-064` *(drafted in §3 below for [`requirements.md`](../../requirements.md); `requirements.md` ends at `REQ-057` after [`agent-thread.md`](agent-thread.md) shipped, and approved [`edit-existing-run.md`](edit-existing-run.md) claims `REQ-058`–`REQ-061`)* · Wave / Goal `v1.0 / Post-MVP Core`  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/_completed/campaign-run-home.html`](../../mockups/_completed/campaign-run-home.html) *(interactive offline Light, Dark, and Dracula mockup at `1440×900` & `390×844` covering Goal, Deep Research, Hill Climb, Custom Plugin + Generic Fallback + ErrorBoundary recovery, Direction A vs. B, and 5 run states)* · **LOC bound:** `<= 1,050` prod LOC (`core <= 150`, `control <= 350`, `cli <= 10`, `design-system = 0`, `ui <= 540`; est. `~810`) + `<= 800` test LOC (est. `~650`) *(excluding regenerated `docs/reference/api-mcp-cli.md` and governance doc updates)*

- **API/MCP/CLI-first flat domain progress for every campaign mode:** `runs.get`, `runs.list`, `attempts.list`, and `thermite status` expose flat, typed, bounded domain fields (`goals`, `goalSummary`, `research`, `guards`, `secondaryMetrics`, `objective`, `hasRepository`, `progressSummary`, and flat `campaignProgress` for third-party `CampaignPlugin`s) instead of a server-driven UI widget AST — eliminating fake `time_s (lower is better)` charts, fake sparklines, and bogus `+1.0%` deltas on non-hill-climb runs across Web UI, REST, MCP, and CLI.
- **One unified `run.summary.main` slot with zero design-system bloat:** Built-in `hill_climb`, `goal`, and `research` views register into `run.summary.main` on `plugin-bridge.ts` at `order: 1000` (`pluginName: "thermite-core"`), while external campaign plugins register at default `order: 100` for their `campaignMode`, automatically overriding built-ins inside the existing `PluginErrorBoundary` and degrading cleanly to the built-in view or a single `~45 LOC` `<GenericRunSummaryFallback>` — with `0 LOC` added to `@iammrduncan/magnesium` (`packages/design-system`).
- **Zero SQL migrations, zero idle plugin cost, and verified screenshot fixes:** Persists per-goal check outcomes (`JobSpec.goalId` propagated through `reduce.ts` + bounded `Verdict.details`) and durable research verdicts inside existing JSONB `thermite_events` / `thermite_projections` (`0` new migrations, single-counted research usage), replaces the 5-cell `KpiStrip` with a `36px` inline Operational Rail (Direction B, hidden on `Live trace` to preserve `REQ-056`), moves error banners inside a consolidated `<M.BesideHost>` canvas with inline `Resume` recovery, and costs `0` processes, `0` timers, `0` tables, and `0 KB` UI bundle when a plugin is disabled or uninstalled.

**What prompted this:** Owner feedback and screenshot review of a paused Goal campaign run:
> "the home page for a run is currently only acceptable for hillclimb. Each campaign plugin should be able to modify the homepage off the runs main metric area as needed.  
> For example this attached screenshot is a goal campaign... but it doesn't list the goals or how far it is to achieving the goals etc...  
> I assume the deep research one is the same way...  
> We should get this fixed... need to do research and planing design like our process states to create a phase for this."

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core Domain Contract + Pure Built-in Projection + Optional Campaign Plugins` — satisfies all three Core rules in [`README.md`](../../README.md) §1 and [`decisions.md`](../../decisions.md) §1:
1. **Every run needs it:** Every run (`hill_climb`, `goal`, `research`, or custom) lands on Run Workspace › `Summary`, and every surface (Web UI, REST, MCP, CLI) needs accurate mode-native domain progress rather than hill-climb-only fields.
2. **Plugins plug into it:** `PluginApi.registerCampaign(c)` (backend domain progress hook) and the mode-scoped 1-of-1 `run.summary.main` slot on `plugin-bridge.ts` (frontend override hook) are the smallest non-speculative hooks needed for external campaign plugins. Built-in UI views dogfood the exact same `run.summary.main` slot at `order: 1000`, while built-in backend projections run directly in Control (`packages/control/src/campaigns/progress.ts`) so `createControlServer`, `dev:portal`, and unit tests always work without requiring `bootControlRuntime` or `PluginHost` boot ordering, and `pluginHost?.campaigns.get(mode)` overrides them cleanly.
3. **Zero core coupling to optional plugins:** Core never imports or names any external campaign plugin.

- **Smallest `PluginApi` & manifest hooks needed:**
  - Additive `registerCampaign(c: CampaignPlugin): void` on `PluginApi` (`packages/core/src/plugin/types.ts`, `host.ts`) backed by `reg.campaigns: Map<string, CampaignPlugin>` using the existing `put()` helper (auto-removed on `unload()`, throwing `CONFLICT` if two external plugins claim the same mode slug).
  - Additive `"run.summary.main"` on `PLUGIN_UI_SLOTS` (`packages/core/src/plugin/manifest.ts:4-12`). No `campaignModes` field on `PluginManifest` and no changes to `plugins.list` (zero consumers — `packages/ui/src/App.tsx:373-411` already auto-loads every enabled plugin's `uiEntry` and unregisters on disable).
  - Additive optional `goalId?: string` on `JobSpec` (`packages/core/src/machine/types.ts:121-123`, propagated in `packages/core/src/machine/reduce.ts:336-338`) and `details?: Readonly<Record<string, unknown>>` on `Verdict` (`packages/core/src/machine/types.ts:63-64`).
  - **Compatibility:** 100% additive and non-breaking — `packages/core/src/plugin/plugin-breaks.json` (`breaks: []`) needs **zero** break rules; existing plugins continue working unmodified; new campaign plugins using `registerCampaign` or `run.summary.main` declare `minThermite: "1.0.0"`.
- **Idle cost when disabled/uninstalled:** `0` processes, `0` timers, `0` DB schemas/tables, `0` network sockets, and `0 KB` client UI bundle bytes (`handlers.ts:2102` omits `uiEntry` whenever a plugin is disabled).

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite today — verified codebase audit

All findings and line numbers below were verified directly against live branch `v1` (`thermite@1.0.0-alpha.0`, post-`agent-thread` & `tenet-audit-remediation`):

1. **Campaign modes have no `CampaignPlugin` hook yet:**
   - `RunMode` is `"hill_climb" | "goal" | "research"` in `packages/core/src/machine/types.ts:1`, duplicated in `packages/core/src/api/actions.ts:24` (`Mode`) and `packages/control/src/campaigns/yaml.ts:25,287`.
   - `PluginApi` (`packages/core/src/plugin/types.ts:76-81`) and `PluginHost` (`packages/core/src/plugin/host.ts:133-143,233-240`) expose `registerHarness`, `registerDevice`, `registerCompute`, `registerWall`, `registerJudge`, and `kb.*`, with no `registerCampaign`. `plugins/` (`12` directories) has `0` campaign plugins today.
   - `packages/control/src/engine/judge.ts:241-250` dispatches `evalHillClimb` / `evalGoal` / `evalResearch`; `packages/control/src/engine/scheduler.ts:1021-1227` implements `runHillClimbAttempt` (`:1021-1061`), `runGoalAttempt` (`:1105-1166`), and `runResearchSession` (`:1167-1227`); `packages/control/src/runtime.ts:709,1656,1988,2022` branches directly on `manifest.mode`.
   - `packages/control/src/server.ts:178-260`, `scripts/dev-portal.mjs:533-565`, and ~25 control tests construct `createControlServer(...)` directly without calling `bootControlRuntime()` (and often without passing `pluginHost`). Built-in progress projection therefore must run directly in Control rather than depending on `runtime.ts` loading built-in plugins.

2. **Exact root causes of the Goal & Research Run Home failure (backend + API data gaps):**
   - **Why Goal and Research runs show `time_s (lower is better)`, fake sparklines, and bogus deltas:** `packages/control/src/campaigns/yaml.ts:281-299,441-442` already sets `scoreExplicit: true` when `score:` appears in YAML while defaulting `score` to `{ metric: "time_s", direction: "min", minEffect: 0.03 }` (`yaml.ts` needs `0` edits). `packages/control/src/door/handlers.ts:762-763` (`toRun`) blindly copies `metricName` and `metricDirection` regardless of mode, and `handlers.ts:779-808` + `extractAttemptMetrics` (`:302-327`, falling back to `verdict.score` at `:325`) unconditionally emit `baselineMetric`, `championMetric`, `championDeltaPct`, and `sparkline` for every mode. Meanwhile `evalGoal` (`judge.ts:216`) stamps `metricDelta: cm.metricDelta ?? +ok`, `evalResearch` (`judge.ts:227`) stamps `metricDelta: vq`, and `judgeAndPromote` (`scheduler.ts:948`) stamps `metricDelta: verdict.metricDelta ?? 0` on `attempt.promoted`. `RunView.tsx:2033-2035,2508-2520` and `ui.tsx:576,622,637` then render `time_s (lower is better)` charts, sparklines, and `+1.0%` deltas on Goal and Research runs.
   - **Goal mode (`goal`) engine & API data loss:**
     - `handlers.ts:708-730,748-875` parses `thermite_campaigns.yaml` into `manifest` (holding `objective`, `goals[]`, `reviewPanel`) and discards all of it from `runs.get`.
     - `scheduler.ts:1105-1166` (`runGoalAttempt`) runs each goal command via `execJob`, but collapses all `N` goals into two flags (`verifiersPassed: 0 | 1`, `thresholdsPassed: 0 | 1`) and overwrites `primary` with whichever numeric goal ran last. `JobSpec` (`packages/core/src/machine/types.ts:121-123`) has no `goalId` (`goalId` exists only on transient `JobRunContext`, `scheduler.ts:25`), and `reduce.ts:336-338` manually destructures `job.dispatched` fields.
     - Neither `thermite_events`, `ControlState`, nor `runs.get` retains per-goal pass/fail status, measured reading vs. target (`actual` vs. `op value`), or per-goal validation state (`REQ-013`).
   - **Deep Research mode (`research`) engine & API data loss:**
     - `handlers.ts:748-875` discards `manifest.topic`, `manifest.questions`, `manifest.seeds`, and `manifest.maxRounds` from `runs.get`.
     - `RunState.hypotheses` (`packages/core/src/machine/state.ts:33`, updated by `research.round_recorded` in `breakers.ts:204-229` and projected to `thermite_projections` `table_name = 'hypotheses'`) is never returned by `runs.get` or any `CORE_ACTIONS` action.
     - `scheduler.ts:1167-1227` (`runResearchSession`) calls `judge.evaluate(rCtx)` directly at `:1211` without dispatching `attempt.submitted` or `attempt.judged`, dropping `verifiedQuotes`, `fabricatedQuotes`, `sourcesArchived`, `blocked` seeds, and `rejectedCitations` from `ControlState` (`onRecordResearch` at `runtime.ts:1604-1636` writes only archived `source` items and the markdown `doc` report to `kb_items` under `slot = 'records'`). Note two engine hazards caught during audit: `scheduler.ts:1186-1193` already calls `recordUsage(...)` (`usage.recorded` → `reduce.ts:488`), so passing `usage` on `attempt.submitted` (`reduce.ts:376`) would double-count `run.usage` and break `packages/control/tests/engine-e2e.test.ts:1977-1985`; and default `aid = "${runId}:report"` (`scheduler.ts:1173`) would overwrite prior attempts on resumed runs (`reduce.ts:367-374`).
     - *(Scope note: `runtime.ts:1678-1685` currently dispatches one static round `hyp-1`; multi-round dynamic LLM research planning is out of scope for this phase.)*
   - **Hill Climb mode (`hill_climb`) missing guard/secondary context:**
     - `handlers.ts:748-875` omits `manifest.objective`, `manifest.score.minEffect`, `manifest.guards`, and `manifest.secondaryMetrics`.
     - `attempts.list` (`handlers.ts:1571-1613`, `actions.ts:261-278`) strips `a.verdict?.metrics?.extra` (`guardsOk`, `heldOutOk`, `pValue`, `ciLow`, `ciHigh`, `n`, and extra metric readings from `judge.ts:121-199`).

3. **Run Workspace, CLI & companion UI blind spots:**
   - `packages/ui/src/app/RunView.tsx` (`2,792` LOC) has zero `run.mode` layout branching outside a subbar fallback label (`:2316`).
   - **Screenshot defects:**
     - `modelError` / `actErr` (`RunView.tsx:2405-2429`) render **above** all 5 tab-specific `<M.BesideHost>` instances (`:2448-2773`) spanning full workbench width above the right Inspector, detaching recovery CTAs (`Change model`) from the main canvas and lacking an inline `Resume` action when `run.status === "paused"`. Meanwhile `visibleNeeds` (`:2451-2506`) renders inside the scrollable canvas.
     - `M.KpiStrip columns={5}` (`RunView.tsx:2339-2393`, `packages/design-system/src/parts/kpi-strip.tsx:11-17`) crams 5 tiles across desktop, duplicates `Champion` in KPI Cell 1 (`:2341-2353`) and `StepChart` (`:2508-2520`), and wraps to `~210px` on `390px` mobile. (Note: `RunView.tsx:2339` hides `KpiStrip` on `tab === "live"` to enforce `REQ-056`'s viewport lock; the replacement `36px` rail must preserve `tab !== "live"`.)
     - `packages/ui/src/app/run-breakers.ts:195-282,383-391` **already returns `value: "Tripped"`** for error-loop pauses (`trial_err`, `infra_crash_loop`, `transient_model_error`, `build_loop`, `planner_failed`, `research_oscillation`), while `:285-366` intentionally return `"Paused"` for one-shot hard blocks (explicitly tested by 6 tests in `packages/ui/tests/editable-paths-breakers.test.ts:440-502`). `run-breakers.ts` needs **`0 LOC`** — only `RunView.tsx:2363` must drop the hardcoded `"Noise & "` prefix on non-hill-climb runs.
   - **Already-landed UI capabilities (do not duplicate):**
     - `packages/ui/package.json:20,29` already declares `@shadcn/react` (`^0.3.1`) and `streamdown` (`^2.7.0`), `packages/ui/src/index.css:3` already imports `@iammrduncan/magnesium/theme/chat.css`, and `AgentThreadView.tsx:1-9` already imports `<Markdown>` from `@iammrduncan/magnesium/chat`.
     - `PluginErrorBoundary` already exists at `packages/ui/src/App.tsx:191-207` — extract and extend it with optional `fallback?: ReactNode` rather than creating a second error boundary.
   - **Theme plugin compatibility:** All new UI markup in `packages/ui` must use Magnesium semantic tokens (`--background`, `--card`, `--surface-header`, `--border`, `--foreground`, `--soft`, `--quiet`, `--brand-accent`, `--good`, `--working`, `--needs`, `--wrong`, `--idle-bar`) plus existing `@iammrduncan/magnesium/parts` (`M.Status`, `M.UtilBar`, `M.ShareBar`, `M.StepChart`, `M.Facts`, `M.Wrong`, `M.toneBar`) so Light, Dark, `theme-dracula`, `theme-high-contrast`, and `theme-slate` work with `0 LOC` in `packages/design-system`.
   - **Companion view blind spots (minimal surgical fixes):**
     - `RunView.tsx:2105-2174`: `git-sync` popover always renders even when `hasRepository === false`.
     - `RunView.tsx:335-458,436-440,2522-2527`: `AttemptsGridCard` hardcodes `"Champion lineage & recent attempts"` and `%` `Delta` column; `AttemptDiffPanel` (`:460-602`) shows `"Promote champion"` without per-goal check outcomes on goal attempts.
     - `RunView.tsx:2593-2767`: `Results` tab unconditionally renders `<M.StepChart>` and repo details.
     - `RunView.tsx:63-90`: `RunJournalTab` omits a `"research"` writer filter bucket (`slot === "research"` falls into unreachable `"other"`).
     - `packages/ui/src/app/ui.tsx:123-134,636-671`: `formatRunSidebarWord` and `RunList` right column ignore mode-native progress when `championDeltaPct` is absent.
     - `packages/cli/src/ergonomic.ts:228`: `thermite status` prints `"runId campaignId mode status live"` without `progressSummary`.
     - `packages/cli/src/format.ts:80-90`: `formatKeyValue` automatically formats top-level arrays of objects (such as `goals` and `guards` on `runs.get`) as aligned ASCII tables, whereas nested objects truncate at 120 chars — rewarding flat top-level domain fields on `CORE_ACTIONS`.

4. **Plugin UI slot mechanism, doc-vs-code drift & automated guardrails:**
   - **Slot drift:** `packages/core/src/plugin/manifest.ts:4-12` already declares **7** `PLUGIN_UI_SLOTS` (`nav.item`, `shell.corner`, `run.header.action`, `run.inspector.tab`, `knowledge.toolbar`, `setup.section`, `compute.add_machine`), while `docs/plan/v1/design-plan.md:101-108`, `docs/plan/v1/process.md:84-90,93,143`, and `AGENTS.md:45` still document **6** (omitting `compute.add_machine` shipped by P2P Runners).
   - **UI bridge (`packages/ui/src/app/plugin-bridge.ts:16-65,166-193`, `App.tsx:367-419`):** Currently wires `"setup.section"` and `"compute.add_machine"`. `slotMap` already sorts registered slots by `(a.order ?? 100) - (b.order ?? 100)` (`plugin-bridge.ts:58-60`). `App.tsx:373-411` already auto-loads every enabled plugin's `uiEntry` via frozen `window.__THERMITE_PLUGIN_RUNTIME__` (`React`, `ReactDOM`, `magnesium.{parts,primitives}`, `client`, `registerSlot`) and calls `unregisterPlugin(name)` when disabled.
   - **Guardrails verified:** `scripts/checks/boundaries.mjs:374-436` (Sans-I/O Core `zod`-only), `:441-496` (package deps), `:501-642` (`REST_NON_ACTION_ALLOWLIST` at `packages/control/src/door/rest.ts:122-267`), `:647-705` (explicit plugin `auth`), `:710-761` (UI Magnesium tokens/primitives); `scripts/checks/design-system.mjs:1-209` (`@iammrduncan/magnesium` isolation and Light/Dark parity); `packages/core/src/policy/evaluate.ts:48-49` and `packages/control/src/auth/index.ts:273` / `rest.ts:520,640` (`run_worker` / `run_advisor` always `403`).

### 1.2 Prior art

- **Already credited in [`CREDITS.md`](../../../../../CREDITS.md):**
  - [`fxbot`](https://github.com/iammrduncan/fxbot) & `@iammrduncan/magnesium` (`CREDITS.md:15,305`, Apache-2.0): plugin manifest (`plugin.json`), `PluginApi`, `plugin-breaks.json`, shared UI runtime bridge.
  - [`Streamdown`](https://github.com/vercel/streamdown) (`CREDITS.md:55,314`, Apache-2.0): already declared in `packages/ui/package.json:29` and used via `@iammrduncan/magnesium/chat` `Markdown`.
  - [MLflow](https://github.com/mlflow/mlflow) / [Optuna](https://github.com/optuna/optuna) / [Ax](https://github.com/facebook/Ax) / [Weights & Biases](https://github.com/wandb/wandb) (`CREDITS.md:199`, Apache-2.0 / MIT): structured trial and objective data models.
  - [STORM](https://arxiv.org/abs/2402.14207) / [GRADE](https://www.bmj.com/content/336/7650/924) (`CREDITS.md:122,129`): evidence-grounded outlines and 4-step certainty ratings.
- **New prior art studied (public documentation only; zero code copied — add to `CREDITS.md` in Gate 6 commit):**
  - **[Backstage New Frontend System — Entity Overview Extensions](https://backstage.io/docs/frontend-system/architecture/extension-overrides)** (`backstage/backstage`, CNCF, Apache-2.0): Typed overview extension points scoped by entity kind (`campaignMode`) with deterministic priority override and fallback semantics.
  - **[VS Code Extension API — Custom Views & Fallbacks](https://code.visualstudio.com/api/extension-guides/tree-view)** (`microsoft/vscode`, MIT): Clean separation of host-rendered fallback views from optional custom views so extensions fail safely without breaking the host chrome.

### 1.3 Spikes & measurements

- Static end-to-end audit verified across `packages/{core,control,cli,design-system,ui}`, `scripts/dev-portal.mjs`, and `plugins/{p2p-webrtc,net-wireguard,theme-dracula}`.
- **Not tested yet (gated in Gate 6 M1/M2):** Real Playwright inspection at `1440×900` & `390×844` in Light, Dark, and `theme-dracula` across Goal, Research, Hill Climb, Custom Plugin, and Error/Paused states; end-to-end Goal multi-goal attempt persistence & Research durable verdict replay under PGlite/PG 18; and `PluginErrorBoundary` fault-injection degradation.

---

## 2. Key takeaways

1. **API/MCP/CLI-first flat domain fields beat a server-driven UI widget AST:** Exposing flat, typed domain fields on `runs.get` (`goals`, `research`, `guards`, `secondaryMetrics`, `objective`, and flat `campaignProgress` for third-party `CampaignPlugin`s), `runs.list` (`progressSummary`, `hasRepository`, `goalSummary`), `attempts.list` (`extraMetrics`, `goalChecks`), and `thermite status` (`progressSummary`) eliminates 7 speculative UI block schemas, dead `kpis[]`, CSS `tone` wire strings, duplicate 60-point metric arrays, and OpenAPI/MCP bloat — while letting `thermite runs get` auto-render ASCII tables for `goals` and `guards` via `packages/cli/src/format.ts:82-89`.
2. **One unified `run.summary.main` UI slot + `0 LOC` in `packages/design-system`:** Built-in `hill_climb`, `goal`, and `research` views register into `run.summary.main` at `order: 1000` (`pluginName: "thermite-core"`), overridden automatically by any enabled external plugin at default `order: 100` inside the shared `PluginErrorBoundary` (extracted from `App.tsx:191-207`) and falling back cleanly to the built-in view or one `~45 LOC` `<GenericRunSummaryFallback>`. All visual chrome (`36px` Operational Rail, segmented goal bar delegating `>12` to `M.UtilBar`, 4-bar certainty indicator) composes existing Magnesium tokens and parts directly in `packages/ui`, keeping `@iammrduncan/magnesium` 100% product-agnostic (`0 LOC` DS diff).
3. **Fix all 5 engine & projection hazards with `0` SQL migrations:** Propagate `JobSpec.goalId` through `reduce.ts:336-338`; persist bounded `Verdict.details` in `scheduler.ts`/`judge.ts` (avoiding RAM duplication bloat from `breakers.ts:132-134`); prevent Research `run.usage` double-counting (`attempt.submitted` without `usage` before `recordUsage` at `scheduler.ts:1186-1193`, plus session-unique `aid`); gate all 6 hill-climb scalar fields + `attempts.list` `metricDelta` in `handlers.ts` on `hasPrimaryMetric` (omitting `metricDelta` in `evalGoal`/`evalResearch`, with `0` `yaml.ts` edits); and keep built-in progress projection in `packages/control/src/campaigns/progress.ts` so `createControlServer` and `dev:portal` work identically without `pluginHost` boot coupling or `PluginHost.put()` override conflicts.
4. **Keep UI surgical and sync slot governance (`6 → 8`):** Replace the 5-cell `KpiStrip` with the `36px` Operational Rail (Direction B, hidden when `tab === "live"` to protect `REQ-056`), consolidate non-bootstrap tabs under one `<M.BesideHost>` so error banners sit inside the main pane with inline `Resume` (plus above `BootstrapView`), leave `run-breakers.ts` at `0 LOC` (removing only `"Noise & "` on non-hill-climb in `RunView.tsx`), hide repo-less `git-sync` and empty `Attempts` tab when `!hasRepository`, and sync governance docs (`design-plan.md`, `process.md`, `AGENTS.md`) from `6` to `8` named plugin UI slots (`+ compute.add_machine` + mode-scoped 1-of-1 `run.summary.main`).

---

## 3. Contract, UX & implementation

### Provisional `requirements.md` rows (add to `docs/plan/v1/requirements.md` §5.14 on Gate 6 merge)

*(Provisional IDs `REQ-062`–`REQ-064`: `requirements.md` currently ends at `REQ-057` from [`agent-thread.md`](agent-thread.md), and approved [`edit-existing-run.md`](edit-existing-run.md) claims `REQ-058`–`REQ-061`.)*

| ID | Wave · Goal · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-062` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Solo Builder** or **Delegated Operator Agent**, I want `goal`, `research`, and `hill_climb` runs to persist and expose flat, typed mode-native domain progress over `CORE_ACTIONS` (per-goal status, measured reading vs. target, and review status for Goal; topic, questions, hypotheses with certainty/oscillation, verified/rejected quotes, archived/blocked sources, and report KB item ID for Research; guards and secondary metrics for Hill Climb), so that Run Home, MCP, and CLI always show honest progress instead of `time_s` defaults or fake sparklines. | **Accept:** `handlers.ts` `toRun()` gates `metricName`, `metricDirection`, `baselineMetric`, `championMetric`, `championDeltaPct`, `sparkline`, and `attempts.list` `metricDelta` on `hasPrimaryMetric = mode === "hill_climb" \|\| manifest?.scoreExplicit === true` (`0` `yaml.ts` edits); `evalGoal` and `evalResearch` omit bogus `metricDelta`; `JobSpec.goalId` propagates through `reduce.ts:336-338` and `runGoalAttempt` persists bounded `Verdict.details.goalChecks` (distinguishing `met`, `failing`, `measuring`, `pending_validation`, `unmeasured` per `REQ-013`, `0` SQL migrations); `runResearchSession` dispatches `attempt.submitted` (without double-counting `run.usage`, session-unique `aid`) and `attempt.judged` with bounded `Verdict.details.research`; `runs.get` exposes flat `objective`, `scoreMinEffect`, `guards`, `secondaryMetrics`, `goals`, and `research` (including `RunState.hypotheses` and `kb_items` `reportItemId`); `runs.list` exposes `progressSummary`, `hasRepository`, and `goalSummary`; `attempts.list` exposes bounded `extraMetrics` (`<= 32`) and typed `goalChecks` (`<= 50`); `thermite status` displays `progressSummary`; legacy runs without `Verdict.details` still expose configured goals/questions from `thermite_campaigns.yaml`. **Parity:** `runs.get`, `runs.list`, `attempts.list`, `thermite status` (REST, policy-filtered MCP, CLI, UI). | Owner ask & screenshot (`2026-12-04`), `REQ-009`, `REQ-013`, `REQ-014`, [`phases/campaign-run-home.md`](campaign-run-home.md) |
| `REQ-063` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Plugin Author**, I want a minimal `CampaignPlugin` hook (`PluginApi.registerCampaign`) returning flat domain progress plus a single mode-scoped `run.summary.main` UI slot with error-boundary fallback, so that external campaign plugins can customize Run Home progress cleanly across REST, MCP, CLI, and Web UI with zero core edits and zero idle cost when disabled. | **Accept:** `PluginApi.registerCampaign(c)` registers `CampaignPlugin`s in `PluginHost.campaigns` (validating `CAMPAIGN_MODE_RE`, throwing `CONFLICT` on duplicate external mode, auto-cleaning on `unload()`, `0` `plugin-breaks.json` entries); `runs.get` runs `pluginHost?.campaigns.get(run.mode)?.summarizeRun(...)` inside bounds validation and error isolation to populate flat `campaignProgress` (`summary`, `metrics <= 24`, `items <= 50`) and `progressSummary`, while built-in `hill_climb`/`goal`/`research` projections live in `packages/control/src/campaigns/progress.ts` so `createControlServer` and `dev:portal` work without `pluginHost`; `Run.mode` accepts `CAMPAIGN_MODE_RE` on Door read outputs while `campaigns.create`/`dry_run` keep built-in `Mode`; `"run.summary.main"` joins `PLUGIN_UI_SLOTS` and `plugin-bridge.ts` (`order: 1000` built-in views overridden by default `order: 100` external plugins matching `campaignMode`, wrapped in shared `PluginErrorBoundary` falling back to built-in or `<GenericRunSummaryFallback>`); internal `run_worker`/`run_advisor` stay `403 FORBIDDEN`; disabled plugins cost `0` processes, timers, tables, and UI bundle bytes. **Parity:** `PluginApi`, `runs.get`, `runs.list` (REST, MCP, CLI, UI). | Owner ask (`2026-12-04`), `REQ-031`, `REQ-043`, [`phases/campaign-run-home.md`](campaign-run-home.md) |
| `REQ-064` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Solo Builder**, I want Run Workspace (`Summary`, `Attempts`, `Results`, `Journal`, `AttemptDiffPanel`), Home `RunList`, and the sidebar to replace hill-climb-only chrome with mode-native views and align error recovery banners inside the main canvas on desktop (`1440px`), mobile (`390px`), Light, Dark, and installed theme plugins without regressing Live trace viewport lock, so that I can scan progress and act on paused/failing runs immediately. | **Accept:** `Summary` renders the winning `run.summary.main` view (Goal checklist + inline segmented bar delegating `> 12` to `M.UtilBar` + distance; Research questions/hypotheses 4-bar certainty ledger + archived/blocked sources + `Read report` via `<Markdown>`; Hill Climb `StepChart` + inline guards/secondary metrics; Custom/Fallback — never `time_s` on non-hill-climb) with `0 LOC` added to `packages/design-system`; `M.KpiStrip` is replaced by a `36px` inline Operational Rail (Direction B, hidden when `tab === "live"` preserving `REQ-056`, `"Noise & "` prefix shown only on `hill_climb`, `run-breakers.ts` untouched at `0 LOC`); non-bootstrap tabs share one `<M.BesideHost>` so `modelError`/`actErr` render inside the main pane with inline `Change model` + `Resume` (and remain visible above `BootstrapView`); `git-sync` and the empty `Attempts` tab hide when `hasRepository === false`; `AttemptDiffPanel` renders per-goal check outcomes on goal attempts and omits `"Promote champion"` on non-hill-climb; `Results` guards `StepChart` to `hill_climb` only; `RunJournalTab` adds the `"research"` writer filter bucket; Home `RunList` and sidebar render `progressSummary`; verified in real browser at `1440×900` & `390×844` in Light, Dark, and `theme-dracula` with `0` console errors and `0px` horizontal overflow. **Parity:** `packages/ui`, `CORE_ACTIONS`. | Owner ask & screenshot (`2026-12-04`), `REQ-040`, `REQ-056`, [`phases/campaign-run-home.md`](campaign-run-home.md) |

### Architectural options compared (Gate 2/3)

| Dimension | Option 1: 7-Block Server-Driven UI AST (`RunOverview`) | Option 2: UI-Slot-Only (`run.summary.main` with no API contract) | **Option 3 (Adopted): Flat Domain Fields on `CORE_ACTIONS` + Unified `run.summary.main` Slot** |
| --- | --- | --- | --- |
| **API / MCP / CLI parity (`REQ-031`)** | Noisy — leaks CSS tones, layout flags, duplicate 60-point arrays, and 4 zero-consumer widget schemas into MCP & OpenAPI; breaks CLI `formatKeyValue` tables. | Broken — MCP and CLI get no Goal, Research, or custom plugin progress. | **100% clean parity** — flat typed domain fields (`goals`, `research`, `guards`, `campaignProgress`, `progressSummary`) render cleanly in MCP, OpenAPI, `thermite status`, and auto-tabled `thermite runs get`. |
| **Plugin authoring & UI craft** | Requires maintaining a 7-block interpreter + Zod AST forever. | Every plugin must hand-write browser ESM UI. | Zero-JS plugins return flat `{ summary, metrics?, items? }` rendered by one `~45 LOC` `<GenericRunSummaryFallback>`; bespoke visualizations register a `run.summary.main` component at `order: 100`. |
| **Override & failure safety** | Built-ins forced into `PluginHost` break `createControlServer` & `put()` conflict rules. | Blank view on plugin crash/unload. | Built-in backend projections always run in Control; built-in UI views sit at `order: 1000` in `run.summary.main`. Plugin crash inside shared `PluginErrorBoundary` degrades cleanly to `order: 1000` built-in or `<GenericRunSummaryFallback>`. |
| **Code & DS footprint** | `~1,990` prod LOC (`~250 LOC` product-specific DS bloat). | `~600` LOC (incomplete surfaces). | **`~810` prod LOC** (`0 LOC` in `packages/design-system`, `0 LOC` in `run-breakers.ts`, `0` speculative blocks). |

### Core Sans-I/O contracts & engine persistence

#### 1. Minimal `CampaignPlugin` & `CampaignProgress` (`packages/core/src/plugin/types.ts`, pure TS)

```ts
export const CAMPAIGN_MODE_RE = /^[a-z][a-z0-9_-]{0,63}$/;
export type CampaignProgressState = "met" | "failing" | "running" | "pending" | "info";

export type CampaignProgressItem = Readonly<{
  id: string;
  label: string;
  state: CampaignProgressState;
  value?: string;
  target?: string;
  detail?: string;
  attemptId?: string;
}>;

export type CampaignProgress = Readonly<{
  summary: string; // 1-line domain readout (capped <= 160 chars)
  metrics?: Readonly<Record<string, number | string | boolean>>; // capped <= 24 keys
  items?: readonly CampaignProgressItem[]; // capped <= 50 items
}>;

export type CampaignSummaryContext = Readonly<{
  run: RunState;
  attempts: readonly AttemptState[];
  activeJobs: readonly JobState[];
  manifest?: Readonly<Record<string, unknown>>;
}>;

export type CampaignPlugin = Readonly<{
  id: string;
  version: string;
  mode: string; // matches CAMPAIGN_MODE_RE
  label: string;
  hasRepository?: boolean;
  summarizeRun(ctx: CampaignSummaryContext): CampaignProgress | Promise<CampaignProgress>;
}>;
```

- **`PluginApi` & `PluginHost` (`packages/core/src/plugin/{types,host}.ts`):**
  - Add `registerCampaign(c: CampaignPlugin): void` on `PluginApi`.
  - In `createPluginHost`, add `campaigns: new Map<string, T.CampaignPlugin>()` to `reg` and register via `if (!CAMPAIGN_MODE_RE.test(c.mode)) throw err("VALIDATION_ERROR", ...); put(reg.campaigns, c.mode, c, "Campaign");`.
  - Unloading a plugin automatically removes its `CampaignPlugin` via `put()`'s `rec.undo` callback. Duplicate external plugins targeting the same mode fail loudly with `CONFLICT`.
- **Bounds & fault isolation (`REQ-033`):** `packages/control/src/campaigns/progress.ts` validates and clamps `summarizeRun()` output (`summary <= 160`, `metrics <= 24` keys, `items <= 50`, bounded string lengths) inside a `try/catch` so a throwing or oversized third-party plugin degrades cleanly to built-in/neutral summary instead of breaking `runs.get` or `runs.list`.

#### 2. Engine & JSONB Event Persistence (`0` New SQL Migrations)

- **`packages/core/src/machine/types.ts` & `packages/core/src/machine/reduce.ts`:**
  - Add optional `goalId?: string` on `JobSpec` (`types.ts:121-123` — automatically inherited by `job.dispatched` in `events.ts:90` and `JobState` in `state.ts:56`).
  - **Propagate `goalId` in `reduce.ts:336-338`** (`job.dispatched`: `const { ..., goalId } = e; ... ...(goalId ? { goalId } : {})`) so in-flight `goal_check` jobs appear in `ControlState.jobs` with their exact `goalId` (enabling live `Measuring` state per goal row).
  - Add optional `details?: Readonly<Record<string, unknown>>` on `Verdict` (`types.ts:63-64`) — generic, Sans-I/O, backwards-compatible with every existing `thermite_events` replay.
- **Goal mode (`packages/control/src/engine/scheduler.ts:1105-1166`, `packages/control/src/engine/judge.ts:206-217`):**
  - In `runGoalAttempt`, pass `goalId: g.id` on `execJob` (`scheduler.ts:1121`) and record a bounded `GoalCheckOutcome` per goal (capped `<= 50`, `detail <= 200` chars): `{ goalId, command, jobOutcome, passed, metric?, op?, target?, actual?, detail? }`.
  - Pass `goalChecks` and `reviewStatus` via `JudgeEvalExtras` into `evalGoal` (`judge.ts:22,206-217`) so `Verdict.details` persists `{ goalChecks, metCount, totalCount, reviewRequired, reviewPassed }` while preserving `metrics.extra` (`verifiersPassed`, `thresholdsPassed`, `reviewPassed`).
  - In `evalGoal` (`judge.ts:216`), set `metricDelta` only when `cm.metricDelta !== undefined` (dropping bogus `+ok`).
  - For legacy runs with `0` attempts or pre-phase attempts lacking `Verdict.details`, `progress.ts` reads `manifest.goals` from `thermite_campaigns.yaml` and emits `"unmeasured"` (or reflects aggregate `verifiersPassed`/`thresholdsPassed`/`reviewPassed` when present) — fixing historical goal runs immediately on upgrade.
- **Research mode (`packages/control/src/engine/scheduler.ts:1167-1227`, `packages/control/src/engine/judge.ts:218-228`):**
  - Choose a session-unique default `attemptId` when `req.attemptId` is omitted (e.g., first session `${runId}:report`, subsequent sessions `${runId}:report:${n}`) so resumed runs do not overwrite prior `ControlState.attempts` entries (`reduce.ts:367-374`).
  - Dispatch `attempt.submitted` (`commitRef: ""`, `summary: "Research synthesis: <topic>"`, `model: turn.provenance`, **omitting `usage`**) **before** the existing `recordUsage(...)` call at `scheduler.ts:1186-1193` so `usage.recorded` (`reduce.ts:486-494`) records tokens/cost **exactly once** onto both `run.usage` and `attempts[aid].usage` (preserving `packages/control/tests/engine-e2e.test.ts:1977-1985`).
  - Dispatch `attempt.judged` using `judge.evaluate` with bounded `JudgeEvalExtras` (`researchDetails`: `archived <= 40` metadata summaries without raw body text, `blocked <= 40` with `reason <= 200`, `verifiedCitations <= 20` with `quote <= 300`, `rejectedCitations <= 20`, `reportRef`) so `Verdict.details.research` stays compact even though `applyJudgedVerdict` (`breakers.ts:132-134`) stores `verdict` on both `attempt.verdict` and `attempt.verdicts[]`.
  - In `evalResearch` (`judge.ts:227`), omit bogus `metricDelta: vq`.
  - Verified reducer safety: `reduce.ts:394-398` does not trigger spurious `auditor`/`strategist` advisors for `mode === "research"` `"pass" | "fail"`, and `attempt.rejudge_requested` (`reduce.ts:403`) safely no-ops on empty `commitRef`.
- **Control projection & `handlers.ts` fixes (`packages/control/src/campaigns/progress.ts`, `packages/control/src/door/handlers.ts:302-327,748-875,1200-1248,1571-1613`):**
  - `toRun()` (`handlers.ts:762-808`): compute `const hasPrimaryMetric = mode === "hill_climb" || manifest?.scoreExplicit === true;`. Emit `metricName`, `metricDirection`, `baselineMetric`, `championMetric`, `championDeltaPct`, and `sparkline` **only** when `hasPrimaryMetric === true` (and gate `metricDelta` in `attempts.list` `:1603` on `hasPrimaryMetric`, fixing both new and legacy Goal/Research runs with `0` edits in `yaml.ts`).
  - `toRun()` attaches flat `progressSummary` (≤160 chars), `hasRepository` (`false` for `research` without `repo` or plugin `hasRepository === false`), and `goalSummary` (`{ met, total, failing, measuring, reviewPending? }` for Goal runs) via `summarizeRunProgress(...)` in `progress.ts` (`0` extra DB queries).
  - `runs.get` (`handlers.ts:1200-1248`): attaches flat `objective`, `scoreMinEffect`, `guards` (≤20), `secondaryMetrics` (≤20), `goals` (≤50), `research` (joining `RunState.hypotheses`, latest `Verdict.details.research`, `manifest.{topic,questions,seeds}`, and one indexed `kb_items` query for `run_id = runId AND slot = 'records' AND kind IN ('source','doc')` to resolve `reportItemId` and per-source `kbItemId`), and `campaignProgress` (when `pluginHost?.campaigns.get(run.mode)` is registered).
  - `attempts.list` (`handlers.ts:1571-1613`): attaches bounded `extraMetrics` (≤32 finite numbers from `a.verdict?.metrics?.extra`) and typed `goalChecks` (≤50 from `a.verdict?.details?.goalChecks`).

#### 3. Unified Mode-Scoped UI Slot (`run.summary.main`) & Fallback Chain

- **`packages/core/src/plugin/manifest.ts:4-12`:** Add `"run.summary.main"` to `PLUGIN_UI_SLOTS` (1 line).
- **`packages/ui/src/app/plugin-bridge.ts` (`~25 LOC`):**
  - Extend `PluginSlotName` (`:16`) and the `emit()` loop (`:62`) with `"run.summary.main"`.
  - Add optional `campaignMode?: string` on `SlotMeta` (`:19`).
  - Add optional `runContext?: PluginRunSlotContext` on `PluginSlotContext` (`:18`) using public `./api.ts` types only (zero `RunView` internal leaks, zero `onInspect` custom protocol):
    ```ts
    export type PluginRunSlotContext = Readonly<{
      run: Api.RunDetail;
      attempts: readonly Api.AttemptSummary[];
      openNeeds: readonly Api.NeedSummary[];
      selectedAttemptId?: string;
      onSelectAttempt: (attemptId: string) => void;
      onRefresh: () => void;
    }>;
    ```
  - Extract and export `PluginErrorBoundary` from `packages/ui/src/App.tsx:191-207` adding optional `fallback?: ReactNode` so both `App.tsx` and `RunView.tsx` share one boundary component.
- **Built-in registration & deterministic fallback (`packages/ui/src/app/RunSummaryViews.tsx`):**
  - Built-in views for `"hill_climb"`, `"goal"`, and `"research"` register into `run.summary.main` at `order: 1000` (`pluginName: "thermite-core"`).
  - External plugins register `slot: "run.summary.main"` with `campaignMode` at default `order: 100` (existing `slotMap` sort at `plugin-bridge.ts:58-60` gives them precedence automatically and `unregisterPlugin(name)` reverts cleanly on disable).
  - **1-of-1 selection & fallback chain in `RunView.tsx`:**
    1. Highest-priority registered `run.summary.main` slot matching `campaignMode === run.mode` (an enabled external plugin at `order: 100` beats the `order: 1000` built-in).
    2. Wrapped in `<PluginErrorBoundary fallback={fallbackNode}>` — if an external plugin overriding a built-in mode throws, `fallbackNode` renders the `order: 1000` built-in view alongside a compact `Retry plugin` banner; if a custom-mode plugin throws or ships `0` frontend JS, `fallbackNode` renders `<GenericRunSummaryFallback>` (`~45 LOC`: `campaignProgress.summary` / `objective`, flat `metrics` via `M.Facts`, flat `items` list, and `M.ShareBar` over verdicts — never `time_s`).

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

Zero new actions, zero changes to `plugins.list`, and zero new non-action routes in `REST_NON_ACTION_ALLOWLIST` (`packages/control/src/door/rest.ts:122-267`):

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Change in this phase | Idempotent? |
| --- | --- | --- | --- | --- |
| `runs.get` *(existing)* | `GET /v1/runs/:runId` · `runs_get` · `thermite runs get` | `runs:read` *(run/campaign scoped)* | Add flat bounded `objective?`, `scoreMinEffect?`, `guards?`, `secondaryMetrics?`, `goals?`, `research?`, `campaignProgress?` (+ inherited `Run` fields); gate all 6 hill-climb scalar fields on `hasPrimaryMetric`; accept `CAMPAIGN_MODE_RE` on `Run.mode` output | Yes |
| `runs.list` *(existing)* | `GET /v1/runs` · `runs_list` · `thermite runs list` (`thermite status`) | `runs:read` *(campaign scoped)* | Add flat `progressSummary?`, `hasRepository?`, `goalSummary?`; gate all 6 hill-climb scalar fields on `hasPrimaryMetric`; surface `progressSummary` in `thermite status` (`ergonomic.ts:228`) | Yes |
| `attempts.list` *(existing)* | `GET /v1/runs/:runId/attempts` · `attempts_list` · `thermite attempts list` | `runs:read` *(run/campaign scoped)* | Add bounded `extraMetrics?` (`<= 32`) and typed `goalChecks?` (`<= 50`); gate `metricDelta` on `hasPrimaryMetric` | Yes |

- **Agent wall check:** Internal `run_worker` and `run_advisor` principals hold zero Door tokens and remain unconditionally denied (`403 FORBIDDEN`) by `isInternalPrincipal` (`packages/core/src/policy/evaluate.ts:48-49`) and `assertNotInternalCaller` (`packages/control/src/auth/index.ts:273`, invoked at `packages/control/src/door/rest.ts:520,640`). `CampaignPlugin.summarizeRun` is read-only and never touches Judge code or worktrees. Static plugin ESM bundles served at `/v1/plugins/<name>/ui.js` keep explicit `{ auth: "public" }` (`scripts/checks/boundaries.mjs:647-705`), while all run data flows strictly through `CORE_ACTIONS` under `PolicyGrant` (`viewer`, `operator`, `autonomous_delegate`, `owner`).

### UX & IA check (Gate 4)

#### 1. Core Run Chrome vs. Campaign Main Area Boundary

| Layer | Owner | Behavior & Subtraction Rules |
| --- | --- | --- |
| **Run Header (`M.WorkbenchBar`)** | **Core** | Breadcrumb, Run Title + Status (`M.Status`), Model selector, `git-sync` popover *(hidden when `run.hasRepository === false`)*, `Live` switch, `Pause`/`Resume`, `Explorer`, `Steer` (primary CTA), `Close`. |
| **Workspace Subbar (`M.WorkbenchSubbar`)** | **Core** | Underline tabs: `Summary`, `Live trace`, `Attempts` *(hidden when `run.hasRepository === false`, since Research sources/citations live on `Summary`)*, `Results`, `Journal` + right-aligned `Inspector` toggle. |
| **Operational Rail (`36px`, Direction B)** | **Core** *(inline in `RunView.tsx`, `0 LOC` DS)* | Replaces 5-cell `M.KpiStrip` (`RunView.tsx:2339-2393`, hidden when `tab === "live"` to preserve `REQ-056` viewport lock): single slim `36px` bar showing `Lanes/Host · Breakers` (`"Noise & Breakers"` on `hill_climb` only; `"Breakers"` otherwise, keeping existing `run-breakers.ts` untouched) `· Usage & Cost`. |
| **Alerts & `Needs you` Zone** | **Core** | Non-bootstrap tabs consolidate under ONE `<M.BesideHost panel={inspectorPanel}>` so `modelError`/`actErr` render inside the main pane (never spanning across the right Inspector) — scrollable above Campaign Main Area on `Summary` with inline `Change model` + `Resume` (when paused), `shrink-0` on other tabs, and preserved above `BootstrapView`. |
| **Campaign Main Area (`run.summary.main`)** | **Built-in (`order: 1000`) or Plugin (`order: 100`)** | Replaces `<M.StepChart>` 1-for-1 on `Summary`. Flat `1px` hairlines inside `rounded-md border bg-card`, zero nested cards, zero pill soup, zero second side panel, wrapped in shared `PluginErrorBoundary`. |
| **Recent Activity / Lineage** | **Core + mode label** | Hill Climb: `Champion lineage & recent attempts` (`Delta`). Goal: `Recent attempts` (`Goals met`, e.g. `3/5`, no `%` delta). Research: omitted (`Archived sources & citations` renders inside the Research summary view). |
| **Right `BesidePanel` Inspector** | **Core** | Keeps existing 3-tab structure (`Live trace`, `Diff`, `Steer & rules`; `Diff`-only on `tab === "live"` per `REQ-055`). `AttemptDiffPanel` adds a compact per-goal check breakdown (`~15 LOC`) for goal attempts and hides `"Promote champion"` on non-hill-climb modes. |

#### 2. Four Mandatory Gate 4 IA Questions ([`process.md`](../../process.md) §3)

1. **Placement (Core Nav + Bounded Plugin UI Slot Sync):**
   - Strictly inside existing **`Campaigns`** › Run Workspace (`Summary`, with compact `progressSummary` on `Home`/`Campaigns` `RunList` and sidebar, `StepChart` guard on `Results`, and `"research"` filter bucket on `Journal`). Zero 6th core nav item.
   - Adds **1 strictly mode-scoped, 1-of-1 exclusive** plugin UI slot — **`run.summary.main`** — bringing the documented bounded slot registry in `design-plan.md:101-108`, `process.md:84-90,93,143`, and `AGENTS.md:45` from `6` to **`8` slots** (reconciling the already-shipped `compute.add_machine` slot from P2P Runners + `run.summary.main`).
2. **Clutter & Subtraction:**
   - **Subtracted in `goal`:** Removes `time_s (lower is better)` `StepChart`, `Champion` KPI, `Champion lineage` heading, bogus `+1.0%` `Delta`, fake sparklines, `"Promote champion"` button on diff, and `"Noise & "` label.
   - **Subtracted in `research`:** Removes `StepChart`, `Champion` KPI, empty `Attempts` tab & `AttemptsGridCard`, `"Noise & "` label, and repo-less `git-sync` popover.
   - **Subtracted across all modes (Direction B):** Replaces the 5-cell `KpiStrip` (`76–210px`) with one `36px` inline Operational Rail, reclaiming `~40px` desktop / `~150px` mobile and eliminating duplicate headline numbers.
3. **One Home, One Word:**
   - **One home:** Campaign progress lives on **Run Workspace › `Summary`** (projected in 1 line on `RunList`, sidebar, and `thermite status`). Attempt diffs & per-goal checks live in **`BesidePanel` › `Diff`**. Research Markdown report opens via inline `Read report` (`<Markdown>` via `kb.item_get`). Raw KB records live in **`Journal` / `Knowledge`**; event forensics in **`Explorer`**.
   - **One word:**

     | Concept | Locked Vocabulary | Scope | Retired / Banned Leakage |
     | --- | --- | --- | --- |
     | Hill-climb optimum & history | `Champion`, `Champion lineage`, `Baseline`, `Noise & Breakers` | `hill_climb` only | Showing `Champion` / `time_s` / `Noise` on `goal` or `research` |
     | Goal progress & statuses | `Goal`, `Target`, `Distance`, `Met` (`met`) / `Failing` (`failing`) / `Measuring` (`measuring`) / `Review` (`pending_validation`) / `Pending` (`unmeasured`) | `goal` | `+1.0%` delta, fake sparklines, `0 promoted` on passing goals |
     | Research evidence & statuses | `Topic`, `Question`, `Hypothesis`, `Certainty`, `Verified quote`, `Archived source`, `Report` | `research` | `No attempts recorded`, `Champion commit`, empty `Attempts` tab |
     | Breaker state | Existing `run-breakers.ts` (`Tripped` on error loops, `Paused` on one-shot blocks) | All modes | Hardcoded `"Noise & "` on non-hill-climb runs |

4. **Empty, Active, Dense, and Error States (`1440px` & `390px`, Light, Dark & Theme Plugins):**
   - **Empty (`0` attempts):** Never shows `"No measured attempts yet"` with `time_s`. Goal lists configured `goals[]` as `Pending` with exact targets; Research lists `Topic`, `Questions`, and queued `Seeds`; Hill Climb shows configured metric/direction & guards (`Awaiting baseline`).
   - **Active:** Goal shows `3 / 5 goals met` + inline segmented bar (`<= 12` segments, delegating `> 12` to `M.UtilBar`) + current/target/distance + clickable attempt `#N`; Research shows questions, hypotheses with inline 4-bar certainty meter, verified/rejected quote counts, archived/blocked sources, and `Read report` (`<Markdown>`); Hill Climb shows `StepChart` + inline guard/secondary strip.
   - **Dense (`14+` goals, `15+` sources, long names):** `min-w-0 truncate` + full tooltips; segmented bar delegates to `M.UtilBar` above `12` goals; compact underline filter `All | Remaining | Met` appears only when `goals.length > 6`; `390px` mobile rows fold cleanly into 2 lines with `0px` horizontal overflow.
   - **Error / Paused (screenshot scenario):** `M.Wrong` banner renders inside the main `<M.BesideHost>` pane above Campaign Main Area with inline `Change model` + `Resume` buttons; Operational Rail shows `Breakers: Tripped` (from untouched `run-breakers.ts`); configured goals/questions remain visible directly below.
   - **Mockup verification:** [`docs/plan/v1/mockups/_completed/campaign-run-home.html`](../../mockups/_completed/campaign-run-home.html) verifies Light, Dark, and Dracula tokens at `1440×900` and `390×844` across Goal, Deep Research, Hill Climb, Custom Plugin (`Custom UI (run.summary.main)` | `Generic Fallback (0 JS)` | `ErrorBoundary → Fallback`), Direction A vs. B, and all 5 states.

### Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/{plugin/types.ts,plugin/host.ts,plugin/manifest.ts,machine/types.ts,machine/reduce.ts,api/actions.ts}` | `CampaignPlugin`, flat `CampaignProgress`, `CAMPAIGN_MODE_RE`, `registerCampaign` on `PluginApi`/`PluginHost`; `"run.summary.main"` on `PLUGIN_UI_SLOTS`; `JobSpec.goalId` (+ propagation in `reduce.ts:336-338`) & `Verdict.details`; extend `runs.list`, `runs.get`, `attempts.list` schemas (`0` `plugins.list` edits) | `~110` |
| `packages/control/src/{campaigns/progress.ts,engine/scheduler.ts,engine/judge.ts,door/handlers.ts}` | Single pure `campaigns/progress.ts` for built-in `hill_climb`/`goal`/`research` projections + bounded `pluginHost?.campaigns.get(mode)` dispatch (`0` `runtime.ts` edits, `0` `yaml.ts` edits); `goalId` + bounded `Verdict.details` in `runGoalAttempt`/`evalGoal`/`runResearchSession`/`evalResearch` (single-counted research usage, session-unique `aid`, omit bogus `metricDelta`); gate all 6 hill-climb scalar fields in `toRun()` and `metricDelta` in `attempts.list`, add indexed `kb_items` report lookup in `runs.get` | `~280` |
| `packages/cli/src/ergonomic.ts` | Add `progressSummary` column to `thermite status` Runs table (`:228`) | `~5` |
| `packages/design-system/` | **Unchanged (`0 LOC`)** — keep `@iammrduncan/magnesium` 100% product-agnostic | `0` |
| `packages/ui/src/{app/plugin-bridge.ts,App.tsx,app/RunSummaryViews.tsx,app/RunView.tsx,app/ui.tsx,app/api.ts}` | Wire `run.summary.main` + `campaignMode?` + `runContext?` on `plugin-bridge.ts` (`~25 LOC`) and extract shared `PluginErrorBoundary` with `fallback?` from `App.tsx:191-207` (`~10 LOC`); `RunSummaryViews.tsx` (`~265 LOC`: built-in `goal`, `research` + `Read report` `<Markdown>`, `hill_climb` at `order: 1000`, `~45 LOC` `<GenericRunSummaryFallback>`, inline ~18 LOC segmented bar delegating `>12` to `M.UtilBar`, ~12 LOC certainty bars); `RunView.tsx` (`~95 LOC` net: inline ~25 LOC `36px` Operational Rail keeping `tab !== "live"` & `"Noise & "` hill-climb-only, consolidate `<M.BesideHost>` + inline `Resume` on `modelError`, mount `run.summary.main`, hide repo-less `git-sync` & empty `Attempts` tab, per-goal breakdown in `AttemptDiffPanel`, guard `Results` `StepChart`, 4-line `"research"` bucket in `RunJournalTab`); `ui.tsx` + `api.ts` (`~20 LOC`: `progressSummary` in sidebar & `RunList`); `0 LOC` in `run-breakers.ts`, `package.json`, `index.css` | `~415` |
| **Production Subtotal** *(bound `<= 1,050`)* | | **`~810`** |
| `packages/core/tests/campaign-progress.test.ts` | Sans-I/O `registerCampaign` load/conflict/unload, `CAMPAIGN_MODE_RE`, `"run.summary.main"` manifest check, `JobSpec.goalId` reducer propagation & `Verdict.details` replay backwards-compatibility | `~120` |
| `packages/control/tests/campaign-run-home.test.ts` | Goal per-goal persistence + `REQ-013` states; Research durable verdict + single-counted `run.usage` + `hypotheses` + `reportItemId`; Hill Climb guards/secondary metrics; `hasPrimaryMetric` gating on all 6 scalar fields + legacy fallback; custom `CampaignPlugin` override/unload + bounds clamping; REST/MCP/CLI (`thermite status` + `runs get`) parity; `PolicyGrant` scoping & `run_worker`/`run_advisor` `403` | `~310` |
| `scripts/checks/campaign-run-home.playwright.mjs` *(outside `packages/*/tests/` so `npm test` stays Node-only)* | Real browser verification at `1440×900` & `390×844` in Light, Dark, and `theme-dracula`: Goal (empty, active, dense 14 goals, paused-on-error), Research (hypotheses, sources, `Read report`), Hill Climb (parity + guards), `Live trace` `REQ-056` viewport lock, and Custom Plugin (`run.summary.main`, 0-JS fallback, `PluginErrorBoundary` recovery) | `~220` |
| **Test Subtotal** *(bound `<= 800`)* | | **`~650`** |

- **Schema / migrations:** `None (0 new SQL migrations)`. All new fields persist inside existing JSONB columns (`thermite_events.payload`, `thermite_projections.data`) and existing `thermite_campaigns.yaml` / `kb_items`.
- **Not in this phase:**
  - Full custom campaign execution / scheduler loop plugin API (`runAttempt` hooks for external execution engines).
  - Multi-round dynamic LLM research planner rewriting `runtime.ts:1678-1685`.
  - Multi-goal creator wizard overhaul in `CampaignsView.tsx`, full `Results` Goal Verification Matrix rewrite, `Journal` Markdown rewrite, `BesidePanel` 4-mode custom inspector protocol (`onInspect`), or Home `RunList` segmented goal bar.
  - Mandatory baseline pre-run job before Attempt #1 in Goal mode.
- **Cut order if LOC bound is pressured (up to `~110 LOC` cuttable without compromising the core fix):**
  1. Defer Goal `All | Remaining | Met` inline filter for `> 6` goals (`~30 LOC`).
  2. Defer `AttemptDiffPanel` per-goal check breakdown (`~25 LOC`; per-goal checks stay on `Summary` and `attempts.list`).
  3. Defer Home `RunList` / sidebar `progressSummary` text update (`~20 LOC`; keep `runs.list` + `thermite status` parity).
  4. Defer inline `Read report` `<Markdown>` drawer on `Summary` in favor of linking directly to the KB item (`~35 LOC`).
  - **Never cut:** `handlers.ts` `hasPrimaryMetric` gating of all 6 scalar fields + `evalGoal`/`evalResearch` `metricDelta` fix; `JobSpec.goalId` propagation in `reduce.ts`; single-counted Research `attempt.submitted`/`attempt.judged` with bounded `Verdict.details`; `packages/control/src/campaigns/progress.ts` + `PluginApi.registerCampaign`; unified `run.summary.main` slot (`order: 1000` built-ins + `order: 100` plugin override) inside shared `PluginErrorBoundary` + `<GenericRunSummaryFallback>`; Direction B `36px` Operational Rail (preserving `REQ-056` on `Live trace`); consolidated `<M.BesideHost>` moving `modelError`/`actErr` inside the main pane with inline `Resume`; `0 LOC` in `packages/design-system` & `run-breakers.ts`; and `6 → 8` slot governance doc sync.

---

## 4. Checklist (Gate 6)

**M1. Core logic / contract**
- [x] Pure Sans-I/O tests (`packages/core/tests/campaign-progress.test.ts`, `packages/core/tests/machine.test.ts`, `packages/core/tests/plugin.test.ts`) pass in `< 1s`: `registerCampaign` load/conflict/unload, `"run.summary.main"` manifest parsing, `JobSpec.goalId` propagation in `reduce.ts:336-338`, and backwards-compatible replay of legacy events without `goalId` or `Verdict.details`.
- [x] Control engine, Door & CLI parity tests (`packages/control/tests/campaign-run-home.test.ts`, `packages/control/tests/engine-e2e.test.ts`, `packages/control/tests/api-parity-security.test.ts`, `packages/control/tests/portal.test.ts`, `packages/cli/tests/cli.test.ts`) pass: Goal persists bounded per-goal outcomes (`REQ-013`); Research persists bounded durable verdict without double-counting `run.usage` and exposes `hypotheses` + `reportItemId`; Hill Climb exposes guards & secondary metrics; non-hill-climb runs never emit `time_s`, `sparkline`, or bogus `metricDelta`; custom `CampaignPlugin` overrides progress cleanly and reverts on unload; REST, MCP, CLI (`thermite status` + `thermite runs get`), and `ThermiteClient` agree; `run_worker`/`run_advisor` receive `403 FORBIDDEN`.

**M2. Integration, UI & docs**
- [x] Real browser check (`node scripts/checks/campaign-run-home.playwright.mjs`) passes at `1440×900` & `390×844` in Light, Dark, and `theme-dracula`:
  - `0` console errors, `0` page errors, `0` failed requests, `0px` horizontal overflow.
  - Paused-on-error Goal run shows `M.Wrong` banner inside the main `<M.BesideHost>` pane with inline `Change model` + `Resume`, `Breakers: Tripped` in the `36px` Operational Rail, and all configured goals directly below (zero `time_s` chart).
  - Active/Dense Goal (`14` goals) renders segmented bar → `M.UtilBar` transition and per-goal checks in `AttemptDiffPanel`.
  - Deep Research renders questions, hypotheses certainty bars, verified/rejected quotes, archived/blocked sources, `Read report` Markdown, hides repo-less `git-sync` and empty `Attempts` tab, and filters `"research"` in `Journal`.
  - Hill Climb keeps full `StepChart` parity + inline guards; `Live trace` preserves `REQ-056` viewport lock (`scrollHeight <= innerHeight`).
  - Custom campaign plugin verifies `run.summary.main` override, `0`-JS `<GenericRunSummaryFallback>`, `PluginErrorBoundary` crash fallback, and `0` DOM / `0 KB` when disabled.
- [x] All local checks pass: `npm run check -- --all` (`typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `test`, `build:ui`), `node scripts/checks/public.mjs --untracked` (`0` hits), and `node --experimental-strip-types scripts/generate-api-docs.mjs --check`.
- [x] Docs & attribution updated in the same commit: regenerate `docs/reference/api-mcp-cli.md` via `npm run docs:generate`, sync bounded plugin UI slot count (`6 → 8`: adding `compute.add_machine` and mode-scoped `run.summary.main`) in [`docs/plan/v1/design-plan.md`](../../design-plan.md) §3, [`docs/plan/v1/process.md`](../../process.md) §3–§4, and `AGENTS.md`, update `plugins/README.md` (`CampaignPlugin` + `run.summary.main`), update [`CREDITS.md`](../../../../../CREDITS.md) (Backstage New Frontend System & VS Code Custom Views [docs only]; `Streamdown` is already credited at `CREDITS.md:55,314`), and add `REQ-062`–`REQ-064` to [`requirements.md`](../../requirements.md).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Open a real Goal campaign run (at 0 attempts / paused-on-error and mid-run with partial goals met) in Light, Dark, and `theme-dracula` at desktop and mobile (`390px`): confirm goals, current vs. target distances, and recovery actions are immediately clear without hill-climb chrome.
- [ ] Open a real Deep Research run and a real Hill Climb run: verify Research shows questions, hypotheses certainty, verified quotes, archived sources, and readable Markdown report (no `time_s` chart, no empty `Attempts` tab); verify Hill Climb keeps full chart/lineage/diff ergonomics plus guards and `Live trace` viewport lock.
- [ ] Enable and disable a sample third-party campaign plugin using `run.summary.main` (and trigger a render throw): verify custom view mounts only on matching runs, degrades cleanly on error, and leaves zero UI chrome when disabled.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Locked)

*Post-review simplification note (`2026-12-04`): Following adversarial engineering review against `decisions.md` §1, `AGENTS.md`, and live post-`6620aa7a` code, all 7 locked owner decisions below are preserved while cutting `~1,180` speculative LOC (`~1,990 → ~810` prod LOC): the 7-block server-driven UI AST (`RunOverviewBlock[]`, dead `kpis[]`, `activity{}`) is replaced by flat typed domain fields on `CORE_ACTIONS` (`goals`, `research`, `guards`, `campaignProgress`, `progressSummary`), built-in UI views dogfood the single `run.summary.main` slot (`order: 1000` vs. plugin `order: 100`) with one `~45 LOC` `<GenericRunSummaryFallback>`, `packages/design-system` drops to `0 LOC`, `run-breakers.ts` stays at `0 LOC`, `plugins.list` stays unchanged, and provisional REQs move to `REQ-062`–`REQ-064` to avoid colliding with `edit-existing-run.md` (`REQ-058`–`REQ-061`).*

1. **Run Home top layout — Direction A (`Mode-Adapted 4-Cell KPI Strip`) vs. Direction B (`Slim 36px Operational Rail + Unified Campaign Hero Canvas`)?**  
   *Locked (`2026-12-04`):* **Direction B (Slim `36px` Operational Rail + Unified Campaign Hero Canvas)** — eliminates duplicate headline numbers, reclaims `~150px` on `390px` mobile so Error Banners + Goal Checklists land above the fold, and composes existing Magnesium tokens directly in `RunView.tsx` (`0 LOC` in `packages/design-system`, hidden on `tab === "live"` to preserve `REQ-056`).
2. **Extensibility model — Flat Domain Contract + Unified Mode-Scoped `run.summary.main` UI Slot vs. Declarative-Only?**  
   *Locked (`2026-12-04`, simplified post-review):* **Flat Domain Progress (`PluginApi.registerCampaign` → `campaignProgress` on `runs.get`) + Unified Mode-Scoped `run.summary.main` Slot** — gives 100% REST/MCP/CLI parity and `0`-JS fallback (`<GenericRunSummaryFallback>`) for simple plugins while letting specialized plugins override `run.summary.main` at `order: 100` (over built-in `order: 1000` views) inside shared `PluginErrorBoundary`, without a 7-block server-driven UI widget AST.
3. **`CORE_ACTIONS` exposure — Embed domain progress in `runs.get` / `runs.list`, or add a separate `runs.overview` action?**  
   *Locked (`2026-12-04`):* **Embed flat bounded domain progress directly in `runs.get` (plus `progressSummary` / `hasRepository` / `goalSummary` in `runs.list` and `extraMetrics` / `goalChecks` in `attempts.list`) without adding a redundant action** — avoids a second HTTP round-trip and upgrades all existing REST, MCP, and CLI callers (`thermite status`, auto-tabled `thermite runs get`) automatically.
4. **Custom campaign mode slugs scope — Accept plugin-registered custom mode slugs in `PluginHost` / `runs.get` / `run.summary.main` now, or restrict `campaigns.create` to built-in modes until full execution hooks exist?**  
   *Locked (`2026-12-04`):* **Allow `CampaignPlugin` registration for any valid mode slug (`CAMPAIGN_MODE_RE`) in `PluginHost`, Door read schemas (`Run.mode`), and `run.summary.main` now (including overriding a built-in mode cleanly without `CONFLICT`), while keeping `campaigns.create` / `campaigns.dry_run` limited to built-in modes (`hill_climb`, `goal`, `research`) until a follow-up phase adds full execution/scheduler hooks.**
5. **Goal pre-attempt readings — Show manifest goals immediately as `Pending` (`unmeasured`) until Attempt #1 runs, or execute an automatic baseline goal-check job before Attempt #1?**  
   *Locked (`2026-12-04`):* **Show all configured manifest goals immediately as `Pending` (`unmeasured`) with their targets/commands (which also fixes historical and paused runs with zero runner wait), and defer optional pre-attempt baseline goal evaluation to a follow-up.**
6. **Research `Attempts` tab & `git-sync` header chrome — Hide `git-sync` and empty `Attempts` tab when `hasRepository === false`?**  
   *Locked (`2026-12-04`):* **Hide `git-sync` and hide the empty `Attempts` tab whenever `hasRepository === false`** (Research archived sources & citations live directly on `Summary` — zero duplicate `Sources` tab).
7. **Bounded Plugin UI Slot governance update — Approve updating `design-plan.md` §3, `process.md` §3–§4 (Red Line #1), and `AGENTS.md` Tenet #2 from `6` to `8` named slots (`+ compute.add_machine` already shipped + mode-scoped 1-of-1 `run.summary.main`)?**  
   *Locked (`2026-12-04`):* **Yes** — restores 1:1 accuracy between governance docs and `packages/core/src/plugin/manifest.ts` while preserving strict per-slot caps and zero arbitrary plugin chrome.

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `owner` · Date: `2026-12-04` · Decisions locked: All 7 defaults accepted (Direction B `36px` rail + unified hero canvas; flat domain progress on `CORE_ACTIONS` + unified mode-scoped 1-of-1 `run.summary.main` slot; embedded progress in `runs.get`/`runs.list`/`attempts.list`; open `CAMPAIGN_MODE_RE` plugin registration; `Pending` manifest goals pre-attempt; hide repo-less `git-sync` & empty `Attempts` tab; `6 → 8` bounded UI slots doc sync; simplified post-review `<= 1,050` prod LOC with `0 LOC` in `packages/design-system`).

---

## What the build changed

- **Plan vs. built deltas:** Shipped all 7 locked Gate 5 decisions with `0` SQL migrations, `0 LOC` in `packages/design-system/`, `0 LOC` in `packages/ui/src/app/run-breakers.ts`, `0 LOC` in `packages/ui/{package.json,src/index.css}`, and `0` `campaign-run-home` edits to `yaml.ts`, `runtime.ts`, or `plugins.list`. Also synced `docs/plan/v1/phases/_template.md:46` (`6 → 8` named plugin UI slots) alongside `design-plan.md`, `process.md`, and `AGENTS.md`, fixed a stale internal anchor in `CREDITS.md`, and fixed 9 concrete edge cases caught during real Chromium testing and independent Gate 6 audit:
  - UI navigation & diff guards in `RunView.tsx` (reset `tab` to `"summary"` and close mobile Inspector on `runId` change; guard `getAttemptDiff` against stale runs and repo-less runs).
  - Control plugin fault isolation (`pluginProgressResolved` in `progress.ts` + `handlers.ts` preventing double-invocation of throwing `CampaignPlugin`s, plus explicit comments on intentional `catch` blocks).
  - Live-app UI fixes caught by pixel inspection (`hasRev` using `Boolean(run.goalSummary?.reviewPending)` so non-review Goal runs do not display `"Review panel: Pending"`; `goalDist` evaluating `passGuard(g.actual, g.op, g.target)` so `pending_validation` `<=` targets report `-14 under` instead of `+14 over`; `hypVis` checking `h.oscillating` and `h.status === "stalled"` before `latestDecision` and excluding them from the `supported` hero count; wrapping `M.Wrong` CTA buttons in `flex w-full flex-wrap items-center gap-2 sm:w-auto` for `390px` mobile without touching `packages/design-system/`; plus `sm:text-right` on wrapped targets and `Passed / target exit 0` row copy).
- **Actual LOC vs. bound:** `1,737 / 1,050 prod LOC` (`packages/core` `+135 <= 150`, `packages/control` `+682`, `packages/cli` `+0` net / `1` line edited `<= 10`, `packages/design-system` `0 = 0`, `packages/ui` `+920`) and `1,839 / 800 test LOC` (`packages/core/tests` `334`, `packages/control/tests` `746`, `packages/cli/tests` `+1`, `scripts/checks/campaign-run-home.playwright.mjs` `758`). Formatted LOC exceeded the initial rough estimate due to Biome 100-column multi-line JSX expansion in `RunSummaryViews.tsx` (`796` formatted lines from `~435` logical lines), explicit typed projection and clamping logic in `packages/control/src/campaigns/progress.ts` (`472` lines), and full 6-matrix (`1440×900` & `390×844` × Light/Dark/Dracula) Playwright + contract regression suites — with zero speculative layers, zero dead code, and `0` findings from `structure_lint.mjs`.
- **Verification run (all passed post-fix):** `npm run check -- --all` (`typecheck` 17/17, Biome `lint` 452 files, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `454/454` tests across `53` suites, `build:ui`), `node scripts/checks/public.mjs --untracked` (`0` hits), `node --experimental-strip-types scripts/generate-api-docs.mjs --check`, `bash -n setup.sh deploy/thermite && sh -n join.sh`, `campaign-run-home.playwright.mjs`, `agent-thread.playwright.mjs`, and visual inspection of 9 rebuilt live-app PNG screenshots across `1440×900` and `390×844` in Light, Dark, and `theme-dracula`.
- **Not tested / follow-ups:**
  - Owner **Human checks** (3 items above) remain pending before `git mv` to `docs/plan/v1/phases/_completed/campaign-run-home.md` and moving `REQ-062`–`REQ-064` to `Verified`.
  - Real PostgreSQL 18 + NATS JetStream CI smoke has not run locally (`npm test` ran against in-process PGlite).
  - Concurrent working-tree script `scripts/checks/edit-existing-run.playwright.mjs:771-776` still asserts the pre-Direction-B `kpi-expanded-strip` / `btn-kpi-collapse` / `kpi-compact-bar` selectors replaced by `run-ops-rail` (left untouched per scope; update when reconciling `edit-existing-run`).
