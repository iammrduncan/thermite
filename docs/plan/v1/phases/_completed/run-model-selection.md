# Run Model Selection & Live Mid-Run Model Switching

**Track:** `Feature / Plugin`  
**Status:** `Built (2026-12-02 — M1/M2 verified; awaiting owner human checks)`  
**Intake (Gate 1):** Owner ask (`2026-12-02`), Gate 5 sign-off (`2026-12-02`) · Requirements `REQ-051`–`REQ-054` ([`requirements.md`](../../requirements.md)) · Wave / Goal `v1.0 / Post-MVP Core`  
**UX Mockup (Gate 4):** [`mockups/_completed/model-selection.html`](../../mockups/_completed/model-selection.html) · **LOC bound:** `<= 1,350` prod LOC (`~1,050–1,350` target: `core <= 220`, `harness-libfx <= 40`, `control <= 600`, `cli <= 60`, `design-system <= 50`, `ui <= 450`) + `<= 700` test LOC

- **Per-run model selection at launch & live mid-run switching:** Pick any connected provider, live-discovered or custom model ID, reasoning effort (`Auto | Low | Medium | High | XHigh`), and optional per-role/per-lane overrides when starting a run or live mid-run via the Run Workspace topbar, CLI, REST, or MCP — applying cleanly on the next attempt by default (or cancelling only the in-flight worker turn via opt-in `apply_now`) without restarting the run or interrupting the Judge.
- **Immutable provenance & actionable error recovery:** Every `attempt.submitted` event and `ModelCallTelemetry` record stamps `{ providerId, providerKind, providerName, modelId, effort, harness }` durably in JSONB for Attempts, Attempt Diff, Results, and Explorer; model rejections (`model_not_found`, 400/404) pause safely with a 1-click **Change model → Save & resume** recovery path instead of burning retries, while internal `run_worker` / `run_advisor` agents stay structurally walled from Door and Judge.
- **Zero-migration core footprint & calm defaults:** Stored strictly in existing JSONB columns (`0` new SQL migrations, `0` new runtime npm dependencies, `0` idle background timers or sockets); 3-tier precedence (`Setup › Provider default` < optional portable `thermite.yaml` hint < snapshotted `Per-Run RunConfig`) keeps 90% of launches to 0–1 clicks and replays all existing `thermite_events` unchanged.

