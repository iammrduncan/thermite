# Thermite v1 — Gate 2 Research Directive: Run Model Selection & Live Mid-Run Model Switching

**Status:** Gate 2 research deliverable (`2026-12-02`) on branch `v1` (`HEAD 492dbc54`, Node `v22.23.4`, `libfx@0.0.18`) — awaiting **Gate 5 owner sign-off** (`Zero production code changes`).  
**Companion docs:** [Decisions](../decisions.md) · [Process](../process.md) · [Requirements (`REQ-051`–`REQ-054`)](../requirements.md) · [Sans-I/O & API Contract](./sansio-nats-contract.md) · [`libfx` Audit](./libfx-audit.md) · [Phase Doc (`run-model-selection.md`)](../phases/_completed/run-model-selection.md) · [Interactive Mockup](../mockups/_completed/model-selection.html)

---

## §1 Context & Config-Home Question

Thermite v1 connects providers in **Setup › Providers** (`packages/control/src/providers/`), executes agent turns via `packages/harness-libfx`, and schedules campaigns in `packages/control/src/runtime.ts`. Today, however, `runtime.ts:1101-1150` blindly picks the first enabled provider ordered by `created_at ASC`, freezes one `modelId` at run startup (falling back to hardcoded `"gpt-4o-mini"` at `runtime.ts:1133`), ignores reasoning `effort`, stamps zero model provenance on attempts, and offers no UI or MCP/CLI picker to choose or switch a model.

This directive answers the owner's core placement question — *"best spot to put the config — I think it's per run"* — and establishes the verified architecture, codebase seams, prior art, data contracts, and empirical boundaries for **Run Model Selection & Live Mid-Run Model Switching**.

| Question | Verdict | Verified Basis |
| --- | --- | --- |
| Where is the authoritative home for model configuration? | **Per-Run (`RunConfig.models`)** inside a **3-tier precedence cascade** | Matches `decisions.md` §1 & `DROP-01` (*"a run owns its agents, models, and compute share"*), symmetric with `RunConfig.resources` (`packages/core/src/machine/types.ts:98`). Enables A/B runs on the same campaign, live mid-run switching, immutable `EVENTS` provenance, and run-scoped `PolicyGrant` delegation. |
| Should Setup defaults ever mutate already-running runs? | **NO (Snapshot at `runs.start`)** | `runs.start` resolves and snapshots `{ providerId, providerKind, modelId, effort }` into `run.created.config.models.default`. Changing **Setup › Providers** defaults later affects only future runs, never hijacking an active experiment. |
| Can a run switch provider, model, or effort mid-run without corrupting checkpoints or judge integrity? | **GO (`next_attempt` default + opt-in `apply_now`)** | Every worker attempt opens a fresh `libfx` `sessionId` (`safeSid(runId, attemptId)` at `scheduler.ts:288`), so per-attempt provider/model switches never collide in `thermite_harness_journal` or Anthropic `thinking.signature` caches. `apply_now` cancels only the in-flight worker turn (`AbortController`), never an already-submitted judge job. |
| Does this belong in Core or a Plugin (Gate 3)? | **CORE (0 new DB tables/migrations, 0 new npm deps)** | Satisfies Gate 3 Rule #1 (*every run needs resolved provider/model/effort, switching, and attempt provenance*) and Rule #2 (*every `HarnessPlugin` consumes `HarnessSessionSpec.model/provider`; plugins like `distill-jsonl`/`sql-explorer`/`live-publish` consume `AttemptModelProvenance`*). All state fits inside existing JSONB columns. |

### 1.1 Config-Home Comparison Across All 4 Scopes

Confirming the owner's instinct: **Per-Run** is the authoritative runtime home. The four configuration scopes serve distinct, non-overlapping responsibilities:

| Scope | Storage & Lifecycle | What Lives Here | Why Here (and Why NOT Authoritative Elsewhere) |
| --- | --- | --- | --- |
| **1. Setup › Providers** *(Workspace fallback)* | `thermite_providers.config` (`defaultModel`, `defaultEffort`, `modelIds`, `contextWindow`) + `thermite_settings["models"].defaultProviderId` | Connected credentials (`prv_*`), workspace default provider, and per-provider default model/effort. | Gives 0–1 click launches when operators do not want to pick a model every time, and is the sole home of host-local `prv_*` IDs. Cannot be authoritative for active runs because editing workspace defaults would silently rewrite in-flight runs and break reproducibility. |
| **2. Campaign YAML** (`thermite.yaml`) *(Optional portable hint)* | Optional `model: <id>` or `models: { default, fallback, roles, lanes }` in `packages/control/src/campaigns/yaml.ts`, keyed strictly by **`provider_kind`** (e.g., `anthropic`, `openai-chatgpt`, `ollama`) — **never `prv_*`**. | Optional repo-committed hint (e.g., `effort: high` or preferred model family) for reproducible campaign re-runs. Omitted when inheriting workspace defaults so manifests stay 7–12 lines (`REQ-003`). | `thermite.yaml` is committed in Git and shared across machines/CI; Control-local `prv_<hex>` IDs (`store.ts:86`) break on any other host. Campaign-level locking would also prevent running Model A vs. Model B concurrently on the same campaign. |
| **3. Per-Run `RunConfig`** *(Authoritative runtime owner)* | `RunConfig.models` persisted in `run.created` and live-patched via `runs.update_config` (`run.config_updated`) on `EVENTS`. | Concrete resolved `{ providerId, providerKind?, modelId, effort? }` for `default` + optional `fallback`. | Aligns directly with v1's foundational invariant (*"a run owns its agents, models, and compute share"*, `decisions.md` §1) and `RunConfig.resources`; supports concurrent A/B model runs on one campaign; enables live mid-run escalation/de-escalation or recovery from `model_not_found` without restarting; gives immutable event-sourced provenance; and scopes cleanly under `PolicyGrant` `{ runIds }`. |
| **4. Per-Role / Per-Lane Overrides** *(Nested inside `RunConfig.models`)* | `RunConfig.models.roles?: { worker?, planner?, advisor?, research? }` and `RunConfig.models.lanes?: Record<laneId, ModelSpec>` | Optional heterogeneous routing (`REQ-019`, e.g., cheap local/fast Worker + frontier Planner, or `lane-1` Claude / `lane-2` Codex). | Stays collapsed and omitted in UI/YAML for the 90% single-model case while giving power users and delegated agents live per-role / per-lane switching through the exact same `runs.update_config` contract. |

### 1.2 The 3-Tier Precedence Cascade & Launch Snapshot Model

