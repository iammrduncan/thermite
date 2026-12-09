# Edit Existing Run: In-Place Campaign Editing, Judge Epochs & Paused-Run Recovery

**Track:** `Feature / Plugin`  
**Status:** `Completed & Verified (2026-12-09)` *(Built 2026-12-04; deployed & archived 2026-12-09)*  
**Intake (Gate 1):** Owner ask (`2026-12-04`) · GitHub Issue `#TBD` *(link before Gate 5 sign-off per `process.md:57`)* · Requirements `REQ-058`–`REQ-061` *(drafted in §3 below for [`requirements.md`](../../requirements.md) §5.13 on Gate 5 sign-off; starts at `REQ-058` to avoid colliding with [`agent-thread.md`](agent-thread.md)'s `REQ-055`–`REQ-057`)* · Wave / Goal `v1.0 / Post-MVP Core`  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/_completed/edit-existing-run.html`](../../mockups/_completed/edit-existing-run.html) *(interactive offline Light & Dark mockup at `1440×900` / `390×844` — ready for Gate 5 review)* · **LOC bound:** `<= 2,150` prod LOC (`core <= 480`, `control <= 680`, `cli <= 140`, `design-system <= 30`, `ui <= 820`) + `<= 1,100` test LOC

- **Per-run event-sourced campaign editing with full surface parity (`CORE_ACTIONS` `55 → 57`):** Inspect and edit an active or paused run's effective campaign manifest (`editable_paths`, commands, score, goals, guards, limits, knowledge scope, compute allocation, git auto-sync, models) via `runs.get_campaign`, `runs.update_campaign`, `thermite edit <runId>`, policy-filtered MCP, and the Run Workspace `Config` slide-over sheet — stored strictly per run in `RunState` / `thermite_events` (`0` new SQL migrations; lazy fallback to `thermite_campaigns.yaml` for pre-existing runs) with `expectedRevision` optimistic locking (`409 CONFLICT`) and `dryRun` classified diff preview.
- **4-tier mutability model preserving "Agents Never Judge" & comparability:** Pure Sans-I/O `classifyCampaignDiff` (`@thermite/core/campaign`) separates Tier 1 hot runtime knobs, Tier 2 safe execution scope (`editable_paths`, objective, timeouts, observational metrics — zero comparability break, 2-click `Save & resume` recovery on paused `trial_err` runs), Tier 3 judge/evaluation contract edits (`build`, `run`, `check`, `score.{metric,direction}`, `goals`, `guards`, `cases`, `device` — bumps `judgeEpoch`, re-materializes read-only `createJudgeSnapshot` outside worktrees, carries forward champion code while clearing epoch-scoped champion status, runs a Judge-only Epoch Baseline + optional 3-block A/A calibration before accepting Epoch `E+1` candidates, and gates on `runs:edit_judge`), and Tier 4 immutable identity (`mode`, `repo`, `campaignId` → `Clone as new run`), while internal `run_worker` / `run_advisor` principals stay unconditionally `403 FORBIDDEN`.
- **Zero-bloat Magnesium UX & 5 latent core bug fixes:** Wide right `P.Sheet` (`RunConfigSheet`, `Structured ↔ Raw YAML ↔ History (N)` via surgical top-level YAML patching and `M.DiffView`, Tier 3 `Review & confirm`, read-only `viewer`/closed mode via `GET /v1/auth/me`, shared `CampaignFields.tsx` extraction, `0` required DS primitives); places `Config` as the primary entry inside the top-right `M.Menu` (`⋯`) alongside `Revision history`, `Clone as new run`, and `Close run` so the header shrinks `~123px` at `1280px`/`1440px`; fixes 5 verified core hazards (`reduce.ts:136` mutating `mode`, frozen loop caps, `repoId` derived from mutable `manifest.name`, frozen lane count, and stale `trial_err` needs surviving `runs.resume`).

**What prompted this:**
> When an active or newly bootstrapped campaign hits a misconfigured `editable_paths` glob (pausing on `Disallowed editable path(s)`), a broken build/eval command, or a timeout/budget tweak, Thermite currently offers no way to edit that run's campaign configuration in place — forcing the operator to close the run, lose champion lineage and event history, and recreate a new run from scratch.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` — satisfies [`README.md`](../../README.md) §1 and [`decisions.md`](../../decisions.md) §1 Rules 1 and 2:
1. **Every run needs it:** Safe in-place campaign editing, per-run snapshot isolation, comparability-preserving `judgeEpoch` boundaries, and paused-run `trial_err`/`build_loop` recovery are core lifecycle capabilities across every campaign mode (`hill_climb`, `goal`, `research`), every runner, and every harness (`REQ-003`, `REQ-004`, `REQ-007`–`REQ-009`, `REQ-012`, `REQ-051`–`REQ-054`).
2. **Plugins plug into it:** Bundled `git-sync` (`packages/control/src/plugins/git-sync/index.ts`) reads live `gitPolicy` and champion commits across epoch transitions (`run.championAttemptId ?? run.epochBaseAttemptId`), and downstream plugins (`distill-jsonl`, `live-publish`, `sql-explorer`) consume immutable `{ campaignRevision, judgeEpoch, judgeDigest }` provenance stamped on `attempt.submitted` and `attempt.judged` events without schema forks.

- **Smallest `PluginApi` hook needed:** `None` (zero breaking changes; `minThermite` and `packages/core/src/plugin/plugin-breaks.json` unchanged). Adds one pure subpath export `@thermite/core/campaign` in [`packages/core/package.json`](../../../../../packages/core/package.json), one `CoreCapability` string (`"runs:edit_judge"` under the existing `"runs"` prefix), and additive optional fields on `RunState`, `AttemptState`, `JudgedVerdictRecord`, `DoorAuditEntry`, `Run`, and `Att`.
- **Overhead / idle cost:** `0` new SQL tables or core migrations (per-run `campaignYaml` capped at `64 KiB` UTF-8 + bounded `50`-entry `campaignRevisions` metadata array stored in existing `thermite_events` / `thermite_projections` JSONB, avoiding any migration-number conflict with in-flight `011_git_credentials` in [`git-credentials.md`](git-credentials.md)), `0` new runtime npm dependencies, and `0` background timers, processes, or network sockets when idle.

---

## 1. Research & prior art (Gate 2)

### Thermite today (verified `v1` code seams and limits)

- **Shared mutable `thermite_campaigns.yaml` & zero per-run snapshot (`packages/control/src/door/handlers.ts`, `packages/control/src/record/`):**
  - `CORE_ACTIONS` (`packages/core/src/api/actions.ts:742-868`) currently defines **55 actions** (`campaigns.list`, `campaigns.validate`, `campaigns.dry_run`, `campaigns.create`, `runs.start`, `runs.update_config`, `runs.confirm_bootstrap`, etc.) with **no** `runs.get_campaign` or `runs.update_campaign`.
  - All operational entities (`runs`, `lanes`, `machines`, `jobs`, `attempts`, `hypotheses`, `needs`) live as event-sourced JSONB in `thermite_events` and `thermite_projections` (`packages/control/src/record/migrations.ts:46-54`, replayed on Control boot at `packages/control/src/record/writer.ts:91-97`). There are no separate `thermite_runs` or `thermite_attempts` SQL tables.
  - `thermite_campaigns` (`migrations.ts:70-74`) is shared **1-to-many** across runs. `runs.start` (`handlers.ts:1239-1426`) reads `thermite_campaigns.yaml` once and does **not** snapshot it into `run.created` or `RunState`. Worse, `runs.confirm_bootstrap` (`handlers.ts:1508`) runs `UPDATE thermite_campaigns SET yaml=...` in place — which silently mutates sibling runs sharing `campaignId`, breaks deterministic replay of `thermite_events`, and violates run-scoped `PolicyGrant` isolation (`scope.runIds`).
- **Startup freeze in `runCoordinator` (`packages/control/src/runtime.ts:1438-2110`):**
  - Parses `const manifest = parsed.manifest` once (`:1454-1461`), resolves bare mirror once (`:1687`), and materializes read-only `createJudgeSnapshot` once (`:1696-1700`, `packages/control/src/campaigns/yaml.ts:588-629`).
  - While `curRun.config.resources`, `models`, `activeDirectives`, `defaultJobTimeoutMs`, and `gitPolicy` are read dynamically inside `runLaneLoop`, **every manifest field** (`editable_paths`, `build`, `run`, `check`, `score`, `goals`, `guards`, `secondaryMetrics`, `tertiaryMetrics`, `cases`, `reviewPanel`, `device`, `limits.{memoryMb,timeoutMs}`, worker prompts, and research `topic`/`questions`/`seeds`) stays frozen for the lifetime of the coordinator.
  - `editable_paths` is enforced at 3 layers: prompt instructions (`packages/control/src/engine/scheduler.ts:187-193`), tool boundary `assertEditableToolPath` (`scheduler.ts:246-281`), and post-turn git gate `validateAndDiffWorktree` (`packages/control/src/walls/worktree.ts:57-97`, throwing `Disallowed editable path(s): ...`).
- **Baseline, champion & A/A calibration mechanics (`scheduler.ts:688-784`, `packages/control/src/engine/judge.ts:113-240`, `packages/control/src/engine/stats.ts:84-149`, `handlers.ts:769-799`):**
  - Each `hill_climb` attempt measures `baselineRef = wt.baseCommit` vs `candidateRef` via interleaved `AB`/`BA` paired blocks (`scheduleInterleavedBlocks`), so within an epoch Thermite never relies on a stale scalar.
  - Comparability breaks in **`toRun()` (`handlers.ts:769-799`)**, which scans *all* judged attempts sequentially, sets `baselineMetric` from the very first judged attempt, concatenates all attempts into `sparkline`, and computes `championDeltaPct` across the entire run — silently mixing incomparable units/workloads if the judge contract changes.
  - `stats.ts:118-149` already implements full `runAACalibration(blocks, opts)`, yet `runtime.ts:2400-2403` currently invokes it only once at boot against synthetic `DEFAULT_AA_BLOCKS` rather than live per-epoch verification.
  - `createJudgeSnapshot` (`yaml.ts:588-629`) already computes a SHA-256 `digest` (`sha256:...`), but `RunState` and `attempt.judged` do not stamp it yet.
- **Five verified latent hazards discovered during audit (fixed in this phase):**

| # | Location | Verified Defect / Hazard | Fix in This Phase |
| --- | --- | --- | --- |
| 1 | `packages/core/src/machine/reduce.ts:136` | `applyRunConfigPatch` blindly writes `mode: config.mode` from `runs.update_config` (`z.looseObject`), permitting callers to mutate immutable `run.mode`. | Pin `mode: run.mode` in `applyRunConfigPatch` and reject `mode` in `runs.update_config` (`handlers.ts:1432`). |
| 2 | `packages/control/src/runtime.ts:1849-1850` | `maxAttempts` and `maxDurationMs` are captured once from `initialRun.config.caps` before `runLaneLoop`, ignoring live budget/cap edits. | Read `curRun.config.caps?.maxAttempts` (bounded by `opts.maxAttemptsPerRun`) and `curRun.config.caps?.maxDurationMs` dynamically each loop iteration. |
| 3 | `packages/control/src/runtime.ts:1267,1695` & `packages/control/src/door/run-data.ts:375` | `repoId` (`<repoId>.git` bare mirror filename) and `matmulJudge` are derived dynamically from mutable `manifest.name`; editing `name` orphans the mirror and breaks `attempts.diff`. | Pin `repoId` immutably on `RunState` at `runs.start` / first mirror resolution (falling back to original `thermite_campaigns.name` for legacy runs) so display-name edits never move the bare mirror. |
| 4 | `packages/control/src/runtime.ts:2095-2105` | `attachedAllocs` (lane count) is frozen at coordinator startup; adding or removing machines in `resources.machines` does not adjust active lanes. | Detect lane-topology change at loop boundary and perform a clean drain-and-restart via `pendingRestarts` (`runtime.ts:2140-2146`). |
| 5 | `packages/control/src/runtime.ts:1043` & `packages/control/src/door/handlers.ts:1428` | `runs.resume` sets `status: "running"` without resolving stale `custom` `trial_err` needs; `hasOpenNeed(st, runId, "custom", {})` then silently blocks future `openNeed` calls and `packages/ui/src/app/run-breakers.ts:227-243` stays stuck on `"Tripped"`. | Support bounded `resolveBlockingNeeds` in `runs.update_campaign` to supersede matching stale non-audit config/`trial_err`/`build_loop` needs cleanly on edit+resume (never touching `audit_hold`, `audit_timeout`, or `approval`). |

- **UI, YAML round-trip & capability-introspection gaps (`packages/ui/`):**
  - `packages/ui/src/app/RunView.tsx` (`2,779` LOC): `M.WorkbenchBar` currently renders 7 controls (`~704px` inside `1,004px` usable width at `1280px`), leaving too little room for an 8th raw button without subtraction; `visibleNeeds` shows generic `Approve`/`Decline`/`Dismiss` on `trial_err` (`packages/control/src/engine/recovery.ts:414`) with no path to fix `editable_paths` or commands; the `Results` tab (`RunView.tsx:2749-2753`) dumps only raw `run.config` JSON without effective campaign YAML.
  - `packages/ui/src/app/campaign-draft.ts:280-727` (`parseYamlToStructured` / `buildStructuredYaml`) is **lossy** for existing manifests (collapses multi-entry `goals[]`, drops `limits`, `score.{minEffect,equivalenceBand}`, `cases:`, `reviewPanel`, `maxRounds`, `git.base`, and comments). Conversely, `packages/ui/src/app/bootstrap-helpers.ts:119-218` (`applyProposalEditsToYaml`) already demonstrates surgical top-level-key YAML patching that preserves unmanaged blocks verbatim.
  - `packages/ui/src/app/ResourceAllocationPicker.tsx:1131-1139` runs a `useEffect` auto-attaching a default machine whenever `attached.length === 0 && !disabled`; opening it on an auto-allocated existing run would silently mutate `resources` unless guarded by `autoAttachDefault?: boolean` (`false` for existing runs).
  - `packages/ui/src/App.tsx` loads `GET /v1/auth/status` (no capabilities), while `GET /v1/auth/me` (`packages/control/src/door/rest.ts:688-692`, already in `REST_NON_ACTION_ALLOWLIST`) already returns `{ principalId, grant }`.

### Prior art (11 studied platforms across ML/autoresearch & workflow/infra/CI)

All external documentation was studied strictly as untrusted reference material; zero third-party code is copied.

| # | System | Owner & License | Public Links | Adopted in `edit-existing-run` | Explicitly Rejected |
| --- | --- | --- | --- | --- | --- |
| 1 | **Weights & Biases** | W&B / CoreWeave · SDK **MIT** (cloud proprietary) | [github.com/wandb/wandb](https://github.com/wandb/wandb) · [fork-a-run](https://docs.wandb.ai/guides/runs/fork-a-run) · [config](https://docs.wandb.ai/guides/track/config) | Explicit opt-in guard for comparability-sensitive changes (`allow_val_change` → `confirmComparabilityBreak`); non-destructive `fork_from` → `Clone as new run`. | `resume_from` history truncation (Thermite's `thermite_events` ledger stays strictly append-only). |
| 2 | **MLflow** | LF AI & Data / Databricks · **Apache-2.0** | [github.com/mlflow/mlflow](https://github.com/mlflow/mlflow) · [tracking](https://mlflow.org/docs/latest/tracking.html) | Hard structural split between mutable operational metadata (`Tags` → Tier 1) and scientific contract parameters (`log_param` → Tier 3); versioned provenance per attempt. | Refusing all in-place execution-scope fixes (`editable_paths`) on an existing run. |
| 3 | **Optuna** | Preferred Networks · **MIT** | [github.com/optuna/optuna](https://github.com/optuna/optuna) · [load_study](https://optuna.readthedocs.io/en/stable/reference/generated/optuna.load_study.html) | Directly grounds Tier 1 (`sampler`/`pruner` hot-swap), Tier 2 (define-by-run dynamic search-space expansion like `editable_paths` with zero comparability break), and Tier 3 (`direction`/objective immutability without an epoch boundary). | Silent unversioned objective shifts. |
| 4 | **Ray Tune** | Anyscale / Ray Authors · **Apache-2.0** | [github.com/ray-project/ray](https://github.com/ray-project/ray) · [fault-tolerance](https://docs.ray.io/en/latest/tune/tutorials/tune-fault-tolerance.html) | Separating operational error recovery (`resume_errored`/`restart_errored` → `resume` + `resolveBlockingNeeds`) from config definitions; resetting stale error streaks when config changes. | Coupling serialized search-space state so `param_space` cannot evolve across attempts. |
| 5 | **Modal** | Modal Labs · SDK **Apache-2.0** (platform proprietary) | [github.com/modal-labs/modal-client](https://github.com/modal-labs/modal-client) · [deployments](https://modal.com/docs/guide/managing-deployments) | Validate/build completely before cutover (rejected edit = `0` disruption to running work); `rolling` (graceful drain) vs `recreate` (sharp cutover) mapping to `next_attempt` vs `apply_now`. | Killing active Judge measurements during cutover (`apply_now` aborts worker turns only). |
| 6 | **Quadrillion Qualia** | Quadrillion Labs · **Proprietary** *(public docs only)* | [quadrillion.ai](https://quadrillion.ai) · [docs](https://quadrillion.ai/docs) · [changelog](https://quadrillion.ai/changelog) | Explicit blast-radius review gate when executable eval/hook commands change; staleness/epoch markers that keep prior runtime evidence intact. | Agent-accessible judge/workspace, `Auto ∞` disabling sandbox limits, and lack of public REST/MCP run-control APIs. |
| 7 | **Temporal** | Temporal Technologies · **MIT** | [github.com/temporalio/temporal](https://github.com/temporalio/temporal) · [messages](https://docs.temporal.io/handling-messages) · [versioning](https://docs.temporal.io/production-deployment/worker-deployments/worker-versioning) | Pure synchronous Update Validator Handler running *before* appending to the event log (zero garbage events on validation error); `Pinned` per-attempt snapshots + explicit `workflow.Patched`-style epoch markers in `thermite_events` for deterministic replay. | Requiring external worker redeployments for manifest-only edits. |
| 8 | **Argo Workflows** | Argo Project (CNCF) · **Apache-2.0** | [github.com/argoproj/argo-workflows](https://github.com/argoproj/argo-workflows) · [retry](https://argo-workflows.readthedocs.io/en/latest/cli/argo_retry/) · [resubmit](https://argo-workflows.readthedocs.io/en/latest/cli/argo_resubmit/) | Clean distinction between in-place recovery (`retry` → `Save & resume` / `runs.update_campaign`), lifecycle halt (`suspend`), and separate audit-object cloning (`resubmit` → `Clone as new run`). | Locking the entire spec immutable so fixing a path glob requires a brand-new run ID. |
| 9 | **Buildkite & GitHub Actions** | Buildkite (Agent **MIT**) / GitHub (Runner **MIT** / ARC **Apache-2.0**) | [buildkite/agent](https://github.com/buildkite/agent) · [dynamic-pipelines](https://buildkite.com/docs/pipelines/configure/dynamic-pipelines) · [gha re-run](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) | Per-run immutable YAML snapshotting isolated from template/branch mutations (GitHub Actions); shaping future unstarted steps while keeping completed attempt records immutable (Buildkite). | Replaying stale broken YAML with zero in-place override path. |
| 10 | **Kubernetes** | The Kubernetes Authors (CNCF) · **Apache-2.0** | [github.com/kubernetes/kubernetes](https://github.com/kubernetes/kubernetes) · [Job](https://kubernetes.io/docs/concepts/workloads/controllers/job/) · [Deployment](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/) · [kubectl diff](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_diff/) | Separating operational knobs (`replicas` / `Job` mutable fields) from template revisions (`configRevision` vs `judgeEpoch`), immutable `Job` identity, server-validated unified diff (`kubectl diff`), and forward-only revert (`rollout undo`). | Mutating live pod/job specs without tracking revision history. |
| 11 | **HashiCorp Nomad** | HashiCorp / IBM · **BSL-1.1** *(public docs studied only; zero code copied)* | [github.com/hashicorp/nomad](https://github.com/hashicorp/nomad) · [job plan](https://developer.hashicorp.com/nomad/docs/commands/job/plan) · [job revert](https://developer.hashicorp.com/nomad/docs/commands/job/revert) | Classified dry-run plan (`nomad job plan`: no-op vs in-place vs destructive), CAS optimistic concurrency (`-check-index` → `expectedRevision` `409 CONFLICT`), monotonic versions, and forward-only `revert`. | Any code reuse (BSL-1.1 — public CLI/API semantics studied only). |

- **Attribution (`CREDITS.md` in Gate 6 build commit):** Add a concise `### Thermite v1 In-Place Run Editing (Prior Art Studied)` subsection to [`CREDITS.md`](../../../../../CREDITS.md) (matching `CREDITS.md:39-48` for Run Model Selection):
  - **New rows to add:** **Modal** (`modal-labs/modal-client`, Apache-2.0), **Quadrillion Qualia** (`quadrillion.ai`, Proprietary — public docs studied only), **Argo Workflows** (`argoproj/argo-workflows`, Apache-2.0 — only `argocd-agent` is currently listed at `CREDITS.md:186`), and **HashiCorp Nomad** (`hashicorp/nomad`, BSL-1.1 — public docs studied only).
  - **Already-credited works to note beside the table (no duplicate rows):** **Weights & Biases** (`:187`), **MLflow** (`:187`), **Optuna** (`:187`), **Ray Tune** (`:187`), **Temporal** (`:187`), **Kubernetes** (`:251`), **Buildkite** (`:186`), and **GitHub Actions** (`:186`).

### Spikes & measurements (verified vs. honest "Not tested yet" boundary)

- **Verified via static inspection & repository probes:**
  - Confirmed `CORE_ACTIONS` currently exports `55` actions (`packages/core/src/api/actions.ts:742-868`), `POLICY_PROFILES.autonomous_delegate` already includes `"runs:*"` (`packages/core/src/policy/profiles.ts:8-17`), and `capabilityMatches("runs:*", "runs:edit_judge")` evaluates `true` without changing existing grants.
  - Confirmed `GET /v1/auth/me` (`packages/control/src/door/rest.ts:688-692`) is already mounted and returns `{ principalId, grant }`.
  - Confirmed `runAACalibration` (`packages/control/src/engine/stats.ts:118-149`), `createJudgeSnapshot` (`packages/control/src/campaigns/yaml.ts:588-629`), and `applyProposalEditsToYaml` (`packages/ui/src/app/bootstrap-helpers.ts:119-218`) already exist and require extension/extraction rather than greenfield invention.
  - Confirmed all 5 latent hazards (`reduce.ts:136`, `runtime.ts:1849-1850`, `runtime.ts:1267,1695` + `run-data.ts:375`, `runtime.ts:2095-2105`, `runtime.ts:1043` + `handlers.ts:1428`) directly in source.
- **Not tested yet (explicitly gated in M1/M2):**
  1. Multi-lane `runCoordinator` Epoch `E → E+1` drain and ref-counted `createJudgeSnapshot` cleanup under real PostgreSQL 18 + NATS JetStream (`packages/control/tests/`).
  2. Live runner Epoch Baseline (`1`-block vs `3`-block `runAACalibration`) wall-clock latency across CPU, CUDA, and Metal hardware.
  3. Real browser verification of the built React `RunConfigSheet` across `1440×900` and `390×844` in Light and Dark modes (the standalone Gate 4 HTML mockup is Playwright-verified before Gate 5 sign-off).

---

## 2. Key takeaways

1. **Authoritative campaign YAML belongs per run in `thermite_events` / `RunState` (`0` new migrations):** Snapshotting `campaignYaml`, `campaignRevision`, `judgeEpoch`, `judgeContractDigest`, and `repoId` onto `RunState` stops cross-run corruption on shared `campaignId`s, restores deterministic event replay, enforces `{ runIds }` `PolicyGrant` isolation, avoids colliding with in-flight `011_git_credentials`, and falls back lazily to `thermite_campaigns.yaml` for pre-existing runs until their first edit.
2. **Enforce scientific integrity through a pure Sans-I/O 4-tier classifier and `judgeEpoch` boundaries:** Extracting `packages/core/src/campaign/` (`zod`-only, zero I/O) guarantees Control, CLI, MCP, and UI classify every field identically. Tier 1/2 edits preserve comparability with calm 1-step saves (`DROP-09`); Tier 3 judge/eval edits increment `judgeEpoch`, re-materialize read-only `createJudgeSnapshot` outside worktrees, carry forward champion code (`epochBaseCommitRef`) without falsely carrying forward Epoch `E` scores/checkmarks, block cross-epoch promotions until rejudged, and run a Judge-only Epoch Baseline before spending worker tokens.
3. **Keep one action surface (`CORE_ACTIONS` `55 → 57`) with `runs:edit_judge`, CAS `expectedRevision`, and `dryRun`:** Adding `runs.get_campaign` (`runs:read`) and `runs.update_campaign` (`runs:write` + handler-enforced `runs:edit_judge` for Tier 3) alongside hardened `runs.update_config` and ergonomic `thermite edit <runId>` delivers 100% REST/MCP/CLI/UI parity, automatic `autonomous_delegate` support (`runs:*`), unconditional `403 FORBIDDEN` for `run_worker`/`run_advisor`, Nomad-style `expectedRevision` `409 CONFLICT` locking, and `thermite_audit` traceability.
4. **Ship a calm, high-context Magnesium `P.Sheet` UX with 2-click `trial_err` recovery and zero new DS primitives:** `RunConfigSheet` (`680–740px` desktop / `100vw` mobile) preserves live run context from any sub-tab, places `Config` at the top of `M.Menu` (`⋯`) alongside rare/destructive actions so the header shrinks `~123px`, promotes `Disallowed editable path(s)` / `build_loop` / `invalid_yaml` pauses into 2-click `Save & resume` banners with 1-click path chips, preserves comments/`cases:` via surgical YAML patching, gives `viewer`/closed runs a clean `Overview | YAML | History (N)` view via `GET /v1/auth/me`, and eliminates form duplication by extracting `CampaignFields.tsx` once across `CampaignsView`, `BootstrapView`, and `RunConfigSheet`.

---

## 3. Contract, UX & implementation

### Requirements rows to add on Gate 5 sign-off (`docs/plan/v1/requirements.md` §5.13)

Extends `REQ-003`, `REQ-004` (template edits vs. per-run edits), `REQ-007`–`REQ-009`, `REQ-012`, `REQ-013`, `REQ-031`–`REQ-033`, and `REQ-051`–`REQ-054`, and honors `DROP-02`, `DROP-06`, `DROP-08`, and `DROP-09`. Starts at `REQ-058` so [`agent-thread.md`](agent-thread.md)'s `REQ-055`–`REQ-057` are never renumbered (`requirements.md:34`).

| ID | Wave · Goal · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-058` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Solo Builder**, **Multi-Machine Lab Operator**, or **Delegated Operator Agent**, I want to inspect and edit an existing active or paused run's campaign manifest (`editable_paths`, objective, limits, observational metrics, knowledge scope, git auto-sync, compute, models) in place without mutating sibling runs or losing history, so that misconfigured runs can be fixed safely across UI, REST, MCP, and CLI. | **Accept:** `RunState` snapshots authoritative per-run `campaignYaml` (`<= 64 KiB`), `campaignRevision`, `judgeEpoch`, `judgeContractDigest`, `repoId`, and bounded `campaignRevisions` (`<= 50`) in `thermite_events` / `thermite_projections` with `0` new SQL migrations and lazy fallback to `thermite_campaigns.yaml` (`source: "campaign_template"`, `revision: 0`) for legacy runs; `runs.update_campaign` never mutates `thermite_campaigns.yaml`; accepts `yaml` OR typed `patch`, `expectedRevision` CAS (`409 CONFLICT` on stale revision), `dryRun: true` classified diff/impact preview, `applyMode: "next_attempt" \| "apply_now"` (aborting only worker turns, never Judge), and `idempotencyKey` (`REQ-033`); Tier 1/2 edits preserve `judgeEpoch` and champion comparability; pure `packages/core/src/campaign/` (`@thermite/core/campaign`, `zod`-only) passes `npm run check:boundaries`; terminal (`completed`/`closed`) and bootstrap (`bootstrapping`/`awaiting_confirmation`) runs reject edits with `409 CONFLICT`. **Parity:** `runs.get_campaign`, `runs.update_campaign`, `runs.get`, `attempts.list` (`CORE_ACTIONS`: REST/MCP/`ThermiteClient`/CLI + `thermite edit <runId>` + Run Workspace `Config` sheet). | Owner ask (`2026-12-04`), [`phases/edit-existing-run.md`](edit-existing-run.md), `REQ-003`, `REQ-004`, `REQ-012`, `REQ-031`–`REQ-033`, `REQ-051`–`REQ-054` |
| `REQ-059` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Multi-Machine Lab Operator** or **Delegated Operator Agent**, I want edits to a run's judge or evaluation contract (`build`, `run`, `check`, `score.{metric,direction}`, `goals`, `guards`, `cases`, `reviewPanel`, `device`, research `topic`/`questions`/`seeds`) to enforce a comparability boundary, re-materialize read-only judge snapshots, re-baseline the current champion, and respect composable `PolicyGrant` walls, so that mid-run eval fixes never corrupt scientific verdicts or weaken judge isolation. | **Accept:** Tier 3 edits require `runs:edit_judge` (automatically matched by `autonomous_delegate`'s `"runs:*"` and `owner`'s `"*"`; denied `403` to default `operator` unless explicitly granted; unconditionally `403 FORBIDDEN` for internal `run_worker`/`run_advisor` across Door/REST/MCP/UI) and `confirmComparabilityBreak: true` when the current epoch has `>= 1` attempt; `judgeEpoch` increments only when `hasCurrentEpochAttempts` or `championAttemptId` exists (`0` ghost epochs); Control re-materializes read-only `createJudgeSnapshot` (`0444`/`0555` outside `worktreesDir`) with ref-counted old-snapshot cleanup; prior attempts remain immutably preserved with `{ campaignRevision, judgeEpoch, judgeDigest }`; prior champion commit carries forward via `epochBaseCommitRef` / `epochBaseAttemptId` while epoch-scoped `championAttemptId` clears; `reduce.ts` rejects cross-epoch `attempt.promoted` (`409` requiring `attempts.rejudge`); Judge-only Epoch Baseline (`1` paired block default + guards + hidden cases, or `3`-block `runAACalibration` with `calibrateAA: true`; verifier pass check in `goal`; SSRF-safe seed re-archive in `research`) executes before Epoch `E+1` worker turns and pauses on baseline failure before spending worker tokens; `toRun()` scopes `baselineMetric`, `championMetric`, `championDeltaPct`, and `sparkline` to the active epoch; `thermite_audit` logs `scope` + secondary `runs.update_campaign.judge` row. **Parity:** `runs.update_campaign`, `runs.get`, `attempts.list`, `promotions.approve`, `attempts.rejudge` (REST/MCP/CLI/UI). | Owner ask (`2026-12-04`), [`phases/edit-existing-run.md`](edit-existing-run.md), `REQ-008`, `REQ-009`, `REQ-013`, `REQ-032`, `DROP-02` |
| `REQ-060` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Solo Builder** or **Multi-Machine Lab Operator**, I want a run paused by `Disallowed editable path(s)`, `build_loop`, or `invalid_yaml` to offer a direct 2-click edit-and-resume recovery path while fixing stale breaker/loop state, so that I recover blocked runs cleanly without manual DB intervention or stuck "Tripped" indicators. | **Accept:** `detectConfigError` promotes `Disallowed editable path(s)` / `trial_err`, `build_loop`, and `invalid_yaml` / `missing_campaign` pauses out of generic `visibleNeeds` into a top-level `M.Wrong` banner with a direct CTA (`Edit editable paths` / `Edit build & eval` / `Fix campaign YAML`), 1-click parsed path chips (`+ Add <path>`, `+ Add <dir>/**`, `+ Allow all (**)`), and `Save & resume`; `runs.update_campaign(..., { resume: true, resolveBlockingNeeds: true })` resolves only eligible system-opened non-audit blocker needs (`trial_err`, `build_loop`, `yaml`/`campaign`/`epoch_baseline` — never `audit_hold`, `audit_timeout`, or `approval`), transitions the run cleanly back to `running` without duplicate status events, and clears `run-breakers.ts` `"Tripped"` state; fixes all 5 audited core hazards (`reduce.ts:136` pinning `run.mode`, dynamic `caps.maxAttempts`/`maxDurationMs` in `runLaneLoop`, immutable `repoId` on `RunState`, dynamic lane-topology reconciliation on `resources.machines` change, and stale `trial_err` need cleanup). **Parity:** `runs.update_campaign` (`resume`, `resolveBlockingNeeds`), `runs.update_config`, `thermite edit --resume --resolve-blocking-needs`, and Run Workspace recovery banners. | Owner ask (`2026-12-04`), [`phases/edit-existing-run.md`](edit-existing-run.md), `REQ-007`, `REQ-052`, `DROP-08`, `DROP-09` |
| `REQ-061` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Solo Builder** or **Read-Only Viewer**, I want a clutter-free `Config` slide-over drawer inside the Run Workspace with lossless Structured ↔ Raw YAML ↔ History editing, honest Tier 3 diff review, read-only inspection for `viewer`/closed runs, and 1-click `Clone as new run` for immutable identity fields, so that inspecting or editing any run stays calm on desktop (`1440px`) and mobile (`390px`). | **Accept:** Zero new core nav slots or run tabs; Run Workspace header places **`Config`** (`SlidersHorizontalIcon`, with `M.Dot tone="working"` on `⋯` and the `Config` item when a revision is queued for `next_attempt`) as the top entry inside the top-right `M.Menu` (`⋯`) above `Revision history`, `Clone as new run`, and `Close run` (`red: true`, last), keeping single-line desktop headers (`1280px`/`1440px`) and `<= 2` compact rows at `390px`; the 5-card `KpiStrip` is collapsible on both desktop and mobile (defaulting to **collapsed** on `< 768px` mobile into a `~34px` single-line summary bar `Champion · Verdicts · Breakers · Cost` with a `Metrics ▾` / `Hide ▴` hairline toggle, and **expanded** on `>= 768px` desktop); `RunConfigSheet` (`P.Sheet`, `680–740px` desktop / `100vw h-dvh` mobile, dirty-close `M.Confirm`) offers `Structured ↔ Raw YAML ↔ History (N)` backed by a surgical top-level-key YAML patcher (preserving comments and `cases:`), `M.DiffView` preview/history with forward-only `Load into editor`, mandatory Tier 3 `Review & confirm` step (`P.Checkbox` + `--needs-card` warning when `attemptsCount > 0`), active-epoch `M.StepChart` + `AttemptsGridCard` epoch dividers when `maxEpoch > 1`, read-only `Overview \| YAML \| History (N)` mode driven by `GET /v1/auth/me` capabilities (`viewer` or `completed`/`closed` runs), `Clone as new run` pre-hydrating `#/campaigns/new`, shared `CampaignFields.tsx` extracted across `CampaignsView`/`BootstrapView`/`RunConfigSheet`, and `ResourceAllocationPicker` `autoAttachDefault={false}` for existing runs; zero raw palette colors/checkboxes/selects (`npm run check:design` & `check:boundaries` pass). **Parity:** Run Workspace `⋯` → `Config` sheet, `Results` cross-link, `git-sync` popover link, and `#/runs/:runId?config=...` deep links. | Owner ask (`2026-12-04`), [`phases/edit-existing-run.md`](edit-existing-run.md), `REQ-039`, `REQ-040`, `DROP-06`, `DROP-09` |

---

### Four-Tier Mutability Matrix & Scientific Integrity Protocol

Every field in `CampaignManifestSchema` (`packages/control/src/campaigns/yaml.ts:226-312`), `RunConfig` (`packages/core/src/machine/types.ts:224-236`), and reserved manifest fields is classified once by pure `classifyCampaignDiff(prevManifest, nextManifest, opts)` in `@thermite/core/campaign`:

| Tier | Classification | Thermite Fields | Comparability & Runtime Semantics |
| --- | --- | --- | --- |
| **Tier 1** (`runtime`) | Hot runtime config *(no `judgeEpoch` bump)* | `models` / `model` (`default`, `fallback`, `roles`, `lanes`), `resources` (`cpuCores`, `memoryMb`, `gpuCount`, `gpuMemoryMb`, `machineId`, `machines[]`), `limits.{maxTurns, maxAttempts, maxDurationMs, maxSpendUsd}`, `live`, `git.{onChampion, branch, base}`, and run-only breaker fields (`harness`, `infraCrashLimit`, `identicalBuildLimit`, `plannerInvalidEpochLimit`, `oscillationRounds`, `auditTimeoutMs`, `onAuditTimeout`, `advisorCooldownMs`, `defaultJobTimeoutMs`) | Validated against `providerStore` / `validateRunComputeAllocation(..., { excludeRunId: runId, checkHeadroom: true })` / `normalizeBranchRef`; synced to `RunConfig`; applied on `next_attempt` (default) or `apply_now` (worker-turn abort only; never interrupts Judge). Reconciles lane topology cleanly if `resources.machines` count changes. |
| **Tier 2** (`scope`) | Safe execution scope *(bumps `campaignRevision`; NO `judgeEpoch` bump)* | **`editable_paths`**, `objective` *(post-bootstrap)*, `limits.timeoutMs`, `limits.memoryMb`, `secondaryMetrics`, `tertiaryMetrics`, `knowledge.{readableCollections, ownRunOnly, briefing, briefingItemIds}`, `maxRounds` *(research)*, `name` *(display label — safe once `repoId` is pinned immutably on `RunState`)*, and **`score.minEffect` / `score.equivalenceBand`** *(recommended Tier 2 per `REQ-012` — same metric scale, live statistical hurdle; see Gate 5 Q4)* | **Zero comparability break:** governs only what workers edit/read, timeouts, observational metrics, or future statistical hurdle — never how the judge builds, measures, or extracts the primary metric. Rejects `..`, `.git`, `.thermite`, NUL, and absolute paths in `editable_paths`; re-verifies `verifyReadableCollectionIds` on KB scope edits and updates `kb.setRunScope(runId, ...)`. Re-read at top of next `runLaneLoop` iteration (or immediately via `apply_now` worker abort). |
| **Tier 3** (`judge`) | Judge / evaluation contract *(bumps `campaignRevision` AND `judgeEpoch` when current epoch has attempts)* | **`build`**, **`run`**, **`check`**, **`score.metric`**, **`score.direction`**, **`goals[]`** (`id`, `run`, `metric`, `op`, `value`, `review`), **`guards[]`** (`metric`, `op`, `value`, `label`), **`cases`** *(visible + `hidden: true`)*, **`reviewPanel`** *(goal)*, **`device`** *(`hill_climb`/`goal`; Tier 2 in `research`)*, research **`topic` / `questions` / `seeds`**, plus reserved **`judge_files`** and **`env`** *(forbidding secret-shaped keys)* | **Breaks numerical comparability.** Requires `runs:edit_judge` + `confirmComparabilityBreak: true` (when `hasCurrentEpochAttempts` or `championAttemptId` exists). Executes the full **Scientific Integrity Protocol** below. |
| **Tier 4** (`immutable`) | Immutable run identity *(rejected in-place → `Clone as new run`)* | **`mode`** (`hill_climb` \| `goal` \| `research`), **`repo`** / `repoUrl`, **`campaignId`**, **`knowledge.collectionId`**, pinned **`repoId`**, **`kit`**, and reserved **`base_ref`** *(once `attemptsCount > 0`)* | Rejected with `400 VALIDATION_ERROR` (or `409 CONFLICT`) returning `immutableFields: [...]` and a `Clone as new run` hint (`runs.start` / `#/campaigns/new`). |

#### Scientific Integrity Protocol for Tier 3 ("Agents Never Judge")

1. **Formal Epoch Invariant (Zero Ghost Epochs, Zero Mixed-Epoch Verdicts):**
   - Invariant: `∀ a1, a2 ∈ attempts(run): a1.judgeEpoch === a2.judgeEpoch ⇒ judgeContractDigest(a1) === judgeContractDigest(a2)`.
   - `hasCurrentEpochAttempts = attempts.some(a => (a.judgeEpoch ?? 1) === (run.judgeEpoch ?? 1))`.
   - If `hasCurrentEpochAttempts || run.championAttemptId !== undefined`: set `judgeEpoch = prevEpoch + 1` (`epochBumped: true`).
   - If `false` (e.g. fixing a typo in `run:` before any attempt committed or judged): keep `judgeEpoch = prevEpoch` (`epochBumped: false`), still increment `campaignRevision`, update `judgeContractDigest`, re-materialize `createJudgeSnapshot`, and set `epochBaseline.status = "pending"`.
2. **Read-Only Judge Snapshot Re-Materialization & Ref-Counted Cleanup:**
   - Every attempt binds an immutable `{ campaignRevision, judgeEpoch, manifest, snapshot }` handle when it begins.
   - When `curRun.judgeEpoch !== coordinatorEpoch` (or `judgeContractDigest` changed), the coordinator drains in-flight Epoch `E` attempts (never interrupting active Judge jobs), cleans up Epoch `E`'s snapshot inside `runCoordinator`'s `finally` once all lanes exit, and restarts `runCoordinator` for Epoch `E + 1` calling `createJudgeSnapshot(nextManifest, { snapshotRoot: snapshotsDir, judgeFiles?, forbiddenRoots: [worktreesDir] })` (`0444` files / `0555` dirs outside worker worktrees) and stamping `judgeDigest: snapshot.digest` onto every `attempt.judged` event.
3. **Immutable History & Carried-Forward Champion Lineage (Nothing Is Destroyed):**
   - Prior attempts are never deleted or overwritten; every Epoch `E` attempt retains its original `status`, `verdict`, `metricDelta`, and `judgeEpoch: E`.
   - On `epochBumped: true`:
     - Save `run.epochChampions[String(prevEpoch)] = run.championAttemptId` (when set).
     - Set `run.epochBaseAttemptId = run.championAttemptId ?? run.epochBaseAttemptId` and `run.epochBaseCommitRef = (run.championAttemptId ? state.attempts[run.championAttemptId]?.commitRef : undefined) ?? run.epochBaseCommitRef ?? "HEAD"`.
     - Clear `run.championAttemptId = undefined` for Epoch `E + 1`.
   - Epoch `E + 1` worker trials branch from `baseRef = currentEpochChamp?.commitRef ?? run.epochBaseCommitRef ?? "HEAD"` with `parentId = currentEpochChamp?.attemptId ?? run.epochBaseAttemptId`, so code progress carries forward while neither `RunView` nor `git-sync` falsely displays Epoch `E` metrics or goal checkmarks under Epoch `E + 1` (`REQ-013`). `git-sync` `pullRun` (`packages/control/src/plugins/git-sync/index.ts:489`) checks `run.championAttemptId ?? run.epochBaseAttemptId` so `thermite pull <run>` continues fetching the latest verified commit.
   - **Cross-epoch promotion guard (`packages/core/src/machine/reduce.ts:408-422`):** Reject `attempt.promoted` when `(a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1) !== (run.judgeEpoch ?? 1)` (returning `409 CONFLICT` from `promotions.approve`: `"Attempt was judged under Epoch E; rejudge under current Epoch E+1 before promoting."`). Calling `attempts.rejudge` evaluates that commit under Epoch `E + 1`'s active `snapshot`, appends a `JudgedVerdictRecord` stamped `judgeEpoch: E + 1`, and makes promotion valid if it passes.
4. **Judge-Only Epoch Baseline & Optional A/A Calibration Before Epoch `E + 1` Worker Turns:**
   - Whenever `run.epochBaseline?.status === "pending"`, Control executes a Judge-only baseline on `epochBaseCommitRef ?? "HEAD"` using the fresh `snapshot` **before dispatching any worker LLM turn**:
     - **`hill_climb`:** Runs `1` paired A/A block (2 legs + `guards[]` + `hidden` held-out cases) by default for fast command/metric verification, or `3` paired A/A blocks when `calibrateAA: true` to invoke `runAACalibration` (`packages/control/src/engine/stats.ts:118-149`) and measure `{ noiseFloor, falsePositiveRate }`. If build/run/check fails or returns `NaN`/non-positive primary metric, Control dispatches `run.epoch_baseline_recorded(status: "failed", detail)` and pauses via `blockRun(..., "epoch_baseline", "epoch_baseline_failed")` **before spending a single worker token**. If a newly tightened guard fails on the baseline commit, Control records `guardsOk: 0` with an explicit warning without blocking workers from fixing it. If `noiseFloor > manifest.score.minEffect`, Control records `noiseFloor` and emits a `baseline_noise_warning` live event.
     - **`goal`:** Runs all verifiers in `manifest.goals[]` once on `epochBaseCommitRef`, recording `run.epoch_baseline_recorded(status: "measured", metrics: { verifiersPassed, thresholdsPassed, ... })` (truthfully surfacing if existing code already satisfies all edited goals).
     - **`research`:** Re-archives updated `seeds` via SSRF-safe `fetchAndArchiveSeeds` and records `run.epoch_baseline_recorded(status: "measured")`.
5. **Epoch-Scoped Rollups in `toRun()` (`packages/control/src/door/handlers.ts:769-799`):**
   - Filters `epochAttempts` to `(a.verdicts.at(-1)?.judgeEpoch ?? a.judgeEpoch ?? 1) === (r.judgeEpoch ?? 1)`.
   - Derives `baselineMetric` from `r.epochBaseline?.judgeEpoch === currentEpoch ? r.epochBaseline.primary : undefined` (fallback: first `epochAttempts` `baselinePrimary`), and computes `sparkline`, `championMetric`, and `championDeltaPct` strictly over `epochAttempts`. `attempts.list` continues returning every attempt across all epochs annotated with `{ campaignRevision, judgeEpoch, judgeDigest }`.

---

### Sans-I/O Core Extraction & State Machine (`packages/core/src/`)

To satisfy `npm run check:boundaries` (`scripts/checks/boundaries.mjs:374-436`: only `zod` externally, zero `node:*`, zero clock/RNG/crypto/timers/env/fetch):

1. **New pure module `packages/core/src/campaign/` (exported as `@thermite/core/campaign` in `packages/core/package.json`):**
   - Extract zero-I/O manifest parsing & normalization from `packages/control/src/campaigns/yaml.ts` and `packages/control/src/engine/bootstrap.ts:206-407`:
     - `parseSimpleYaml`, `CampaignManifestSchema`, `parseCampaignYaml`, `needsTeacherBootstrap`, `manifestToRunConfig`
     - `normalizeEditablePath`, `normalizeEditablePaths`, `isDefaultEditablePaths`
     - `renderCampaignYaml(manifest)` (clean deterministic YAML renderer)
     - `applyCampaignManifestPatch(currentManifest, patch)` (typed merge + explicit `null`-clear)
     - `patchCampaignYamlTopLevel(baseYaml, changedTopLevelKeys, nextManifest)` (generalized surgical line-based patcher from `packages/ui/src/app/bootstrap-helpers.ts:119-218`, keeping comments and untouched sections like `cases:` byte-identical)
     - `buildUnifiedDiff(beforeYaml, afterYaml, filename)` (`~60 LOC` pure LCS unified-diff formatter emitting standard `@@ -a,b +c,d @@` hunks consumed identically by UI `M.DiffView`, History rows, and CLI `--dry-run`)
     - `canonicalizeJudgeContract(manifest)` (deterministic canonical JSON string of Tier 3 fields; Control hashes it with `node:crypto` SHA-256)
     - `classifyCampaignDiff(prevManifest, nextManifest, opts)` (pure 4-tier diff & impact classifier shared identically by Control and UI)
   - `packages/control/src/campaigns/yaml.ts` re-exports all pure helpers alongside Node-only `createJudgeSnapshot` (`node:fs`/`node:crypto`) and `computeHostProportionalLimits` (`node:os`) so existing Control imports remain intact.
2. **Additive Sans-I/O State Machine Updates (`packages/core/src/machine/`):**
   - `events.ts`: add `"run.campaign_updated"` and `"run.epoch_baseline_recorded"` to `DOMAIN_EVENT_TYPES` & `DomainEvent`; add optional `{ campaignYaml, yamlSha256, judgeContractDigest, repoId }` to `run.created`, `{ yamlSha256, judgeContractDigest }` to `run.bootstrap_confirmed`, `{ campaignRevision, judgeEpoch }` to `attempt.submitted`, and `{ campaignRevision, judgeEpoch, judgeDigest }` to `attempt.judged`.
   - `state.ts`: add optional `{ campaignYaml, campaignRevision, judgeEpoch, judgeContractDigest, repoId, epochBaseCommitRef, epochBaseAttemptId, epochChampions, epochBaseline, campaignRevisions }` to `RunState`, `{ campaignRevision, judgeEpoch }` to `AttemptState`, and `{ campaignRevision, judgeEpoch, judgeDigest }` to `JudgedVerdictRecord`.
   - `reduce.ts`: handle `"run.campaign_updated"` (rejecting `closed`/`completed`, pinning `mode: run.mode`, updating revision/epoch/digest, carrying forward champion commit into `epochBaseCommitRef`/`epochBaseAttemptId`/`epochChampions` and clearing `championAttemptId` + marking `epochBaseline.status = "pending"` on `epochBumped`, resetting stale lane `identicalInvalidStreak` when build/run/check/goals changed, appending bounded `50`-entry `campaignRevisions`), handle `"run.epoch_baseline_recorded"`, harden `"attempt.promoted"` with the cross-epoch guard, and fix `applyRunConfigPatch` (`reduce.ts:136`) to pin `mode: run.mode`.
   - `packages/core/src/bus/subjects.ts`: zero changes required (`"runId" in event` automatically routes both new events to `t.run.<runId>.ev.run_campaign_updated` and `t.run.<runId>.ev.run_epoch_baseline_recorded`).

#### Concurrency & Execution State Transition Matrix (`packages/control/src/runtime.ts`)

| Run Status | Edit Tier | `applyMode` | Exact Behavior in Control & `runtime.ts` |
| --- | --- | --- | --- |
| `closed` / `completed` | Any | Any | **`409 CONFLICT`** — immutable terminal state; instruct caller to clone as a new run (`runs.start`). |
| `bootstrapping` / `awaiting_confirmation` | Any | Any | **`409 CONFLICT`** — use `runs.confirm_bootstrap` or `runs.retry_bootstrap`. |
| `paused` | Tier 1 / 2 / 3 | *(ignored; nothing in flight)* | Appends `run.campaign_updated`. If `resolveBlockingNeeds: true`, resolves eligible non-audit blocker needs (`trial_err`, `build_loop`, `yaml`/`campaign`/`epoch_baseline` — never `audit_hold`/`approval`). If `resume: true`, ensures run transitions to `running` once (no duplicate `run.status_changed`); fresh `runCoordinator` loads updated `run.campaignYaml`, materializes fresh `createJudgeSnapshot`, runs Epoch Baseline if pending, and starts attempts with fresh `TrialRecoveryTracker` (`otherStreak = 0`). |
| `running` | Tier 1 / 2 | `next_attempt` *(default)* | Appends `run.campaign_updated`. In-flight worker turn finishes under its captured revision. Next `runLaneLoop` iteration reloads parsed manifest (cached by `campaignRevision`) and applies new `editable_paths`, limits, caps, prompts, etc. Zero wasted tokens; zero interrupted judge jobs. |
| `running` | Tier 1 / 2 | `apply_now` | Appends `run.campaign_updated` + invokes `abortActiveWorkerTurn(runId)`. Aborts **only** in-flight worker LLM turns or backoff sleeps (cleans up worktree, zero `trial_error`/`errStreak`), **never** interrupts an active Judge job. Immediately starts next attempt on new revision. |
| `running` | Tier 3 *(requires `runs:edit_judge` + `confirmComparabilityBreak: true` if attempts exist)* | `next_attempt` *(default)* or `apply_now` | Every attempt binds `{ campaignRevision, judgeEpoch, manifest, snapshot }`. `apply_now` aborts worker turns only (never Judge); `next_attempt` lets active turns/judge finish under Epoch `E`. At loop top, lanes see `curRun.judgeEpoch !== coordinatorEpoch` and break cleanly; `finally` cleans up Epoch `E`'s snapshot once all lanes exit, queues `pendingRestarts.add(runId)`, and immediately starts Epoch `E + 1` (fresh `createJudgeSnapshot` → Judge-only Epoch Baseline → Epoch `E + 1` trials). *(See Gate 5 Q2 if owner prefers strictly requiring `status === "paused"` before Tier 3 edits.)* |

---

### `core/api` Actions, Zod Schemas, `PolicyGrant` & CLI (Gate 3 — Surface Parity)

Promotes `CORE_ACTIONS` from **`55 → 57`** with **zero** additions to `REST_NON_ACTION_ALLOWLIST` (`packages/control/src/door/rest.ts`). Keeps `runs.update_config` focused and backwards-compatible for lightweight Tier 1 patches (hardened to reject `mode` and validate `resources` via `sanitizeResources` + `validateRunComputeAllocation`), adds 3 compact fields (`campaignRevision`, `judgeEpoch`, `judgeContractDigest`) to `Run`, and adds 3 compact provenance fields (`campaignRevision`, `judgeEpoch`, `judgeDigest`) to `Att`.

| `ActionDef` Name | HTTP / MCP / CLI | `PolicyGrant` Capability | Idempotent? |
| --- | --- | --- | --- |
| **`runs.get_campaign`** *(new)* | `GET /v1/runs/:runId/campaign` · `runs_get_campaign` · `thermite runs get-campaign <runId>` | `runs:read` *(scoped to `{ runId, campaignId }`)* | **Yes** (`roNoStore`, `cache-control: no-store`) |
| **`runs.update_campaign`** *(new)* | `PATCH /v1/runs/:runId/campaign` · `runs_update_campaign` · `thermite runs update-campaign <runId>` + ergonomic `thermite edit <runId>` | `runs:write` *(+ handler-enforced **`runs:edit_judge`** for Tier 3; scoped to `{ runId, campaignId }`)* | **Yes** *(no-op when semantically identical YAML; CAS via `expectedRevision` → `409 CONFLICT`; standard `idempotencyKey`)* |
| `runs.update_config` *(hardened)* | `PATCH /v1/runs/:runId/config` · `runs_update_config` · `thermite runs update-config <runId>` | `runs:write` | **Yes** *(rejects `mode` & `SECRET_PATCH_KEYS`; validates `resources`)* |

- **19th Ergonomic CLI Command (`packages/cli/src/ergonomic.ts`):**
  - `thermite edit <runId> [--yaml <file>] [--editable-paths <glob,...>] [--apply-mode next_attempt|apply_now] [--confirm-comparability-break] [--calibrate-aa] [--resume] [--resolve-blocking-needs] [--dry-run] [--reason <text>] [--json]`
  - Zero collision with `thermite run` or any `CORE_ACTIONS` group. In an interactive TTY with no `--yaml`/field flags, fetches `runs.get_campaign`, opens `$VISUAL`/`$EDITOR` on a temporary `.yaml`, calls `runs.update_campaign(..., { dryRun: true })`, prints the unified diff + tier impact, and submits on confirmation; non-interactive `--json` works cleanly in scripts and CI.

#### Exact Zod Input & Output Schemas (`packages/core/src/api/actions.ts`)

Flat `z.object(...).superRefine(...)` matching `runs.directives_mutate` so `z.toJSONSchema()` (`packages/core/src/api/schema.ts:21`) generates clean top-level properties for OpenAPI, MCP, and CLI flags:

```ts
export const CampaignEditTierSchema = z.enum(["none", "runtime", "scope", "judge", "immutable"]);

export const CampaignRevisionSummarySchema = z.object({
  revision: z.number().int().nonnegative(),
  judgeEpoch: z.number().int().positive(),
  tier: z.enum(["initial", "bootstrap", "runtime", "scope", "judge"]),
  changedFields: z.array(z.string()),
  reason: z.string().optional(),
  actor: z.object({
    principalId: z.string(),
    principalKind: z.string(),
    grantId: z.string().optional(),
  }),
  at: z.string(), // ISO-8601
  yamlSha256: z.string(),
});

export const EpochBaselineSummarySchema = z.object({
  judgeEpoch: z.number().int().positive(),
  campaignRevision: z.number().int().nonnegative(),
  baseCommitRef: z.string(),
  status: z.enum(["pending", "measured", "failed"]),
  primary: z.number().optional(),
  noiseFloor: z.number().optional(),
  falsePositiveRate: z.number().optional(),
  judgeDigest: z.string().optional(),
  metrics: z.record(z.string(), z.unknown()).optional(), // e.g. goal-mode verifier/threshold counts
  detail: z.string().optional(),
  measuredAt: z.string().optional(),
});

export const CampaignMutabilityInfoSchema = z.object({
  canEdit: z.boolean(),
  canEditScope: z.boolean(),
  canEditJudge: z.boolean(),
  blockedReason: z.string().optional(),
  hasCurrentEpochAttempts: z.boolean(),
  requiresJudgeConfirmation: z.boolean(),
  runtimeFields: z.array(z.string()),
  scopeFields: z.array(z.string()),
  judgeFields: z.array(z.string()),
  immutableFields: z.array(z.string()),
});

// 1. runs.get_campaign (GET /v1/runs/:runId/campaign)
const rgcI = z.object({
  runId: id,
  includeHistory: z.boolean().optional(), // default true (bounded to 50)
});

const rgcO = z.object({
  runId: z.string(),
  campaignId: z.string(),
  campaignName: z.string(),
  mode: Mode,
  status: RunSt,
  repoUrl: z.string().nullable(),
  revision: z.number().int().nonnegative(),
  judgeEpoch: z.number().int().positive(),
  judgeContractDigest: z.string(),
  source: z.enum(["run_snapshot", "campaign_template"]),
  yaml: z.string(),
  yamlSha256: z.string(),
  manifest: z.record(z.string(), z.unknown()),
  mutability: CampaignMutabilityInfoSchema,
  epochBaseline: EpochBaselineSummarySchema.optional(),
  revisions: z.array(CampaignRevisionSummarySchema).optional(),
});

// 2. runs.update_campaign (PATCH /v1/runs/:runId/campaign)
const CampaignManifestPatchSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  device: z.string().trim().min(1).max(64).optional(),
  objective: z.string().max(16_000).nullable().optional(),
  editable_paths: z.array(z.string().min(1)).max(200).nullable().optional(),
  build: z.string().max(8_000).nullable().optional(),
  run: z.string().max(8_000).nullable().optional(),
  check: z.string().max(8_000).nullable().optional(),
  score: z.object({
    metric: z.string().trim().min(1).max(128).optional(),
    direction: MetricDir.optional(),
    minEffect: z.number().nonnegative().optional(),
    equivalenceBand: z.number().nonnegative().nullable().optional(),
  }).strict().optional(),
  goals: z.array(BootstrapGoalSpecS).max(64).nullable().optional(),
  reviewPanel: z.boolean().nullable().optional(),
  guards: z.array(GuardMetricS).max(64).nullable().optional(),
  secondaryMetrics: z.array(MetricSpecS).max(64).nullable().optional(),
  tertiaryMetrics: z.array(MetricSpecS).max(64).nullable().optional(),
  cases: z.record(z.string().min(1), z.looseObject({ hidden: z.boolean().optional() })).nullable().optional(),
  topic: z.string().max(2_000).nullable().optional(),
  questions: z.array(z.string().min(1)).max(64).nullable().optional(),
  seeds: z.array(z.string().min(1)).max(64).nullable().optional(),
  maxRounds: z.number().int().positive().nullable().optional(),
  limits: z.object({
    memoryMb: z.number().positive().nullable().optional(),
    timeoutMs: z.number().positive().nullable().optional(),
    maxTurns: z.number().int().positive().nullable().optional(),
    maxAttempts: z.number().int().positive().nullable().optional(),
    maxDurationMs: z.number().positive().nullable().optional(),
    maxSpendUsd: z.number().positive().nullable().optional(),
  }).strict().nullable().optional(),
  git: z.object({
    onChampion: z.enum(["push", "pr", "tag", "none"]).optional(),
    branch: z.string().trim().min(1).max(256).nullable().optional(),
    base: z.string().trim().min(1).max(256).nullable().optional(),
  }).strict().optional(),
  live: z.boolean().optional(),
  resources: ResAlloc.nullable().optional(),
  models: RunModelConfigPatchSchema.nullable().optional(),
  knowledge: z.object({
    readableCollections: z.array(id).max(64).nullable().optional(),
    ownRunOnly: z.boolean().optional(),
    briefingItemIds: z.array(z.number().int().positive()).max(50).optional(),
    briefingText: z.string().max(16_000).nullable().optional(),
  }).strict().optional(),
}).strict();

const rucI = z.object({
  runId: id,
  yaml: z.string().min(1).max(65_536).optional(),
  patch: CampaignManifestPatchSchema.optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  applyMode: ModelApplyModeSchema.optional(),        // default "next_attempt"
  confirmComparabilityBreak: z.boolean().optional(), // required for Tier 3 when current epoch has >= 1 attempt
  calibrateAA: z.boolean().optional(),               // optional 3-block runAACalibration on Tier 3
  resume: z.boolean().optional(),
  resolveBlockingNeeds: z.boolean().optional(),      // strictly non-audit config/trial_err/build_loop needs
  reason: z.string().trim().max(500).optional(),
  dryRun: z.boolean().optional(),
}).superRefine((v, ctx) => {
  if ((v.yaml !== undefined) === (v.patch !== undefined)) {
    ctx.addIssue({ code: "custom", path: [v.yaml !== undefined ? "patch" : "yaml"], message: 'Provide exactly one of "yaml" or "patch".' });
  }
});

const FieldDiffSchema = z.object({
  field: z.string(),
  tier: z.enum(["runtime", "scope", "judge", "immutable"]),
  reason: z.string(),
});

const rucO = z.object({
  runId: z.string(),
  dryRun: z.boolean(),
  changed: z.boolean(),
  revision: z.number().int().nonnegative(),
  previousRevision: z.number().int().nonnegative(),
  judgeEpoch: z.number().int().positive(),
  previousJudgeEpoch: z.number().int().positive(),
  epochBumped: z.boolean(),
  requiresRebaseline: z.boolean(),
  appliedTier: CampaignEditTierSchema,
  changedFields: z.array(z.string()),
  diff: z.array(FieldDiffSchema),
  unifiedDiff: z.string(),
  yaml: z.string(),
  yamlSha256: z.string(),
  judgeContractDigest: z.string(),
  status: RunSt,
  resumed: z.boolean(),
  resolvedNeedIds: z.array(z.string()),
  warnings: z.array(z.string()),
});
```

#### `PolicyGrant` Authorization, `thermite_audit` & Agent Wall Check

| Principal / Profile | `runs.get_campaign` (`runs:read`) | `runs.update_campaign` Tier 1–2 (`runs:write`) | `runs.update_campaign` Tier 3 (`runs:edit_judge`) | `resolveBlockingNeeds` *(non-audit `trial_err`/`build_loop`)* | `audit_hold` / `approval` needs |
| --- | :---: | :---: | :---: | :---: | :---: |
| **`viewer`** | Allowed (scoped) | `403 FORBIDDEN` | `403 FORBIDDEN` | `403 FORBIDDEN` | `403 FORBIDDEN` |
| **`operator`** | Allowed (scoped) | **Allowed** (scoped) | `403 FORBIDDEN` *(unless granted `runs:edit_judge`)* | Allowed for non-audit config/`trial_err` *(Gate 5 Q5)* | **NEVER touched** |
| **`autonomous_delegate`** (`runs:*`) | Allowed (scoped) | **Allowed** (scoped) | **Allowed** (`"runs:*"` matches `"runs:edit_judge"`) | **Allowed** (`needs:resolve`) | **NEVER touched** |
| **`owner`** (`*`) | Allowed | **Allowed** | **Allowed** | **Allowed** | **NEVER touched** |
| **`run_worker` / `run_advisor`** | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** | **`403 FORBIDDEN`** |

- **Scope & credential boundaries:** `autoScope` extracts `{ runId }`, and the handler additionally runs `evaluatePolicy` with `{ runId, campaignId: run.campaignId }` so campaign-scoped tokens work and out-of-scope tokens fail closed `403`. Campaign editing touches zero sealed secrets, so no `isOwnerSessionAuth` gate is added (Bearer `PolicyGrant` tokens and MCP callers have full parity with UI sessions; `SECRET_PATCH_KEYS` and embedded URL credentials fail `400 VALIDATION_ERROR`).
- **`thermite_audit`:** Extend `DoorAuditEntry` (`packages/core/src/api/types.ts:28`) with optional `scope?: ActionScope` so `handlers.ts:2232-2234` populates `thermite_audit.scope`. On committed Tier 3 edits (`dryRun !== true`), emit an additional explicit `thermite_audit` row (`action: "runs.update_campaign.judge"`, `capability: "runs:edit_judge"`, `scope: { runId, campaignId, revision, judgeEpoch, changedFields, yamlSha256 }`).
- **Agent wall check:** Internal `run_worker` and `run_advisor` principals hold zero Door tokens and remain unconditionally denied (`403 FORBIDDEN`) by `assertNotInternalCaller` (`packages/control/src/auth/index.ts:273-276`) and `isInternalPrincipal` (`packages/core/src/policy/evaluate.ts:48-49`). Judge snapshots remain read-only (`0444`/`0555`) strictly outside `worktreesDir`.

---

### UX & IA check (Gate 4)

#### 1. Placement & Surface Choice (`P.Sheet` `RunConfigSheet`)
- **Nav / plugin slot:** Zero new core nav slots (locked 5-slot nav untouched), zero new run tabs (stays at 5 tabs inside **Campaigns › Run Workspace**), zero rogue plugin chrome.
- **Why Wide Right Slide-Over `P.Sheet` (`680–740px` desktop / `100vw h-dvh` mobile):**
  - *vs. 6th Run tab:* avoids tab-hopping and preserves active tab scroll state (`Summary`, `Live trace`, `Attempts`, `Results`, `Journal`).
  - *vs. `M.BesidePanel` (`390px` default):* `BesidePanel` is unavailable on 3 of 5 tabs and cramps multi-column goal/guard editors and dual-gutter `M.DiffView`.
  - *vs. centered `M.ResponsiveDialog`:* right slide-over over subtle `bg-black/10` scrim keeps the left half of `RunView` (header, KPIs, chart, error banner) readable at `1440px`, provides a natural sticky header + pinned error strip + sticky save footer, and expands cleanly to `100vw h-dvh` on `390px` mobile with `16px` input font floor (`text-base sm:text-xs`) and safe-area insets.
  - Closing while dirty via `X`, backdrop click, or `Escape` opens `M.Confirm` (*"Discard unsaved configuration changes?"*).

#### 2. Clutter & Subtraction (Run Header Pixel Budget)
- Place **`Config`** (`SlidersHorizontalIcon`) as the primary top entry inside Magnesium's existing top-right **`M.Menu`** (`⋯`, `30px`, `packages/design-system/src/parts/opens.tsx:28-54`) — above **`Revision history`**, **`Clone as new run`**, and destructive **`Close run`** (`red: true`, last) — instead of adding a standalone button to `M.WorkbenchBar.actions`. Attach a subtle `6px` `M.Dot tone="working"` on the `⋯` trigger and the `Config` menu item only when a `next_attempt` revision is queued (zero revision pill clutter).
  - **Desktop (`1440px` & `1280px`):** `[Model (<=185px)] [git-sync (122px)] [Live (68px)] [Pause/Resume (80px)] [Explorer (icon-only < xl)] [Steer (main, 62px)] [⋯ (30px)]` → `~581px` at `1280px` (**`123px` narrower** than today's `704px` header while adding `Config`, `Revision history`, and `Clone as new run`, and preventing accidental `Close` clicks beside `Steer`).
  - **Mobile (`390px`):** Row 1 stays even cleaner (`[Model (<=140px)] [Pause/Resume] [Steer] [⋯]`), with `Config`, `Revision history`, `Clone as new run`, `git-sync`, `Live`, `Explorer`, and `Close run` inside `⋯` so mobile stays `<= 2` short lines with `0px` horizontal overflow.
- **Collapsible `KpiStrip` (mobile-first vertical budget):** The 5-card `KpiStrip` (`Champion | Verdicts | Active Lanes | Noise & Breakers | Usage & Cost`) is collapsible on both desktop and mobile via a flat hairline `Metrics ▾` / `Hide ▴` toggle (zero pill soup). It defaults to **collapsed on mobile (`< 768px`)** into a `~34px` single-line summary bar (`Champion 1.42 ms (-24.5%) · 3 promoted · Healthy · $1.84`) so the KPI grid never consumes half the phone viewport, and defaults to **expanded on desktop (`>= 768px`)**.
- **Secondary cross-links (no duplicate editors):** Replace bare `<M.Fold title="Run configuration">` raw JSON on the `Results` tab (`RunView.tsx:2749-2753`) with an `Effective configuration` summary + `Inspect / edit config` button (keeping raw runtime JSON collapsed underneath), and add an `Edit sync mode` link inside the `git-sync` popover (`RunView.tsx:2117-2128`).

#### 3. Contextual 2-Click Recovery (`detectConfigError`) & Empty / Dense / Read-Only / Error States
- **2-click paused-run recovery (`packages/ui/src/app/run-config-errors.ts`):** Mirrors `detectModelError` (`RunView.tsx:197-237`):
  - `Disallowed editable path(s)` (`trial_err`) → promoted out of `visibleNeeds` into top `M.Wrong` banner with **`Edit editable paths`** CTA → opens `RunConfigSheet` focused on **Scope & Paths**, renders 1-click remediation chips parsed from the error (`+ Add build.zig`, `+ Add zig/src/kernels/**`, `+ Allow all (**)`), and sets footer primary CTA to **`Save & resume`**.
  - `build_loop` / command failure loop → top `M.Wrong` banner with **`Edit build & eval`** CTA → opens **Commands, Score & Goals** with `Save & resume` (or Tier 3 `Review & confirm` when `attemptsCount > 0`).
  - `invalid_yaml` / `missing_campaign` → top `M.Wrong` banner with **`Fix campaign YAML`** CTA → opens directly in **`Raw YAML`** with parser error pinned at top and **`Save & resume`**.
  - Optional deep-link hash `#/runs/<runId>?config=paths|commands|limits|yaml|history` lets `HomeView`'s `Needs you` card and CLI output jump straight to the target section (zero new top-level routes).
- **Structured ↔ Raw YAML ↔ History (N) modes:**
  - **Structured:** 4 tier-grouped sections (**1. Scope & Paths** [Tier 2, expanded], **2. Commands, Score & Goals** [Tier 3, quiet `Changes start Epoch N+1` label turning `text-needs` only when dirty; preserves `cases:` via Raw YAML link], **3. Limits & Budgets** [collapsed unless set; honest `"No cap (unlimited)"` / `"Host default"` placeholders per Tenet #7 / `DROP-08`], **4. Models & Compute** [links/reuses `MP.ModelPicker` + `<ResourceAllocationPicker multiMachine compact autoAttachDefault={false} />`]) + **5. Immutable Identity** (`M.Facts`: Mode, Repo, Device, Campaign ID, Run ID + **`Clone as new run`** pre-hydrating `#/campaigns/new`).
  - **Raw YAML:** Surgical top-level-key patcher (`patchCampaignYamlTopLevel` in `@thermite/core/campaign`) preserves comments and untouched `cases:` blocks; toggling back to `Structured` blocks on syntax errors with an inline `M.Wrong` line diagnostic; editing Tier 4 keys (`mode:`/`repo:`) shows inline `M.Wrong` with `Revert immutable fields` and `Clone as new run with this YAML`.
  - **History (N):** `M.HairlineList` newest-first with expandable per-revision `M.DiffView` and forward-only `Load into editor` (for writable open runs).
- **Tier 3 Review & Confirm gate (proportional friction per `DROP-09`):**
  - Tier 1/2 edits save in 1 calm step (inline summary + `M.Segmented` `Next attempt (default)` / `Cancel turn & apply now` when running; optional `Review diff`).
  - Tier 3 edits on runs with `attemptsCount > 0` require an in-sheet **`Review & confirm`** step displaying field impact list, unified `M.DiffView`, `--needs-card` warning (`Epoch E → E+1`, current champion re-baseline, prior history preserved), optional `Run 3-block A/A calibration` checkbox, and mandatory **`P.Checkbox`** confirmation enabling **`Apply & re-baseline`**.
- **Read-only (`viewer` & `completed`/`closed`) and `409 CONFLICT` states:**
  - `packages/ui/src/App.tsx` fetches existing `GET /v1/auth/me` alongside `/v1/auth/status` and passes `grant` to `RunView` (plus server-side `mutability` flags from `runs.get_campaign`). `viewer` grants and `completed`/`closed` runs open a crisp **`Overview | YAML | History (N)`** read-only sheet (`M.Facts`, `Copy YAML`, and `Clone as new run` for writable closed runs — zero disabled form clutter).
  - Stale `expectedRevision` (`409 CONFLICT`) surfaces an inline `M.Wrong` alert (*"Revision N was updated by another operator"*) with **`Reload latest`** so neither edit is silently lost.
- **Post-save continuity:** Queued `next_attempt` edits show a calm `rounded-md border bg-sidebar` hairline strip with a circular `6px` `M.Dot tone="working"` in `WorkbenchBar.children` (sibling of `pendingSwitch`, zero colored left border per `REQ-065` `"Left-border = selected only"`); `AttemptsGridCard` renders hairline epoch dividers (`— Config rev 3 · Judge Epoch 2 (re-baselined) —`, reusing the model-switch divider at `RunView.tsx:538-542`); `M.StepChart` defaults to the active epoch with a compact epoch switcher only when `maxEpoch > 1`; `KpiStrip` appends `· Epoch N` only when `judgeEpoch > 1`.

#### 4. One Home, One Word (Locked Vocabulary)

| Concept | Locked Term | Primary Home | Banned Synonyms |
| --- | --- | --- | --- |
| Open run manifest drawer | **`Config`** | `RunView` `M.Menu` (`⋯`, top entry with `SlidersHorizontalIcon`) | Edit campaign, Settings, Manifest |
| Evaluation contract generation | **`Judge epoch`** (`Epoch N`) | `RunConfigSheet`, `AttemptsGridCard` divider, `StepChart` | Version, Generation, Reset |
| Monotonic per-run edit counter | **`Revision`** (`rev N`) | `RunConfigSheet` header & `History (N)` | Snapshot ID, Patch # |
| Active-run apply timing | **`Next attempt`** / **`Cancel turn & apply now`** | `RunConfigSheet` `M.Segmented` | Rolling, Force apply, Hot reload |
| Paused error fix & continue | **`Save & resume`** | `RunConfigSheet` footer (paused recovery) | Fix & restart, Unblock |
| Tier 3 comparability gate | **`Review & confirm`** → **`Apply & re-baseline`** | `RunConfigSheet` Tier 3 step | Force save, Override judge |
| Tier 4 / closed run fork | **`Clone as new run`** | `RunConfigSheet` Identity & `M.Menu` (`⋯`) | Fork campaign, Duplicate, Re-run |

#### 5. Magnesium Component Reuse & Interactive Mockup Verification Matrix
- **Design-system additions required:** **ZERO.** Reuses shipped `P.Sheet`, `M.DiffView`, `M.Segmented`, `M.Menu`, `M.Confirm`, `M.Wrong`, `M.Loading`, `M.Nothing`, `M.Fold`, `M.TextInput`, `M.TextArea`, `M.Select`, `P.NativeSelectOption`, `P.Checkbox`, `P.Switch`, `P.Separator`, `M.Facts`, `M.CopyId`, `M.Status`, `M.Dot`, `M.HairlineList`, `P.Badge`, `ProviderMark`, `MP.ModelPicker`, and `ResourceAllocationPicker` (`autoAttachDefault={false}`) with strictly semantic `presets/thermite.css` tokens. Optional `~25 LOC` product-neutral `M.Callout` helper in `packages/design-system/src/parts/states.tsx` if helpful during build.
- **Form consolidation (removes existing duplication):** Extract `MetricSpecListEditor`, `GuardMetricListEditor`, `GoalListEditor`, `EditablePathsField`, `GitSyncFields`, and `CommandsAndScoreFields` once into `packages/ui/src/app/CampaignFields.tsx` and share across `CampaignsView.tsx`, `BootstrapView.tsx`, and `RunConfigSheet.tsx`.
- **Interactive HTML mockup ([`docs/plan/v1/mockups/_completed/edit-existing-run.html`](../../mockups/_completed/edit-existing-run.html)):** 100% offline self-contained HTML using exact Magnesium OKLCH `thermite.css` Light & Dark tokens (synced to `REQ-065` `"Left-border = selected only"` with uniform `1px` semantic hairlines and zero static left stripes, and `REQ-066` zero sidebar theme toggle) covering 5 interactive scenarios (`Paused (editable_paths)`, `Active (Tier 2 edit)`, `Tier 3 (Judge edit)`, `Viewer / Closed (Read-only)`, and `409 Conflict / Immutable`) across all 4 viewport/theme pairs:

| Viewport | Light Mode Checks | Dark Mode Checks |
| --- | --- | --- |
| **Desktop `1440×900`** | Single-line `WorkbenchBar` (`⋯` menu with `Config` at top), `~700px` right slide-over over subtle scrim leaving `RunView` readable, `Structured ↔ Raw YAML ↔ History` live sync, `M.DiffView` dual gutters, Tier 3 `--needs-card` warning & Epoch 2 divider/chart, `0px` horizontal overflow, `0` console errors | Same checks with exact dark OKLCH neutrals (`oklch(0.145 0 0)` / `oklch(0.205 0 0)`), `#f0712a` flame CTA, `#2c200e` / `#fbbf24` Tier 3 alert contrast, and dark `diff-add`/`diff-del` gutters |
| **Mobile `390×844`** | Compact header (`<= 2` rows, `Config` & rare actions in `⋯`), `KpiStrip` collapsed by default into `~34px` single-line summary bar (toggles cleanly), `100vw h-dvh` full-width sheet with pinned top context/error strip, `>= 16px` input font floor, sticky footer with safe-area padding, `0px` horizontal overflow, `0` console errors | Same checks with verified contrast on dark mobile sheet header, collapsed KPI bar, quick-add path chips, Tier 3 confirmation checkbox, and read-only `Overview \| YAML \| History` tabs |

---

### Files, Schema, LOC Bounds & Cut Line

| Package / Path | Single-Job Responsibility | Est. LOC |
| --- | --- | ---: |
| `packages/core/package.json`, `packages/core/src/campaign/{index,yaml,diff,patch,unified-diff}.ts` | Pure `zod`-only `@thermite/core/campaign` extraction: YAML parser/renderer, `normalizeEditablePaths`, `applyCampaignManifestPatch`, surgical `patchCampaignYamlTopLevel`, `buildUnifiedDiff`, `canonicalizeJudgeContract`, and 4-tier `classifyCampaignDiff` | `~310` |
| `packages/core/src/{policy/types.ts,api/types.ts,api/actions.ts,machine/events.ts,machine/state.ts,machine/reduce.ts}` | Add `"runs:edit_judge"` to `CORE_CAPABILITIES`; add `DoorAuditEntry.scope`; register `runs.get_campaign` & `runs.update_campaign` (`55 → 57`) + compact fields on `Run`/`Att`; add `run.campaign_updated` & `run.epoch_baseline_recorded` events, `RunState`/`AttemptState` epoch fields, cross-epoch `attempt.promoted` guard, and `reduce.ts:136` `mode` freeze fix | `~140` |
| `packages/control/src/{campaigns/yaml.ts,door/handlers.ts,door/run-data.ts,runtime.ts,engine/scheduler.ts,engine/bootstrap.ts,plugins/git-sync/index.ts}` | Re-export pure campaign helpers from `yaml.ts`; snapshot `campaignYaml`/`repoId` on `runs.start` & safe `runs.confirm_bootstrap`; implement `runs.get_campaign` & `runs.update_campaign` (CAS, `dryRun`, `runs:edit_judge`, `thermite_audit` `scope` + judge audit row, bounded `resolveBlockingNeeds`, `resume`, `kb.setRunScope`, `toRun()` epoch-scoped rollups); reload manifest per attempt, dynamic caps/lane reconciliation, ref-counted `createJudgeSnapshot` epoch drain & Judge-only Epoch Baseline / optional 3-block `runAACalibration`; `git-sync` `pullRun` fallback to `epochBaseAttemptId` | `~590` |
| `packages/cli/src/ergonomic.ts` | Add 19th ergonomic workflow `thermite edit <runId>` (TTY `$EDITOR` + `--dry-run` diff preview + flag & `--json` non-interactive modes) | `~120` |
| `packages/design-system/src/parts/states.tsx` *(optional)* | Optional `~25 LOC` product-neutral `M.Callout` hairline helper (zero required DS changes) | `~25` |
| `packages/ui/src/{App.tsx,app/api.ts,app/CampaignFields.tsx,app/run-config-errors.ts,app/RunConfigSheet.tsx,app/RunView.tsx,app/CampaignsView.tsx,app/BootstrapView.tsx,app/ResourceAllocationPicker.tsx}` | Fetch `GET /v1/auth/me` in `App.tsx`; extract shared `CampaignFields.tsx`; add `autoAttachDefault?: boolean` to `ResourceAllocationPicker`; add `detectConfigError` 2-click recovery banners + 1-click path chips; build `RunConfigSheet` (`P.Sheet`, `Structured ↔ Raw YAML ↔ History`, Tier 3 `Review & confirm`, `viewer`/closed read-only, `Clone as new run` handoff); consolidate `RunView` header (`M.Menu` `⋯` with `Config` at top), pending-revision banner, `AttemptsGridCard` epoch dividers, active-epoch `M.StepChart`, and `Results`/`git-sync` cross-links | `~645` |
| **Production Subtotal** *(bound `<= 2,150`)* | | **`~1,830`** |
| `packages/core/tests/campaign-edit.test.ts` | Pure Sans-I/O unit suite (`< 500ms`): 4-tier `classifyCampaignDiff`, `canonicalizeJudgeContract`, surgical YAML patch preservation of comments/`cases:`, `buildUnifiedDiff`, `run.campaign_updated` / `run.epoch_baseline_recorded` reducer, cross-epoch `attempt.promoted` refusal, `reduce.ts:136` `mode` immutability, and `runs:edit_judge` `PolicyGrant` matrix (`viewer`/`operator`/`autonomous_delegate`/`owner`/`run_worker`/`run_advisor`) | `~320` |
| `packages/control/tests/run-campaign-edit.test.ts` | PGlite + Door/REST/MCP/CLI contract & runtime suite: legacy fallback (`revision: 0`), sibling-run snapshot isolation, `expectedRevision` `409 CONFLICT`, `dryRun`, Tier 2 `editable_paths` + `resolveBlockingNeeds` + `resume` recovery (leaving `audit_hold` untouched), Tier 3 `judgeEpoch` bump + ref-counted `createJudgeSnapshot` + Epoch Baseline / 3-block `runAACalibration` + baseline-failure pause before worker turns + `attempts.rejudge` cross-epoch promotion, `thermite_audit` rows, and 5 latent-bug regression tests | `~420` |
| `packages/ui/tests/run-config-errors.test.ts` & `scripts/checks/edit-existing-run.playwright.mjs` *(outside `packages/*/tests` so `npm test` stays Node-only)* | Pure `detectConfigError` parser tests + real headless Playwright verification at `1440×900` & `390×844` in Light & Dark across paused recovery, Tier 2 live edit, Tier 3 Review & Confirm + epoch chart/divider, viewer/closed read-only, and `409` reload | `~260` |
| **Test Subtotal** *(bound `<= 1,100`)* | | **`~1,000`** |

- **Schema / migrations:** `None (0 new SQL migrations)`.
- **Not in this phase:**
  - `campaigns.update` reusable template editor (`REQ-004` — remains cleanly separate from editing an existing run).
  - Adding `judge_files` or arbitrary `env` YAML syntax to `CampaignManifestSchema` (classified and reserved in `classifyCampaignDiff` as Tier 3 for forward safety, not newly parsed in `yaml.ts`).
  - Automatic bulk rejudging of all prior-epoch attempts on a Tier 3 edit (operators selectively invoke existing `attempts.rejudge` when desired).
  - Destructive history truncation or editing `completed`/`closed` runs in place (use `Clone as new run`).
- **Cut order if LOC bound is pressured (up to `~210 LOC` cuttable without touching any core invariant):**
  1. Skip optional `M.Callout` DS helper (`~25 LOC`) and keep semantic hairline classes inline in `RunConfigSheet`.
  2. Defer `#/runs/<runId>?config=...` hash deep-linking from `HomeView` (`~45 LOC`).
  3. Defer interactive TTY `$EDITOR` spawning inside `thermite edit`, keeping flag/file + `--dry-run` + `--json` CLI ergonomics (`~60 LOC`).
  4. Defer `History (N)` per-revision `Load into editor` convenience button while keeping full read-only `M.DiffView` revision history (`~80 LOC`).
  - **Never cut:** Per-run event-sourced `RunState.campaignYaml` snapshot isolation, pure `@thermite/core/campaign` 4-tier `classifyCampaignDiff` + surgical YAML patcher, `CORE_ACTIONS` `runs.get_campaign` + `runs.update_campaign` with `expectedRevision` CAS & `dryRun`, Tier 3 `judgeEpoch` + read-only `createJudgeSnapshot` + Judge-only Epoch Baseline + cross-epoch promotion guard + `runs:edit_judge` + `run_worker`/`run_advisor` `403`, all 5 latent-bug fixes, 2-click `detectConfigError` `Save & resume` recovery, and `viewer`/closed read-only parity.

---

## 4. Checklist (Gate 6)

**M1. Core Sans-I/O, State Machine & Policy Contract**
- [x] Pure Sans-I/O suite (`packages/core/tests/campaign-edit.test.ts`) passes in `< 1s`: 4-tier `classifyCampaignDiff` across all manifest fields, `canonicalizeJudgeContract`, surgical `patchCampaignYamlTopLevel` preserving comments & hidden `cases:`, `buildUnifiedDiff`, `run.campaign_updated` / `run.epoch_baseline_recorded` replay, zero ghost epochs, cross-epoch `attempt.promoted` refusal, `reduce.ts:136` `mode` immutability, and `PolicyGrant` capability checks (`viewer`, `operator`, `autonomous_delegate` via `runs:*`, `owner`, and `403 FORBIDDEN` for `run_worker`/`run_advisor`).
- [x] `npm run check:boundaries` confirms `@thermite/core/campaign` imports only `zod` (zero `node:*`, zero clock/RNG/crypto/timers/env/fetch) and `CORE_ACTIONS` (`55 → 57`) matches `REST_NON_ACTION_ALLOWLIST` with zero surface splits.

**M2. Control Runtime, Epoch Baseline, CLI, UI, Docs & Verification**
- [x] Integration & security tests (`packages/control/tests/run-campaign-edit.test.ts`, `packages/control/tests/api-parity-security.test.ts`, `packages/control/tests/portal.test.ts`, `packages/cli/tests/cli.test.ts`) pass: legacy fallback (`revision: 0`) + sibling-run isolation (`thermite_campaigns.yaml` untouched), `expectedRevision` `409 CONFLICT`, `dryRun` preview, Tier 2 `editable_paths` + `resolveBlockingNeeds` (never resolving `audit_hold`/`approval`) + `resume`, Tier 3 `judgeEpoch` bump + ref-counted `createJudgeSnapshot` outside `worktreesDir` + Judge-only Epoch Baseline (and `calibrateAA: true` 3-block `runAACalibration`, plus baseline-failure pause before spending worker tokens) + `attempts.rejudge` cross-epoch promotion + epoch-scoped `toRun()` metrics, `thermite_audit` `scope` + judge audit rows, `thermite edit <runId>`, and regression tests for all 5 latent hazards.
- [x] Real headless Playwright browser check (`node scripts/checks/edit-existing-run.playwright.mjs`) passes at `1440×900` & `390×844` in **Light and Dark** modes: `0` console errors, `0` failed requests, `0px` horizontal overflow, single-line desktop header (`⋯` → `Config`), 2-click `Disallowed editable path(s)` → `+ Add <path>` → `Save & resume` recovery, Tier 3 `Review & confirm` with `M.DiffView` + checkbox + Epoch 2 divider & active-epoch `M.StepChart`, clean `viewer`/closed read-only `Overview | YAML | History (N)`, `Clone as new run` pre-hydrating `#/campaigns/new`, dirty-close `M.Confirm`, and `409` reload recovery.
- [x] Full local verification suite passes (`< 60s`): `npm run check -- --all` (`typecheck`, `lint`, `check:public`, `check:design`, `check:boundaries`, `docs:check`, `test`, `build:ui`), `node scripts/checks/public.mjs --untracked` (`0` hits), and `node --experimental-strip-types scripts/generate-api-docs.mjs --check`.
- [x] Docs & attribution updated in the same commit: regenerate [`docs/reference/api-mcp-cli.md`](../../../../reference/api-mcp-cli.md) via `npm run docs:generate`, update [`docs/v1-quickstart.md`](../../../../v1-quickstart.md) and [`docs/plan/v1/site/handoffs.html`](../../site/handoffs.html), add the Gate 2 prior-art entries/notes in [`CREDITS.md`](../../../../../CREDITS.md) (**Modal**, **Quadrillion Qualia**, **Argo Workflows**, **HashiCorp Nomad** + updated notes for already-credited systems), and promote `REQ-058`–`REQ-061` to `Accepted` in [`docs/plan/v1/requirements.md`](../../requirements.md).

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Reproduce a paused `Disallowed editable path(s)` run on real Control + Runner, click `Edit editable paths` → `+ Add <path>` → `Save & resume`, and verify the run clears its breaker badge, snapshots revision `1` without altering `thermite_campaigns.yaml`, and completes the next attempt cleanly.
- [ ] Perform a Tier 3 `run:` or `goals:` edit on a run with prior attempts via both UI (`Review & confirm`) and CLI (`thermite edit <runId>`), verify Epoch `2` baseline runs before any worker turn, verify prior Epoch `1` attempts stay preserved behind the epoch divider without false chart connections, and verify mobile `390px` Light & Dark ergonomics on a phone.

---

## 5. Locked Decisions & Owner Sign-Off (Gate 5 — Approved)

All 7 design decisions were reviewed and locked with the owner on `2026-12-04` (alongside [`docs/plan/v1/mockups/_completed/edit-existing-run.html`](../../mockups/_completed/edit-existing-run.html)):

1. **Per-run snapshot isolation vs. template mutation — LOCKED: Strictly per-run snapshot.**  
   `runs.update_campaign` never mutates `thermite_campaigns.yaml` (preserving sibling runs, deterministic event replay, and `{ runIds }` `PolicyGrant` isolation). Reusable template edits stay in `campaigns.update` (`REQ-004`).
2. **Tier 3 capability split (`runs:edit_judge` vs. `runs:write`) — LOCKED: Distinct `runs:edit_judge` capability.**  
   Added `"runs:edit_judge"` to `CORE_CAPABILITIES` — automatically matched by `autonomous_delegate` (`"runs:*"`) and `owner` (`"*"`), while default `operator` (`"runs:write"`) stays restricted to Tier 1–2 unless explicitly granted `runs:edit_judge`. Internal `run_worker` / `run_advisor` remain unconditionally `403 FORBIDDEN`.
3. **`resolveBlockingNeeds: true` authorization for `operator` (`runs:write`) — LOCKED: Allowed strictly for non-audit system blockers.**  
   Permitted under `runs:write` strictly for system-opened config/`trial_err`/`build_loop`/`yaml`/`epoch_baseline` needs — strictly never `audit_hold`, `audit_timeout`, or `approval`.
4. **Tier 3 edits while actively `running` — LOCKED: Automatic epoch-draining cutover.**  
   Allowed on `running` runs (`confirmComparabilityBreak: true` required when current epoch has attempts); `next_attempt` finishes in-flight Epoch `E` judge jobs cleanly and `apply_now` aborts worker turns only (never active Judge jobs), then restarts into Epoch `E + 1` with fresh `createJudgeSnapshot` + Epoch Baseline.
5. **Tier 3 Epoch Baseline A/A block default (`hill_climb`) — LOCKED: 1 paired block default + opt-in `calibrateAA: true` (3-block `runAACalibration`).**  
   Always runs a fast 1-paired-block Judge verification (2 legs + `guards[]` + `hidden` cases) on `epochBaseCommitRef` before Epoch `E + 1` worker turns; `calibrateAA: true` opts into 3 paired A/A blocks for noise floor & false-positive calibration.
6. **`score.minEffect` & `score.equivalenceBand` tier — LOCKED: Tier 2 (`scope`).**  
   Live statistical promotion hurdle per `REQ-012` (no epoch bump or re-baseline; bumps `campaignRevision` + emits audit logs). `score.metric` and `score.direction` remain strictly Tier 3 (`judge`).
7. **Run Workspace surface & header layout — LOCKED: Wide right `P.Sheet` (`Config`) inside top-right `⋯` menu.**  
   Wide right slide-over `P.Sheet` (`RunConfigSheet`) opened from **`Config`** as the primary top entry inside the top-right `M.Menu` (`⋯`) — above `Revision history`, `Clone as new run`, and destructive `Close run` (`red: true`, last) — keeping `WorkbenchBar` clean and narrow without a standalone `Config` header button (with `M.Dot` pending indicator on `⋯` / `Config` when a `next_attempt` revision is queued, plus all contextual recovery CTAs like `Edit editable paths`). Full phase scope confirmed (including all 5 latent core bug fixes, `thermite edit <runId>` CLI, `History (N)` forward-only `Load into editor`, and `#/runs/:id?config=...` deep links).

- **Owner Sign-Off:** `[x] Approved to build` — Owner: signed off via `/grill-me` · Date: `2026-12-04` · Decisions locked: `Q1–Q7 locked above (full scope; ready to start Gate 6 build on owner go)`.

---

## What the build changed

*Updated during Gate 6 build close-out (`2026-12-04`); `Human checks` remain unchecked pending owner sign-off before `git mv` to `docs/plan/v1/phases/_completed/edit-existing-run.md`.*

- **Plan vs. built deltas:**
  - **Zero SQL migrations, zero new runtime deps, and zero design-system LOC:** Skipped the optional `M.Callout` helper in `packages/design-system` (`0` LOC vs. `~25` estimated) and built `RunConfigSheet` directly on shipped Magnesium primitives/parts (`P.Sheet`, `M.DiffView`, `M.Segmented`, `M.Confirm`, `M.Wrong`, `M.HairlineList`, `P.Checkbox`, `M.Facts`, `M.CopyId`).
  - **All 7 locked Gate 5 decisions & all 5 latent hazards shipped intact:** Per-run `RunState.campaignYaml` snapshot isolation (zero mutations to `thermite_campaigns.yaml`, lazy `revision: 0` fallback), distinct `runs:edit_judge` capability (`autonomous_delegate` `runs:*` allowed, default `operator` denied Tier 3, internal `run_worker`/`run_advisor` unconditionally `403`), bounded non-audit `resolveBlockingNeeds`, automatic Tier 3 epoch-draining cutover (never interrupting active Judge jobs), Judge-only 1-block Epoch Baseline + opt-in 3-block `runAACalibration`, Tier 2 `score.{minEffect,equivalenceBand}`, wide right `RunConfigSheet` opened from top-right `⋯ → Config` with red `Close run` last, collapsible `KpiStrip` (collapsed by default `< 768px`, expanded `>= 768px`), shared `CampaignFields.tsx`, `thermite edit <runId>` (19th ergonomic workflow), `History (N)` forward-only `Load into editor`, and `#/runs/:runId?config=...` deep links.
  - **Real-browser Playwright catch fixed during Gate 6:** Running `node scripts/checks/edit-existing-run.playwright.mjs` caught a Tailwind selector-specificity override in `packages/ui/src/app/RunConfigSheet.tsx:843` where `P.SheetContent`'s `data-[side=right]:w-3/4` and `data-[side=right]:sm:max-w-sm` clamped mobile width to `292.5px` and desktop width to `384px`; fixed with explicit `data-[side=right]:w-full data-[side=right]:max-w-none data-[side=right]:sm:w-[700px] data-[side=right]:sm:max-w-[740px]` and re-verified (`700px` desktop, `390px` mobile).
- **Actual LOC vs. bound (exact `git diff --numstat` + new files):**
  - **Production total: `+5,923` net prod LOC (`+7,791 / -1,868`) vs. `<= 2,150` estimate** *(over the original estimate; itemized honestly below)*:
    - **`packages/core`:** `+1,953` net (`+1,964 / -11`: modified `package.json` & `src/{api,machine,policy,index}` `+496 / -11` + new `src/campaign/{yaml,patch,diff,unified-diff,index}.ts` `1,468`). Note that `packages/core/src/campaign/yaml.ts` (`725` LOC) is a **1:1 net-neutral extraction** from `packages/control/src/campaigns/yaml.ts` (`-626`) and `packages/control/src/engine/bootstrap.ts` (`-72`); excluding that move, net-new core logic is **`+1,228` LOC** (vs. `<= 480` bound, driven by lossless surgical YAML patching in `patch.ts` `370`, full 4-tier classifier `diff.ts` `245`, LCS unified diff `unified-diff.ts` `124`, Zod patch/revision schemas in `actions.ts` `+181`, and epoch/carry-forward reducer in `reduce.ts` `+196`).
    - **`packages/control`:** `+689` net (`+1,475 / -786`: `handlers.ts` `+851/-25`, `runtime.ts` `+543/-54`, `scheduler.ts` `+39/-5`, `git-sync/index.ts` `+9/-4`, `portal.ts` `+7`, `run-data.ts` `+6`, `server.ts` `+3`, offset by `-698` extracted to `@thermite/core/campaign`). Excluding the `-698` move to core, net-new control logic is **`+1,387` LOC** (vs. `<= 680` bound, driven by full `runs.get_campaign`/`runs.update_campaign` CAS/dryRun/KB/audit/epoch rollups in `handlers.ts` and dynamic manifest reload + ref-counted epoch drain + Judge-only Epoch Baseline / 3-block `runAACalibration` across all 3 campaign modes in `runtime.ts`).
    - **`packages/cli`:** **`+135` net** (`+141 / -6`: `ergonomic.ts` `+133/-2`, `format.ts` `+5/-4`, `index.ts` `+3`) — **within `<= 140` bound**.
    - **`packages/design-system`:** **`0` LOC** — **within `<= 30` bound**.
    - **`packages/ui`:** **`+3,146` net** (`+4,211 / -1,065`: new `RunConfigSheet.tsx` `2,302`, `CampaignFields.tsx` `648`, `run-config-errors.ts` `389`; modified `RunView.tsx` `+670/-181`, `App.tsx` `+26/-7`, `api.ts` `+18`, `ResourceAllocationPicker.tsx` `+9/-1`, offset by deduplicating `BootstrapView.tsx` `+49/-485` and `CampaignsView.tsx` `+100/-391` onto `CampaignFields.tsx`). Over the `<= 820` UI estimate primarily because `RunConfigSheet.tsx` (`2,302` LOC) implements complete mode-aware structured editors (`hill_climb`, `goal`, `research`), raw YAML round-trip, revision history with expandable diffs & forward-only load, Tier 3 `Review & confirm`, read-only `viewer`/closed views, `409` reload recovery, and `Clone as new run` in one clean drawer without cutting any planned workflow.
  - **Tests & Playwright checks total: `+4,476` net (`+4,480 / -4`) vs. `<= 1,100` estimate:**
    - `packages/core/tests/`: `+925` net (`campaign-edit.test.ts` `845`, `api.test.ts` `+52/-1`, `machine.test.ts` `+31/-2`).
    - `packages/control/tests/`: `+1,652` net (`run-campaign-edit.test.ts` `1,652`, `portal.test.ts` `+1/-1`).
    - `packages/cli/tests/cli.test.ts`: `+433`.
    - `packages/ui/tests/run-config-errors.test.ts`: `260`.
    - `scripts/checks/edit-existing-run.playwright.mjs`: `1,206` (outside `packages/*/tests` so `npm test` stays fast and Node-only).
- **Verified commands (Gate 6):**
  - `node scripts/checks/edit-existing-run.playwright.mjs` — PASS (`1440×900` & `390×844` Light/Dark, real in-process Control + PGlite + built UI + `viewer` Bearer session; `0` console/page/HTTP errors, `0px` overflow).
  - `node --experimental-strip-types scripts/generate-api-docs.mjs --check` — PASS (`docs/reference/api-mcp-cli.md` synced to `57` `CORE_ACTIONS` & `19` ergonomic CLI commands).
  - `npx biome check scripts/` & `npx tsc --noEmit -p tsconfig.json` — PASS (`0` errors, `0` warnings).
  - `npm run check:public` & `node scripts/checks/public.mjs --untracked` — PASS (`0` hits).
  - Full workspace `npm run check -- --all` verified by independent Gate 6 final verifier.
- **Not tested / follow-ups:**
  - The 2 **Human checks** above remain intentionally unchecked for the owner: (1) live Control + Runner reproduction of a paused `Disallowed editable path(s)` run recovered in 2 clicks, and (2) live Tier 3 `run:`/`goals:` edit with Epoch 2 baseline execution on real runner hardware plus physical phone `390px` Light/Dark ergonomics.
  - `campaigns.update` reusable template editing (`REQ-004`) remains a separate workflow by design.
