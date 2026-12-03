# Campaign Creation, Multi-Advisor Models, Multi-Machine Compute, KB & Setup Polish

**Track:** `Phase / Architecture`  
**Status:** `Built (2026-12-03)`  
**Intake (Gate 1):** Owner review of v1 New Campaign, Model Picker, Compute, Knowledge Base, Providers & Plugins · Wave / Goal `v1.0`  
**UX Mockup (Gate 4):** Update `docs/plan/v1/mockups/` or verify directly in real browser (`1440px` & `390px`, light & dark) · **LOC bound:** `<= 2,400` *(11 scoped work items across core, design-system, control, UI & docs)*

- **Multi-advisor models, multi-teacher + combiner & cross-provider overrides (Items 1–3):** Assign a distinct model from *any* connected provider to every role (`worker`, `planner`, `teacher[0..N]`, `combiner`, `auditor`, `strategist`, `reviewer`, `fallback`), with `auditor`/`strategist`/`reviewer`/`combiner` defaulting to Teacher 1, and real parallel multi-teacher fan-out + combiner synthesis in the engine.
- **Multi-machine compute allocation & hard device-pool validation (Items 4–5):** Replace single-machine allocation on New Campaign with an `+ Add machine` multi-node flow with per-machine CPU/RAM/GPU slices and hard validation blocking creation whenever the target device pool (`cpu`, `cuda`, `metal`, `rocm`, `vulkan-gpu`) is not satisfied by the attached compute.
- **Objective-first hillclimb + live Teacher bootstrap (Item 6):** Lead hillclimb creation with `Repository` + plain-English `Objective`; move build/run/check/metrics/guards under Advanced; stream Teacher's live thinking & tool calls on a "Building setup" screen (`bootstrapping`) followed by an editable confirmation screen (`awaiting_confirmation`) before launching.
- **End-to-end Knowledge Base wiring (Item 10):** Auto-create a campaign KB collection on `campaigns.create`, attach readable collections & verified briefings on `runs.start`, wire agent-wall-compliant mediated `kb_search`/`kb_read`/`kb_write` tools & authoritative verdict/finding recording into the engine, and make `KnowledgeView` immediately browsable with full item content and grants.
- **Setup, Plugins, Tooltips & Provider Endpoints (Items 7, 8, 9, 11):** Eliminate the `"Value for this field."` default across all 18 broken `[i]` tooltips app-wide, clarify installed vs. bundled plugins + enable/disable controls, wire existing `<M.PluginIcon>` (`fxbot` deterministic bloom fingerprints) with manual light/dark CSS support, and allow in-place owner editing of provider custom `baseUrl` via an owner-session-only endpoint without weakening the MCP/delegated-token credential-exfiltration wall.

