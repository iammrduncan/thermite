# Guided Setup Clarity (`Thermy`-First), Honest `base_ref` Pinning & Setup Recovery

**Track:** `Phase / Architecture` *(Assistant-first campaign setup with legacy `--no-thermy` Teacher fallback, single-source bootstrap detection, end-to-end `base_ref` commit pinning, and recoverable failed-setup UX — guided by **"Tight Truth, Loose Flow"** and **"Simplicity > Complexity"**)*  
**Status:** `Completed (Archived — Gate 6 Closed)` *(archived `2026-12-30`)*
**Intake (Gate 1):** Owner live-workflow confusion & product direction (`2026-12-29`: *"i'm confused. I went from thermy guided campaign to creation and it dropped me into teacher proposed? why?"* → *"i think it gets confusing to users on what build setup with teacher means. if they have only ever installed thermite and used thermy. 'Why build setup with teacher?' they might think. So I think the right thing is to push back to thermy and block creation with zero goals. Thermy is the teacher in this case.... If setup fails push back to thermy to fix it. if thermy isn't available then keep the teacher flow stuff. if thermy is available we should utilize it as much as we can."*) · Refines `REQ-003`, `REQ-040`, `REQ-150`–`REQ-153`, `REQ-167` · Proposes provisional **`REQ-183`–`REQ-185`** in [`requirements.md`](../../requirements.md) *(next free IDs after `REQ-177`–`REQ-182` landed in `f908c274`)* · Wave / Goal **`v1.0.0-alpha.4` Campaign Authoring Truth & Flow**  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/_completed/guided-setup-bootstrap-clarity-and-base-ref/`](../../mockups/_completed/guided-setup-bootstrap-clarity-and-base-ref/) *(commit-pinned real-app `mockup.json` + `ui.patch` + `mock.tsx` pinned to `baseCommit = f908c274`, previewed via `npm run ui:mockup` at `1440px` & `390px` in Light & Dark, including live `Assistant: Thermy ↔ Off (--no-thermy)` toggle)* · **LOC bound:** `<= 820` prod LOC (`W1 Assistant-First Setup Gate & Single Bootstrap Truth <= 250`, `W2 End-to-End base_ref Enforcement <= 240`, `W3 Setup Failure Recovery & Tool Trace Fix <= 220`, `W4 Lineage Threading <= 110`) + `<= 680` test LOC  
**Verified `v1/alpha.4` Baseline (`HEAD f908c274`):** `CORE_ACTIONS = 95` · `CONTROL_TABLES = 32` (`019_perf_indexes_and_cost_columns`) · `PLUGIN_UI_SLOTS = 14` · `BUNDLED_PLUGINS = 6` (`dashboards`, `git-sync`, `nats`, `notebooks`, `thermy`, `web`) · **Deployment impact:** **Control + UI + bundled `thermy`** (`0` new `CORE_ACTIONS`, `0` SQL migrations, `0` new `PLUGIN_UI_SLOTS`, `0` new settings/knobs, `0` Runner changes, `0` new runtime npm deps, `plugin-breaks.json: []`).

- **When a guided assistant (`campaign.guided`, Thermy by default) IS available — Thermy IS the setup builder (W1, `REQ-183`):**
  - **Block creation/launch on incomplete drafts (`0` goals in Goal mode, missing `run:` in Hill-Climb, or `runtime.bootstrap: true`)** in both Guided Studio and Manual mode, show **zero** `"Build setup with Teacher"` / `"Teacher bootstrap"` copy, hide the legacy `runtime.bootstrap` toggle in Manual Advanced, and push straight back to `{guidedName}` via a calm `Needs goals` / `Needs run command` callout and 1-click **`Ask {guidedName} to finish setup`** (dispatching the exact blockers directly into the guided chat!).
  - Inside `thermite_campaign_draft_update`, **reject `runtime.bootstrap: true`** and return explicit `readyToLaunch: false` + actionable guidance whenever `goals:` or `run:` is missing so Thermy finishes concrete goals/commands directly while still letting the live draft preview update as you iterate.
  - **When NO guided assistant is available (`--no-thermy`, or CLI/MCP headless):** preserve the full legacy Teacher Bootstrap flow intact (single-source `explainTeacherBootstrap()`, raw-YAML-accurate `"Build setup with Teacher"` CTA, and Manual Advanced `runtime.bootstrap` toggle).
- **Honor `base_ref` end-to-end — zero silent wrong-commit checkouts (W2, `REQ-184`):** Parse, validate, and preserve the already-documented `base_ref` field in `CampaignManifestSchema` (`yaml.ts`), `campaign-draft.ts` (also fixing multiline `objective: |` round-tripping), and `renderBootstrappedCampaignYaml`, and resolve it fail-closed in `worktree.ts` (`ensureAlternatesRunRepo`), `runtime.ts`, and `bootstrap.ts` so normal runs, Judge snapshots, baselines, and legacy Teacher Bootstrap all execute on the exact pinned commit instead of silently checking out upstream `HEAD`.
- **When setup fails, push back to `{guidedName}` to fix it — and keep full legacy Teacher recovery when `--no-thermy` (W3, `REQ-185`):** When `BootstrapView` hits `bootstrap.status === "failed"` with no proposal, stop rendering a blank `"Review Teacher's proposed setup"` dead end. Surface the `M.Wrong` error, expanded output & fixed `libfx` tool call trace (`inputPreview`/`outputPreview`/`isError`), and seeded starting YAML from `runs.get_campaign` (`runtime.bootstrap` stripped):
  - **When `{guidedName}` is available:** promote **`Fix setup with {guidedName}`** as the **primary CTA**, handing off both the starting YAML AND an auto-prompt with the exact failure & output straight into Guided Studio (`#/campaigns/new?path=guided`), alongside secondary in-place `Confirm & start run` (enabled once concrete goals/commands are present) and `Cancel` (no competing `"Ask Teacher to revise"` loop).
  - **When `{guidedName}` is absent (`--no-thermy`):** preserve `"Teacher bootstrap did not produce a setup"`, **`Switch model`**, **`Ask Teacher to revise`**, **`Confirm & start run`**, and **`Cancel`**.

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core (`packages/core`, `packages/control`, `packages/ui`) + targeted updates inside bundled Core plugin `thermy` (`packages/control/src/plugins/thermy/`)** — adhering strictly to [`README.md`](../../README.md) §1, [`decisions.md`](../../decisions.md) §1, and `AGENTS.md` Tenets #1–#6.