```text
  Tier 1: Setup › Providers (Workspace Fallback)
  ├─ thermite_settings["models"].defaultProviderId
  └─ thermite_providers.config.{ defaultModel, defaultEffort, modelIds }
          │
          ▼  (overridden if campaign manifest declares optional model/models)
  Tier 2: Campaign Blueprint (thermite.yaml — Portable Repo Hint)
  ├─ Uses portable provider_kind (never host-local prv_*)
  └─ Omitted by default when inheriting Setup (keeps YAML 7–12 lines)
          │
          ▼  (overridden by explicit runs.start input; snapshotted on launch)
  Tier 3: Per-Run RunConfig.models  ◄── AUTHORITATIVE RUNTIME HOME
  ├─ Snapshot written into `run.created` (subsequent Setup edits never hijack this run)
  ├─ Live-patched mid-run via `runs.update_config` (`run.config_updated`)
  └─ Optional inner overrides: `models.roles[role]` and `models.lanes[laneId]`
          │
          ▼  (resolved freshly before every worker/planner/advisor/research turn)
  Attempt Execution & Immutable Provenance
  └─ `attempt.submitted` + `ModelCallTelemetry` stamp { providerId, providerKind, modelId, effort }
```

---

## §2 Thermite Codebase Audit (Verified File:Line Citations)

Every seam and defect below was inspected directly on branch `v1` (`HEAD 492dbc54`).

### 2.1 Core State Machine, Reducer & Telemetry Gaps (`packages/core/`)