**What prompted this:** Owner feedback across v1 New Campaign, Run Model Selection, Compute, Knowledge Base, Providers, and Plugins:
1. Assign each advisor role its own model (defaulting to Teacher 1, or overridden individually).
2. Define multiple teachers and an optional combiner (defaulting to Teacher 1's model when 2+ teachers are configured).
3. Allow any role override / fallback / advisor model to be picked from *any* logged-in provider, not locked to the top-level default provider.
4. Hard-block campaign creation when the selected target device pool type is not satisfied by attached compute/machines/devices.
5. Replace single-machine compute allocation with an `+ Add machine` flow where each added machine exposes its own compute allocation for multi-node campaigns.
6. Objective-first hillclimb creation: `Repository` + plain-English `Objective` primary inputs; build commands + primary/secondary/tertiary/guard metrics under Advanced; first Teacher call inspects the repo on a live thinking/log building screen, then shows a confirmation screen before kicking off.
7. Fix placeholder `[i]` tooltip on Plugins (`"Value for this field."`) and audit all `[i]` info tooltips across the entire app.
8. Investigate and fix why the Plugins page lists available plugins as installed/active.
9. Use the same deterministic fingerprint avatar mechanism as `fxbot` for plugin profile images.
10. Wire the Knowledge Base end-to-end so campaigns auto-create collections and runs actively read from and write findings/verdicts into the KB.
11. Make provider custom URL endpoints (`baseUrl`) editable in place in Setup so users don't have to delete and re-add a provider.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core` — extends core schemas/state (`@thermite/core`), design-system controls (`@iammrduncan/magnesium` at `packages/design-system`), control engine/Door/KB/providers (`@thermite/control`), and UI (`@thermite/ui`).
- **Smallest `PluginApi` hook needed:** `None` (zero `PluginApi` breaks).
- **Idle cost when unused:** `0` extra background processes or timers; multi-teacher/combiner and teacher bootstrap run only when invoked by a run.

---

## 1. Research & prior art (Gate 2 — Verified Codebase Inventory)

### 1.1 Models, Advisors, Multi-Teacher & Cross-Provider Picker (Items 1–3)
- **Core types & state (`packages/core/src/machine/types.ts`, `state.ts`, `reduce.ts`, `breakers.ts`, `effects.ts`, `events.ts`):**
  - `types.ts:8` defines `AdvisorRole = "auditor" | "teacher" | "strategist" | "reviewer"`, while `types.ts:16` / `actions.ts:42` only define `ModelRole = "worker" | "planner" | "advisor" | "research"`.
  - `state.ts:134-148` (`mergeSpec`, `switchedProvider`) **already** implements cross-provider non-inheritance (switching providers drops `providerId`/`providerKind`/`modelId`, keeping only `effort` unless overridden; tested in `packages/core/tests/machine.test.ts:1781-1870`).
  - `breakers.ts:34-52,100,225` and `reduce.ts:288-291,312-313` already emit `trigger_advisor` effects for all 4 `AdvisorRole`s.
- **API naming:** The existing registered Door action in `packages/core/src/api/actions.ts:389` is **`runs.update_config`** (`PATCH /v1/runs/:runId/config`, capability `runs:write`), **not** `runs.updateModels`. `runs.start` (`actions.ts:385`), `campaigns.create` (`actions.ts:382`), and `campaigns.dry_run` (`actions.ts:381`) all already accept/check `RunModelConfigSchema`.
- **Engine & runtime gap (`packages/control/src/engine/scheduler.ts`, `packages/control/src/runtime.ts`):**
  - `scheduler.ts:238-243,621-632` invokes `deps.onAdvisor`, and `ModelResolveRequest` (`scheduler.ts:37-42`) takes `{ runId, role: ModelRole, laneId?, attemptId }`.
  - **Gap:** `runtime.ts:1272-1281` and `1486-1495` call `createCampaignEngine(...)` **without passing `onAdvisor`**, so no LLM advisor/teacher turns execute in production today (`onAdvisor` only runs in `engine-e2e.test.ts`).
  - `handlers.ts:378-434` (`buildDryRunModelCheck`) only checks `manifest.models.default ?? manifest.model` and skips overrides/fallback/advisors.
- **0.2.x prior art (`main:src/supervisor/advisors/teachers/round.ts`):**
  - Runs teachers in parallel (`Promise.all`), tolerates partial failures (fails only if 0 teachers succeed), activates `merged_by` combiner when `teachers.length >= 2`, and enforces an **anti-loss invariant** (`round.ts:238-246`): distinct teacher proposals omitted by the combiner are re-added so synthesis never silently discards unique ideas.
- **UI & Design System (`packages/ui/src/app/ModelPicker.tsx`, `packages/design-system/src/providers/model-combobox.tsx`):**
  - `ModelPicker.tsx:27-28,90-107` already has module-level `cache` + `inflight` deduplication paired with Control's 5-min `ProviderModelCache` (`packages/control/src/providers/cache.ts:14-15`).
  - **Bug in `ModelPicker.tsx:360`:** Override provider `<select>` defaults to top-level `prov?.id` and ignores `spec?.providerKind`.
  - **3 limitations in `packages/design-system/src/providers/model-combobox.tsx`:**
    1. `m.id` is used as key, match, and `onChange` value → collides when two providers expose the same model ID (e.g. `gpt-4o` on OpenAI & OpenRouter).
    2. Line 68 slices `matched.slice(0, q ? 80 : 60)` **before grouping** → a large catalog (e.g. OpenRouter's 300+ models) starves all subsequent providers out of the unfiltered dropdown!
    3. Line 66 search filter checks `m.id`/`m.name` only, not `m.group` (provider name), and has no group header icon / custom trigger label slot for `<ProviderMark />`.

### 1.2 Multi-Machine Compute Allocation & Device Pool Validation (Items 4–5)
- **Single-machine assumption today:**
  - `packages/core/src/machine/types.ts:65-72`, `actions.ts:88-94`, `yaml.ts:228-234`, and `handlers.ts:280-348` define `ResourceAllocation` with a single optional `machineId` and flat `cpuCores`/`memoryMb`/`gpuCount`/`gpuMemoryMb`.
  - `packages/control/src/resources.ts:135-201` (`computeRemainingResources`), `ResourceAllocationPicker.tsx:73-106` (`sumClaims`), and `ComputeView.tsx:128-200` (`summarizePoolAllocation`) only sum flat `res.machineId` claims.
  - `packages/control/src/runtime.ts:373-408` (`selectMachineForDevice`), `1387-1426` (`runJob`), and `1506-1642` (single `lane-1` loop) only dispatch to one machine with flat limits.
  - DB uses JSONB (`thermite_events` / `thermite_projections` / `thermite_campaigns.yaml`) → **zero SQL migration needed** to add `machines?: MachineResourceAllocation[]`.
- **CRITICAL BUG FOUND — `mps` vs `metal` mismatch:**
  - `packages/runner/src/devices/device-metal.ts:42-43` probes Apple Silicon GPUs as `{ id: "metal-0", kind: "metal", capabilities: ["metal", "gpu", "mlx"] }`.
  - `packages/ui/src/app/CampaignsView.tsx:53-59` lists `{ id: "mps", label: "Apple Silicon MLX / MPS" }` in `STANDARD_DEVICE_POOLS`!
  - Because `devMatches` (`handlers.ts:93-96`) only checks `d.kind === dev || d.capabilities?.includes(dev)`, selecting Apple Silicon would **always fail hard validation** unless `STANDARD_DEVICE_POOLS` uses `"metal"` AND a shared matcher normalizes aliases (`mps`/`mlx`/`metal`, `vulkan`/`vulkan-gpu`).
- **Validation gaps & existing test boundaries:**
  - `campaigns.dry_run` (`handlers.ts:658-777`) emits warnings only and still returns `valid: true` on 0 matched machines or GPU mismatch.
  - `campaigns.create` (`handlers.ts:778-784`) and `runs.start` (`handlers.ts:850-918`) perform zero machine/device-pool checks.
  - **Existing test constraints to preserve:**
    1. `mode === "research"` runs on Control without a compute runner (`runtime.ts:1270-1323`) → bypass compute pool requirement.
    2. `packages/control/tests/runtime.test.ts` tests starting a `device: "cpu"` run with 0 runners enrolled to enter the `no_machine` blocked state, and several `door.test.ts` / `cli.test.ts` tests call `campaigns.create` with default `device: "cpu"` and 0 machines enrolled.
    3. `packages/ui/src/app/Onboarding.tsx:256-264` renders `<ResourceAllocationPicker compact ... />` — keep `multiMachine = false` by default on `ResourceAllocationPicker` so `Onboarding.tsx` stays 100% compatible without breaking its flow.

### 1.3 Objective-First Hillclimb & First-Teacher Bootstrap (Item 6)
- **Current form & YAML (`CampaignsView.tsx:19-80,334-442,757-899`, `yaml.ts:220-368`):**
  - Build/run/check/metric/direction/git fields are all top-level; `score` is always defaulted (`yaml.ts:240,251`); `hill_climb` without `run` triggers a warning/error (`yaml.ts:360-368`). No `objective`, `secondary_metrics`, `tertiary_metrics`, or `guards` exist yet.
  - `packages/runner/src/worker.ts:116-120` **already** parses all numeric JSON keys from stdout last line into `metrics.extra`, so evaluating secondary/tertiary/guard metrics requires zero runner protocol changes!
- **Real LLM harness & SSE streaming already exist on Control:**
  - `runtime.ts:1224-1243` instantiates `createLibfxHarnessPlugin` (`packages/harness-libfx/src/harness.ts:290-294`) emitting `reasoning_delta`, `text_delta`, `tool_start`, `tool_end`, `model_usage`, `turn_end` to `t.run.<runId>.live.harness`.
  - `packages/control/src/door/rest.ts:224-292,729-734` serves `GET /v1/runs/:runId/live` over SSE from NATS `LIVE` stream (`t.run.<runId>.live.*`).
  - **Two nuances to handle:**
    1. Core NATS `subscribeLive` (`control-bus.ts:272-276`) does not replay messages sent before SSE connects → add a small in-memory per-run bootstrap log buffer + `GET /v1/runs/:runId/bootstrap/log` (or replay on SSE connect) so navigating `#/runs/:runId` or refreshing mid-bootstrap never misses early thinking/tool steps.
    2. `RunView.tsx:272-316` (`liveMessageToTrace`) currently creates one row per SSE message → `BootstrapView` must coalesce `reasoning_delta` and `text_delta` into streaming thinking/output blocks rather than spamming one row per token.

### 1.4 Tooltips Audit, Plugins Page, `fxbot` Fingerprints & Editable Provider `baseUrl` (Items 7, 8, 9, 11)
- **Item 7 — Root cause of `"Value for this field."`:**
  - `packages/ui/src/app/ui.tsx:409-419`: `useForm`'s `bind(k, label, help = "Value for this field.")` defaults missing `help` to `"Value for this field."`.
  - `packages/design-system/src/parts/field.tsx:48`: `M.Field` unconditionally renders `<Info>{help}</Info>` even if `help` is empty.
  - **Complete app-wide `[i]` inventory (26 `M.Field` sites + 2 custom `?` popovers):**
    - **18 broken sites (showing `"Value for this field."`):**
      - `SetupView.tsx` (6): `:242` (`mode`), `:243` (`remote`), `:451` (`label`), `:453` (`kind`), `:457` (`profile`), `:537` (`source` — the reported one).
      - `Onboarding.tsx` (4): `:180` (`u`), `:273` (`name`), `:275` (`repo`), `:278` (`yaml`).
      - `KnowledgeView.tsx` (8): `:426` (`name`), `:427` (`kind`), `:429` (`cid`), `:431` (`desc`), `:451` (`colId`), `:452` (`kind`), `:453` (`title`), `:454` (`content`).
    - **1 empty plugin `[i]` site:** `plugins/net-wireguard/ui/client.mjs:13,130` (`label` has empty `help: ""`).
    - **8 working `M.Field` sites + 2 working custom `?` popovers:** `Onboarding.tsx:182`, `ComputeView.tsx:421,1117,1221,1230`, `ProfileView.tsx:375,394,438,458,480`.
- **Item 8 — Why Plugins page lists plugins on a fresh install:**
  - `deploy/compose.yaml:27` and `setup.sh:939-947` default `THERMITE_ENABLE_PLUGINS=p2p-webrtc,net-wireguard`.
  - `runtime.ts:1934-1982` (`plugins_bootstrap`) auto-inserts those slugs into `thermite_plugins` with `enabled = TRUE` on first boot.
  - `plugins.list` (`handlers.ts:1211-1239`) returns all `thermite_plugins` rows (enabled and disabled) plus in-memory UI plugin routes, with **no** catalog of the 9 bundled optional plugins in `plugins/`, **no** `plugins.set_enabled` toggle, and a bug in `plugins.install` (`handlers.ts:1246-1249`) that silently inserts a fake `v1.0.0` DB row when `onPluginInstall` returns `null` for an unknown source!
- **Item 9 — `fxbot` deterministic fingerprint avatars ALREADY EXIST in `@iammrduncan/magnesium`:**
  - `packages/design-system/src/parts/plugin-icon.tsx:1-175` exports `<M.PluginIcon iconKey={...} size={...} />` (32-bit FNV-1a + mulberry32 + 48-point closed cubic Bezier harmonic bloom + dual OKLCH light/dark palettes).
  - `M.SettingsShell` (`packages/design-system/src/parts/settings-shell.tsx:73`) natively renders `PluginIcon` when `item.iconKey` is set, **but** `SetupView.tsx:702` passes `icon: s.icon ?? PuzzleIcon` which shadows `iconKey`!
  - **CRITICAL CSS BUG FOUND (`packages/design-system/src/theme/base.css:295-308`):** `.plugin-icon` only switches to `--d0..--d3` inside `@media (prefers-color-scheme: dark)` and has **no** `:root.light .plugin-icon` / `:root.dark .plugin-icon` overrides, so manual theme switching in `App.tsx:276-283` leaves `PluginIcon` stuck in the OS theme!
- **Item 11 — Editable provider `baseUrl` & CRITICAL SECURITY BOUNDARY:**
  - `providers.update` (`PATCH /v1/providers/:id` & MCP `providers_update`) and `store.updateProviderConfig()` **MUST continue rejecting `baseUrl`** (`store.ts:53-57,210-213`; tested in `door.test.ts:1125-1145,1305-1309` and `providers-models.test.ts:402-425`). Allowing delegated/MCP tokens (`autonomous_delegate` has `settings:write`) to mutate `baseUrl` would let an agent exfiltrate sealed `apiKey`/`accessToken` headers to an attacker host or pivot SSRF across LAN hosts!
  - **Exact precedent in `rest.ts:394-411,556-589`:** Secret/provider lifecycle routes (`POST /v1/providers`, `POST /v1/providers/signin/*`, `POST /v1/providers/test`, `DELETE /v1/providers/:id`) live in `rest.ts` outside `CORE_ACTIONS`/MCP, and `isOwnerSessionAuth(auth)` restricts sensitive owner-only mutations (`/v1/auth/profile`, `/v1/auth/password`) strictly to `owner_session` cookies / `loopback-dev` (blocking all bearer tokens and MCP callers).

### 1.5 End-to-End Knowledge Base Wiring (Item 10)
- **Existing DB & Store (`migrations.ts:80-99`, `packages/control/src/kb/store.ts`, `search.ts`, `packages/core/src/kb/`):**
  - Full PostgreSQL schema (`kb_collections`, `kb_blobs`, `kb_items`, `kb_versions`, `kb_chunks` with `tsv_en`/`tsv_code`/`pg_trgm`, `kb_links`, `kb_grants`, `kb_run_scopes`) and `createKnowledgeStore` (including `grantCollection`, `revokeGrant`, `listGrants`, `setRunScope`, `resolveReadableCollections`, `getItem`, `listVersions`, `search`) are **already built and tested** (`kb.test.ts`).
  - `searchKnowledge` (`search.ts:127-131`) **already** handles empty/filter-only queries via `REC_SQL` (recent items `ORDER BY updated_at DESC, id DESC`), **but** `actions.ts:303` enforces `query: min(1)`, preventing UI browsing without typing a query!
- **CRITICAL SINGLETON PITFALL (`store.ts:138-152,180`):**
  - `KnowledgeStore` holds an in-memory `isScopeEmpty` memo cache and `indexTail` queue. Today `handlers.ts:354` creates its own private `kb` instance. If `runtime.ts`/`scheduler.ts` constructs a second `KnowledgeStore`, engine writes will **not** invalidate Door's `isScopeEmpty` cache, causing Door searches on newly populated collections to falsely return `emptyScope: true`!
  - **Fix:** Instantiate a single `KnowledgeStore` in `packages/control/src/server.ts` and inject it into both `createControlDoor` and `createCampaignEngine`.
- **Other gaps:**
  - `campaigns.create` (`handlers.ts:778-784`) does not auto-create a campaign collection or apply `readableCollectionIds` grants; `runs.start` (`handlers.ts:850-918`) never calls `kb.setRunScope` or snapshots briefings.
  - `KbCol` (`actions.ts:183`) strips `itemCount`/`updatedAt`; `KbHit` (`actions.ts:184`) strips `runId`/`slot`/`outcome`/`authority`; `ItemKind` (`actions.ts:29`) omits `decision`/`experiment`/`attempt`/`verdict`/`doc`; no `kb.item_get` or `kb.grant_*` actions exist (so `KnowledgeView.tsx:410` truncates items to 240 chars).
  - `runtime.ts` and `scheduler.ts` never inject mediated KB tools or briefings and never record verdicts/findings/sources into the campaign collection.
  - **Agent wall rule (`policy/evaluate.ts:48-49`):** Internal `run_worker`/`run_advisor` principals stay `403 FORBIDDEN` on all Door `/v1/kb/*` and MCP routes; Control mediates all agent KB reads/writes in-process via `HarnessTool` closures bound to immutable server-side `{ runId, campaignId, campaignCollectionId, slot }`.

---

## 2. Key architectural decisions (Locked)

1. **Multi-advisor model schema & precedence (`RunModelConfig.advisors`):**
   - Preserve `roles.advisor` for backwards compatibility. Add `advisors?: AdvisorModelsConfig` (`teachers?: ModelSpec[]` max 5; `combiner?: ModelSpec`; `combinerEnabled?: boolean`; `auditor?: ModelSpec`; `strategist?: ModelSpec`; `reviewer?: ModelSpec`). Accept YAML alias `merged_by` and `combiner: false` in `yaml.ts`.
   - Precedence chain (cross-provider safe via `mergeSpec`):
     - `advisorBase = mergeSpec(default, roles.advisor)`
     - `teacher[0]` (Teacher 1) `= mergeSpec(advisorBase, advisors.teachers[0])`
     - `teacher[i]` (`i >= 1`) `= mergeSpec(teacher[0], advisors.teachers[i])`
     - `combiner` `= teachers.length < 2 || combinerEnabled === false ? null : mergeSpec(teacher[0], advisors.combiner)`
     - `auditor` / `strategist` / `reviewer` `= mergeSpec(teacher[0], advisors[role])`
2. **Cross-provider combobox without N redundant fetches:**
   - Reactive shared cache in `ModelPicker.tsx` (`useProviderModelsCache`): fetches primary provider on mount; lazily fetches remaining enabled providers only when an override dropdown opens (deduplicated via `inflight` + server 5m cache).
   - `ModelCombobox` supports composite option value `${providerId}\0${modelId}`, per-group unfiltered cap (so large catalogs like OpenRouter never starve other providers), `m.group` search matching, and `ProviderMark` group headers + trigger label.
3. **Backwards-compatible multi-machine `ResourceAllocation` + shared pure validator:**
   - Extend `ResourceAllocation` with `machines?: readonly MachineResourceAllocation[]` (`{ machineId, cpuCores?, memoryMb?, gpuCount?, gpuMemoryMb?, deviceIds? }`) while keeping flat fields intact for legacy callers and `Onboarding.tsx` (`compact` mode, `multiMachine = false`).
   - Shared pure validator in `@thermite/core`: normalizes `metal`/`mps`/`mlx` and `vulkan`/`vulkan-gpu`; hard-blocks (`VALIDATION_ERROR` + disabled Launch) whenever attached machines are missing/offline, lack `targetDevice`, have `gpuCount === 0` for a GPU pool, exceed capacity/headroom, or when `targetDevice !== "cpu"` (or online machines exist) and none match. Skips `mode === "research"`; keeps `device: "cpu"` with 0 enrolled machines allowed on headless `campaigns.create`/`runs.start` only when no machines are explicitly attached (preserving `runtime.test.ts` `no_machine` tests), while the UI requires an attached matching machine before enabling Launch.
4. **Run-owned Teacher bootstrap lifecycle (`bootstrapping` → `awaiting_confirmation` → `running`):**
   - Extends `RunStatus` with `"bootstrapping" | "awaiting_confirmation"`. Reuses `GET /v1/runs/:runId/live` SSE + NATS `LIVE` stream, persists across reloads/restarts in PostgreSQL, tracks Teacher token usage on `run.usage`, and adds a per-run bootstrap log buffer (`GET /v1/runs/:runId/bootstrap/log`) so fast navigation never drops early thinking chunks.
   - Teacher inspects the mirrored repo inside a read-only `wall.createZone` using `list_files`, `read_file`, and a structured `propose_campaign_config` tool. Owner reviews/edits the proposal on the confirmation screen and calls `runs.confirm_bootstrap` (or `runs.retry_bootstrap` with feedback).
5. **Singleton `KnowledgeStore` + mediated KB tools:**
   - Single `KnowledgeStore` created in `server.ts`, passed to Door and Engine.
   - `campaigns.create` auto-creates the campaign collection + grants; `runs.start` writes `kb_run_scopes` + snapshots verified briefings from store.
   - Workers/planner/research/teachers receive mediated `kb_search`, `kb_read`, `kb_write` (server-enforced `collectionId`, `runId`, `slot`, kind allowlist); Auditor/Reviewer get read-only KB tools and **no** worker self-justification notes in their brief.
   - Engine authoritatively writes judged/promoted verdicts (`slot: "records"`, `kind: "verdict"`), advisor findings/directives, and research sources/citations/reports.
6. **Owner-session-only provider endpoint editing:**
   - Keep `providers.update` / MCP `providers_update` strictly rejecting `baseUrl`.
   - Add REST-only, `isOwnerSessionAuth`-gated `PATCH /v1/providers/:providerId/endpoint` backed by `store.updateProviderBaseUrl(id, baseUrl)` (`assertSafeProviderUrl` + `normalizeProviderBaseUrl` + `providerModelCache.invalidate`).
7. **Tooltip type-safety, Plugins clarity & `PluginIcon` dark-mode fix:**
   - Remove default `"Value for this field."` from `useForm.bind` (making `help: string` required at compile time) and guard `<Info>` in `M.Field` when `help` is empty.
   - Separate **Installed plugins** (with Enable/Disable toggle + Uninstall) from **Bundled available plugins** (discovered from `plugins/` directory, with 1-click Install), and reject unknown sources in `plugins.install` instead of inserting fake rows.
   - Wire `<M.PluginIcon>` across `PluginsTab`, Setup `SettingsShell` (`iconKey`), and main sidebar plugin tabs, and fix `:root.light .plugin-icon` / `:root.dark .plugin-icon` in `base.css` and `theme.css`.

---

## 3. Contract, UX & Implementation

### 3.1 `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? |
| --- | --- | --- | --- |
| `campaigns.dry_run` *(extended)* | `POST /v1/campaigns/dry-run` · `campaigns_dry_run` · `thermite campaigns dry-run` | `runs:read` | Yes |
| `campaigns.create` *(extended)* | `POST /v1/campaigns` · `campaigns_create` · `thermite campaigns create` | `runs:write` | No |
| `runs.start` *(extended)* | `POST /v1/campaigns/:campaignId/runs` · `runs_start` · `thermite runs start` | `runs:write` | No |
| `runs.update_config` *(extended)* | `PATCH /v1/runs/:runId/config` · `runs_update_config` · `thermite runs config` | `runs:write` | Yes |
| `runs.confirm_bootstrap` *(new)* | `POST /v1/runs/:runId/bootstrap/confirm` · `runs_confirm_bootstrap` · `thermite runs confirm-bootstrap` | `runs:write` | Yes |
| `runs.retry_bootstrap` *(new)* | `POST /v1/runs/:runId/bootstrap/retry` · `runs_retry_bootstrap` · `thermite runs retry-bootstrap` | `runs:write` | No |
| `kb.search` *(extended — empty query allowed)* | `POST /v1/kb/search` · `kb_search` · `thermite kb search` | `runs:read` | Yes |
| `kb.item_get` *(new)* | `GET /v1/kb/items/:itemId` · `kb_item_get` · `thermite kb item` | `runs:read` | Yes |
| `kb.grants_list` *(new)* | `GET /v1/kb/grants` · `kb_grants_list` · `thermite kb grants` | `runs:read` | Yes |
| `kb.grant_create` *(new)* | `POST /v1/kb/grants` · `kb_grant_create` · `thermite kb grant` | `runs:write` | Yes |
| `kb.grant_revoke` *(new)* | `DELETE /v1/kb/grants` · `kb_grant_revoke` · `thermite kb revoke` | `runs:write` | Yes |
| `plugins.list` *(extended with `available[]`)* | `GET /v1/plugins` · `plugins_list` · `thermite plugins list` | `settings:read` | Yes |
| `plugins.set_enabled` *(new)* | `PATCH /v1/plugins/:name` · `plugins_set_enabled` · `thermite plugins toggle` | `settings:write` | Yes |
| *(REST-only, owner session)* `PATCH /v1/providers/:providerId/endpoint` | REST only (outside MCP — owner session required) | `owner_session` | Yes |
| *(REST-only)* `GET /v1/runs/:runId/bootstrap/log` | REST only (SSE late-join replay snapshot) | `runs:read` | Yes |

- **Agent wall check:** Internal `run_worker` and `run_advisor` principals remain unconditionally `403 FORBIDDEN` on ALL Door HTTP, MCP, and REST endpoints (including all new `kb.*`, `runs.*bootstrap`, `plugins.*`, and `PATCH /v1/providers/:id/endpoint`). All agent KB reads/writes go through Control's in-process `kb-bridge.ts` closures with server-enforced `collectionId`, `runId`, `slot`, and kind allowlists.

### 3.2 UX & IA check (Gate 4)

- **Nav / plugin slots touched:** `Campaigns` (New Campaign form), `Run Workspace` (Bootstrap Live + Confirmation screens, Model popover, Journal tab), `Knowledge` (collection browser, full reader, grants), `Setup` (Providers inline endpoint edit, Plugins Installed vs. Available + `PluginIcon`, `[i]` tooltips), `Onboarding` (`[i]` tooltips).
- **Clutter & subtraction:**
  - `Role overrides & fallback` stays collapsed by default; inside it, single cross-provider `ModelCombobox` per row (replaces dual `<select>` + single-provider combobox) with `Advisors` subsection (`Teacher 1`, `+ Add teacher`, `Combiner` shown when `>= 2` teachers, `Auditor`, `Strategist`, `Reviewer`).
  - Hillclimb New Campaign hides Build / Measure / Check / Primary / Secondary / Tertiary / Guard metrics + Git + Editable Paths inside collapsed **Advanced (build, metrics & guards)** so default form is just `Name`, `Target device pool`, `Repository`, `Objective`, `Model`, `Compute allocation`, `Knowledge & briefing` (collapsed), and `Live`.
  - Compute allocation shows attached machine cards + `+ Add machine` dropdown + inline mismatch alert (no ambiguous "Any matching machine" hidden fallback when a GPU pool is selected).
  - Plugins page separates **Installed plugins** (with Enable/Disable toggle + Uninstall + `PluginIcon`) from **Available bundled plugins** (with 1-click Install + `PluginIcon`), clearly noting which ones were enabled by default via `THERMITE_ENABLE_PLUGINS`.
- **Design system compliance:** All look/component changes live in `packages/design-system/src/` (`model-combobox.tsx`, `field.tsx`, `base.css`); zero custom CSS hacks in screens; `npm run check:design` must pass.

---

## 4. Swarm Execution Plan (Parallel File-Disjoint Workstreams)

> **Design rule for swarm launch:** Execute **Wave 0 first** and merge it cleanly into the branch so every Wave 1 worker builds against the exact finalized `@thermite/core`, `@iammrduncan/magnesium`, and `packages/ui/src/app/api.ts` contracts. Then fan out **all 4 Wave 1 workers in parallel** (100% file-disjoint ownership!), followed by **Wave 2 integration & full browser verification**.

### Wave 0 — Contracts, Design System & Typed UI Client (1 worker — merge first)

**Worker `core-contracts`** *(est. ~480 LOC)*
- **Owns:**
  - `packages/core/src/machine/types.ts` — `AdvisorModelsConfig`, `AdvisorModelsConfigPatch`, `MachineResourceAllocation`, `ResourceAllocation.machines`, `MetricSpec`, `GuardMetric`, `RunStatus` (`bootstrapping`, `awaiting_confirmation`), `BootstrapStatus`, `BootstrapProposal`, `RunBootstrapState`, `RunKbConfig`, `RunBriefingEntry`.
  - `packages/core/src/machine/state.ts` — `resolveAdvisorModelSpec`, `resolveTeacherModelSpecs`, `resolveCombinerModelSpec`, `patchRunModelConfig` for `advisors`, `deviceMatchesPool`, `isGpuDevicePool`, `getMachineAllocations`, `getAllocationForMachine`, `validateComputePoolMatch`.
  - `packages/core/src/machine/events.ts` & `packages/core/src/machine/reduce.ts` — `run.created` (`initialStatus`, `bootstrap`), `run.bootstrap_proposed`, `run.bootstrap_failed`, `run.bootstrap_confirmed`, `run.bootstrap_retry`.
  - `packages/core/src/api/actions.ts` — all extended/new schemas listed in §3.1 (`AdvisorModelsConfigSchema`, `MachineResAlloc`, `campaigns.dry_run.errors`, `campaigns.create` KB fields, `runs.start` KB fields, `runs.confirm_bootstrap`, `runs.retry_bootstrap`, `kb.item_get`, `kb.grant_*`, `KbCol`/`KbHit`/`ItemKind`/`kb.search`, `plugins.list.available`, `plugins.set_enabled`).
  - `packages/design-system/src/providers/types.ts` & `model-combobox.tsx` — optional composite `value`, per-group unfiltered cap, `m.group` search matching, `renderGroupHeader`, `triggerLabel`.
  - `packages/design-system/src/parts/field.tsx` — omit `<Info>` button when `help` is empty/whitespace.
  - `packages/design-system/src/theme/base.css` — add `:root.light .plugin-icon` & `:root.dark .plugin-icon` variable rules alongside `@media (prefers-color-scheme: dark)`.
  - `packages/ui/src/app/api.ts` — export types & client helpers (`confirmBootstrap`, `retryBootstrap`, `getBootstrapLog`, `updateProviderEndpoint`, `getKbItem`, `listKbGrants`, `grantKbCollection`, `revokeKbGrant`, `setPluginEnabled`, `formatResourceAllocation` for `machines[]`, `isOpenRun`/`runTone` for `bootstrapping`/`awaiting_confirmation`).
  - `packages/core/tests/machine.test.ts` (or new `packages/core/tests/advisors-compute.test.ts`) — unit tests for advisor precedence, cross-provider switching, combiner auto/override/disable, `deviceMatchesPool` (`metal`/`mps`/`mlx`), `validateComputePoolMatch`, and bootstrap state transitions.
- **Done criteria:** `npm run typecheck` (for `@thermite/core` & `@iammrduncan/magnesium`), `node scripts/test.mjs packages/core/tests/`, `npm run check:design`.

---

### Wave 1 — 4 Parallel, File-Disjoint Workers (run concurrently after Wave 0 merges)

#### Worker A: `ctrl-advisors-bootstrap` *(Items 1, 2, 3, 6 backend — est. ~550 LOC)*
- **Owns:**
  - `packages/control/src/campaigns/yaml.ts` — `models.advisors` (`teachers`, `combiner`/`merged_by`, `auditor`, `strategist`, `reviewer`), `resources.machines` snake_case norm & `cleanResources`, `objective`, `secondary_metrics`, `tertiary_metrics`, `guards`, `knowledge`, `needsTeacherBootstrap(manifest)`, updated `validateManifestModelWarnings` & `manifestToRunConfig`.
  - `packages/control/src/engine/advisors.ts` *(new)* — exports `createAdvisorRunner(deps)` implementing:
    - single-advisor execution (`auditor`, `strategist`, `reviewer`) using `resolveAdvisorModelSpec`
    - multi-teacher parallel fan-out (`Promise.allSettled` across `resolveTeacherModelSpecs`), partial-failure tolerance, and combiner synthesis (`resolveCombinerModelSpec`) with 0.2.x anti-loss invariant
    - accepts optional `kbBridge` callback interface (defined in Wave 0 or local structural type) so KB tools/briefs plug in cleanly in Wave 2.
  - `packages/control/src/engine/bootstrap.ts` *(new)* — exports `runTeacherBootstrap(...)` + `BootstrapLogBuffer` (`append`, `getLog(runId)`, `clear(runId)`):
    - mirrors repo via `worktrees.ensureBareMirror` + temporary worktree + read-only `wall.createZone`
    - exposes `list_files`, `read_file`, `propose_campaign_config` tools on a `libfx` Teacher 1 session
    - streams `reasoning_delta`, `text_delta`, `tool_start`, `tool_end`, `bootstrap.stage`, `bootstrap.ready`, `bootstrap.error` to `LIVE` AND buffers into `BootstrapLogBuffer`
    - validates proposed YAML via `parseCampaignYaml`, records `usage.recorded`, dispatches `run.bootstrap_proposed` / `run.bootstrap_failed`.
  - `packages/control/src/engine/judge.ts` — evaluate `guards` against `metrics.extra` (set `guardsOk: 0` / `"regress"` naming violated guard) and record `secondaryMetrics` / `tertiaryMetrics`.
  - `packages/control/src/engine/scheduler.ts` — extend `ModelResolveRequest` with `specOverride?: M.ModelSpec`; support optional `kbToolsForRole` / `kbBriefForRole` / `onRecordVerdict` hooks in `CampaignEngineDeps` (so Wave 1 Worker B never edits `scheduler.ts`!); evaluate guards in `measureInterleaved`.
  - `packages/control/tests/advisors-bootstrap.test.ts` *(new)* — tests YAML parsing, multi-teacher fan-out + combiner + anti-loss + partial failure, guard violation rejection, and Teacher bootstrap happy path + retry + failure.

#### Worker B: `ctrl-compute-kb-providers` *(Items 4, 5, 8, 10, 11 backend — est. ~600 LOC)*
- **Owns:**
  - `packages/control/src/resources.ts` — update `computeRemainingResources`, `machineHasRemainingHeadroom`, `formatRequestedResources` for `resources.machines[]`; add `validateRunComputeAllocation`.
  - `packages/control/src/engine/kb-bridge.ts` *(new)* — exports `createKbBridge(kb)`:
    - `buildKbTools(ctx)` (`kb_search`, `kb_read`, `kb_write` with server-enforced `collectionId`, `runId`, `slot`, kind allowlist, data-not-instructions framing)
    - `buildRoleBriefSection(ctx)` (run briefing + lane/run recent notes; omits worker notes for `auditor`/`reviewer`)
    - `recordAttemptVerdict(...)`, `recordAdvisorOutcome(...)`, `recordResearchArtifact(...)` (best-effort try/catch, `slot: "records"`).
  - `packages/control/src/providers/store.ts` — add `updateProviderBaseUrl(id, baseUrl)` (runs `normalizeProviderBaseUrl` with `allowHttpLan = authKind === "local_http"`, preserves existing credentials); **keep `FORBIDDEN_UPD` intact in `updateProviderConfig()`**.
  - `packages/control/src/door/rest.ts` — add owner-session-only `PATCH /v1/providers/:providerId/endpoint` (gated by `isOwnerSessionAuth(auth)`, runs `assertSafeProviderUrl`, calls `store.updateProviderBaseUrl`, invalidates `providerModelCache`) + `GET /v1/runs/:runId/bootstrap/log` (reading `deps.getBootstrapLog`).
  - `packages/control/src/door/handlers.ts` — accept injected singleton `deps.kb`; wire `campaigns.create` (auto-create campaign KB collection + grants + hard compute pool check), `campaigns.dry_run` (full modelCheck across overrides/advisors + hard compute pool errors), `runs.start` (`kb.setRunScope` + verified briefing snapshot + `bootstrapping` initial status + compute validation), `runs.confirm_bootstrap`, `runs.retry_bootstrap`, `kb.item_get`, `kb.grants_list`, `kb.grant_create`, `kb.grant_revoke`, `kb.search` (empty query + rich hit fields), `toKbCol` (`itemCount`/`updatedAt`), `sanitizeResources` & `toRun` multi-machine, `plugins.list` (include `available[]` scanned from `pluginsDir` + `seededByDefault`), `plugins.install` (reject unknown/missing plugins with `VALIDATION_ERROR` instead of inserting fake `v1.0.0` rows), `plugins.set_enabled`.
  - `packages/control/src/server.ts` & `packages/control/src/runtime.ts` — instantiate singleton `KnowledgeStore` in `server.ts` and inject into Door + Runtime/Engine; update `resolveAttemptModel` for `specOverride`; wire `createAdvisorRunner`, `runTeacherBootstrap`, `BootstrapLogBuffer`, `createKbBridge`; update `selectMachineForDevice`, `explainNoMachine`, `runJob` (per-machine `limits` & `deviceIds`), and multi-machine lane execution across `resources.machines`.
  - `packages/control/tests/compute-kb-endpoint.test.ts` *(new)* — tests multi-machine headroom/validation, `mps`/`metal` alias, singleton KB invalidation, `campaigns.create` auto-collection + grants, `kb-bridge` isolation (agent cannot write cross-campaign or forge `slot: "records"`/`kind: "verdict"`), owner-session-only `PATCH /v1/providers/:id/endpoint` (403 for bearer tokens/MCP, 400 for SSRF URL, 200 for owner session), `plugins.install` unknown rejection & `plugins.set_enabled`.

#### Worker C: `ui-models-compute-campaign` *(Items 1, 2, 3, 4, 5, 6, 10-campaign UI — est. ~620 LOC)*
- **Owns:**
  - `packages/ui/src/app/ModelPicker.tsx` — shared reactive `useProviderModelsCache(providers)`, `CrossProviderModelBox` (composite `${providerId}\0${modelId}`, grouped by provider with `ProviderMark`), `Advisors` subsection (`Teacher 1`, `+ Add teacher`, `Combiner` when `>= 2` teachers defaulting to Teacher 1 with override/disable toggle, `Auditor`, `Strategist`, `Reviewer`), updated `countRoleOverrides`.
  - `packages/ui/src/app/ResourceAllocationPicker.tsx` — `multiMachine?: boolean` (default `false` so `Onboarding.tsx` stays untouched), `targetDevice?: string`, `+ Add machine` dropdown, per-machine cards with sliders/GPU selectors/remove button/device-pool match badge, multi-machine `sumClaims`, aggregate footer, and inline validation alert.
  - `packages/ui/src/app/CampaignsView.tsx` — fix `STANDARD_DEVICE_POOLS` (`mps` → `metal`), objective-first hillclimb layout (`Repository` + plain-English `Objective` primary; collapsed `Advanced (build, metrics & guards)` with build/run/check + primary/secondary/tertiary/guard metrics + git + editable paths), collapsed `Knowledge & briefing` fold (readable collections + briefing items/text), wire `multiMachine` + `targetDevice={draft.device}` and hard-disable Submit on pool mismatch, dynamic CTA (`"Build setup with Teacher"` vs. `"Launch campaign"`), serialize `models.advisors`, `resources.machines`, `objective`, `secondary_metrics`, `tertiary_metrics`, `guards`, `knowledge` in YAML and pass all attached `machineIds` to `campaigns.dry_run`.
  - `packages/ui/src/app/BootstrapView.tsx` *(new)* — Screen 2 (`status === "bootstrapping"`): hydrates `getBootstrapLog(runId)` + tails `subscribeRunLive(runId)`, coalesces `reasoning_delta` / `text_delta` into live streaming thinking/output blocks, shows `bootstrap.stage` pills + `tool_start`/`tool_end` rows + elapsed timer + model badge + Cancel/Switch model. Screen 3 (`status === "awaiting_confirmation"`): Teacher rationale, inspected files, editable build/run/check/metrics/guards/editable-paths form + sticky live `thermite.yaml` preview + collapsible Teacher thinking log + **Approve & Start Run** / **Ask Teacher to revise** / **Cancel**.
  - `packages/ui/src/app/RunView.tsx` — render `<BootstrapView />` when `run.status` is `"bootstrapping"` or `"awaiting_confirmation"`; update `buildModelPatch` & `topRolesN` for `advisors`; add scrollable max-height to model popover; update `readRunResources` for `machines[]`; add `Journal` tab querying run KB items (`kb.search` + `kb.item_get`) with writer filter & link to `#/knowledge`.
  - `packages/ui/src/app/ComputeView.tsx` — update `summarizePoolAllocation` for `r.resources.machines[]`.

#### Worker D: `ui-setup-tooltips-kb` *(Items 7, 8, 9, 10-kb-view, 11 UI — est. ~380 LOC)*
- **Owns:**
  - `packages/ui/src/app/ui.tsx` — remove `= "Value for this field."` default from `useForm.bind` (`help: string` required).
  - `packages/ui/src/app/SetupView.tsx` — supply specific, helpful copy for all 6 broken `[i]` tooltips (`:242,:243,:451,:453,:457,:537`); render `<M.PluginIcon iconKey={\`com.usethermite/${p.name}\`} size={32} />` on PluginsTab rows & UI plugin tabs; fix `SettingsShell` plugin tabs (`:702`) to pass `iconKey` when no custom icon is set; split PluginsTab cleanly into **Installed plugins** (Enable/Disable toggle + Uninstall + default-seeded badge) and **Available bundled plugins** (1-click Install); add inline **Edit endpoint** form on provider rows calling `Api.updateProviderEndpoint(id, baseUrl)` with validation/error feedback.
  - `packages/ui/src/app/Onboarding.tsx` — supply specific copy for all 4 broken `[i]` tooltips (`:180,:273,:275,:278`).
  - `packages/ui/src/app/KnowledgeView.tsx` — supply specific copy for all 8 broken `[i]` tooltips (`:426,:427,:429,:431,:451,:452,:453,:454`); show `itemCount` badges on collection rail; auto-list recent items via empty-query `kb.search` when a collection is selected; fetch full item body/versions via `kb.item_get` (removing 240-char truncation); add `Reads` / `Read by` grant management controls on campaign collections.
  - `packages/ui/src/App.tsx` — render `<M.PluginIcon>` for main sidebar plugin tabs without explicit icons (`:465-473`).
  - `packages/ui/src/portal/theme.css` — add `:root.light .plugin-icon` and `:root.dark .plugin-icon` overrides so manual theme toggle updates `PluginIcon`.
  - `plugins/net-wireguard/ui/client.mjs` — supply real `help` string for `label` field (`:13`).

---

### Wave 2 — Final Integration, Docs & Verification (1 verifier worker)

**Worker `integrator-verifier`**
- Merge all 4 Wave 1 branches, verify seamless wiring between `advisors.ts`/`bootstrap.ts`/`kb-bridge.ts`/`scheduler.ts`/`runtime.ts`.
- Run `npm run docs:generate` and update `docs/_site/` + `docs/v1-quickstart.md` in the same commit.
- Run full fast suite: `npm run check -- --all` (`typecheck`, `lint`, `check:public`, `check:design`, `test`, `build:ui`).
- Confirm existing security & runtime tests remain green: `door.test.ts` (MCP/delegated token `baseUrl` rejection), `providers-models.test.ts`, `kb.test.ts`, `runtime.test.ts`, `engine-e2e.test.ts`.
- Real Playwright browser verification at `1440px` & `390px` in **both Light and Dark mode** (manual theme toggle!) checking:
  - zero console errors, zero horizontal overflow
  - cross-provider model picker + multi-teacher + combiner UI
  - `+ Add machine` multi-machine compute allocation + GPU pool mismatch hard block
  - objective-first hillclimb form + live Teacher bootstrap thinking stream + confirmation screen
  - KnowledgeView collection counts, immediate listing, full reader, grants & RunView Journal tab
  - Setup Providers inline `baseUrl` editing
  - Setup Plugins Installed vs. Available, `<PluginIcon>` light/dark toggle, and **0 occurrences** of `"Value for this field."` anywhere in the app.

### Cut line if LOC bound is pressured
1. Defer live mid-run editing of `strategist`/`reviewer` inside `RunView`'s compact topbar popover first (keep full advisor controls in New Campaign & YAML).
2. Defer `KnowledgeView` grant-revocation UI modal (keep campaign-creation readable collection grants + auto-collection + full KB reader + engine read/write).
3. Never cut: cross-provider overrides, multi-teacher + combiner, hard device-pool validation (`metal`/`mps` fix), `+ Add machine`, objective-first hillclimb + live bootstrap/confirm screens, KB singleton + engine wiring, `[i]` tooltip fix, `PluginIcon` dark-mode fix, or owner-session-only `baseUrl` edit security boundary.

---

## 5. Checklist (Gate 6)

**M1. Core logic / contract**
- [x] Pure Sans-I/O tests pass in `< 1s`: advisor model precedence (`auditor`/`strategist`/`reviewer`/`combiner` → `teacher[0]` → `roles.advisor` → `default`), cross-provider switching, `deviceMatchesPool` (`metal`/`mps`/`mlx` & `vulkan`), `validateComputePoolMatch`, and `bootstrapping` → `awaiting_confirmation` → `running` transitions.
- [x] Unified `core/api` parity verified across REST, policy-filtered MCP, typed client, and CLI (`npm run docs:generate` clean).
- [x] Security invariants verified: `run_worker`/`run_advisor` remain `403 FORBIDDEN` on all Door routes; MCP & delegated tokens remain blocked from changing provider `baseUrl` (`door.test.ts` & `providers-models.test.ts` pass unchanged); `PATCH /v1/providers/:id/endpoint` enforces `isOwnerSessionAuth` + `assertSafeProviderUrl`.

**M2. Integration, UI & docs**
- [x] Engine integration tests cover multi-teacher parallel fan-out + combiner + anti-loss, Teacher bootstrap streaming + confirm/retry, guard metric violation rejection, multi-machine headroom/dispatch, and singleton `KnowledgeStore` read/write + `isScopeEmpty` invalidation.
- [x] Real browser check at `1440px` & `390px` in light & dark (manual toggle): all 11 items verified, zero console errors, zero overflow, zero `"Value for this field."` tooltips anywhere in `packages/ui/src/`.
- [x] Full checks pass: `npm run check -- --all` (`typecheck`, `lint`, `check:public`, `check:design`, `test`, `build:ui`) + `node scripts/checks/public.mjs --untracked` (`0` hits in changed files).
- [x] Docs (`docs/reference/api-mcp-cli.md`, `docs/v1-quickstart.md`) updated in the same commit.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Create a hillclimb campaign with only a repo + plain-English objective, attach 2+ machines, pick models from 2 different providers across Worker / Teacher 1 / Teacher 2 / Combiner, watch Teacher's live thinking stream on the building screen, confirm the generated config, and verify findings appear in the campaign's Knowledge Base.
- [ ] Edit a provider's custom URL endpoint in Setup without deleting/re-adding it.
- [ ] Check Plugins page Installed vs. Available sections, `PluginIcon` fingerprint avatars in both light and dark mode, and verify `[i]` tooltips across Setup, Knowledge, and Onboarding.

---

## 6. Owner Sign-Off (Gate 5 — Locked 2026-12-03)

1. **Combiner default when 2+ teachers are configured?** **Locked:** Auto-enable Combiner defaulting to Teacher 1's model when `teachers.length >= 2` (with option to override or disable).
2. **First-teacher bootstrap approval:** **Locked:** Show a live building screen streaming the Teacher model's thinking/log as it inspects the repo and builds the setup, followed by an editable confirmation screen before kicking off the run.
3. **Target device pool mismatch:** **Locked:** Hard-block campaign creation on mismatch so runs never start stuck waiting for unavailable hardware.
4. **Provider custom URL edit security:** Keep `baseUrl` blocked on `providers.update` / MCP (`autonomous_delegate`), and expose in-place editing via an owner-session-only `PATCH /v1/providers/:providerId/endpoint` route with SSRF checks and model-cache invalidation.

- **Owner Sign-Off:** `[x] Approved to build` — Owner · Date: `2026-12-03` · Ready for Wave 0 → Wave 1 (4-worker parallel swarm) → Wave 2 verification.

---

## 7. What the build changed

**Commits on `v1` (`51 files changed, 14462 insertions(+), 1140 deletions(-)` across `8689f81d^..3d6f89fd`, including full unit/integration tests and regenerated API docs):**
- `8689f81d` — Wave 0 contracts (`@thermite/core` advisor/multi-machine/bootstrap/KB schemas & state transitions, `@iammrduncan/magnesium` cross-provider `ModelCombobox`, empty-help `Field` guard, `:root.light`/`:root.dark` `.plugin-icon` variables, typed UI `api.ts`).
- `5d5ab0a5` — Wave 1A (`packages/control`: YAML extensions for `models.advisors`/`merged_by`/`resources.machines`/metrics/guards/knowledge, `engine/advisors.ts` parallel multi-teacher fan-out + combiner anti-loss synthesis, `engine/bootstrap.ts` read-only wall Teacher bootstrap + `BootstrapLogBuffer`, judge guard evaluation, `scheduler.ts` KB hooks, `advisors-bootstrap.test.ts`).
- `75bd773c` — Wave 1B (`packages/control`: multi-machine `resources.ts` headroom & pool validation, `engine/kb-bridge.ts` mediated agent KB tools & authoritative recording, singleton `KnowledgeStore` in `server.ts`/`runtime.ts`, owner-session-only `PATCH /v1/providers/:providerId/endpoint` + `GET /v1/runs/:runId/bootstrap/log`, Plugins catalog + `plugins.set_enabled` + unknown-source rejection, `compute-kb-endpoint.test.ts`).
- `5fd887f6` — Wave 1C (`packages/ui`: cross-provider multi-advisor `ModelPicker`, multi-machine `+ Add machine` `ResourceAllocationPicker`, objective-first `CampaignsView` with `metal` pool fix & hard-block validation, live streaming `BootstrapView` + confirmation screen, `RunView` Journal tab & scrollable model popover, `ComputeView` multi-machine allocation).
- `61cf2903` — Wave 1D (`packages/ui` & `plugins/net-wireguard`: removed `"Value for this field."` default from `useForm.bind`, fixed all 18 broken `[i]` tooltips, Installed vs. Available `PluginsTab` + `<M.PluginIcon>` across Setup/sidebar with manual light/dark CSS, `KnowledgeView` `itemCount`/auto-list/full `kb.item_get` reader/grants, `ProvidersTab` inline Edit endpoint).
- `aed79726` — Wave 2 integration & docs (wired `createAdvisorRunner`, `runTeacherBootstrap` + `BootstrapLogBuffer`, `createKbBridge`, `needsTeacherBootstrap`, `guards`/`secondaryMetrics`/`tertiaryMetrics`, end-to-end runtime bootstrap + singleton KB test, regenerated `docs/reference/api-mcp-cli.md` with 45 `CORE_ACTIONS`, updated `docs/v1-quickstart.md`).
- `3d6f89fd` — Wave 2 polish from browser screenshot review (`capitalizeStatus` humanizes underscores, `formatRunSidebarWord` shortens `awaiting_confirmation` → `confirm` and `bootstrapping` → `setup`, active sort rank `0` for bootstrap states, advisor branch in `packages/runner/tests/runtime.test.ts`).

**Verification (`3d6f89fd`):**
- `npm run check -- --all`: `check: ok in 43.99s` (`typecheck`: 17/17 configs, `lint`: 0 errors, `check:public`: 1020 tracked files / 0 hits, `check:design`: ok, `test`: **330/330 pass, 0 fail**, `build:ui`: 2519 modules).
- `node --experimental-strip-types scripts/generate-api-docs.mjs --check`: `api-docs: ok`.
- Headless Playwright verification at `1440px` and `390px` in both Light and Dark mode (via the UI manual theme toggle): **0 console errors, 0 uncaught page errors, 0 HTTP 5xx, 0 horizontal overflow, 0 occurrences of `"Value for this field."`** across New Campaign, Run Bootstrapping, Run Confirmation, Run Active/Journal, Knowledge, Setup (Providers, Plugins, Connectivity, Access tokens), and Onboarding; verified `<PluginIcon>` light/dark palette switch (`--c0` `#eaf4ff` Light → `#1b2f46` Dark) and all security invariants (`403 FORBIDDEN` for `run_worker`/`run_advisor`, `baseUrl` blocked on `providers.update`/MCP).