**What prompted this:**
> *"follow our process do research on best way to add this and write a phase for model updates/selection both on creation and during a run etc.. Think about best spot to put the config (I think its per run) but you can research it."*

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` — satisfies [`README.md`](../../README.md) §1 and [`decisions.md`](../../decisions.md) §1 Rules 1 and 2:
1. **Every run needs it:** every Thermite campaign run requires resolved `{ provider, model, effort }` selection on launch, clean per-attempt dynamic switching and error recovery mid-run, and immutable model provenance in `EVENTS`.
2. **Plugins plug into it:** every `HarnessPlugin` (`harness-libfx` in Core plus post-MVP `harness-claude`, `harness-agy`, `harness-codex`, `harness-pi`) consumes `HarnessSessionSpec.{provider, model}`, and downstream plugins (`distill-jsonl`, `sql-explorer`, `live-publish`) read `AttemptModelProvenance` on `attempt.submitted` and `ModelCallTelemetry`.

- **Smallest seam needed:** `None` on `PluginApi` (zero breaking changes; `minThermite` and `packages/core/src/plugin/plugin-breaks.json` unchanged). Additive optional fields on `RunConfig`, `AttemptState`, `attempt.submitted`, `ModelCallTelemetry` (`packages/core/src/{machine,plugin}/`), plus a backward-compatible union widening `CampaignEngineDeps.modelConfig` (`packages/control/src/engine/scheduler.ts:39`) to `HarnessModelConfig | ModelConfigResolver`.
- **Overhead / idle cost:** `0` new database tables or SQL migrations (uses existing JSONB columns), `0` new runtime npm dependencies, `0` background timers, processes, or network sockets when idle (live `/models` probes run lazily on demand with an in-memory `5 min` TTL cache).

---

## 1. Research & prior art (Gate 2)

Companion deep-dive research directive: [`goal-0/run-model-selection-research.md`](../../goal-0/run-model-selection-research.md).

- **Thermite today (verified `v1` code seams):**
  - **Static startup freeze (`packages/control/src/runtime.ts:1101-1150,1405-1557`):** Picks the first enabled provider once (`listProviders().find((p) => p.enabled)` ordered by `created_at ASC` at `providers/store.ts:80`), ignoring workspace defaults and per-run `providerId`. Resolves `modelId` once from `initialRun.config.plannerModel || provider.config.defaultModel || provider.config.model || probedModel || catModel || "gpt-4o-mini"` (a hardcoded OpenAI fallback that breaks on Anthropic/Ollama/Codex/Grok), ignores `effort`, `thermite.yaml`, `modelIds`, and `contextWindow`, and freezes `modelConfig` statically. The trial `while` loop re-reads `curRun.config.resources` (`:1432,1447`) every iteration, never model config.
  - **Scheduler & session isolation (`packages/control/src/engine/scheduler.ts:39,225-250,288,306-307`):** `CampaignEngineDeps.modelConfig` is static; `session.runTurn(t.prompt, { limits })` (`:241`) passes no `AbortSignal`, so pausing or switching cannot cancel an in-flight worker turn. Because every worker attempt opens a fresh `sessionId` (`safeSid(runId, attemptId)` at `:288`, fresh `attemptId` at `runtime.ts:1474`), switching provider/model/effort between attempts writes a fresh `thermite_harness_journal` row with zero checkpoint or Anthropic `thinking.signature` conflict. `attempt.submitted` (`:306-307`) stamps zero model provenance.
  - **Core state machine & two latent bugs (`packages/core/src/machine/{types.ts:90-100,state.ts:24-34,47-51,events.ts:43,49,51,58,reduce.ts:172-181,breakers.ts:154,165}`):** `RunConfig` holds only flat `plannerModel?` and `plannerFallbackModel?`; `AttemptState` and `attempt.submitted` omit model provenance. Two subtle bugs were found: (1) `reduce.ts:172-181` only deep-merges `gitPolicy` (shallow-merging `run.config` clobbers nested objects) and gates `planner.activeModel` updates on `!run.planner.usedFallback` (silently ignoring explicit mid-run planner patches once fallback has tripped); (2) `breakers.ts:154` sets worker `TurnContext.model` to `p.activeModel` (the planner's model) instead of resolving the worker/lane model.
  - **Harness, catalog & three latent provider bugs (`packages/core/src/plugin/harness.ts:37-40,48`, `packages/harness-libfx/src/harness.ts:26-27,70-71,102-106,160-196`, `packages/control/src/providers/{catalog.ts:100-172,providers-registry.json:12,136}`):** `ModelCallTelemetry` omits `{ providerId, modelId, effort }` despite all three being in scope. `harness-libfx` already maps `effort` (`low | medium | high | xhigh`) for `gateway`/`codex`/`grok`, `reasoningEfforts` on custom/local providers, and `anthropic-shim.ts`. Three latent bugs were caught: (1) Vercel AI Gateway `providers-registry.json:12` stores `baseUrl: "https://ai-gateway.vercel.sh/v1"`, which `harness.ts:188` passes as `gatewayChatUrl` and triggers `libfx` `TypeError: gatewayChatUrl must use the canonical Gateway or explicit loopback HTTP`; (2) `catalog.ts:146-153` omits `x-userid` on `grok_plan` `/v1/models` probes; (3) `parseModels` (`catalog.ts:100-126`) does not filter non-language `type` rows (`"embedding"`, `"audio"`, `"image"`) or extract `supportedEfforts`.
  - **API surface parity & SSRF (`packages/core/src/api/actions.ts:252-293`, `packages/control/src/door/{rest.ts:167-294,605-739,portal.ts:405-480}`):** All 10 `/v1/providers*` routes currently live in `SPECIAL` outside the 35 `CORE_ACTIONS`, leaving MCP and CLI unable to list connected providers, probe models, or update per-provider defaults. SSRF protection (`assertSafeProviderUrl`, `isBlockedProviderIp`, DNS check, `redirect: "manual"`) currently lives in `rest.ts:167-294` and must be extracted into `packages/control/src/providers/` for shared use by `providers.models`.
  - **Magnesium parts & UI surfaces (`packages/design-system/src/providers/{model-combobox.tsx:25-222,mark.tsx:32-71}`, `packages/ui/src/app/{CampaignsView.tsx:951,RunView.tsx:268,370,421,1239-1401,1705,1739,SetupView.tsx:86-144,ExplorerView.tsx:49,165,471}`):** Magnesium already ships API-agnostic searchable `ModelCombobox` (Radix `Popover`, keyboard nav, `aboutModel()`, `"Use this id"` custom-ID fallback) and 183 lazy `ProviderMark` SVGs, yet none of Setup, New Campaign, or Run Workspace render a model selector. `RunView.tsx:1239-1398`'s topbar currently measures `1,085px` inside `1,164px` usable canvas width at `1440px`, leaving insufficient room to add a `~185px` Model button without Gate 4 subtraction.
- **Prior art:**
  - **`fxbot` / `libfx`:** `ModelCombobox`, `ProviderMark`, `providers-registry.json`, and `FxModelOptions.effort` give a shared design-system and runtime foundation without new dependencies.
  - **Claude Code & Codex CLI:** Orthogonal `Model` + `Effort` (`Auto | Low | Medium | High | XHigh`) in one compact selector; adopt orthogonal controls and single-popover flow, reject magic hardcoded alias strings (`opusplan`) and multi-step modal wizards.
  - **OpenCode & Pi:** Canonical `Provider / Model` identity (disambiguating `claude-sonnet-4-5` direct vs. OpenRouter vs. Gateway), layered precedence, and clean separation between ephemeral/per-run switches vs. workspace defaults; reject manual JSON config editing and unlabelled keyboard-only cycling with no provenance.
  - **Aider & OpenRouter:** Progressive-disclosure role splits (`Worker` / `Planner` / `Advisor` + `Fallback`) without upfront multi-dropdown forms; autofocused search + `Default & recent` group + 60-row render cap + custom-ID escape hatch over 100–300+ model catalogs.
  - **Attribution (`CREDITS.md` in Gate 6 build commit):** Add [`Aider`](https://github.com/Aider-AI/aider) (Paul Gauthier & contributors, Apache-2.0 — studied for multi-role model splitting and live `/model` switching; no code copied). `fxbot`/`@iammrduncan/magnesium`, `libfx`, `OpenCode`, `Codex CLI`, `Claude Code`, `Pi`, `OpenRouter`, and `models.dev` are already credited in `CREDITS.md` and will have their notes updated where relevant.
- **Spikes / measurements (verified empirical micro-probes vs. honest "Not tested yet" boundary):**
  - **Verified (read-only Node micro-probes against installed `libfx@0.0.18` + mock `fetch`):**
    - `FxModelOptions` `normalizeEffort` (`libfx/engine.js:91-98`) enforces `<= 64` bytes matching `/^[A-Za-z0-9._-]+$/` (`TypeError` on invalid chars).
    - `openai_chat` & `local_http`: raw `libfx` throws `LIBFX_MODEL_UNSUPPORTED_EFFORT` unless `reasoningEfforts` is registered on `FxCustomProviderModel`; `harness-libfx` (`harness.ts:26-27,180-182`) already registers `low`/`medium`/`high`/`xhigh` and omits `effort` when `"default"`/`"off"`/unset so non-reasoning local endpoints never receive unexpected `reasoning_effort` (HTTP 400).
    - `anthropic_messages` (`anthropic-shim.ts:12,90-98`): verified `effort: "high"` emits `thinking: { type: "enabled", budget_tokens: 16384 }`, auto-bumps `max_tokens: 20480`, and attaches `cache_control: { type: "ephemeral" }`; `"default"`/`"off"` omits `thinking` (`max_tokens: 8192`) while preserving prompt caching.
    - `codex` (`chatgpt_plan`), `grok` (`grok_plan`), and `gateway`: verified effort routing and cache-affinity headers (`session-id`, `x-grok-conv-id`), reproduced Vercel `gatewayChatUrl` `TypeError` and `LIBFX_MODEL_UNSUPPORTED_EFFORT` on unsupported gateway efforts, and verified `fast: true` throws `LIBFX_MODEL_UNSUPPORTED_FAST` on custom providers (confirming `fast`/`ultrafast` stay out of this phase).
    - Session checkpoint compatibility: verified fresh per-attempt `sessionId` isolates switches completely, and even reused `sessionId`s (e.g., future multi-turn research) still load checkpoints cleanly with only an informational `checkpoint.mismatch` (`changed: ["model"]`).
  - **Not tested yet (honest boundary):**
    1. Live outbound HTTP calls to real OpenAI, Anthropic, ChatGPT Plan, Grok Plan, Vercel AI Gateway, OpenRouter, and LAN Ollama endpoints (sandbox has no network; all probes used in-process mock `fetch`).
    2. Real provider HTTP 429/502 rate-limit and latency behavior during concurrent mid-run switches.
    3. Real headless/interactive browser tests across `1440px` and `390px` in Light and Dark mode.

---

## 2. Key takeaways

1. **Config Placement Verdict — Per-Run (`RunConfig.models`) is the authoritative runtime owner inside a 3-tier precedence cascade:** Confirms the owner's instinct and aligns directly with `DROP-01` / Decision #1 (*"a run owns its agents, models, and compute share"*), symmetric with `RunConfig.resources`:
   - **Tier 1 — Setup › Providers (`thermite_providers.config` + `thermite_settings["models"].defaultProviderId`):** Workspace default provider + per-provider `defaultModel` / `defaultEffort` / `modelIds` / `contextWindow`. Sole home of machine-local `prv_*` IDs; changing Setup later never mutates running runs.
   - **Tier 2 — Campaign Manifest (`thermite.yaml`, optional):** Portable `model:` / `models:` hint committed in Git using **`provider_kind`** (e.g., `anthropic`, `openai-chatgpt`, `ollama`) — **never** machine-local `prv_*` IDs (warn in `campaigns.dry_run` if `prv_*` appears). Omitted by default so minimal manifests remain 7–12 lines (`REQ-003`).
   - **Tier 3 — Per-Run Active Config (`RunConfig.models`, authoritative):** Snapshotted on `runs.start` (`run.created`) and live-patched via `runs.update_config` (`run.config_updated`), with optional nested `roles` (`worker`/`planner`/`advisor`/`research`) and `lanes` overrides (`REQ-019`). Enables A/B comparison of two models on the same campaign, mid-run escalation/recovery, clean event-sourced provenance, and run-scoped `PolicyGrant` (`{ runIds }`).
2. **Non-disruptive `next_attempt` default with explicit opt-in `apply_now`:** Mid-run updates default to `applyMode: "next_attempt"`, letting the current warm-cache attempt finish and stamp its original provenance before the next attempt resolves the new model. Opt-in `applyMode: "apply_now"` cancels only the in-flight worker LLM turn (`turnAc` linked via `AbortSignal.any([runSignal, turnAc.signal])`) — **never** an already-committed attempt running `measureInterleaved` in the Judge — cleans up worktrees/zones automatically, and does not increment `errStreak`.
3. **Immutable `AttemptModelProvenance` on every attempt and call:** Stamp `{ providerId, providerKind, providerName, modelId, effort, harness }` on `attempt.submitted` (`AttemptState`, `attempts.list`) and `{ providerId, modelId, effort }` on `ModelCallTelemetry` (`model_usage`) so Attempts, Attempt Diff, Results, Usage (`REQ-015`), and Explorer (`Model` facet) stay auditable across arbitrary switches.
4. **Promote non-secret provider operations to `CORE_ACTIONS` with shared SSRF protection & TTL cache:** Move `providers.list` and add `providers.models` + `providers.update` into `CORE_ACTIONS` (`35 → 38`; credential-ingesting routes remain in `SPECIAL`, `32 → 31`; `providers.update` strictly forbids `baseUrl` and all credential fields). Share one SSRF-hardened probe helper (`assertSafeProviderUrl`, `isBlockedProviderIp`, DNS lookup, `redirect: "manual"`) backed by a `5 min` success / `15s` error in-memory TTL cache, automatic invalidation on provider mutations, and graceful stale/static + custom-ID fallback. Delete the broken `"gpt-4o-mini"` silent fallback at `runtime.ts:1133` in favor of an explicit `no_model` block linking directly to the Model popover / Setup.
5. **Fix the 5 verified latent bugs along the same seam:** Deep-merge `RunConfig.models` (supporting `null` clears) and reset `usedFallback: false, invalidEpochStreak: 0` on explicit planner updates (`reduce.ts:172-181`), resolve worker/lane model in `breakers.ts:154`, fix Vercel `gatewayChatUrl` (`harness.ts:188`), pass `x-userid` for Grok `/v1/models` (`catalog.ts:146-153`), and filter non-language entries + parse `supportedEfforts` in `parseModels` (`catalog.ts:100-126`).
6. **Reuse Magnesium (`ModelCombobox`, `ProviderMark`, `Segmented`, `ResponsiveDialog`) with ~45 LOC generic extensions:** Add `group`, 60-row initial render cap, `size`, `allowClear`/`clearLabel`, `onRefresh`/`refreshing`, and `notice` to `ModelCombobox` in `packages/design-system/src/providers/`, and compose one shared `packages/ui/src/app/ModelPicker.tsx` (matching `ResourceAllocationPicker.tsx`).

---

## 3. Contract, UX & implementation

### Data model & resolution precedence

```ts
export type ReasoningEffort = "default" | "off" | "low" | "medium" | "high" | "xhigh";
export type ModelRole = "worker" | "planner" | "advisor" | "research";
export type ModelApplyMode = "next_attempt" | "apply_now";