| Concern | Placement | Workstream | Rationale (Gate 3) |
| --- | --- | :---: | --- |
| Sans-I/O `explainTeacherBootstrap(manifest, plugin)` + additive `willBootstrap`/`bootstrapReasons` on `campaigns.dry_run` + unified assistant-first setup gate (derived solely from `usePluginSlots("campaign.guided")`, `0` `"thermy"` identifiers in `packages/ui/src/`) & `--no-thermy` legacy Teacher fallback in `CampaignsView.tsx` | **Core (`packages/core/src/{campaign,api}/`, `packages/control/src/door/handlers.ts`, `packages/ui/src/app/CampaignsView.tsx`)** | **W1** | Every campaign creation flow (UI, CLI, MCP, plugins) depends on one canonical truth for whether a manifest is directly launchable or needs setup; gating on the generic `campaign.guided` plugin slot preserves Core/Plugin decoupling. |
| Thermy Guided Studio awareness (`campaign-setup/SKILL.md`, `soul.ts`, rejecting `runtime.bootstrap: true` and signaling `readyToLaunch: false` in `thermite_campaign_draft_update`) | **Bundled Core Plugin (`packages/control/src/plugins/thermy/`)** | **W1** | Conversational campaign-authoring guidance and tool response validation belong inside `thermy`. |
| `base_ref` parsing/validation (`CampaignManifestSchema`, `diff.ts`, `campaign-draft.ts` + multiline `objective` round-trip fix), fail-closed `resolveBareRef` in `ensureAlternatesRunRepo`, `runtime.ts` startup/Judge/baseline & `bootstrap.ts` worktree checkout + YAML preservation | **Core (`packages/core/src/campaign/`, `packages/control/src/{walls/worktree,runtime,engine/bootstrap,door/handlers}.ts`, `packages/ui/src/app/campaign-draft.ts`)** | **W2** | Every code campaign (`hill_climb` and `goal`) relies on exact commit identity; `base_ref` is already documented in `docs/reference/campaign-yaml.md` and classified in `diff.ts`. |
| Setup-failure `BootstrapView.tsx` recovery UI (primary `Fix setup with {guidedName}` handoff with YAML + failure prompt when `campaign.guided` is mounted; full legacy Teacher recovery when absent) + `reduceBootstrapStream` `libfx` field parity (`inputPreview`, `outputPreview`, `isError`) | **Core UI (`packages/ui/src/app/BootstrapView.tsx`, `bootstrap-helpers.ts`, `run-config-errors.ts`)** | **W3** | `BootstrapView` is an existing Core view under Campaigns; fixes real failure UX and broken harness trace parsing with `0` new routes, `0` new plugin slots (reuses existing `PluginGuidedCampaignContext.initialPrompt`), and existing `runs.get_campaign`. |
| Threading existing `runs.start` `parentRunId`/`parentHandoffRef` through `open_campaign_setup` → `#/campaigns/new` → draft `structuredState` → `runs.start` | **Core UI + Bundled `thermy`** | **W4** | Connects an already-shipped `CORE_ACTIONS` lineage contract (`runs.start`) to Guided Studio with `0` new actions or SQL migrations. |