| File & Exact Lines | Verified Current Behavior | Gap / Bug Impact & Required Fix |
| --- | --- | --- |
| `packages/core/src/machine/types.ts:90-100` | `RunConfig` holds `mode`, `live`, `gitPolicy`, `harness?`, flat `plannerModel?`, `plannerFallbackModel?`, breaker limits, `caps?: RunCaps`, and `resources?: ResourceAllocation`. | Missing `models?: RunModelConfig` (`providerId`, `providerKind`, `modelId`, `effort`, `fallback`, `roles`, `lanes`). Keep `plannerModel`/`plannerFallbackModel` as deprecated read aliases for event replay compatibility. |
| `packages/core/src/machine/state.ts:22-34` | `LaneState` (`22-23`) holds no model metadata; `PlannerState` (`24-26`) holds only flat `activeModel?: string` + `usedFallback: boolean`. | Add pure `resolveRunModelSpec(config, role, laneId)` helper so reducer, breakers, runtime, and API projections share one resolution rule. |
| `packages/core/src/machine/state.ts:47-51` & `events.ts:43,58` | `AttemptState` and `attempt.submitted` carry `{ attemptId, runId, laneId, parentId?, commitRef, summary, status, verdict?, judgePlugin?, judgeVersion?, verdicts, rejudges, pendingNeedId?, metricDelta?, gitSync? }`. | **Zero model/provider/effort provenance** on `attempt.submitted`, `AttemptState`, or `attempts.list` (`packages/core/src/api/actions.ts:81-96`, `packages/control/src/door/handlers.ts:684-700`). Add optional `model?: AttemptModelProvenance`. |
| `packages/core/src/plugin/harness.ts:37-40,48` | `ModelCallTelemetry` records `{ at, calls, tokensIn, cachedIn, cacheWriteIn, tokensOut, reasoning, firstTokenMs, callMs, purpose }`. | Omits `{ providerId?, modelId?, effort? }` even though `libfx` emits `ev.data.model` in `model.start` (`node_modules/libfx/types/libfx.d.cts:400`) and `packages/harness-libfx/src/harness.ts:158-168` already holds `spec.provider.id` and `spec.model.effort`. |
| **`packages/core/src/machine/reduce.ts:172-181`** *(Bug #1)* | `case "run.config_updated"` deep-merges **only** `gitPolicy` (`175-177`) and executes `{ ...run.config, ...patch, gitPolicy }`. Line `178` gates `planner.activeModel` updates on `patch.plannerModel !== undefined && !run.planner.usedFallback`. | **Two latent defects:** (a) partial patches to nested `models` (or `caps`/`resources`) would clobber sibling keys under shallow spread; (b) once planner fallback trips (`usedFallback: true`), explicitly patching the planner model mid-run is **silently ignored**. Fix: deep-merge `models` (supporting explicit `null` to clear a role/lane/fallback override) and reset `usedFallback: false, invalidEpochStreak: 0` when the operator explicitly updates the planner model. |
| **`packages/core/src/machine/breakers.ts:154`** *(Bug #2)* | `evaluatePlannerEpoch` builds worker `TurnContext` (`types.ts:82-83`) with `model: p.activeModel` (the planner's model). | Conflates planner model with worker/lane model; breaks heterogeneous Planner-vs-Worker or per-lane splits (`REQ-019`). Fix: resolve worker `model` via `resolveRunModelSpec(run.config, "worker", t.laneId)`. |

### 2.2 Control Runtime Freeze, Scheduler & Latent Provider/Harness Bugs

| File & Exact Lines | Verified Current Behavior | Gap / Bug Impact & Required Fix |
| --- | --- | --- |
| `packages/control/src/runtime.ts:1101-1150` | Line `1101`: `(await providerStore.listProviders()).find((p) => p.enabled)` picks the first enabled provider by `created_at ASC` (`store.ts:80`). Lines `1110-1133`: resolves `modelId` **once** (`plannerModel \|\| defaultModel \|\| model \|\| probedModel \|\| catModel \|\| "gpt-4o-mini"`), ignoring `effort`, `modelIds`, `contextWindow`, and `thermite.yaml`. Lines `1134-1150`: freezes `const modelConfig: HarnessModelConfig` for the entire run lifetime. | Mid-run `runs.update_config` has zero effect on model/provider/effort; silent `"gpt-4o-mini"` fallback fails on Anthropic/Ollama/Codex/Grok; lines `1400-1401` also freeze `maxAttempts`/`maxDurationMs` from `initialRun`, whereas lines `1432,1447` already re-read `curRun.config.resources` each loop iteration. Replace with per-attempt `resolveRunModel(curRun, manifest, role, laneId)` + live `curRun.config.caps` read. |
| `packages/control/src/engine/scheduler.ts:39,225-250,288,306-307` | `CampaignEngineDeps` accepts only static `modelConfig`. Line `241` calls `session.runTurn(t.prompt, { limits })` **without passing `signal`**. Line `288` opens each worker attempt with a fresh `safeSid(runId, attemptId)` (`attemptId` minted per iteration at `runtime.ts:1474`). | Without `signal` wired into `session.runTurn`, even pause/close or `apply_now` cannot abort an in-flight LLM turn. Widen `modelConfig` to `HarnessModelConfig \| ModelConfigResolver`, pass `signal: t.signal` into `session.runTurn`, and stamp `model: turn.provenance` on `attempt.submitted` (`306-307`). Fresh per-attempt `sessionId` guarantees clean journal isolation on switches. |
| `packages/harness-libfx/src/harness.ts:26-27,160-196` & `anthropic-shim.ts:90-98` | Maps `effort` (`low \| medium \| high \| xhigh`) natively for `gateway`/`codex`/`grok`; populates `reasoningEfforts` on `FxCustomProviderModel` (`180-182`); translates effort to Anthropic `thinking.budget_tokens` with automatic `max_tokens` bump and `cache_control: { type: "ephemeral" }` (`anthropic-shim.ts:90-98`); omits effort when `"off"` or unset (`161`). | Effort plumbing is already functional across all 6 provider shapes; `runtime.ts` simply never passed `effort` into `modelConfig.model`. |
| **`packages/harness-libfx/src/harness.ts:188` + `providers-registry.json:12`** *(Bug #3)* | `providers-registry.json:12` sets Vercel AI Gateway `baseUrl: "https://ai-gateway.vercel.sh/v1"` (for `/v1/models`). `harness.ts:188` passes `spec.provider.baseUrl` unconditionally as `gatewayChatUrl`. | **Empirically reproduced crash (§5 Probe A):** `libfx@0.0.18` rejects `"https://ai-gateway.vercel.sh/v1"` with `TypeError: gatewayChatUrl must use the canonical Gateway or explicit loopback HTTP`. Fix: pass `gatewayChatUrl` only when `baseUrl` is loopback HTTP or a canonical `/v3|/v4/ai/language-model` path. |
| **`packages/control/src/providers/catalog.ts:146-153`** *(Bug #4)* | `probeModels` adds `?client_version=...` and `chatgpt-account-id` for `chatgpt_plan`, and `Bearer` for others, but sends **no `x-userid`** header for `grok_plan` (`libfx/grok.js:106` uses `x-userid`). | Empirically confirmed in §5 Probe C (`grok_plan_headers` omits `x-userid`). Fix: attach `x-userid` from `spec.accountId` when `spec.authKind === "grok_plan"`. |
| **`packages/control/src/providers/catalog.ts:100-126`** *(Bug #5)* | `parseModels()` skips `visibility === "hide"` and `supported_in_api === false`, sorts by `priority`, and extracts `contextWindow`, but does not filter non-language `type` values (`embedding`, `audio`, `image`) or capture `supported_reasoning_levels` / `reasoning_efforts`. | Empirically confirmed in §5 Probe C (`openrouter_mixed_types` lets `text-embedding-3-large` and `whisper-1` into the model picker). Fix: reject known non-language `type` values (keeping `"language"`, `"model"`, or omitted) and parse optional `supportedEfforts`. |

### 2.3 `core/api` Surface Parity Gap (`/v1/providers*`)

Inspecting `packages/core/src/api/actions.ts:252-293` (`35` `CORE_ACTIONS`), `packages/control/src/door/rest.ts:167-294,605-739`, `packages/control/src/door/portal.ts:405-480` (`10` provider routes in `SPECIAL`), and `packages/control/src/server.ts:122-132,185`:

- **Why credential-ingesting routes stay in `SPECIAL` (`portal.ts:418-480`):** `POST /v1/providers`, `POST /v1/providers/test`, `DELETE /v1/providers/:providerId`, and `/v1/providers/signin/*` ingest raw API keys, OAuth codes, or browser redirect callbacks. Keeping them outside MCP preserves the boundary that raw secrets never enter an agent's MCP context.
- **Why the 3 non-secret provider/model operations MUST be `CORE_ACTIONS` (`process.md` Gate 3 & Red Line #4):**
  1. **Promote `providers.list` (`GET /v1/providers`, `settings:read`, `mcp: { readOnly: true }`)** from `SPECIAL` → `CORE_ACTIONS`: returns non-secret provider metadata + `isDefault: boolean` (zero secrets). Unblocks `autonomous_delegate` (`settings:*`), `operator` (`settings:read`), CLI (`thermite providers list`), and `core/client.ts` with zero REST breaking change.
  2. **Add `providers.models` (`GET /v1/providers/:providerId/models`, `settings:read`, `mcp: { readOnly: true }`, input `{ providerId, refresh?: boolean }`)** to `CORE_ACTIONS`: Control resolves sealed credentials internally and runs the SSRF-hardened live model probe + TTL cache. Without this action, delegated MCP agents and CLI users cannot discover available models before `runs.start` or recover from `model_not_found` via `runs.update_config`.
  3. **Add `providers.update` (`PATCH /v1/providers/:providerId`, `settings:write`, `idempotent: true`)** to `CORE_ACTIONS`: updates **only** non-secret configuration (`name?`, `enabled?`, `defaultModel?: string | null`, `defaultEffort?: ReasoningEffort | null`, `modelIds?: string[]`, `contextWindow?: number | null`, `setAsWorkspaceDefault?: boolean`). **Explicitly rejects `baseUrl` and all credential keys**, preserving `rest.ts:239-243`'s anti-SSRF credential-redirect invariant (`"Cannot override baseUrl when testing with stored credentials"`).
     - Storing per-provider defaults in `thermite_providers.config` matches existing `runtime.ts:1111`, inherits `cleanMaps()` secret-key blocking (`packages/control/src/providers/store.ts:58-61`), and cleans up atomically when a provider is deleted (unlike orphaned keys in `thermite_settings`).
     - Storing only `defaultProviderId` in `thermite_settings["models"]` (readable/writable via `settings.get`/`settings.update` and toggled via `providers.update.setAsWorkspaceDefault`) keeps workspace default selection normalized with zero new SQL tables.
- **Control wiring:** Pass `providerStore` (already constructed at `server.ts:122-123` and passed to REST at `server.ts:185`) into `createControlDoor` (`server.ts:132`, `handlers.ts:38-47`). Action counts move cleanly: `CORE_ACTIONS` `35 → 38`, `SPECIAL` `32 → 31`.

### 2.4 Existing Magnesium Design System Parts & UI Surface Audit

- **Reusable Magnesium parts already in `packages/design-system/src/` (zero bespoke UI chrome in `packages/ui`):**
  - `ModelCombobox` + `aboutModel()` (`packages/design-system/src/providers/model-combobox.tsx:10-222`): API-agnostic searchable Radix `Popover` combobox with `↑`/`↓`/`Enter`/`Esc` keyboard navigation, `aria-activedescendant`, `aboutModel()` metadata (`200K context · tools · images`), `"Use this id"` custom-ID escape hatch, loading/empty/error + `Try again` states.
  - `ProviderMark` (`packages/design-system/src/providers/mark.tsx:32-71`): 183 lazy-loaded MIT provider SVGs (`./provider-logos`).
  - Layout & controls: `Segmented` (`small` variant for Effort), `Select` (Provider selector), `Fold`, `Status`/`Dot`, `Act`/`TextLink`, `Wrong`/`Loading`/`Nothing`, `Facts`, `ResponsiveDialog`, `WorkbenchBar`, `Popover`, `Collapsible`, and `useIsMobile()`.
- **Small generic enhancements in `packages/design-system/src/providers/` (~45 LOC, `fxbot`-reusable):**
  - Add optional `group?: string` and `supportsReasoning?: boolean` to `ProviderModel`.
  - In `ModelCombobox`: render sticky group headers when items carry `group`; cap initial unfiltered list at `60` rows (`"Showing 60 of N — type to filter"`) so 250+ OpenRouter catalogs render instantaneously; add optional `size?: "default" | "sm"`, `allowClear?`, `clearLabel?`, `onRefresh?`, `refreshing?`, and non-blocking amber `notice?` footer for stale/offline fallback without hiding options or locking custom ID entry.
- **Verified UI gaps & `1440px` Run Topbar width constraint:**
  - `SetupView.tsx:86-144`, `CampaignsView.tsx:951`, and `RunView.tsx:1239-1398` currently render zero model selectors.
  - On `1440px` desktop (`1204px` canvas minus `40px` padding = `1164px`), `RunView.tsx:1239-1398`'s current left cluster (`~410px`) + 7-item right cluster (`~675px`) occupies `1085px`. Naively appending a `~185px` Model button totals `1270px`, forcing an ugly 2-line topbar wrap at `1440px`.
  - **Gate 4 subtraction resolution:** remove duplicate attempt-scoped `Rejudge #N` (`~105px`) from the Run topbar (already 1-click inside `AttemptDiffPanel` and the `Attempts` tab) and tighten `Open in Explorer` → `Explorer` (`~50px` saved) → total drops to **`1119px <= 1164px`** (single-line at `1440px`). On `< 640px` mobile (`390px`), `useIsMobile()` promotes the Run Model popover to `M.ResponsiveDialog` so `ModelCombobox` never nests a Radix popover inside another popover on iOS Safari.

---

## §3 Prior Art Comparison & Attribution (`CREDITS.md`)

Seven public tools and ecosystems were studied for model selection, reasoning-effort controls, multi-role splits, and dense catalog search UX. Zero code is copied from external projects; all adopted patterns are cleanroom implementations on Magnesium and `core/api`.

| System / Project | Pattern Studied | Adopt for Thermite | Explicitly Reject for Thermite |
| --- | --- | --- | --- |
| **`fxbot` & `libfx`** (`vercel-labs/fx`, `iammrduncan/fxbot`) | `providers-registry.json` catalog, `@iammrduncan/magnesium` `ModelCombobox` & `ProviderMark`, `createFxEngine` `FxModelOptions.effort`, per-provider live `/models` probing. | Reuse `ModelCombobox`, `ProviderMark`, `providers-registry.json`, `harness-libfx` effort plumbing, and per-attempt fresh `sessionId` isolation verbatim. | Freezing one `modelConfig` at startup (`runtime.ts:1134`) or exposing `libfx` `fast`/`ultrafast` flags (unsupported on custom providers; verified in §5). |
| **Claude Code** (`anthropics/claude-code`) | `/model` in-session switcher + `--model` + `settings.json`; orthogonal **Model** vs. **Effort** (`low`/`medium`/`high`/`xhigh`); hybrid `opusplan` (Opus plans, Sonnet executes). | Keep **Model** and **Effort** strictly orthogonal controls; support clean Planner-vs-Worker split without 20 upfront dropdowns. | Magic hardcoded alias strings (`opusplan`) that become ambiguous across multi-provider / local-LM setups. |
| **Codex CLI** (`openai/codex`) | `/model` compact flow pairing model ID + reasoning effort (`low`/`medium`/`high`/`xhigh`) in one selection interaction. | Single compact Run popover pairing `Provider / Model` + segmented `Effort` bar (`Auto \| Low \| Medium \| High \| XHigh`). | Multi-step modal wizard dialogs that add clicks to routine switches. |
| **OpenCode** (`anomalyco/opencode`) | Canonical `provider/model` identity grouped by provider; layered precedence (`global < project < agent`); per-agent (`plan`/`build`) splits. | Unambiguous `Provider / Model` identity (disambiguating e.g. `claude-sonnet-4-5` direct Anthropic vs. OpenRouter vs. Vercel AI Gateway) and explicit 3-tier precedence. | Requiring manual JSON config edits before custom/local models appear in the picker. |
| **Pi** (`earendil-works/pi`) | Instant `/model` switcher (`Ctrl+L`), separate save-as-default (`Ctrl+S`) vs. ephemeral session switch, orthogonal thinking-level toggle. | Clean conceptual separation between **per-run switch** (Run Workspace) and **workspace default** (Setup › Providers). | Unlabelled keyboard-only cycling with no visible per-attempt provenance trail. |
| **Aider** (`Aider-AI/aider`) | Three-tier cost/capability split (`--architect` planning, `--editor-model` edits, `--weak-model` auxiliary) + live `/model` switching. | Progressive-disclosure `Role overrides` (**Worker**, **Planner**, **Advisor**) + **Fallback model** (backing existing `plannerFallbackModel` in `types.ts:91` & `breakers.ts:165`). | Upfront multi-dropdown role forms exposed on every new campaign creation screen. |
| **OpenRouter Picker UX** (`openrouter.ai`) | Autofocused search, **Pinned/Recent** group above 100–300+ model lists, compact context/capability metadata, instant slug filtering. | Autofocused search + `Default & recent` group + 60-row render cap (`"Showing 60 of N — type to filter"`) + custom-ID escape hatch. | Multi-line marketing blurbs, price badges in the picker, or unsearchable native `<select>` elements on 100+ models. |

### 3.1 `CREDITS.md` Attribution List for the Future Gate 6 Build Commit

Per repository rules (`AGENTS.md` & `process.md` §3 Gate 2/6), `CREDITS.md` must be updated in the **same commit** as the future Gate 6 implementation (zero `CREDITS.md` edits in this Gate 2 directive):

- **New entry to add to `CREDITS.md`:**
  - **[`Aider`](https://github.com/Aider-AI/aider)** — Paul Gauthier & contributors — **Apache-2.0** — Studied for multi-role model splitting (`--architect` / `--editor-model` / `--weak-model`) and live `/model` switching semantics (no code copied).
- **Already present in `CREDITS.md` (extend notes in the Gate 6 build commit to mention model-selection / effort / picker study where relevant):**
  - `libfx` (`CREDITS.md:14`, Apache-2.0), `fxbot` & `@iammrduncan/magnesium` (`CREDITS.md:15,681`, Apache-2.0 / MIT), `models.dev` (`CREDITS.md:23,208`, MIT), `Pi` (`pi-coding-agent`, `CREDITS.md:185`, MIT), `OpenCode` (`CREDITS.md:228`, MIT), `Codex CLI` (`CREDITS.md:229`, Apache-2.0), `Claude Code` (`CREDITS.md:230`, Proprietary), and `OpenRouter` (`CREDITS.md:348`).
- **New runtime npm dependencies:** **0** (all types, TTL caching, SSRF checks, and UI composition build on existing `zod`, `node:dns`/`node:net`, and `@iammrduncan/magnesium`).

---

## §4 Data Model, Precedence, Mid-Run Update Semantics & Provenance

### 4.1 TypeScript Types & Zod Validation Bounds (`packages/core/src/machine/types.ts` & `api/actions.ts`)

```ts
export type ReasoningEffort = "default" | "off" | "low" | "medium" | "high" | "xhigh";
export type ModelRole = "worker" | "planner" | "advisor" | "research";
export type ModelApplyMode = "next_attempt" | "apply_now";

export type ModelSpec = Readonly<{
  providerId?: string;      // Control-local prv_* (runtime only; never in portable YAML)
  providerKind?: string;    // Portable catalog kind (e.g. "anthropic", "openai-chatgpt", "ollama")
  modelId?: string;         // Non-empty slug <= 1024 bytes; custom IDs always allowed
  effort?: ReasoningEffort; // Omitted / "default" = provider default (no reasoning_effort sent)
}>;

export type RunModelConfig = Readonly<{
  default?: ModelSpec;
  fallback?: ModelSpec;
  roles?: Readonly<Partial<Record<ModelRole, ModelSpec>>>;
  lanes?: Readonly<Record<string, ModelSpec>>;
}>;

export type AttemptModelProvenance = Readonly<{
  providerId?: string;
  providerKind?: string;
  providerName?: string;
  modelId: string;
  effort?: string;
  harness?: string;
}>;
```

- **Zod validation rules (shared across `runs.start`, `runs.update_config`, and `providers.update`):**
  - `modelId`: trimmed, non-empty, `<= 1024` bytes, no control characters; unlisted custom IDs are explicitly permitted so operators can target brand-new or self-hosted models immediately.
  - `effort`: strictly `z.enum(["default", "off", "low", "medium", "high", "xhigh"])` — guarantees compliance with `libfx`'s `normalizeEffort` regex (`/^[A-Za-z0-9._-]+$/`, `<= 64` bytes; §5 Probe A).
  - `providerId`: validated eagerly against `providerStore` on `runs.start` and `runs.update_config` (fail fast with `NOT_FOUND` if missing or `VALIDATION_ERROR` if disabled).
  - Secret-key rejection: reject any credential or header keys (`apiKey`, `accessToken`, `refreshToken`, `secret`, `token`, `authorization`, `baseUrl`) inside `RunModelConfig` and `providers.update`.
- **Backward compatibility (`plannerModel` / `plannerFallbackModel`):**
  - Keep `plannerModel?: string` and `plannerFallbackModel?: string` on `RunConfig` as deprecated aliases so every historical `thermite_events` log and existing test in `packages/core/tests/machine.test.ts` replays unchanged.
  - Pure helper `resolveRunModelSpec(config, role, laneId)` in `packages/core/src/machine/state.ts` unifies both legacy and new fields.
  - Zero new SQL migrations: `RunConfig.models` lives in `thermite_events.payload` + `thermite_projections.data` (JSONB), per-provider defaults live in `thermite_providers.config` (JSONB), and `defaultProviderId` lives in `thermite_settings` (`section: "models"`, JSONB).

### 4.2 Exact Resolution Precedence & Cross-Provider Safety Rule

For any `(run, role, laneId)`:

1. **`run.config.models.lanes[laneId]`** *(applied only when `role === "worker"`)*
2. **`run.config.models.roles[role]`** *(when `role === "planner"`: falls back to legacy `run.config.plannerModel`; if `run.planner.usedFallback === true`, resolves `models.fallback` → legacy `run.config.plannerFallbackModel`)*
3. **`run.config.models.default`** *(seeded at `runs.start` from explicit caller input, else `thermite.yaml` portable hint matched to an enabled provider of `provider_kind`, else snapshotted workspace default provider/model)*
4. **Resolved provider's Setup defaults:** `provider.config.defaultModel` (+ `defaultEffort`) → `provider.config.modelIds[0]` → cached live model `[0]` → `catalog.defaultModels[0]`
5. **Explicit actionable block (`no_model` / `no_provider`):** pause cleanly via `blockRun()` with a direct UI/CLI/API recovery pointer — **delete** the silent `"gpt-4o-mini"` fallback at `runtime.ts:1133`.

**Critical Cross-Provider Field-Inheritance Rule:**
- If a narrower override (e.g., `roles.planner` or `lanes["lane-2"]`) specifies only `{ effort: "xhigh" }` or `{ modelId: "claude-opus-4-1" }` (without changing provider), inherit `providerId` / `providerKind` from `models.default`.
- If a narrower override specifies a **different `providerId` (or `providerKind`) without `modelId`**, **do NOT inherit `default.modelId`** — resolve the target provider's own Setup/catalog default model instead. This prevents accidentally sending e.g. `claude-sonnet-4-5` to an OpenAI or Ollama provider.

**Portable `thermite.yaml` Rule:**
- Campaign YAML supports concise `model: <slug>` or `models: { default, fallback, roles, lanes }` using `provider_kind` (e.g., `anthropic`, `openai-chatgpt`, `ollama`) and **never** Control-local `prv_*` IDs. `campaigns.validate` and `campaigns.dry_run` emit an actionable warning if `provider_id` or a `prv_*` string appears in YAML, and warn (without blocking dry-run) if the hinted `provider_kind` is not yet connected.

### 4.3 Mid-Run Update Semantics: `next_attempt` vs. `apply_now`

```mermaid
sequenceDiagram
    participant Op as Operator / Delegated Agent
    participant Door as Control Door (runs.update_config)
    participant Rec as Sans-I/O Reducer & EVENTS
    participant Rt as Control Runtime (ActiveRun)
    participant Sch as Scheduler (Worker Turn vs Judge)

    Op->>Door: PATCH /v1/runs/:id/config { patch: { models }, applyMode }
    Door->>Door: PolicyGrant check (runs:write + runId scope) & providerId validation
    Door->>Rec: dispatch run.config_updated (applyMode on event only)
    Rec->>Rec: Deep-merge models; reset planner.usedFallback if planner updated
    Rec-->>Rt: onEffect(run.config_updated)

    alt applyMode === "next_attempt" (DEFAULT)
        Note over Rt,Sch: Current worker turn & judge finish cleanly on Model A
        Sch->>Rec: attempt.submitted { model: Model A provenance }
        Note over Rt,Sch: Next loop iteration resolves Model B freshly
        Rt-->>Op: LIVE control.attempt_started { model: Model B }
    else applyMode === "apply_now" (EXPLICIT OPT-IN)
        Rt->>Sch: turnAc.abort("model_switch") (WORKER TURN ONLY!)
        Note over Sch: If attempt already committed & judging, judge completes untouched
        Sch->>Sch: Clean up zone.destroy() & wt.destroy()
        Rt->>Rt: Detect "model_switch" abort (errStreak NOT incremented)
        Rt-->>Op: LIVE control.attempt_cancelled { reason: "model_switch" }
        Rt->>Sch: Start next attempt immediately with Model B
    end
```

- **Why `applyMode` stays on `run.config_updated` and NOT in `RunConfig`:** `RunConfig` remains pure desired state; `applyMode` is a transient transition instruction consumed once by `runtime.ts` `onEffect` (`runtime.ts:1608`).
- **Why `next_attempt` is the default:** preserves warm KV/prompt cache and avoids discarding already-paid work on an attempt that is seconds from finishing, while guaranteeing the next attempt starts on the new model with zero manual restart.
- **Why `apply_now` cancels only the worker turn (`turnAc`) and never an in-flight judge job:** once a worker has committed a candidate diff and handed it to `measureInterleaved`, judging is pure hardware measurement — aborting it wastes GPU time and loses a valid candidate. Linking `AbortSignal.any([runSignal, turnAc.signal])` through `scheduler.ts:241` also fixes the existing latent bug where pausing/closing a run could not interrupt a hung LLM turn.
- **Paused-on-error recovery (`model_not_found`, 400/404, unsupported effort):** `runtime.ts` surfaces the exact provider + rejected model in `control.blocked` / `M.Wrong` banner and pauses cleanly without infinite retry burn; patching `config.models` + `runs.resume` (1-click **`Save & resume`** in UI) resets `errStreak = 0` and resumes from the exact current champion commit.
- **Exposure on `runs.list` & `runs.get`:** return compact `models?: RunModelConfig` (desired) and `activeModel?: AttemptModelProvenance` (currently executing) so UI/CLI/MCP can distinguish `Active` vs. `Next attempt → ...` without N+1 event queries.

### 4.4 Live Model TTL Cache, SSRF Parity & Offline Resilience

- **In-memory per-provider TTL cache (`packages/control/src/providers/`):**
  - `5 min` TTL on successful live `/models` fetch; `15 s` backoff cache on error; bypassed whenever `providers.models` receives `refresh: true`.
  - Event-driven invalidation: immediately `cache.delete(providerId)` on `connectProvider`, `updateProviderConfig`, `removeProvider`, and `updateCredentials`.
- **Shared SSRF-hardened probe path (zero security drift):**
  - Extract `assertSafeProviderUrl`, `isBlockedProviderIp`, DNS address resolution (`defaultResolveHost`), and `redirect: "manual"` from `packages/control/src/door/rest.ts:167-294` into `packages/control/src/providers/` so `POST /v1/providers/test` and `providers.models` enforce the exact same cloud-metadata/reserved-IP/redirect blocks (while continuing to permit explicit `local_http` LAN hosts such as RFC 5737 `http://192.0.2.10:11434/v1`).
- **Typed / offline / error fallback guarantees:**
  - Providers marked `"models": "typed"` (e.g., `vertex` at `providers-registry.json:136`) or `"none"` skip HTTP probing and return `{ source: "static", models: dedupe(config.modelIds, catalog.defaultModels) }`.
  - Successful live fetches merge `live` + user-pinned `config.modelIds` + `defaultModel`.
  - On timeout (`4 s`), unreachable LAN host, or 5xx, `providers.models` returns `{ source: "stale_cache" | "static", stale: true, warning, models }` instead of throwing — UI/CLI/MCP never lock out manual custom model IDs.

### 4.5 Judge / Agent Wall & `PolicyGrant` Security Verification

- **Internal agent wall (`packages/core/src/policy/evaluate.ts:48-49`):** `checkPolicyAccess` unconditionally denies `run_worker` and `run_advisor` principals (`"Run-internal principals are excluded from the Door"`). Workers hold no Door token, cannot invoke `runs.update_config` or `providers.*`, cannot enumerate other providers, and cannot view or alter model credentials.
- **Judge wall (`packages/control/src/engine/scheduler.ts:276-280,314-320`):** Worker zones are verified disjoint from judge snapshots before turn execution, and `AttemptModelProvenance` is stamped by Control's scheduler at submission time (not self-reported by the agent). Switching models mid-run alters only future agent turns; judge code, calibration, and promotion math remain structurally unreachable.
- **Delegated autonomy & run scoping (`packages/core/src/api/actions.ts:217-224`, `evaluate.ts:57-76`):**
  - `runs.update_config` uses `autoScope` to extract `{ runId }`. A run-scoped grant (`scope: { runIds: ["run_1"] }`, `runs:write`) can hot-swap `run_1`'s model while being rejected (`403 FORBIDDEN`) on `run_2` or global Setup defaults (`settings:write`).
  - `autonomous_delegate` (`runs:*` + `settings:*`) gains full end-to-end model discovery (`providers.list`, `providers.models`), launch selection (`runs.start`), live switching (`runs.update_config`), and workspace default updates (`providers.update`) with zero new `CoreCapability` strings and zero credential exposure.

### 4.6 Scope Bound & Cut Order (Summary)

Estimated bound from codebase audit: **~1,050–1,350 production LOC** (`packages/core` ~160–220, `packages/harness-libfx` ~25–40, `packages/control` ~450–600, `packages/cli` ~40–60, `packages/design-system` ~45, `packages/ui` ~350–450) + **~500–700 test LOC**, with **0 new SQL migrations** and **0 new npm dependencies**.

If scope must tighten, cut strictly bottom-up (detailed checklist in [`phases/_completed/run-model-selection.md`](../phases/_completed/run-model-selection.md)):
1. **Cut-1 (~50 LOC):** Portable `model:`/`models:` stanza in `thermite.yaml` + `campaigns.dry_run` model warnings.
2. **Cut-2 (~70 LOC):** Progressive-disclosure `roles` & `lanes` UI controls (keep schema fields in `RunModelConfig` from step 1).
3. **Cut-3 (~80 LOC):** `applyMode: "apply_now"` worker-turn cancellation (keep `next_attempt` default).
4. **Must-Have Core (never cut):** `RunModelConfig` (`default` + `fallback`) + `AttemptModelProvenance` + `CORE_ACTIONS` (`providers.list`, `providers.models`, `providers.update`) + per-attempt dynamic resolution + Vercel `gatewayChatUrl` / Grok `x-userid` / `parseModels` / reducer & breaker fixes + Setup/New-Campaign/Run-Topbar pickers.

**Explicitly not in this phase:** `libfx` `fast`/`ultrafast` tiers, per-model pricing & shared spend ceilings (`REQ-015` metering phase), live tool-call route qualification (`providers.qualify_route`), automatic multi-provider HTTP-429 failover chains, and mid-turn model swapping inside a single open `libfx` session.

---

## §5 Empirical Micro-Probes & Honest "Not Tested Yet" Boundary

All probes below were executed directly on this host (`Node v22.23.4`, `linux/x64`, branch `v1`, `HEAD 492dbc54`, `libfx@0.0.18` / `@libfx/libfx-linux-x64-gnu`) via read-only `node --input-type=module -e` scripts with zero files written.

### 5.1 Probe A — `libfx@0.0.18` `FxModelOptions`, Effort Guards & Registry Audit (`10.36 ms`)

| Probe Case | Observed Result on `libfx@0.0.18` (`HEAD 492dbc54`) | Design Implication |
| --- | --- | --- |
| Registry inventory (`providers-registry.json`) | **20 providers** (`sign-in: 3`, `key: 11`, `cloud: 1`, `local: 4`, `custom: 1`); **15** ship static `defaultModels`; **5** are keyless (`ollama`, `lmstudio`, `vllm`, `llamacpp`, `local-openai`). | 5 keyless local providers have no static `defaultModels` — UI/API must never block custom typed IDs when live `/models` is slow or offline. |
| Invalid effort characters (`effort: "high; rm -rf /"`) | Threw `TypeError: effort must use only letters, digits, ".", "-", or "_"` | Validate `ReasoningEffort` strictly via Zod enum at Door edge before reaching `libfx`. |
| Custom provider **without** `reasoningEfforts` + `effort: "high"` | Threw `LIBFX_MODEL_UNSUPPORTED_EFFORT: Reasoning effort is unavailable for the active model` | Confirms `harness-libfx`'s `reasoningEfforts` map (`harness.ts:180-182`) is mandatory for OpenAI-compat / local providers. |
| Custom provider **with** `reasoningEfforts` + `effort: "high"` | Succeeded (`okEffort: true`, valid `engine.sessionId`) | Safe to pass explicit effort through `harness-libfx` once selected by user. |
| Custom provider + `fast: true` | Threw `LIBFX_MODEL_UNSUPPORTED_FAST: Fast mode is not available for model "m"` | Confirms `fast` / `ultrafast` must **not** be exposed in this phase. |
| **Vercel AI Gateway `providers-registry.json:12` `baseUrl`** (`https://ai-gateway.vercel.sh/v1`) passed as `gatewayChatUrl` | **Threw `TypeError: gatewayChatUrl must use the canonical Gateway or explicit loopback HTTP`** | Directly reproduces **Bug #3** (`harness.ts:188`); fix before shipping Vercel Gateway model switching. |

### 5.2 Probe B — `anthropic-shim.ts` & `harness-libfx` Effort Translation Matrix

Measured directly against `createAnthropicMessagesFetch()` (`packages/harness-libfx/src/anthropic-shim.ts:209`) and `createLibfxHarnessPlugin()` (`packages/harness-libfx/src/harness.ts`) with mock SSE `fetch`:

| Input `effort` | Direct Anthropic (`anthropic_messages`) Request Body | OpenAI-Compat / Local (`openai_chat`) Request Body |
| --- | --- | --- |
| `"low"` | `thinking: { type: "enabled", budget_tokens: 2048 }`, `max_tokens: 8192`, `cache_control: ephemeral` on system & last user | `reasoning_effort: "low"` |
| `"medium"` | `thinking: { type: "enabled", budget_tokens: 8192 }`, `max_tokens: 12288`, prompt caching preserved | `reasoning_effort: "medium"` *(same path)* |
| `"high"` | `thinking: { type: "enabled", budget_tokens: 16384 }`, `max_tokens: 20480`, prompt caching preserved | `reasoning_effort: "high"` |
| `"xhigh"` | `thinking: { type: "enabled", budget_tokens: 32768 }`, `max_tokens: 36864`, prompt caching preserved | `reasoning_effort: "xhigh"` |
| `"off"` | `thinking` omitted, `max_tokens: 8192`, prompt caching preserved | `reasoning_effort` omitted (`null`) |
| `"default"` / omitted | `thinking` omitted, `max_tokens: 8192`, prompt caching preserved | `reasoning_effort` omitted (`null`) |

**Safety takeaway:** Leaving `effort` unset / `"default"` sends zero `reasoning_effort` or `thinking` fields, ensuring non-reasoning OpenAI-compatible and local models (`llama.cpp`, `Ollama`, `vLLM`) never receive HTTP 400 on unknown parameters.

### 5.3 Probe C — `catalog.ts` `listProviderModels()` / `parseModels()` Across 5 Provider Shapes

Measured directly against `listProviderModels()` (`packages/control/src/providers/catalog.ts:166`) with mock `fetch`:

| Provider Shape | Observed Request URL & Headers | Observed Parsed Output | Finding Confirmed |
| --- | --- | --- | --- |
| `openai-chatgpt` (`chatgpt_plan`) | `https://chatgpt.com/backend-api/codex/models?client_version=0.173.0`; headers: `accept`, `authorization`, `chatgpt-account-id` | Filtered out `visibility: "hide"` and `supported_in_api: false`; sorted `gpt-6.2-sol` (`prio: 10`, `400K`) ahead of `gpt-6.1-sol` (`prio: 20`, `272K`). | Priority sort and visibility filter work; `supported_reasoning_levels` is currently dropped. |
| `openrouter` (`openai_chat`) | `https://openrouter.ai/api/v1/models`; headers: `accept`, `authorization` | Returned **3 models** including `text-embedding-3-large` (`type: "embedding"`) and `whisper-1` (`type: "audio"`). | Confirms **Bug #5**: `parseModels()` must exclude non-language model types. |
| `anthropic` (`anthropic_messages`) | `https://api.anthropic.com/v1/models`; headers: `accept`, `anthropic-version`, `x-api-key` | Parsed `claude-sonnet-4-5` (`Claude Sonnet 4.5`) cleanly. | Direct Anthropic header auth & `/v1/models` path verified. |
| `grok` (`grok_plan`) | `https://cli-chat-proxy.grok.com/v1/models`; headers: `accept`, `authorization` (**no `x-userid`**) | Parsed `grok-3`. | Confirms **Bug #4**: `x-userid` header is missing for `grok_plan` `/v1/models`. |
| `ollama` (`local_http`, RFC 5737 `192.0.2.10`) | `http://192.0.2.10:11434/v1/models`; headers: `accept` (keyless) | Parsed `qwen3-coder:30b` with `contextWindow: 131072` from `max_model_len`. | Keyless LAN HTTP probing works cleanly when `allowHttpLan` is set. |

### 5.4 Probe D — Session Isolation & Checkpoint Mismatch Behavior (Verified on `libfx@0.0.18`)

- Worker attempts construct a fresh `sessionId` per attempt (`safeSid(runId, attemptId)` at `scheduler.ts:288`), so switching provider/model/effort between attempts writes a fresh `thermite_harness_journal` record with zero cross-provider checkpoint or Anthropic `thinking.signature` collision, while preserving prompt caching across all tool calls within a single attempt.
- Even when a single `sessionId` is reused across a model change (relevant for future multi-turn `research` sessions at `scheduler.ts:468`), in-process probing confirmed `libfx@0.0.18` loads the existing checkpoint cleanly and emits only an informational `{ type: "checkpoint.mismatch", changed: ["model"] }` event (`engine.js:1425`).

### 5.5 Explicitly NOT Tested Yet (Honest Boundary)

To separate verified evidence from unverified assumptions (`process.md` §3 Gate 2 & Red Line #11), the following have **NOT** been tested yet and must be validated in Gate 6 / owner Human checks:

1. **Live upstream HTTP calls against real providers:** Sandbox has zero outbound network; all probes used in-process mock `fetch`. Real `/models` payloads, pagination, latency, and auth headers on live OpenAI, Anthropic, ChatGPT Plan OAuth, Grok Plan, Vercel AI Gateway, OpenRouter, and LAN Ollama/vLLM servers are untested.
2. **Real multi-provider mid-run switching under HTTP 429 rate limits and OAuth token refresh races:** Switching providers live while an upstream is rate-limiting or refreshing an expiring OAuth token has not been run end-to-end.
3. **`apply_now` SSE stream cancellation on slow/stalled real upstreams:** Verifying clean TCP socket teardown, zero leaked `libfx` engine timers, and immediate worktree/zone cleanup under `AbortSignal` requires live Gate 6 integration tests.
4. **Live provider error-body variance for `model_not_found` / unsupported effort:** Different OpenAI-compatible gateways return varying HTTP codes (`400`, `404`, `422`) and error bodies; error classification for actionable pause banners must be tested against real providers in Gate 6.
5. **Real browser visual and interaction checks (`1440px` & `390px`, Light & Dark):** Pixel layout of the Run topbar (`1119px <= 1164px`), 250-model OpenRouter filtering performance, and `390px` mobile `ResponsiveDialog` + virtual keyboard behavior await Gate 6 Playwright and human review (previewed first in [`mockups/_completed/model-selection.html`](../mockups/_completed/model-selection.html)).

---

## §6 Key Takeaways & Gate 5 Open Questions

### 6.1 Key Architectural & UX Takeaways

1. **Per-Run is the authoritative runtime home (`RunConfig.models`)** inside a 3-tier cascade: `Setup › Provider default` < optional portable `thermite.yaml` (`provider_kind` only) < `Per-Run RunConfig` snapshotted at `runs.start` and live-patched via `runs.update_config`.
2. **Fix 5 verified codebase bugs in the same phase:** `reduce.ts:172-181` (shallow merge + blocked planner override after fallback), `breakers.ts:154` (worker inheriting planner model), `harness.ts:188` (Vercel AI Gateway `gatewayChatUrl` crash), `catalog.ts:146-153` (Grok `x-userid` header), and `catalog.ts:100-126` (`parseModels` non-language model leakage).
3. **Zero surface splits, zero credential leakage:** Promote `providers.list` and add `providers.models` + `providers.update` (non-secret fields only, `baseUrl` forbidden) to `CORE_ACTIONS` (`35 → 38`), keeping raw credential/OAuth routes in `SPECIAL`.
4. **Calm Magnesium UX with Gate 4 subtraction:** Reuse `@iammrduncan/magnesium`'s `ModelCombobox` and `ProviderMark` across Setup, New Campaign, and the Run topbar popover (mobile `ResponsiveDialog`); remove duplicate `Rejudge` from the Run topbar and shorten `Open in Explorer` → `Explorer` so the topbar stays single-line at `1440px`; keep `Role overrides & fallback` collapsed by default.
5. **Immutable provenance everywhere:** Stamp `{ providerId, providerKind, providerName, modelId, effort, harness }` on `attempt.submitted` and `ModelCallTelemetry` so Attempts, Attempt Diff, Results, Explorer, and future Usage (`REQ-015`) / Distillation (`REQ-038`) reflect exact per-attempt truth.

### 6.2 Gate 5 Open Questions (Hard Stop — Zero Production Code Before Owner Sign-Off)

The phase doc ([`phases/_completed/run-model-selection.md`](../phases/_completed/run-model-selection.md)) carries these open calls into Gate 5 review alongside the interactive mockup ([`mockups/_completed/model-selection.html`](../mockups/_completed/model-selection.html)):

| # | Open Question | Recommended Default | Rationale |
| --- | --- | --- | --- |
| **Q1** | **Snapshot vs. live-follow on `runs.start`:** When a run launches without explicit model overrides, should `runs.start` snapshot the resolved `{ providerId, modelId, effort }` into `run.created.config.models.default`? | **Yes — snapshot at launch** | Changing a workspace default in **Setup › Providers** later must never silently mutate active runs or corrupt experimental provenance. |
| **Q2** | **Mid-run apply modes (`next_attempt` vs. `apply_now`):** Ship `next_attempt` as default AND include opt-in `apply_now` (cancelling only the in-flight worker turn, never an in-flight judge job)? | **Yes — `next_attempt` default + opt-in `apply_now`** | `next_attempt` preserves warm prompt caches and paid work; `apply_now` gives operators an immediate escape when a slow or stuck model is burning time, while keeping judge measurements untouched. |
| **Q3** | **Surface parity on `providers.*` (`CORE_ACTIONS`):** Promote `providers.list` and add `providers.models` + `providers.update` (strictly non-secret fields, `baseUrl` forbidden) to `CORE_ACTIONS`? | **Yes — promote/add all 3** | Gives REST, `autonomous_delegate` MCP, CLI, and UI 100% parity (`process.md` Red Line #4) while keeping raw keys/OAuth callbacks locked in `SPECIAL`. |
| **Q4** | **Portable `model`/`models` hints in `thermite.yaml`:** Allow optional `model` / `models` blocks keyed strictly by `provider_kind` (never `prv_*`) and omitted by default? | **Yes — optional & omitted by default** | Enables reproducible campaign defaults in Git without breaking portability across hosts or bloating minimal 7–12 line manifests (`REQ-003`). |
| **Q5** | **Run topbar Gate 4 subtraction:** Remove duplicate `Rejudge #N` from the Run topbar (keeping it in `AttemptDiffPanel` & `Attempts` tab) and shorten `Open in Explorer` → `Explorer`? | **Yes — subtract both** | Keeps the Run topbar crisp and single-line at `1440px` (`1119px <= 1164px`) after adding the interactive Model button. |