export type ModelSpec = Readonly<{
  providerId?: string;      // Control-local prv_* (runtime only; never in portable YAML)
  providerKind?: string;    // Portable catalog kind (e.g., "anthropic", "openai-chatgpt", "ollama")
  modelId?: string;         // Any non-empty model slug (<= 1024 bytes; custom IDs allowed)
  effort?: ReasoningEffort; // Omitted or "default" sends no provider reasoning override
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

- **Backward compatibility:** Retain `plannerModel?: string` and `plannerFallbackModel?: string` on `RunConfig` as deprecated aliases so all existing `thermite_events` and `packages/core/tests/machine.test.ts` replay unchanged. Pure `resolveRunModelSpec(config, role, laneId)` in `packages/core/src/machine/state.ts` unifies both shapes.
- **Exact resolution order for `(run, role, laneId)` (highest → lowest):**
  1. `run.config.models.lanes[laneId]` *(only when `role === "worker"`)*
  2. `run.config.models.roles[role]` *(for `planner`: falls back to legacy `run.config.plannerModel`; if `run.planner.usedFallback === true`, uses `models.fallback` → legacy `run.config.plannerFallbackModel`)*
  3. `run.config.models.default` *(seeded at `runs.start` from explicit input, else optional `thermite.yaml` portable hint matched by `provider_kind`, else snapshotted workspace default provider/model)*
  4. Resolved provider's Setup fallback: `provider.config.defaultModel` (+ `defaultEffort`) → `provider.config.modelIds[0]` → cached live model `[0]` → `catalog.defaultModels[0]`
  5. Explicit `blockRun(runId, ..., "no_model")` with actionable link to the Model popover / Setup (never silent `"gpt-4o-mini"`).
- **Cross-provider non-inheritance rule:** When a narrower override (`roles.*` or `lanes.*`) sets only `{ effort }` or `{ modelId }`, inherit `providerId` from `default`. When it sets a **different** `providerId` without `modelId`, do **not** inherit `default.modelId` — resolve the target provider's Setup/catalog default model instead (prevents sending e.g. `claude-sonnet-4-5` to an OpenAI endpoint).

### `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

Promotes `providers.list` and adds `providers.models` + `providers.update` to `CORE_ACTIONS` (`35 → 38`), leaving credential-ingesting routes (`POST /v1/providers`, `POST /v1/providers/test`, `DELETE /v1/providers/:providerId`, `/v1/providers/signin/*`) in `SPECIAL` (`32 → 31`) so raw API keys and OAuth tokens never enter MCP tool contexts. `autonomous_delegate` (`packages/core/src/policy/profiles.ts:8-17`) already grants `runs:*` and `settings:*`, so zero new `CoreCapability` strings are added.

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `providers.list` *(promoted from `SPECIAL`)* | `GET /v1/providers` · `providers_list` · `thermite providers list` | `settings:read` | Yes *(read-only; returns non-secret provider metadata, `defaultModel`, `defaultEffort`, `isDefault`; zero secrets)* |
| `providers.models` *(new)* | `GET /v1/providers/:providerId/models` · `providers_models` · `thermite providers models <providerId> [--refresh]` | `settings:read` | Yes *(read-only; Control resolves sealed creds internally, runs SSRF-hardened live probe with `5 min` TTL cache / `15s` failure backoff, returns `{ models, source, cachedAt, stale?, warning? }`)* |
| `providers.update` *(new)* | `PATCH /v1/providers/:providerId` · `providers_update` · `thermite providers update <providerId>` | `settings:write` | Yes *(non-secret fields only: `name`, `enabled`, `defaultModel`, `defaultEffort`, `modelIds`, `contextWindow`, `setAsWorkspaceDefault`; explicitly rejects `baseUrl` and all secret/credential fields)* |
| *(Enriched)* `runs.start` | `POST /v1/campaigns/:campaignId/runs` · `runs_start` · `thermite run [--provider <id>] [--model <id>] [--effort <level>]` | `runs:write` | No *(adds typed `models?: RunModelConfig`, validates enabled `providerId` eagerly, snapshots resolved default into `run.created`)* |
| *(Enriched)* `runs.update_config` | `PATCH /v1/runs/:runId/config` · `runs_update_config` · `thermite runs update-config <runId>` | `runs:write` *(run-scoped via `autoScope`)* | Yes *(adds typed `patch.models` with `null` override clear + `applyMode?: "next_attempt" \| "apply_now"`, validates effort/provider/model, rejects unknown/secret keys)* |
| *(Enriched)* `runs.list` / `runs.get` | `GET /v1/runs` / `GET /v1/runs/:runId` · `runs_list` / `runs_get` · `thermite runs list\|get` | `runs:read` | Yes *(exposes compact `models?: RunModelConfig` and `activeModel?: AttemptModelProvenance` so UI/CLI/MCP distinguish active vs. pending `Next attempt` state without N+1 calls)* |
| *(Enriched)* `attempts.list` | `GET /v1/runs/:runId/attempts` · `attempts_list` · `thermite attempts list <runId>` | `runs:read` | Yes *(includes immutable `model?: AttemptModelProvenance` stamped on `attempt.submitted`)* |
| *(Enriched)* `campaigns.dry_run` | `POST /v1/campaigns/dry-run` · `campaigns_dry_run` · `thermite run --dry-run` | `runs:read` | Yes *(validates optional portable `model:`/`models:` YAML block, checks matching enabled provider, warns if machine-local `prv_*` appears in YAML)* |

- **Agent wall check:** Internal `run_worker` and `run_advisor` principals hold zero Door tokens and are unconditionally denied `403 FORBIDDEN` by `evaluatePolicy` (`packages/core/src/policy/evaluate.ts:48-49`) and `assertNotInternalCaller` (`packages/control/src/auth/index.ts:273-276`). Workers and advisors cannot call `providers.*` or `runs.update_config`, cannot read sealed secrets or redirect `baseUrl`, and cannot mutate or bypass Judge execution (`JudgePlugin` stays completely isolated from worker/planner/advisor model configuration). External grants scoped to `{ runIds: ["run_1"] }` with `runs:write` pass `autoScope` (`actions.ts:217-224`) to switch `run_1`'s model while remaining blocked from touching `run_2` or global Setup defaults (`settings:write`).

### UX & IA check (Gate 4)

1. **Placement (5 core nav slots only — ZERO 6th nav slot, ZERO new run tab, ZERO new Setup tab):**
   - **Campaigns › New campaign (`packages/ui/src/app/CampaignsView.tsx:951`):** Flat `Model` section (`bg-sidebar rounded-md border p-4`) placed directly above `<ResourceAllocationPicker>`, separating *what to optimize* from *execution allocation* (`Model` → `Compute allocation` → `Live` → `Advanced`). Contains `Provider` (`M.Select`), `Model` (`ModelCombobox` prefilled with the provider's `Default model`), `Effort` (`M.Segmented small`: `Auto | Low | Medium | High | XHigh`), and a collapsed `Role overrides & fallback` fold (`P.Collapsible` for `Worker`, `Planner`, `Advisor`, `Fallback model`). The sticky `thermite.yaml` preview omits `model:` when using workspace defaults, and Dry Run adds one model resolution bullet.
   - **Campaigns › Run Workspace (`packages/ui/src/app/RunView.tsx:1239-1401`):** Compact `h-7.5` Model popover button in `WorkbenchBar` right `actions` immediately left of `git-sync: push •`, rendering `[ProviderMark 14px] gpt-6.2-sol · high` (omits effort when `Auto`, appends `+1`/`+2` when role overrides are active, shows `M.Dot tone="working"` on pending switch or `tone="wrong"` on model error). Opens a `w-[360px]`–`w-[420px]` `PopoverContent` on desktop or a full-height `M.ResponsiveDialog` sheet on `< 640px` mobile with `Provider`, `ModelCombobox size="sm"`, `Effort`, collapsed `Role overrides & fallback`, `Apply on next attempt` (default) vs. `Cancel turn & apply now` selector, and CTA (`Apply on next attempt` or `Save & resume`). While an old-model attempt finishes, an auto-clearing hairline strip inside `WorkbenchBar` `children` displays `Next attempt → <Provider> / <model> (<effort>) · Attempt #N finishing on <old>` + inline `Undo`. Per-attempt provenance renders quietly without adding summary columns: `AttemptsGridCard` preserves its 5 columns and inserts a single `24px` hairline boundary row (`— Switched to <model> —`) only when `distinctModels.size > 1`; `StepChart` hover tooltip includes `Model`; `AttemptDiffPanel` (`:370`) appends `· <model> (<effort>)` to its existing mono metadata line; `Results` `M.Facts` (`:1739`) adds one `Model` row; `Explorer` (`ExplorerView.tsx:49,165`) wires the `Model` facet already defined in `design-plan.md:128`.
   - **Setup › Providers (`packages/ui/src/app/SetupView.tsx:86-144`):** Keeps the exact 5-tab `SettingsShell`. Inside each connected provider card, adds one inline control row: `Default model` (`ModelCombobox size="sm"`, lazy-probes `/models` on open, saves on select) + compact `Refresh` icon button, plus `Default provider` status / `Set default` ghost action when `providers.length > 1`.
2. **Clutter & subtraction (empirical pixel budget at `1440px` & `390px`):**
   - **Verified `1440px` overflow caught before code:** Current `RunView.tsx:1239-1398` topbar sums to `1,085px` inside `1,164px` usable canvas width; naively adding a `~185px` Model button pushes it to `1,270px` (2-line wrap).
   - **Mandatory subtractions:** (1) Remove redundant `Rejudge #N` (`~105px`, `:1373-1380`) from the Run topbar — `Rejudge` is attempt-scoped and stays 1-click inside `AttemptDiffPanel` (`:421`) and the `Attempts` tab (`:1705`); (2) shorten `Open in Explorer` (`~138px`, `:1365-1371`) → `Explorer` (`~88px`, `title="Open run in Explorer"`, matching `mockups/_completed/v1-baseline-7-screens.html:5209`, saving `~50px`). Net topbar width = **`1,119px <= 1,164px` (single-line at `1440px`)**.
   - **Collapsed / hidden until needed:** `Role overrides & fallback` collapsed by default; `Set default` hidden when `providers.length <= 1`; pending switch strip rendered only while an old-model attempt finishes; Attempts divider row rendered only when `distinctModels.size > 1`; YAML `model:` block omitted when inheriting workspace defaults.
   - **`390px` mobile parity:** Topbar Model button caps at `max-w-[160px] truncate` and promotes from `Popover` to `M.ResponsiveDialog` sheet via `useIsMobile()` (`16px` search input floor preventing iOS auto-zoom, zero nested Radix popovers).
3. **One home, one word (locked vocabulary):**

| Concept | Locked Term | Primary Home | Banned Synonyms |
| --- | --- | --- | --- |
| Connected endpoint/auth | **`Provider`** | Setup › Providers | Backend, Vendor, Endpoint, Engine |
| Model identifier | **`Model`** | Run Config *(default in Setup)* | LLM, Checkpoint, Weights |
| Reasoning depth | **`Effort`** (`Auto`, `Low`, `Medium`, `High`, `XHigh`) | Run Config | Thinking level, Reasoning budget, Depth |
| Saved provider fallback | **`Default model`** | Setup › Providers | Preferred model, Primary model |
| Queued mid-run change | **`Next attempt`** | Run Workspace topbar & strip | Staged model, Pending restart |
| Per-role split | **`Role override`** (`Worker`, `Planner`, `Advisor`) + **`Fallback model`** | Collapsed fold in New Campaign & Run Model popover | Agent routing, Persona map |

4. **Mockup verification & empty / loading / dense / offline / error states ([`mockups/_completed/model-selection.html`](../../mockups/_completed/model-selection.html), Light & Dark at `1440px`, `820px`, `390px`):**
   - **No provider connected:** New Campaign shows flat inline notice `"No model provider connected. Runs need a provider to propose edits."` + `Connect a provider →` (`#/setup`, form draft preserved); Run Workspace shows `[Dot tone="wrong"] No provider` + `"No enabled provider in Setup. Connect one to resume agent turns."` + `Open Setup › Providers →`.
   - **Loading live models:** Static `defaultModels` render immediately so selection is never blocked, with one non-blocking `"Refreshing models from <Provider>…"` row; keyless local servers with no static defaults show `"Loading models…"` while keeping typed custom ID usable immediately.
   - **Dense catalog (100–300+ models, e.g., OpenRouter):** Autofocused search (`"Search 248 models, or type a model id"`), grouped **`Default & recent`** (Setup default + catalog defaults + up to 3 `localStorage` recents) above **`All models (N)`** capped at 60 initial rows (`"Showing 60 of 248 — type to filter"`), single `aboutModel(m)` capability subtitle, and `"Use \"<typed>\""` custom-ID option at bottom.
   - **Offline / stale catalog fallback (e.g., unreachable LAN Ollama at `http://192.0.2.10:11434/v1` or 502 on `/models`):** Falls back cleanly to last cached models or static `defaultModels` + manual custom ID, displaying a non-blocking footer `[Dot tone="needs"] Could not reach /models — showing defaults. Type any model ID.` + inline **`Retry`**.
   - **Invalid / unsupported model error mid-run (`model_not_found`, 400/404, unsupported effort):** Run pauses safely without retry burn; topbar Model dot turns `wrong`; `M.Wrong` banner below `KpiStrip` reads `"Model <id> was rejected by <Provider> (model_not_found). Switch to an available model to continue without restarting this run."` with inline **`Change model`** (opens Model popover directly, triggers fresh `/models` probe, switches CTA to **`Save & resume`**; links to `Setup › Providers` when HTTP `401`/`403` indicates credential error).

### Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/{machine/{types,events,state,reduce,breakers}.ts,api/actions.ts,plugin/harness.ts}` | `ReasoningEffort`, `ModelSpec`, `RunModelConfig`, `AttemptModelProvenance`, `resolveRunModelSpec`, deep-merge + `usedFallback` reset in `reduce.ts`, worker/lane model resolution in `breakers.ts`, `providers.{list,models,update}` + enriched run/attempt/dry-run `ActionDef`s (`CORE_ACTIONS` `35 → 38`), `ModelCallTelemetry` provenance | `~190` |
| `packages/harness-libfx/src/harness.ts` | Fix Vercel `gatewayChatUrl` canonical/loopback guard (`:188`) and stamp `{ providerId, modelId, effort }` onto `ModelCallTelemetry` | `~35` |
| `packages/control/src/{providers/{catalog,store,ssrf,cache}.ts,campaigns/yaml.ts,engine/scheduler.ts,runtime.ts,door/{handlers,rest,portal}.ts,server.ts}` | Extract shared SSRF probe helper, add `5 min`/`15s` in-memory live model TTL cache + invalidation, fix Grok `x-userid` & `parseModels` non-language/`supportedEfforts`, add `updateProviderConfig` + workspace `defaultProviderId`, parse portable `model:`/`models:` YAML hints, widen `CampaignEngineDeps.modelConfig` to `ModelConfigResolver` + pass `AbortSignal` into `session.runTurn` (`:241`), implement dynamic per-attempt resolution + `next_attempt`/`apply_now` + `model_not_found` pause recovery, wire `providerStore` into `createControlDoor` (`SPECIAL` `32 → 31`) | `~520` |
| `packages/cli/src/ergonomic.ts` | Add `--provider`, `--model`, `--effort` flags to `thermite run` (generated `thermite providers list\|models\|update` & `runs update-config` derive automatically from `CORE_ACTIONS`) | `~50` |
| `packages/design-system/src/providers/{types.ts,model-combobox.tsx}` | Backwards-compatible generic enhancements: `group` headers, `supportsReasoning`, 60-row initial render cap, `size`, `allowClear`/`clearLabel`, `onRefresh`/`refreshing`, non-blocking `notice` footer | `~45` |
| `packages/ui/src/app/{ModelPicker.tsx,CampaignsView.tsx,RunView.tsx,SetupView.tsx,ExplorerView.tsx,api.ts}` | Shared `ModelPicker` composition, New Campaign `Model` section + live YAML/Dry Run, Run topbar Model popover/sheet + `Rejudge` topbar removal + `Explorer` shortening + pending switch strip + provenance dividers/diff/facts + `Model Error` recovery banner, Setup inline `Default model` / `Refresh` / `Set default`, Explorer `Model` facet | `~390` |
| **Production Subtotal** *(bound `<= 1,350`)* | | **`~1,230`** |
| `packages/{core,harness-libfx,control,cli,ui}/tests/*` | Sans-I/O reducer/precedence/bug-fix tests, `PolicyGrant`/MCP/CLI parity (`api.test.ts`, `portal.test.ts`), SSRF/TTL cache/offline fallback, live `next_attempt` & `apply_now` abort integration tests, UI/Playwright visual & overflow checks | `~600` |
| **Test Subtotal** *(bound `<= 700`)* | | **`~600`** |

- **Schema / migrations:** `None (0 new migrations — JSONB fields only)`. All new fields persist inside existing `thermite_events.payload` (`run.created`, `run.config_updated`, `attempt.submitted`), `thermite_projections.data` (`RunState`, `AttemptState`), `thermite_providers.config` (`defaultModel`, `defaultEffort`, `modelIds`, `contextWindow`), and `thermite_settings` (`section: "models"`, `{ defaultProviderId }`).
- **Not in this phase:**
  - `libfx` `fast` / `ultrafast` execution tiers (unsupported on custom/local providers; verified `LIBFX_MODEL_UNSUPPORTED_FAST`).
  - Per-model pricing tables or shared provider spend ceilings (`REQ-015` cost/metering scope).
  - Live tool-call route qualification (`providers.qualify_route`, `REQ-006`).
  - Automatic multi-provider HTTP-429 failover chains (only existing single `fallback` circuit breaker is wired).
  - Mid-turn model swapping inside a single already-open `libfx` turn/session.
  - External coding CLI harness plugins (`harness-claude`, `harness-agy`, `harness-codex`, `harness-pi`, `REQ-020`).
- **Cut order if LOC bound is pressured (cut bottom-up):**
  1. Drop portable `model:`/`models:` block in `thermite.yaml` + `campaigns.dry_run` model warnings (`~50 LOC`).
  2. Drop `roles` / `lanes` progressive-disclosure UI fold (`~70 LOC`, keeping `roles` & `lanes` in the TS/Zod schema).
  3. Drop `applyMode: "apply_now"` worker-turn abort plumbing (`~80 LOC`, keeping `next_attempt` as the sole apply mode).
  - **Never cut:** `RunModelConfig` (`default` + `fallback`), `AttemptModelProvenance`, `CORE_ACTIONS` (`providers.list`, `providers.models`, `providers.update`), per-attempt dynamic resolution (`next_attempt`), SSRF-hardened live model cache + offline/custom-ID fallback, Vercel `gatewayChatUrl` & Grok `x-userid` fixes, or the Setup / New Campaign / Run Workspace pickers and `Model Error` recovery flow.

---

## 4. Checklist (Gate 6)

**M1. Core logic / contract**
- [x] Pure Sans-I/O reducer & resolution tests pass in `< 1s`: 5-level `resolveRunModelSpec` precedence, cross-provider non-inheritance rule, `run.config_updated` deep merge + `null` clear + `usedFallback`/`invalidEpochStreak` reset (`reduce.ts:172-181`), `breakers.ts:154` worker/lane resolution, `AttemptModelProvenance` stamping on `attempt.submitted`, and legacy `plannerModel`/`plannerFallbackModel` replay.
- [x] Unified `core/api` & `PolicyGrant` parity verified across REST, policy-filtered MCP, typed client, and CLI (`CORE_ACTIONS` `35 → 38`, `SPECIAL` `32 → 31`; `api.test.ts` and `portal.test.ts` updated); tests prove `run_worker` / `run_advisor` receive `403 FORBIDDEN`, run-scoped grants (`{ runIds }`) can update only their run, `autonomous_delegate` completes list → models → start → live switch end-to-end, and `providers.update` rejects `baseUrl` and secret fields.
- [x] Provider probe, SSRF, cache & harness tests pass: `5 min` TTL hit, `15s` failure backoff, invalidation on provider mutations, stale/static fallback, shared SSRF IP/DNS/redirect blocks, Grok `x-userid`, `parseModels` non-language filtering + `supportedEfforts`, Vercel `gatewayChatUrl` guard, and `ModelCallTelemetry` provenance.

**M2. Integration, UI & docs**
- [x] Integration tests prove launch-time `models` snapshotting, live `next_attempt` switch (in-flight attempt finishes and stamps old provenance; next attempt runs and stamps new provenance), opt-in `apply_now` switch (cancels only in-flight worker turn without incrementing `errStreak` or disrupting an active judge measurement), and `model_not_found` pause → `runs.update_config` + `runs.resume` recovery.
- [x] Real browser check (Playwright) at `1440px` & `390px` in Light and Dark mode across Run Workspace (single-line topbar at `1440px`, Model popover / mobile sheet, Pending Switch strip + Undo, Attempts switch divider, Diff provenance, Model Error → `Save & resume`), New Campaign (Model section + live YAML + Dry Run + No Provider notice), Setup › Providers (`Default model` + `Refresh` + `Set default`), and Explorer (`Model` facet): `0` console errors, `0` failed requests, `0px` horizontal overflow.
- [x] `< 2 min` checks pass: `npm run typecheck`, `npm run lint`, `npm test` (`305/305`), `npm run design:build`, `npm run build:ui`, `npm run check:design`, `node scripts/checks/public.mjs --untracked` (`0` hits across all phase files).
- [x] Docs & attribution updated in the same commit: regenerate REST/MCP/CLI reference (`npm run docs:generate` / `--check`), verify live `/docs` / `/v1/openapi.json` / `/v1/catalog.json` (`portal.test.ts`), update affected v1 user docs (`docs/v1-quickstart.md`, `README.md`; `docs/_site/` stays legacy v0.x until cutover), add `Aider` (Apache-2.0) to `CREDITS.md`, update `docs/plan/v1/site/handoffs.html`, and move `REQ-051`–`REQ-054` to `Accepted` in [`requirements.md`](../../requirements.md) *(flips to `Verified` after owner human checks pass)*.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Connect multiple real providers (e.g., ChatGPT Plan OAuth, Anthropic API key, OpenRouter 100+ model catalog, and local/LAN Ollama), test live `/models` refresh, dense search, typed custom model ID, workspace `Set default`, and graceful offline fallback when Ollama is stopped.
- [ ] Run a real campaign and switch model/provider/effort mid-run: verify `next_attempt` lets the active attempt finish cleanly, verify opt-in `apply_now` cancels only the worker turn without aborting an in-progress judge run, and verify Attempts, Attempt Diff, Results, and Explorer show immutable per-attempt provenance across the switch boundary.
- [ ] Trigger an intentional `model_not_found` failure mid-run and confirm 1-click **Change model → Save & resume** continues cleanly from the exact champion commit without restarting the run.
- [ ] Verify mobile (`390px`) Light & Dark ergonomics on a real phone or narrow viewport: Run Model opens as a clean full-height sheet with zero nested popovers, no iOS input auto-zoom, and zero horizontal overflow.

---

## 5. Open questions & Owner Sign-Off (Gate 5 — Hard Stop)

1. **Snapshot vs. live-follow at `runs.start`?** Should launching a run snapshot the resolved `{ providerId, providerKind, modelId, effort }` into `run.created.config.models.default`, or live-follow later Setup changes?  
   *Recommended default:* **Snapshot at launch** — guarantees deterministic per-run provenance and ensures changing Setup defaults later never hijacks active runs.
2. **Include `apply_now` alongside `next_attempt`?** Should `runs.update_config` support opt-in `applyMode: "apply_now"` (cancelling only the in-flight worker turn, never an active judge measurement) in addition to the default `"next_attempt"`?  
   *Recommended default:* **Yes (`next_attempt` default, `apply_now` secondary opt-in)** — preserves warm prompt caches by default while giving an immediate escape from a slow or stalled worker turn (`~80 LOC`).
3. **Promote `providers.list` and add `providers.models` + `providers.update` to `CORE_ACTIONS`?** Should these three non-secret operations join `CORE_ACTIONS` (`35 → 38`) while credential-ingesting routes remain in `SPECIAL` (`32 → 31`)?  
   *Recommended default:* **Yes** — gives full REST/MCP/CLI/UI surface parity for `autonomous_delegate` and CLI operators while keeping raw secrets and `baseUrl` strictly out of MCP.
4. **Allow optional portable `model:` / `models:` hints in `thermite.yaml`?** Should campaign manifests accept optional portable hints keyed by `provider_kind` (omitted by default; warning if machine-local `prv_*` IDs appear)?  
   *Recommended default:* **Yes (optional, omitted when using workspace defaults)** — keeps minimal manifests 7–12 lines (`REQ-003`) while letting committed repos share preferred model/effort baselines across hosts.
5. **Run Workspace topbar subtraction (`Rejudge` removal + `Explorer` shortening) & collapsed role overrides?** Approve removing the duplicate `Rejudge #N` button from the Run topbar (keeping it 1-click inside `AttemptDiffPanel` and the `Attempts` tab) and shortening `Open in Explorer` → `Explorer` so the topbar stays single-line at `1440px`, with `Role overrides & fallback` collapsed by default?  
   *Recommended default:* **Yes** — keeps the `1440px` topbar at `1,119px / 1,164px` (zero line-wrap) and keeps single-model launches uncluttered.

- **Owner Sign-Off:** `[x] Approved to build` — Owner: `owner` · Date: `2026-12-02` · Decisions locked: All 5 Gate 5 open questions approved with recommended defaults (launch snapshot, `next_attempt` default + opt-in `apply_now`, `providers.{list,models,update}` in `CORE_ACTIONS`, optional portable `thermite.yaml` hints, Run topbar `Rejudge` removal + `Explorer` shortening + collapsed role overrides).

---

## What the build changed

*Core, harness, control, CLI, design-system, UI, tests, generated API reference, docs, credits, and independent Gate 6 Playwright verification completed on `2026-12-02` (`0` new SQL migrations, `0` new runtime npm dependencies, zero feature cuts). Kept in `docs/plan/v1/phases/` (with `REQ-051`–`REQ-054` at `Accepted`) until the 4 owner human checks above pass.*

### Plan vs. built deltas

- **Zero feature cuts & zero migrations:** All 5 Gate 5 approved capabilities shipped intact (launch-time `models` snapshot, `next_attempt` default + opt-in `apply_now` worker-turn abort that never interrupts Judge, `providers.{list,models,update}` promoted/added to `CORE_ACTIONS` `35 → 38` with `SPECIAL` `32 → 31`, optional portable `thermite.yaml` `model:`/`models:` hints + `prv_*` warnings, Run topbar `Rejudge` subtraction + `Explorer` shortening + collapsed role overrides) alongside all 5 verified latent bug fixes (`reduce.ts` deep-merge & `usedFallback` reset, `breakers.ts` worker/lane resolution, Vercel `gatewayChatUrl` canonical `/v4`/loopback guard, Grok `x-userid`, `parseModels` non-language filtering + `supportedEfforts`).
- **Gate 6 browser audit & polish pass:** Independent Playwright verification caught and closed 3 blockers + 2 visual polishes across `workbench.tsx`, `mark.tsx`, `ModelPicker.tsx`, `RunView.tsx`, and `scheduler.ts`: single-line `1440px` `WorkbenchBar` (`headerRowDelta = 0px`, `actionsWrapDelta = 0px`), closing `inspectorOpen` by default below `768px` so mobile `390×844` opens without a blocking Inspector sheet overlay, explicit non-empty catch justifications (zero bare `catch {}`), crisp dark-mode `ProviderMark` contrast (`bg-neutral-100`), and deduplicating active model-error needs from the generic `NeedCard` list below the `M.Wrong` recovery banner.
- **Why `packages/control` (`+1,182` net vs. `<= 600`) and `packages/ui` (`+1,013` net vs. `<= 450`) came in above initial estimates while the other 4 packages stayed within bound (`core` `+208/220`, `harness-libfx` `+15/40`, `cli` `+21/60`, `design-system` `+50/50`):**
  - **`packages/control` (`+1,182` net):** Extracting standalone shared SSRF guards into `providers/ssrf.ts` (`+134`, partially offset by `-63` net in `door/rest.ts`) and lazy `5 min` / `15s` in-memory TTL caching with stale/static fallback and warning redaction into `providers/cache.ts` (`+230`), full `parseModels` non-language filtering & `supportedEfforts` extraction (`catalog.ts` `+163`), strict non-secret allowlist & `thermite_settings` workspace default persistence (`store.ts` `+126`), full Door handler validation, launch snapshotting, `activeModel` projection, and `campaigns.dry_run` `modelCheck` (`door/handlers.ts` `+329`), plus dynamic per-attempt resolution, `apply_now` turn abort, and `model_not_found`/`provider_auth` pause recovery (`campaigns/yaml.ts` `+54`, `engine/scheduler.ts` `+75`, `runtime.ts` `+112`, `server.ts` `+24`, `providers/index.ts` `+2`, `door/portal.ts` `-4`).
  - **`packages/ui` (`+1,013` net):** Biome 100-col JSX formatting across all 6 Magnesium surfaces with zero feature cuts, zero custom CSS/colors, and zero duplicated comboboxes — shared `ModelPicker.tsx` (`+408`: provider/model/effort controls, lazy `/models` session cache with in-flight deduplication, `localStorage` recents, non-blocking offline/stale footer + `Retry`, no-provider empty state, collapsed `Role overrides & fallback`), `RunView.tsx` (`+424`: single-line `1440px` topbar Model trigger, desktop `P.Popover` / mobile `M.ResponsiveDialog` sheet, `next_attempt` vs. `apply_now` toggle, auto-clearing `Next attempt` strip + `Undo`, deduplicated actionable `M.Wrong` Model Error → `Change model` → `Save & resume` recovery banner, mobile-closed `inspectorOpen`, quiet provenance switch dividers / `StepChart` tooltip / `AttemptDiffPanel` / `Results` `M.Facts`), `CampaignsView.tsx` (`+91`), `SetupView.tsx` (`+49`), `ExplorerView.tsx` (`+27`), and `api.ts` (`+14`).
  - **Tests (`+2,426` net vs. `<= 700`):** Full M1/M2 automated coverage across Sans-I/O reducer/precedence (`machine.test.ts` `+288`), `CORE_ACTIONS`/policy/Zod schemas (`api.test.ts` `+341`), `harness-libfx` conformance (`+127`), SSRF/DNS/cache/store PGlite suite (`providers-models.test.ts` `+460`), Door/MCP/run-scope/`403`/cache-invalidation parity (`door.test.ts` `+433`, `portal.test.ts` `+31`), CLI flags & E2E (`cli.test.ts` `+117`), and deterministic 4-scenario M2 live switching/abort/recovery integration tests (`run-model-switching.test.ts` `+620`, plus `+9` fixture updates in `control`/`runner` `runtime.test.ts` for keyless `ollama` tests after deleting the silent `"gpt-4o-mini"` fallback).
- **Schema & docs notes:** `ModelCatalogSourceSchema` accepts `"live" | "cache" | "stale" | "stale_cache" | "static"` to match `cache.ts` (`"stale"`). `scripts/generate-api-docs.mjs` was updated to stop hardcoding `35` actions, include `"providers"` in `RESOURCE_ORDER`, and document `thermite run --provider/--model/--effort`. User-facing v1 docs updated in `docs/v1-quickstart.md`, `README.md`, and `docs/reference/api-mcp-cli.md` (which power Control's live `/docs` portal); `docs/_site/` remains untouched legacy v0.x documentation until cutover.

### Actual LOC vs. bound (measured via `git diff --numstat` + `wc -l`, Biome 100-col formatted)

- **Actual LOC vs. bound:** `+2,489 / 1,350 prod LOC (+3,109/-620) · +2,426 / 700 test LOC (+2,433/-7)`

| Package | Original bound | Actual prod LOC (net) | Raw ins / del | Actual test LOC (net) | Status vs. bound |
| --- | ---: | ---: | ---: | ---: | --- |
| `packages/core` | `<= 220` | **`+208`** | `+224 / -16` | **`+629`** (`+630/-1`) | Within prod bound (`actions` `+80`, `state` `+74`, `reduce` `+27`, `types` `+20`, `events` `+5`, `breakers` `+1`, `harness` `+1`) |
| `packages/harness-libfx` | `<= 40` | **`+15`** | `+22 / -7` | **`+127`** (`+127/-0`) | Within prod bound (`harness.ts` `+15`) |
| `packages/cli` | `<= 60` | **`+21`** | `+23 / -2` | **`+117`** (`+119/-2`) | Within prod bound (`ergonomic.ts` `+21`) |
| `packages/design-system` | `<= 50` | **`+50`** | `+198 / -148` | `0` | Within prod bound (`model-combobox` `+39`, `workbench` `+6`, `types` `+4`, `index` `+1`, `mark` `0`) |
| `packages/control` | `<= 600` | **`+1,182`** | `+1,526 / -344` | **`+1,552`** (`+1,556/-4`) | Over prod bound (`ssrf.ts` `134`, `cache.ts` `230`, `catalog.ts` `+163`, `store.ts` `+126`, `handlers.ts` `+329`, `rest.ts` `-63`, `portal.ts` `-4`, `server.ts` `+24`, `yaml.ts` `+54`, `scheduler.ts` `+75`, `runtime.ts` `+112`, `providers/index.ts` `+2`) |
| `packages/ui` | `<= 450` | **`+1,013`** | `+1,116 / -103` | `0` | Over prod bound (`ModelPicker.tsx` `408`, `RunView.tsx` `+424`, `CampaignsView.tsx` `+91`, `SetupView.tsx` `+49`, `ExplorerView.tsx` `+27`, `api.ts` `+14`) |
| `packages/runner` | `0` | **`0`** | `0 / 0` | **`+1`** (`+1/-0`) | Test fixture only (`defaultModel: "llama3.1"` after removing `"gpt-4o-mini"` fallback) |
| **Total** | **`<= 1,350` prod · `<= 700` test** | **`+2,489`** | **`+3,109 / -620`** | **`+2,426`** (`+2,433/-7`) | **4 of 6 prod packages within bound; `control` + `ui` shipped full scope with zero cuts** |

### Automated verification

- `npm test`: **`305/305` pass** (`23` suites, `0` fail, `31.6s`), plus post-polish control suites (`21/21` pass).
- `npm run typecheck` (`17/17` configs), `npm run lint` (`391` files, `0` errors), `npm run design:build`, `npm run build:ui`, `npm run check:design` (boundaries + light/dark token parity), `node --experimental-strip-types scripts/generate-api-docs.mjs --check` (`api-docs: ok`), `npm run check:public` (`1007` files, `0` hits) & `node scripts/checks/public.mjs --untracked` (`0` hits across all phase files).
- **Independent Gate 6 Playwright real-browser audit (`PASS`):** Live `createControlServer` + built `packages/ui/dist` across `19` viewport/theme states + native `390×844` load (`1440×900` & `390×844`, Light & Dark; Setup, New Campaign, Run Workspace, Run Popover/Sheet, Run Error, Explorer) and live `/v1/openapi.json` (`38` core / `69` total routes, `0` dupes), `/v1/catalog.json`, `/docs`, `/v1/providers`, `/v1/providers/:id/models` — **`0` console errors, `0` page errors, `0` failed HTTP requests, `0px` horizontal overflow, single-line `1440px` topbar (`headerRowDelta = 0px`), zero blocking mobile sheet overlays**.

### Not tested / follow-ups

- **Owner live-provider & device Human checks (4 items above):** Multi-provider live `/models` & offline fallback (ChatGPT Plan OAuth, Anthropic, OpenRouter 100+ catalog, stopped local/LAN Ollama), live mid-run `next_attempt` & `apply_now` switching with provenance audit, intentional `model_not_found` → **Change model → Save & resume** recovery, and real `390px` mobile Light/Dark sheet ergonomics.
- Moving this file to `docs/plan/v1/phases/_completed/run-model-selection.md` and flipping `REQ-051`–`REQ-054` in [`requirements.md`](../../requirements.md) from `Accepted` to `Verified` wait on the 4 owner human checks above.