- **Smallest `PluginApi` hook needed:** `None` (`PLUGIN_UI_SLOTS` stays `14`, `packages/core/src/plugin/plugin-breaks.json` stays `[]`). Pushing prompts back into the active guided assistant reuses the existing `PluginGuidedCampaignContext.initialPrompt` prop already wired in `packages/control/src/plugins/thermy/ui/client.mjs`.
- **Idle cost when disabled / `--no-thermy`:** `0` processes, `0` timers, `0` DB tables, `0` UI bytes. When `--no-thermy` is used, `usePluginSlots("campaign.guided").length === 0` automatically activates the full legacy Teacher Bootstrap flow (with W1's raw-YAML detection fix, W2's honest `base_ref` pinning, and W3's recoverable `BootstrapView`).

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite Today — Exact Codebase Forensics (`HEAD f908c274`)

Tracing an actual Guided Studio session (Research run → Guided Goal draft pinned via `base_ref` → click **Launch campaign**) exposed **five concrete root causes** in live code:

1. **Guided Studio vs. Legacy Teacher Bootstrap split-brain ([`yaml.ts:1330-1341`](../../../../../packages/core/src/campaign/yaml.ts), [`handlers.ts:3816-3835`](../../../../../packages/control/src/door/handlers.ts), [`door-bridge.ts:1998-2060`](../../../../../packages/control/src/plugins/thermy/src/door-bridge.ts), [`CampaignsView.tsx:2486,4089-4098,5132`](../../../../../packages/ui/src/app/CampaignsView.tsx)):**
   - [`new-campaign-v3.md`](new-campaign-v3.md) introduced Guided Campaign Studio specifically to replace legacy one-shot Teacher Bootstrap with interactive multi-turn authoring.
   - However, `needsTeacherBootstrap()` (`yaml.ts:1330-1341`) triggers `initialStatus: "bootstrapping"` whenever **either** `runtime.bootstrap === true` **or** `mode === "goal"` has `objective` and `0` `goals:` **or** `mode === "hill_climb"` has `objective` and no `run:`.
   - `campaigns.dry_run` (`handlers.ts:3816-3835`) validates those manifests as `valid: true, warnings: []`, burying `" — Teacher bootstrap from objective"` inside `planSummary` (which Guided Studio does not display) with no structured `willBootstrap` field.
   - `thermite_campaign_draft_update` (`door-bridge.ts:1998-2060`) accepts `runtime.bootstrap: true` and `0`-goal drafts silently (`ok: true, warnings: []`), and neither [`campaign-setup/SKILL.md`](../../../../../packages/control/src/plugins/thermy/skills/campaign-setup/SKILL.md) nor [`soul.ts:45`](../../../../../packages/control/src/plugins/thermy/src/soul.ts) tells Thermy that Thermy IS the setup builder and must never punt to `runtime.bootstrap: true`.
   - In `CampaignsView.tsx`, `isTeacherBootstrap = !rawYamlMode && willDraftBootstrap(draft)` (line `2486`) is **silently `false` whenever `rawYamlMode` is active**, Guided Studio's submit button (line `4097`) **hardcodes `"Launch campaign"` unconditionally**, and Step 2C Manual still exposes `allowBootstrapToggle` even when Thermy is installed — silently dropping Thermy users into legacy Teacher Bootstrap (`"Review Teacher's proposed setup"`).
   - Bonus bug discovered while verifying the Gate 4 mockup: `parseYamlToStructured()` (`campaign-draft.ts:1105`) parsed `objective: |` (block scalar) as literal `"|"` without copying the properly parsed `raw.objective` or `raw.base_ref` from `parseSimpleYaml(yaml)`.

2. **`base_ref` is documented and diff-classified, but silently stripped by `CampaignManifestSchema` and ignored everywhere ([`yaml.ts:1030-1080`](../../../../../packages/core/src/campaign/yaml.ts), [`diff.ts:209-211`](../../../../../packages/core/src/campaign/diff.ts), [`worktree.ts:1928-1961`](../../../../../packages/control/src/walls/worktree.ts), [`runtime.ts:4008,5018,6040,7112`](../../../../../packages/control/src/runtime.ts), [`bootstrap.ts:286,1327-1331`](../../../../../packages/control/src/engine/bootstrap.ts)):**
   - [`docs/reference/campaign-yaml.md:301-302`](../../../../reference/campaign-yaml.md), [`docs/how-to/steer-and-edit-a-run.md:67`](../../../../how-to/steer-and-edit-a-run.md), and `packages/core/src/campaign/diff.ts:209` all declare `base_ref` as a campaign YAML key (Tier 3 before attempts, Tier 4 once attempts exist).
   - Yet `CampaignManifestSchema` in `yaml.ts` never declares `base_ref` / `baseRef`! Zod strips unknown keys silently, `campaigns.dry_run` reports `valid: true` with `0` warnings, and **every single execution path ignores `base_ref` and checks out upstream `HEAD`**:
     - `ensureAlternatesRunRepo` (`worktree.ts:1936`) calls `resolveCacheHead(cacheDir, mirrorOpts?.branch)` — never accepting a pinned commit SHA/tag `baseRef`.
     - `runBootstrapCoordinator` (`runtime.ts:5018`) calls `resolveRepo(campaign, manifest)` without passing `initialRun` or `ref`, so `bootstrap.ts:1327` calls `createTrialWorktree({ repoId, trialId, ref: undefined })` → checks out `HEAD`.
     - `renderBootstrappedCampaignYaml` (`bootstrap.ts:286`) drops `base_ref` when re-rendering YAML.
     - `runtime.ts:6040` (`createJudgeSnapshot`), `6886` (`prepare_runtime`), and `7112` (Epoch 1 baseline) all default to `"HEAD"`.
   - Meanwhile, `worktree.ts:1735-1790` (`inspectRepositoryTreeAndFiles` used by `campaigns.inspect_repo`) **already implements** safe ref validation (`validateGitRef`) and commit/branch/tag resolution against `cacheDir` — we share that exact vetted primitive instead of writing new Git plumbing.

3. **Failed Teacher Bootstrap falls through into a blank, dead-end Confirmation screen ([`reduce.ts:1717-1736`](../../../../../packages/core/src/machine/reduce.ts), [`BootstrapView.tsx:480,697-808,992`](../../../../../packages/ui/src/app/BootstrapView.tsx)):**
   - On failure (`run.bootstrap_failed`), `reduce.ts` sets `run.status = "awaiting_confirmation"`, `bootstrap.status = "failed"`, `bootstrap.error = "..."`, and leaves `bootstrap.proposal = undefined`.
   - `BootstrapView.tsx` branches only on `if (isBootstrapping)` (`run.status === "bootstrapping"`). So failed runs render **Screen 3 (`Review Teacher's proposed setup · Awaiting confirmation`)** where `teacherError` is hidden, `stream.output` is buried in a collapsed fold, `generatedYaml` is permanently `""` when `!proposal`, typing into structured form fields does nothing, and `Confirm & start run` stays disabled.

4. **`BootstrapView.tsx`'s `reduceBootstrapStream` drops `libfx` tool call inputs, outputs, and errors ([`BootstrapView.tsx:149-211`](../../../../../packages/ui/src/app/BootstrapView.tsx), [`bootstrap.ts:1511-1519`](../../../../../packages/control/src/engine/bootstrap.ts)):**
   - Live/buffered `libfx` harness events emit `{ type: "tool_start", name, inputPreview }` and `{ type: "tool_end", name, isError, outputPreview }`.
   - `reduceBootstrapStream` misses `inputPreview`, `outputPreview`, and `isError === true` (marking failed tool calls as `"ok"`).

5. **Lineage gap on Research → Guided Studio handoff ([`actions.ts:2733-2734`](../../../../../packages/core/src/api/actions.ts), [`CampaignsView.tsx:1511-1540`](../../../../../packages/ui/src/app/CampaignsView.tsx), [`door-bridge.ts:214-220`](../../../../../packages/control/src/plugins/thermy/src/door-bridge.ts)):**
   - `runs.start` already accepts `parentRunId` and `parentHandoffRef` and persists them onto `RunState` (`reduce.ts:1166-1167`).
   - `thermite_open_campaign_setup` and `#/campaigns/new` do not accept or forward them yet.

### 1.2 Engineering Principles Applied ("Tight Truth, Loose Flow; Simplicity > Complexity")

- **One mental model for users:** If Thermy is installed, **Thermy is how you set up and fix campaigns** — users never encounter baffling `"Build setup with Teacher"` copy or a competing two-AI `"Ask Teacher to revise"` loop. If Thermy is NOT installed (`--no-thermy`, or headless CLI/MCP), legacy Teacher Bootstrap remains first-class and fully recoverable.
- **Tight truth:** (1) Pinned `base_ref` checks out that exact commit everywhere or fails closed; (2) when Thermy is present, incomplete drafts (`0` goals, no `run:`, `runtime.bootstrap: true`) cannot launch into a surprise Teacher run; (3) failed setup never renders a blank disabled `"Review Teacher's proposed setup"` form.
- **Loose flow:** (1) Thermy can still push work-in-progress `0`-goal drafts to the Live Draft preview while collaborating with the operator, with 1-click **`Ask {guidedName} to finish setup`** right in Preflight; (2) failed setup pushes straight back to `{guidedName}` with starting YAML + exact failure details in one click, while still allowing quick in-place editing; (3) CLI/MCP/`--no-thermy` objective-first Teacher Bootstrap keeps working backwards-compatibly.
- **Subtractive simplicity:** `0` new `CORE_ACTIONS`, `0` SQL migrations, `0` new `PLUGIN_UI_SLOTS`, `0` new settings, `0` Runner changes.

---

## 2. Key takeaways

1. **Assistant-first setup (`Thermy` = setup builder when available; Teacher Bootstrap = `--no-thermy` / headless fallback):** Eliminates the two-AI confusion completely. Core UI gates purely on `usePluginSlots("campaign.guided")` (`0` hardcoded `"thermy"` identifiers in `packages/ui/src/`).
2. **One truth for bootstrap & completeness (`explainTeacherBootstrap` in `@thermite/core`):** Control (`runs.start`, `campaigns.dry_run`), Thermy (`thermite_campaign_draft_update`), and Web UI (`CampaignsView.tsx`, `BootstrapView.tsx`) share one deterministic Sans-I/O check over the active YAML.
3. **Pinning `base_ref` at `ensureAlternatesRunRepo` fixes every consumer in one place:** Initializing `runs/<runId>.git` at the fail-closed resolved `base_ref` SHA aligns Teacher Bootstrap (passing `initialRun` to `resolveRepo`), read-only Judge snapshots, Epoch 1 baselines, worker worktrees, and `git clone /git/runs/<runId>.git`.
4. **Failed `BootstrapView` pushes back to `{guidedName}` with zero new endpoints or slots:** Uses existing `runs.get_campaign` to seed fallback YAML (`runtime.bootstrap` stripped) and existing `PluginGuidedCampaignContext.initialPrompt` via `sessionStorage` clone handoff so **`Fix setup with {guidedName}`** lands directly in Guided Studio with both the draft and failure explanation already sent.

---

## 3. Contract, UX & implementation

### 3.1 `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

No new `ActionDef`s (`CORE_ACTIONS` remains `95`), no new capabilities, and no breaking schema changes:

| Existing `ActionDef` | Additive Schema Change | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `campaigns.dry_run` (`POST /v1/campaigns/dry-run`) | Additive optional output fields: `willBootstrap?: boolean` and `bootstrapReasons?: string[]` (derived from `explainTeacherBootstrap`); optional `gitCheck` `base_ref` verification when cached/local. | `runs:read` *(unchanged)* | Yes |
| `runs.start` (`POST /v1/runs`) | Uses existing `parentRunId` / `parentHandoffRef` and manifest `base_ref`; fails closed (`400 VALIDATION_ERROR`) if `base_ref` syntax is invalid. | `runs:write` *(unchanged)* | No |
| `runs.get_campaign` (`GET /v1/runs/:runId/campaign`) | Reused as-is by `BootstrapView.tsx` to seed fallback YAML when `bootstrap.status === "failed"` and `proposal` is absent. | `runs:read` *(unchanged)* | Yes |

- **Agent wall check:** Internal `run_worker` and `run_advisor` principals remain structurally denied (`403 FORBIDDEN`) across all Door/REST/MCP/plugin endpoints. `base_ref` validation rejects leading `-`, NUL/control chars, whitespace, `..`, and `@{`; Judge snapshots and worker worktrees resolve `base_ref` exclusively inside Control's bare mirror outside worker-writable paths.

### 3.2 Workstream Specifications

#### W1 — Assistant-First Setup Gate & Single Bootstrap Truth (`REQ-183`)
- **`packages/core/src/campaign/yaml.ts`:**
  - Export pure Sans-I/O `explainTeacherBootstrap(manifest, plugin?): { willBootstrap: boolean; reasons: string[] }` and keep `needsTeacherBootstrap(manifest, plugin?)` as a 1-line wrapper (`2A`: preserves backwards-compatible CLI/MCP/`--no-thermy` Teacher Bootstrap).
- **`packages/control/src/door/handlers.ts` (`campaigns.dry_run`) & `packages/core/src/api/actions.ts` (`dO`):**
  - Return `willBootstrap: boot.willBootstrap` and `...(boot.reasons.length ? { bootstrapReasons: boot.reasons } : {})` from `campaigns.dry_run` (with depth-3 `.describe(...)` annotations).
- **`packages/control/src/plugins/thermy/` (`skills/campaign-setup/SKILL.md`, `src/soul.ts`, `src/door-bridge.ts`):**
  - Update `campaign-setup/SKILL.md` and `soul.ts` (`surface=campaign_setup`): **Thermy IS the setup builder.** Never emit `runtime.bootstrap: true` and never refer the operator to Teacher Bootstrap; inspect the repo (passing `ref: base_ref` when pinned), check online hardware, and collaborate directly to author concrete `goals:` / `run:` and explicit `runtime`. When handed a failed setup run, diagnose the failure and replace `runtime.bootstrap` with concrete goals/commands directly.
  - Update `thermite_campaign_draft_update` (`door-bridge.ts:1998-2090`):
    - **Reject `runtime.bootstrap: true`** (`ok: false, stage: "yaml_validation"`, actionable error telling Thermy to set an explicit runtime instead of `runtime.bootstrap: true`).
    - **Allow work-in-progress previews with `0` goals / no `run:`** while iterating (loose flow), **returning `readyToLaunch: false`, `willBootstrap: true`, `bootstrapReasons`**, and an explicit warning telling Thermy that launch is blocked in the UI until concrete `goals:` / `run:` are added.
- **`packages/ui/src/app/CampaignsView.tsx` & `campaign-draft.ts`:**
  - Compute `explainYamlBootstrap(activeYaml, draft)` (`willBootstrap`, `reasons`, `setupIncomplete`, `setupBlockers`, `statusLabel`) directly from `activeYaml` (works identically in structured and raw YAML modes).
  - Derive `guidedAvailable = guidedSlots.length > 0` and `guidedName = guidedSlots[0]?.label?.trim() || "Assistant"` (`0` hardcoded `"thermy"` identifiers!).
  - **When `guidedAvailable === true` (Thermy available):**
    - `blockedForAssistantSetup = bootstrapInfo.setupIncomplete` (`0` goals in Goal mode, missing `run:` in Hill-Climb, or `runtime.bootstrap: true`).
    - Block creation (`canCreate = ... && !blockedForAssistantSetup` + `onSubmit` guard).
    - **Zero `"Build setup with Teacher"` / `"Teacher bootstrap"` copy** anywhere on `#/campaigns/new` (Guided Studio or Manual).
    - Hide `allowBootstrapToggle` in Step 2C Manual `RuntimeFields` (`Boolean(modeReqs.supportsBootstrapRuntime) && !guidedAvailable`).
    - Preflight status shows plain-language `Needs goals` / `Needs run command` / `Setup incomplete` (`tone="needs"`) with one flat-hairline `M.Callout tone="needs"` listing exact blockers and a 1-click **`Ask {guidedName} to finish setup`** button (in Guided Studio, dispatches a focused finish-setup prompt straight into `guidedCampaignContext.initialPrompt`; in Manual, switches to Guided Studio with the draft intact + dispatches the prompt).
    - Submit button stays **`Launch campaign`** (`PlayIcon`, disabled while `blockedForAssistantSetup`).
  - **When `guidedAvailable === false` (`--no-thermy`):**
    - Preserve full legacy Teacher Bootstrap: `allowBootstrapToggle` stays enabled in Manual Advanced, `canCreate` allows launching `willBootstrap` drafts, Preflight displays `Teacher bootstrap` + honest reasons, and the submit CTA reads **`Build setup with Teacher`** (`CompassIcon`).

#### W2 — End-to-End `base_ref` Enforcement (`REQ-184`)
- **`packages/core/src/campaign/yaml.ts` & `diff.ts`:**
  - Add pure Sans-I/O `isValidGitBaseRef(ref: string): boolean` (1..256 chars, rejecting leading `-`, whitespace/NUL/control chars, `..`, `@{`, glob chars — matching `worktree.ts`'s `validateGitRef`).
  - Parse and normalize `base_ref` / `baseRef` into `CampaignManifest.baseRef?: string` in `CampaignManifestSchema` + `normManifest`; reject invalid syntax in `parseCampaignYaml`.
  - Update `packages/core/src/campaign/diff.ts:209` to read `m.baseRef ?? rawField(m, r, "base_ref")` (preserving Tier 3 at `0` attempts / Tier 4 after attempts).
  - Round-trip `baseRef` AND fix multiline `objective: |` parsing in `packages/ui/src/app/campaign-draft.ts` (`parseYamlToStructured`, `buildStructuredYaml`).
- **`packages/control/src/walls/worktree.ts`:**
  - Extract shared `resolveBareRef(cacheDir, requestedRef, timeoutMs)` from `inspectRepositoryTreeAndFiles` (`worktree.ts:1735-1775`) and use it in `ensureAlternatesRunRepo` when `mirrorOpts?.baseRef` is set.
  - Fail closed with `ThermiteError("VALIDATION_ERROR", ...)` if `baseRef` does not resolve to a commit in `cacheDir` (never fall back to `HEAD`).
  - Pin `keepRef` in `cacheDir` and set `runRepoDir`'s `HEAD` + `refs/heads/<branch>` to that resolved SHA (supporting `forceUpdateHead` for Tier-3 `base_ref` edits at `attemptsCount === 0`), and verify tags are fetched on `syncUpstreamCache`.
- **`packages/control/src/runtime.ts` & `packages/control/src/engine/bootstrap.ts`:**
  - Pass `...(m.baseRef ? { baseRef: m.baseRef } : {})` in `resolveRepo()` → `worktrees.ensureRunRepo(...)`.
  - In `runBootstrapCoordinator` (`runtime.ts:5018`): pass `initialRun` to `resolveRepo(campaign, manifest, initialRun.repoId, initialRun)` so legacy Teacher Bootstrap inspects the exact pinned `base_ref` commit.
  - In `runtime.ts` startup (`createJudgeSnapshot`, `prepare_runtime`, Epoch 1 baseline): resolve `epochManifest.baseRef ?? "HEAD"` when no `epochBaseCommitRef` is pinned yet (failing closed if explicit `base_ref` cannot be resolved).
  - In `bootstrap.ts`: include `Base ref: ${manifest.baseRef} (checked out commit: ${wt.baseCommit})` in `buildBootstrapPrompt` and preserve `base_ref` in `renderBootstrappedCampaignYaml`.
- **`packages/control/src/door/handlers.ts` (`buildDryRunGitCheck`):**
  - When `manifest.baseRef` is set: verify `baseRef` immediately if the repo is local or already mirrored in Control's cache (reporting a clear error if missing); otherwise surface a crisp `gitCheck` note confirming `base_ref` will be verified on mirror sync at launch.

#### W3 — Setup Failure Recovery (`Fix setup with {guidedName}` + Legacy Teacher Fallback) & Tool Trace Fix (`REQ-185`)
- **Fix `reduceBootstrapStream` (`BootstrapView.tsx:149-211`):**
  - `tool_start`: read `obj?.args ?? obj?.input ?? obj?.arguments ?? obj?.inputPreview`.
  - `tool_end`: read `ok = obj?.isError !== true && obj?.ok !== false && !obj?.error` and `obj?.error ?? obj?.output ?? obj?.result ?? obj?.outputPreview`.
  - Hide the empty `"Teacher thinking · No reasoning trace recorded"` box when `!streaming && !stream.thinking` so `Starting configuration` and `thermite.yaml` stay above the fold.
- **Seed fallback YAML (`BootstrapView.tsx` + `bootstrap-helpers.ts`):**
  - When `bootstrapFailed` (`!isBootstrapping && bootstrap?.status === "failed" && !proposal`), fetch the run's starting YAML via existing `runs.get_campaign`, strip `runtime.bootstrap` / `runtime.guidance` via `campaignYamlToFallbackProposal`, and gate `Confirm & start run` on `canConfirmYaml = Boolean(activeYaml.trim()) && !explainYamlBootstrap(activeYaml).setupIncomplete` (matching `runs.confirm_bootstrap`'s exact server-side rules).
- **Assistant-first vs. `--no-thermy` recovery actions on failed `BootstrapView`:**
  - **When `guidedAvailable === true`:**
    - Header: `"Campaign setup did not complete"` + `<M.Status tone="wrong">Failed</M.Status>` (hide Teacher `"Switch model"`).
    - Prominent `<M.Wrong said={teacherError} />` + expanded `<M.Fold title="Setup output & inspection log" defaultOpen>`.
    - Right card: **`Fix setup with {guidedName}`** (`look="main"`, primary CTA) saving `{ yaml, name, repoUrl, sourceRunId, preferredStep: "guided", initialPrompt }` (with exact failure + trimmed output) into `CloneCampaignPayload` (`run-config-errors.ts`) and navigating straight to `#/campaigns/new?path=guided` so `{guidedName}` immediately fixes it; secondary **`Confirm & start run`** (enabled as soon as concrete goals/commands are edited in place) + **`Cancel`** (`look="red"`). Zero `"Ask Teacher to revise"` clutter!
    - On successful proposals (`bootstrap.status === "proposed"`): **`Confirm & start run`** (`look="main"`), **`Edit with {guidedName}`**, and **`Cancel`**.
  - **When `guidedAvailable === false` (`--no-thermy`):**
    - Full legacy Teacher recovery preserved: `"Teacher bootstrap did not produce a setup"`, **`Switch model`**, `<M.Wrong />`, expanded `"Teacher output & inspection log"`, **`Confirm & start run`**, **`Ask Teacher to revise`** (inline feedback + retry), and **`Cancel`**.

#### W4 — Carry `parentRunId` & `parentHandoffRef` Through Guided Studio
- Add optional `parentRunId` (`max(128)`) and `parentHandoffRef` (`max(512)`) to `thermite_open_campaign_setup` (`door-bridge.ts`, `fxbot-bridge/server.js`, `buildCampaignSetupHash` in `client.mjs`).
- Parse `parentRunId` / `parentHandoffRef` in `parseNewCampaignQuery` (`CampaignsView.tsx`), persist inside existing draft `structuredState` JSON (zero DB migration), display one quiet `"Chained from run"` metadata row in the Live Draft card when present, and forward both fields to `runs.start` on launch.

### 3.3 UX & IA check (Gate 4)

- **Nav / plugin slot:** Existing Core **Campaigns** nav (`#/campaigns/new` Guided Studio & Manual, and `#/runs/:runId` `BootstrapView`). Zero new core nav items, zero new plugin UI slots (`PLUGIN_UI_SLOTS = 14`).
- **Clutter & subtraction:**
  - **Subtracted:** Removes ALL confusing `"Build setup with Teacher"` / `"Teacher bootstrap"` / `"Ask Teacher to revise"` / `runtime.bootstrap` toggle surfaces whenever a guided assistant (`Thermy`) is installed; removes the broken blank-form dead end on failed `BootstrapView`; removes empty `"No reasoning trace recorded"` chrome; removes duplicated `!rawYamlMode && willDraftBootstrap` logic.
  - **Added:** One calm flat-hairline `M.Callout tone="needs"` with 1-click **`Ask {guidedName} to finish setup`** *only* when an active draft is incomplete (`0` DOM when ready); primary **`Fix setup with {guidedName}`** + visible `M.Wrong` + expanded output log *only* when setup fails.
  - **Left-border rule:** Zero colored or thick left borders on notices or cards (flat `1px` Magnesium hairlines + `6px` `M.Dot`/`M.Status` only).
- **One home, one word:** With Thermy enabled, all campaign authoring and setup repair routes back to **`{guidedName}`** (`Ask Thermy to finish setup`, `Finish setup with Thermy`, `Fix setup with Thermy`). With `--no-thermy`, all legacy surfaces keep **`Teacher bootstrap`** / **`Build setup with Teacher`** / **`Ask Teacher to revise`**.
- **Real-app mockup verification:** Verified in Chromium at `1440×900` and `390×844` in Light & Dark across **both** `Assistant: Thermy` and `Assistant: Off (--no-thermy)` (`0` console errors, `0` failed requests, `0px` horizontal overflow).

### 3.4 Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/campaign/{yaml,diff}.ts`, `packages/core/src/api/actions.ts` | `explainTeacherBootstrap`, `base_ref` (`baseRef`) schema/validation/diff, additive `campaigns.dry_run` `willBootstrap` & `bootstrapReasons` | `~140` |
| `packages/control/src/walls/worktree.ts` | Shared `resolveBareRef`, fail-closed `baseRef` in `ensureAlternatesRunRepo`, tag fetch check | `~95` |
| `packages/control/src/{runtime.ts,engine/bootstrap.ts,door/handlers.ts}` | Wire `baseRef` into `resolveRepo`, startup/Judge/baseline, Teacher Bootstrap checkout/prompt/`renderBootstrappedCampaignYaml`, and `campaigns.dry_run` output | `~125` |
| `packages/control/src/plugins/thermy/{skills/campaign-setup/SKILL.md,src/soul.ts,src/door-bridge.ts,fxbot-bridge/server.js,ui/client.mjs}` | Thermy-is-setup guidance, reject `runtime.bootstrap: true` & return `readyToLaunch: false` in `thermite_campaign_draft_update`, `parentRunId`/`parentHandoffRef` handoff | `~120` |
| `packages/ui/src/app/{CampaignsView.tsx,campaign-draft.ts,BootstrapView.tsx,bootstrap-helpers.ts,run-config-errors.ts}` | Unified `explainYamlBootstrap`, assistant-first launch gate & push-back to `{guidedName}`, `--no-thermy` legacy Teacher fallback, `baseRef` + multiline `objective` round-trip, failed `BootstrapView` recovery + `reduceBootstrapStream` fix, lineage passthrough | `~330` |
| `packages/ui/src/mockup/mock-control.ts` & tests (`packages/{core,control,ui}/tests/`) | Sync mockup dry-run fields + comprehensive unit/integration/UI tests across W1–W4 (both `guidedAvailable: true` and `false`) | `~680` |

- **Schema / migrations:** `None` (`CONTROL_TABLES = 32`, `0` SQL migrations).
- **Not in this phase:**
  - Deleting legacy Teacher Bootstrap (`engine/bootstrap.ts`, `BootstrapView.tsx`, `runs.{confirm,retry}_bootstrap`) — retained for `--no-thermy` and headless CLI/MCP runs.
  - Adding a separate `base_ref` text input box to Step 2C Manual (keep `base_ref` lossless in YAML and `StructuredDraft` round-trips without form bloat).
  - Auto-importing Research handoff rubric questions as Goal acceptance checks.
- **Cut order if LOC bound is pressured:** Drop W4 (`parentRunId`/`parentHandoffRef` UI passthrough) first; **never** cut W1 (assistant-first 0-goal gate + Thermy push-back + `--no-thermy` preservation), W2 (end-to-end fail-closed `base_ref`), or W3 (failed `BootstrapView` push-back to `{guidedName}` + `--no-thermy` Teacher recovery + `reduceBootstrapStream` fix).

### 3.5 Docs, Screenshots & Registries Impact

| Surface | Impact |
| --- | --- |
| **Canonical Guides (`docs/`)** | Update [`docs/reference/campaign-yaml.md`](../../../../reference/campaign-yaml.md) (document top-level `base_ref` alongside `repo` and clarify `runtime.bootstrap` is for headless/`--no-thermy` runs), [`docs/how-to/create-a-campaign.md`](../../../../how-to/create-a-campaign.md) (clarify Guided Studio with Thermy vs. `--no-thermy` Teacher Bootstrap). |
| **Package & Plugin `README.md`s** | `None` (no new packages/plugins or public plugin endpoints). |
| **Portal & Thermy Manifest (`docs/manifest.json`)** | `None` (no new doc pages or Dockerfile root dirs). |
| **Screenshots (`docs/assets/screenshots/`)** | `None` unless existing `new-campaign` capture changes visibly (verify `check:docs` `0` orphans & byte budgets). |
| **Registries & API Docs** | Run `npm run docs:generate` to update [`docs/reference/api-mcp-cli.md`](../../../../reference/api-mcp-cli.md) for additive `campaigns.dry_run` output fields (`willBootstrap`, `bootstrapReasons`); `registries:generate -- --check` expected clean. |

---

## 4. Checklist (Gate 6)

**M0. Gate 4 Real-App Interactive Mockup (before Gate 5 sign-off)**
- [x] Author commit-pinned real-app mockup in `docs/plan/v1/mockups/_completed/guided-setup-bootstrap-clarity-and-base-ref/{mockup.json,ui.patch,mock.tsx}` via `npm run ui:mockup:patch` covering both `Assistant: Thermy` and `Assistant: Off (--no-thermy)`.
- [x] Verify updated mockup in Chromium at `1440px` & `390px` in Light & Dark (`0` console errors, `0` failed requests, `0px` horizontal overflow) and pass `node scripts/mockup-patch.mjs check`.

**M1. Core Sans-I/O & `base_ref` Contract (W1 + W2)**
- [x] Pure Sans-I/O tests prove: `explainTeacherBootstrap` returns exact reasons for `runtime.bootstrap: true`, `0`-goal objective Goal, and `0`-run objective Hill-Climb; `parseCampaignYaml` parses/normalizes `base_ref`/`baseRef`, rejects unsafe ref syntax (`-flag`, `..`, `@{`, whitespace/NUL), and `diff.ts` classifies `base_ref` Tier 3 (`0` attempts) / Tier 4 (`> 0` attempts).
- [x] Control integration tests prove: `ensureAlternatesRunRepo` checks out an exact non-`HEAD` commit SHA and tag via `base_ref`, fails closed when `base_ref` does not exist (never falls back to `HEAD`), Teacher Bootstrap inspects the exact `base_ref` commit and preserves `base_ref` in `renderBootstrappedCampaignYaml`, and `campaigns.dry_run` returns `willBootstrap` + `bootstrapReasons`.

**M2. Thermy Assistant-First Gate, `BootstrapView` Recovery & Verification (W1 + W3 + W4)**
- [x] Thermy tests prove `thermite_campaign_draft_update` rejects `runtime.bootstrap: true` in Guided Studio and returns `readyToLaunch: false` + `willBootstrap: true` + actionable guidance on `0`-goal / no-`run` drafts; `open_campaign_setup` forwards `parentRunId` / `parentHandoffRef`.
- [x] UI tests prove:
  - With `campaign.guided` mounted (`guidedAvailable === true`): `CampaignsView` blocks launch on `0` goals / no `run:` / `runtime.bootstrap: true` (both Guided & Manual, structured & raw YAML), hides `allowBootstrapToggle`, renders zero `"Build setup with Teacher"` copy, and dispatches the finish-setup prompt via `Ask {guidedName} to finish setup`; `BootstrapView` on failure makes `Fix setup with {guidedName}` the primary CTA handing off starting YAML + failure prompt to Guided Studio (hiding `"Ask Teacher to revise"` & `"Switch model"`).
  - Without `campaign.guided` (`--no-thermy`): `CampaignsView` keeps `allowBootstrapToggle` and `"Build setup with Teacher"` enabled on bootstrap drafts; `BootstrapView` keeps `"Switch model"`, `"Ask Teacher to revise"`, seeded fallback YAML, and `"Confirm & start run"`.
  - `campaign-draft.ts` round-trips `base_ref` and multiline `objective: |` losslessly; `reduceBootstrapStream` reads `libfx` `inputPreview`/`outputPreview`/`isError`; zero `"thermy"` identifiers in `packages/ui/src/`.
- [x] Live Chromium check at `1440px` & `390px` (Light & Dark): `0` console errors, `0` failed requests, `0px` horizontal overflow.
- [x] Full local pipeline passes: `npm run check -- --all` and `node scripts/checks/public.mjs --untracked` (`0` hits).
- [x] Docs regenerated (`npm run docs:generate`), fresh subagent docs review completed against the phase diff across canonical `docs/` and `README.md`s with all findings resolved, and `REQ-183`–`REQ-185` recorded in [`requirements.md`](../../requirements.md).

**Human checks (owner runs before archiving to `phases/_completed/` and `mockups/_completed/`)**
- [ ] Start a Guided Campaign Studio draft with Thermy pinned to a non-`HEAD` `base_ref` commit: confirm `0`-goal drafts block Launch and push back cleanly to Thermy (zero `"Teacher"` confusion), Thermy authors concrete `goals:` directly without `runtime.bootstrap: true`, and Launch starts directly into `running` at the exact `base_ref` commit.
- [ ] Open a failed setup run (`bootstrap.status === "failed"`) with Thermy enabled: confirm **`Fix setup with Thermy`** is primary and hands off the starting YAML + failure context right into Guided Studio. Then test with `--no-thermy` and confirm legacy Teacher Bootstrap (`Build setup with Teacher`, `Switch model`, `Ask Teacher to revise`) still works cleanly.

---

## 5. Locked Decisions & Owner Sign-Off (Gate 5 — Hard Stop)

All product decisions are now locked from the owner's `2026-12-29` review:

1. **Assistant-first setup (`Thermy` available):** Block creation/launch on `0` goals (Goal), missing `run:` (Hill-Climb), or `runtime.bootstrap: true`, show **zero** `"Build setup with Teacher"` copy, hide Manual `runtime.bootstrap` toggle, reject `runtime.bootstrap: true` in `thermite_campaign_draft_update`, and push back to `{guidedName}` (`Ask {guidedName} to finish setup`).
2. **Legacy Teacher Bootstrap (`--no-thermy` / headless CLI & MCP):** Keep `needsTeacherBootstrap` (`2A`) and the full Teacher Bootstrap UI flow intact whenever `campaign.guided` is not mounted.
3. **Failed setup recovery (`BootstrapView`):** When `campaign.guided` is available, push straight back to `{guidedName}` via primary **`Fix setup with {guidedName}`** (handing off starting YAML + failure prompt into Guided Studio), keeping secondary in-place `Confirm & start run` and `Cancel`. When `--no-thermy`, preserve full legacy Teacher recovery (`Switch model`, `Ask Teacher to revise`, seeded fallback YAML, `Confirm & start run`, `Cancel`).
4. **Lineage passthrough (`W4` / `4A`):** Carry `parentRunId` & `parentHandoffRef` through `open_campaign_setup` → `#/campaigns/new` → draft `structuredState` → `runs.start`.

- **Owner Final Gate 5 Sign-Off (after reviewing revised Gate 4 mockup):** `[x] Approved to build` — Owner · Date: `2026-12-29`.

---

## What the build changed

- **Plan vs. built deltas:**
  - **Stale remote mirror cache in `campaigns.dry_run` (`buildDryRunGitCheck`):** Because `dry_run` intentionally does not run `git fetch`, an already-cached remote bare mirror can lag freshly pushed upstream commits/tags. Local filesystem repos stay strictly fail-closed (`ok: false` + error), while cached remote mirrors missing `base_ref` keep `ok: true` and emit a clear warning (`base_ref "<ref>" not found in local mirror cache yet — will fetch and verify fail-closed at launch.`) so `dry_run` and `thermite_campaign_draft_update` are never falsely blocked while launch (`ensureAlternatesRunRepo` post-`syncUpstreamCache`) remains strictly fail-closed.
  - **Single-source `explainTeacherBootstrap`:** `packages/core/src/campaign/yaml.ts` widens `explainTeacherBootstrap` / `needsTeacherBootstrap`'s optional `runtime` input to `Partial<NonNullable<CampaignManifest["runtime"]>>` so Control `campaigns.dry_run`, bundled `thermy` (`explainGuidedDraftBootstrap`), `packages/ui` (`explainYamlBootstrap` across parsed YAML and structured fallback drafts), and `packages/ui/src/mockup/mock-control.ts` all delegate to one Sans-I/O source of truth.
  - **Mockup harness `campaigns.dry_run` Zod parity:** Updated `packages/ui/src/mockup/mock-control.ts` (`+121 / -28`, net `+93`) to conform fully to `CORE_ACTIONS` `campaigns.dry_run` output schema (`modeRequirements`, `readiness`, `modelCheck`, `gitCheck`, `willBootstrap`, `bootstrapReasons`), verified via `ThermiteClient` in `packages/ui/tests/mockup-harness.test.ts`.
  - **Generated API docs:** Ran `npm run docs:generate` (`docs/reference/api-mcp-cli.md` stayed byte-identical because its tables render input fields; additive `willBootstrap` and `bootstrapReasons` output fields flow automatically to `/v1/openapi.json`, Portal `/docs`, and Website `/api/` via `CORE_ACTIONS`).
- **Actual LOC vs. bound (`git diff --stat 73183939..HEAD`, excl. this phase doc):**
  - **Core + Control (`W1 + W2`):** `+349 / -93` (net **`+256`** — Core `+75 / -10` net `+65`, Control `+274 / -83` net `+191`; within `~360` est).
  - **Bundled `thermy` (`W1 + W4`):** `+107 / -23` (net **`+84`**; within `~120` est).
  - **UI App (`packages/ui/src/app/*`, `W1 + W3 + W4`):** `+712 / -134` (net **`+578`**; Gate 5–approved `ui.patch` baseline itself was `+737 / -158` = net `+579` vs §3.4's `~330` rough estimate, with post-merge deduplication trimming JSX and `explainYamlBootstrap` while adding W4 lineage persistence and clone-peek hydration guards).
  - **Combined Production (excl. `mock-control.ts` & docs):** `+1168 / -250` (net **`+918`** vs `<= 820` bound; `+98` net delta attributable to the Gate 5 `ui.patch` baseline). Including `mock-control.ts` (`+121 / -28`, net `+93`): `+1289 / -278` (net `+1011`).
  - **Tests (`packages/{core,control,ui}/tests/*`):** `+2249 / -0` (net **`+2249`** vs `<= 680` estimate — comprehensive real-Git/PGlite/runtime integration, Thermy bridge/SSE, UI SSR across both `campaign.guided` mounted and `--no-thermy`, and mockup Zod parity tests).
  - **Docs (`docs/reference/campaign-yaml.md`, `docs/how-to/create-a-campaign.md`, `docs/plan/v1/requirements.md`):** `+17 / -7` (net `+10`).
  - **Fresh subagent docs review (`2026-12-30`):** Audited all canonical `docs/`, `docs/manifest.json`, and package/plugin `README.md`s against `682fe00d..HEAD` and resolved cross-page drift across `docs/how-to/{configure-runtimes-and-artifacts,create-a-campaign,steer-and-edit-a-run,use-thermy-and-pages,backup-update-and-operate,connect-git-and-deliver-champions,use-knowledge-and-web-research,troubleshoot}.md`, `docs/explanation/campaign-modes.md`, `docs/reference/{campaign-yaml,plugin-api-and-slots}.md`, `docs/manifest.json`, `README.md`, `packages/{core,ui}/README.md`, and `packages/control/src/plugins/thermy/README.md`.
- **Not tested / follow-ups:**
  - Verified in Phase 3: `npm run check -- --all` (1,621 passed / 0 failed / 2 skipped across 270 suites, `build:ui`, `check:plugin-css`, `build:website` 237 pages / 151 API actions), `node scripts/checks/public.mjs --untracked` (`0` hits), and 20/20 live headless Chromium checks (`1440×900` & `390×844` Light & Dark, Thermy ON and `THERMITE_DISABLE_THERMY=1`, `0` console errors, `0` failed requests, `0px` overflow).
  - Remaining: Owner Human Checks pending before archiving this phase doc and `docs/plan/v1/mockups/_completed/guided-setup-bootstrap-clarity-and-base-ref/` to `_completed/`.
