# Zero-SSH Runner Artifact Plugins, Two-Phase Runtime Guidance & Thermy Plugin Tool Parity

**Track:** `Phase / Architecture` *(Live runner `artifactPlugins` management via `CORE_ACTIONS` + `join` auto-wiring, `$campaign-setup` two-phase `dockerfile_inline` guidance, and safe plugin-agnostic Thermy tool exposure — guided by **"Tight Truth, Loose Flow"** and **"Simplicity > Complexity"**)*  
**Status:** `Completed (Archived — Gate 6 Closed)` *(archived `2026-12-30`)*
**Intake (Gate 1):** Owner live-workflow friction (`2026-12-30`): enabling an artifact provider plugin on Control (`machinelearning-models`) leaves already-enrolled runners advertising `artifactProviders: []` with no UI/API/CLI way to enable it without SSHing in to edit `runner.json`; `join.sh` stages runner plugins on disk without wiring `artifactPlugins`; Thermy lacked both `$campaign-setup` guidance to package toolchains via Phase-1 `runtime.dockerfile_inline` and Door tool exposure to inspect/stage artifacts via enabled plugins. Refines `REQ-072`, `REQ-123`, `REQ-141`, `REQ-153`, `REQ-183` · Proposes provisional **`REQ-193`–`REQ-195`** in [`requirements.md`](../../requirements.md) *(next free IDs after `REQ-186`–`REQ-192`)* · Wave / Goal **`v1.0.0-alpha.4` Artifact & Guided Setup Flow**  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/_completed/runner-artifact-plugins-and-thermy-staging/`](../../mockups/_completed/runner-artifact-plugins-and-thermy-staging/) *(commit-pinned real-app `mockup.json` + `ui.patch` + `mock.tsx` pinned to `baseCommit = 4a1a113c`, previewed via `npm run ui:mockup` at `1440px` & `390px` in Light & Dark)* · **LOC bound:** `<= 780` prod LOC (`W1 Runner Artifact Plugins & Join Wiring <= 440`, `W2 Thermy $campaign-setup Two-Phase Runtime Guidance <= 40`, `W3 Safe Dynamic Plugin Tool Exposure in Thermy <= 300`) + `<= 650` test LOC  
**Verified `v1/alpha.4` Baseline (`HEAD 4a1a113c`):** `CORE_ACTIONS = 95` (`→ 96` with `machines.set_artifact_plugins`) · `CONTROL_TABLES = 32` · `PLUGIN_UI_SLOTS = 14` · `BUNDLED_PLUGINS = 6` · **Deployment impact:** **Core + Control + Runner + CLI + UI + bundled `thermy` + `plugins/machinelearning-models`** (`+1` `CORE_ACTIONS`, `0` SQL migrations, `0` new `PLUGIN_UI_SLOTS`, `0` new runtime npm deps, `plugin-breaks.json: []`).

- **Zero-SSH Runner Artifact Plugins (`W1`, `REQ-193`):**
  - Add one Core action `machines.set_artifact_plugins` (`PATCH /v1/machines/:machineId/artifact-plugins`, `compute:manage`) backed by synchronous runner `artifact_op: "set_artifact_plugins"` that hot-loads/unloads runner-installed artifact providers live over NATS (zero `systemd` restart, atomic `runner.json` persistence, fail-closed `404` for uninstalled plugins, `409` on active mounts or pre-alpha.4 runners needing `join.sh --upgrade`, `403` when locked by host policy `lockArtifactPlugins: true`).
  - Surface runner-installed `availableArtifactProviders` and `artifactPluginsLocked` additively on `MachineRuntimeCapabilities`, wire repeatable `--artifact-plugin <slug>` into `thermite join` and `join.sh`, and return generic `recommendedArtifactPlugins` from `machines.enroll` so newly joined runners automatically enable Control's active artifact plugins when present on disk (`0` overhead when disabled).
  - Add inline artifact-provider toggles inside existing **Compute › Machine Detail** (`#/compute/:machineId`, Section 3 **Runtime Storage & Caches**) and replace `machinelearning-models`'s misleading *"No ML models cached yet"* empty text with a calm `Enable on <machine>` callout when the runner-side provider is disabled.
- **Two-Phase Runtime Guidance in `$campaign-setup` (`W2`, `REQ-194`):**
  - Teach Thermy's bundled `$campaign-setup` playbook (and `surface=campaign_setup` Soul hint) to package compilers, toolchains, and build dependencies via **Phase 1 online `runtime.dockerfile_inline`** (building a content-addressed offline `--network=none` container image with zero host edits), reserving `runtime.mounts[]` for multi-GB reusable assets (weights/datasets) and never emitting host-only mounts absent from `machines.get`.
- **Safe Dynamic Plugin Tool Exposure in Thermy (`W3`, `REQ-195`):**
  - Wire `resolveInstalledPluginPrefixes` into `createThermyDoorBridge`, expose read-only (`mcp.readOnly === true`) actions from enabled non-core plugins automatically (subject to `callerGrant ∩ thermyGrant`), and expose mutating plugin actions only when their `ActionDef` explicitly opts in via additive `thermy: { exposed: true, mandatoryHold?: boolean }` (default-deny for non-opted-in plugins; `plugins/machinelearning-models` opts in `ml.models.{pin,unpin,prewarm,verify,prune,scan}` under `ask`/`auto`/`yolo`).
  - Hot-sync newly enabled/disabled plugin tools into `fxbot-bridge/server.js` via `fx.tool(...)` + `offered: () => doorBridge.hasAction(...)` with zero Control restart, while preserving the strict read-only positive allowlist for autonomous background briefings.

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core (`packages/core`, `packages/control`, `packages/runner`, `packages/cli`, `packages/ui`, `join.sh`) + bundled Core plugin `thermy` + opt-in metadata/UI inside `plugins/machinelearning-models`** — strictly maintaining zero hardcoded optional plugin names in Core (`AGENTS.md` Tenet #3, Red Line #7).

| Concern | Placement | Workstream | Rationale (Gate 3) |
| --- | --- | :---: | --- |
| `MachineArtifactOpKind` `"set_artifact_plugins"`, `MachineRuntimeCapabilities` (`availableArtifactProviders`, `artifactPluginsLocked`), `machines.set_artifact_plugins` `ActionDef`, `ActionDef.thermy` opt-in metadata, and `machines.enroll` `recommendedArtifactPlugins` | **Core (`packages/core/src/{api,machine,plugin}/`)** | **W1 + W3** | Domain-agnostic runner artifact-provider lifecycle and Door action metadata apply to every artifact plugin (`machinelearning-models`, future `artifact-s3`/`gcs`/`oci`), not just ML models. |
| Control handler/runtime dispatch for `machines.set_artifact_plugins`, `machines.enroll` `recommendedArtifactPlugins` derived from loaded `plugin.json` manifests (`category: "artifacts"` / `provides: ["artifact_provider"]`), and dynamic Door action change callback | **Core (`packages/control/src/{door/handlers,runtime}.ts`)** | **W1 + W3** | Single-writer Control coordinates NATS `artifact_op` RPCs and plugin registry state; zero plugin-name hardcoding. |
| Runner boot-time `discoverInstalledArtifactPlugins`, live hot-load/unload `runArtifactOp("set_artifact_plugins")`, authoritative `runtimePolicy.artifactPlugins` persistence, `joinMachine` `--artifact-plugin` + `recommendedArtifactPlugins` auto-enable | **Core (`packages/runner/src/{runtime,runtime-provisioner,worker,join}.ts`, `packages/cli/src/ergonomic.ts`, `join.sh`)** | **W1** | Runner already owns `loadRunnerArtifactPlugin`, `persistRuntimePolicy`, and `set_storage_target`; mirrors that exact vetted path. |
| Inline artifact-provider toggles inside existing Section 3 of `MachineDetailView.tsx` (`0` new slots, `0` hardcoded plugin names) | **Core UI (`packages/ui/src/app/MachineDetailView.tsx`, `packages/ui/src/mockup/mock-control.ts`)** | **W1** | Extends the existing **Runtime Storage & Caches** panel where `Providers:` is already displayed. |
| `$campaign-setup` playbook & `soul.ts` two-phase `dockerfile_inline` vs `runtime.mounts` guidance; `door-bridge.ts` + `fxbot-bridge/server.js` generic plugin tool exposure & live hot-sync | **Bundled Core Plugin (`packages/control/src/plugins/thermy/`)** | **W2 + W3** | Conversational setup guidance and Thermy's in-process Door bridge live exclusively inside bundled `thermy`. |
| `"category": "artifacts"` / `"provides": ["artifact_provider"]` in `plugin.json`, `thermy: { exposed: true }` on `ml.models.*` write/manage actions, and honest "Provider not enabled on `<machine>`" callout + 1-click enable in `compute.machine.detail` & `compute.machine.summary` | **Optional Plugin (`plugins/machinelearning-models/`)** | **W1 + W3** | ML-specific metadata, opt-in Thermy tool exposure, and ML Models UI copy belong strictly inside `plugins/machinelearning-models/`. |

- **Smallest `PluginApi` hook needed:** Additive optional metadata field `thermy?: Readonly<{ exposed?: boolean; mandatoryHold?: boolean }>` on `ActionDef` (`packages/core/src/api/types.ts`) and `"set_artifact_plugins"` on `MachineArtifactOpKind` (`packages/core/src/plugin/types.ts`). Zero breaking changes (`plugin-breaks.json: []`), `PLUGIN_UI_SLOTS` stays `14`.
- **Idle cost when disabled:** `0` processes, `0` timers, `0` DB tables, `0` UI bytes. When no artifact plugins are enabled on Control, `recommendedArtifactPlugins` is empty, `MachineDetailView` hides the provider toggles when nothing is available, and `Thermy` exposes `0` artifact tools.

---

## 1. Research & prior art (Gate 2)

### 1.1 Codebase Forensics (`HEAD 523395b3`)

Live telemetry from a guided `goal` campaign draft targeting a CPU container runner exposed **four interacting gaps**:

1. **`join.sh` stages runner artifact plugins, yet nothing enables them (`join.sh:930-937`, `packages/runner/src/join.ts:58,357`, `packages/cli/src/ergonomic.ts:621-740`):**
   - `join.sh` copies every `plugins/*` declaring `extensions["com.usethermite"].runner` (including `machinelearning-models`) into the thin runner bundle.
   - `joinMachine` (`join.ts:58`) already accepts `artifactPluginSlugs?: readonly string[]`, yet `packages/cli/src/ergonomic.ts` and `join.sh` only wire `--device-plugin` — zero CLI or `join.sh` path ever populates `artifactPlugins` in `runner.json`.
   - `bootRunnerDaemon` (`packages/runner/src/runtime.ts:716-718`) loads only slugs listed in `cfg.artifactPlugins` or `runtimePolicy.artifactPlugins`. Worse, it merges them via `new Set([...(cfg.artifactPlugins ?? []), ...(effectivePolicy?.artifactPlugins ?? [])])`, which would silently resurrect any plugin removed via `runtimePolicy` if it also existed at top-level `cfg.artifactPlugins`!
   - Control exposes `machines.set_artifact_storage` (`PATCH /v1/machines/:machineId/artifact-storage`) over synchronous NATS `artifact_op`, but has **no equivalent action** to manage `artifactPlugins` on an enrolled runner without SSH.
   - Meanwhile, `plugins/machinelearning-models/ui/client.mjs:1697-1708` (`compute.machine.detail`) never checks `machine.runtimeCapabilities.artifactProviders`, displaying *"No ML models cached on `<machine>` yet. Pre-warm weights from the Models catalog or let a run stage them on demand."* even when the runner cannot stage anything!

2. **Thermy painted itself into a manual host-mount corner instead of using Phase 1 `runtime.dockerfile_inline` (`packages/control/src/plugins/thermy/skills/campaign-setup/SKILL.md`):**
   - The target container runner reported `containerEngine: "podman"`, `allowDockerfileBuild: true`, `imagePolicyMode: "any"`, `requireDigestPin: false`.
   - Thermite's two-phase container lifecycle (`docs/how-to/configure-runtimes-and-artifacts.md`) runs **Phase 1 online `prepare_runtime`** (zero secrets, zero GPUs) to build `runtime.dockerfile_inline` into a content-addressed digest (`localhost/thermite-rt:<hash16>`), then executes **Phase 2 strictly offline (`--network=none --read-only`)**.
   - `$campaign-setup` had zero guidance contrasting `runtime.dockerfile_inline` (ideal for compilers/toolchains/SDKs verified by SHA-256 at build time) vs. `runtime.mounts[]` (intended for multi-GB reusable assets like ML weights/datasets), so Thermy wrote a host-only `runtime.mounts[]` entry without `provider:` or `source:` that immediately failed dry-run readiness.

3. **Thermy cannot inspect or stage plugin-managed artifacts even when enabled (`packages/control/src/plugins/thermy/src/door-bridge.ts:55-73,354-375,459-465`, `packages/control/src/plugins/thermy/src/index.ts:779`, `fxbot-bridge/server.js:44-74`):**
   - `THERMY_BASE_CAPABILITIES` allowlists only core capabilities + bundled `dashboards:read`, `notebooks:read`, `web:read`, `web:search`, and explicitly strips `plugin:*`.
   - `index.ts:779` instantiates `createThermyDoorBridge({ door, now, isOfflineMode })` without passing `resolveInstalledPluginPrefixes`.
   - `fxbot-bridge/server.js:44` calls `handoff.doorBridge.buildTools()` once at startup; enabling a plugin at runtime never adds its actions to Thermy without restarting Control, even though `@iammrduncan/fxbot-sdk`'s `fx.tool(...)` already supports live registration (`if (plugin.loaded === loaded) onChange()`).

### 1.2 Engineering Principles Applied ("Tight Truth, Loose Flow; Simplicity > Complexity")

- **Tight truth:**
  - Runners NEVER download or execute arbitrary code sent by Control: `set_artifact_plugins` loads strictly from plugins already installed on the runner's local disk (`404 NOT_FOUND` otherwise), honors `lockArtifactPlugins: true` (`403 FORBIDDEN`), and refuses swaps while active jobs hold mounts (`409 CONFLICT`).
  - Thermy's plugin exposure stays default-deny for mutations: only `mcp.readOnly === true` plugin actions auto-expose; mutating plugin actions require explicit `thermy: { exposed: true }` opt-in on their `ActionDef`, always intersect with `callerGrant`, pass through `ask`/`auto`/`yolo` (or mandatory per-call hold), and remain 100% blocked in autonomous background briefings.
- **Loose flow:**
  - Enabling an artifact plugin on Control + clicking once in **Compute › Machine Detail** (or joining a fresh runner) works immediately with zero SSH and zero daemon restarts.
  - Compilers/toolchains in Guided Studio work out of the box via `runtime.dockerfile_inline` without forcing operators through artifact-plugin configuration first.

---

## 2. Key takeaways

1. **Mirror `machines.set_artifact_storage` for `machines.set_artifact_plugins`:** Reuses the exact `artifact_op` NATS job channel, `waitForJobResult`, `persistRuntimePolicy`, `409`/`403` guards, and immediate heartbeat sync — zero new NATS subjects, zero SQL migrations.
2. **Treat `runtimePolicy.artifactPlugins` as authoritative when present:** Prevents removed plugins from resurrecting on restart if they were originally written to top-level `cfg.artifactPlugins`.
3. **Keep Core 100% plugin-agnostic:** Both Control (`recommendedArtifactPlugins` via `plugin.json` `provides`/`category`) and Thermy (`mcp.readOnly` + `ActionDef.thermy.exposed`) work generically for any future artifact or extension plugin without naming `"machinelearning-models"` anywhere in Core or bundled `thermy`.
4. **Live tool sync in `fxbot-bridge/server.js` is ~15 lines:** Calling `syncDoorTools()` on `registerPluginActions` / `unregisterPluginActions` + `offered: () => doorBridge.hasAction(actionName)` makes enabling/disabling plugins reflect in Thermy immediately.

---

## 3. Contract, UX & implementation

### 3.1 `core/api` actions & `PolicyGrant` (Gate 3 — Surface Parity)

| `ActionDef` | HTTP Route | `PolicyGrant` capability | Idempotent? | Notes |
| --- | --- | --- | :---: | --- |
| **`machines.set_artifact_plugins`** *(new — `CORE_ACTIONS` `95 → 96`)* | `PATCH /v1/machines/:machineId/artifact-plugins` | `compute:manage` | Yes | Replaces enabled runner-side artifact provider slugs live via synchronous `artifact_op: "set_artifact_plugins"` (`30s` timeout). Validates slugs (`PLUGIN_NAME_RE`, max `16`). Rejects `offline`/`retired` (`409`), active jobs (`409`), host-locked policy (`403`), uninstalled plugin on runner (`404`), and older pre-alpha.4 runners (`409` with `join.sh --upgrade` guidance). |
| `machines.enroll` *(additive output)* | `POST /v1/machines/enroll` | *(join token)* | No | Additive optional output `recommendedArtifactPlugins?: string[]` (enabled Control plugins declaring runner artifact provider capability). |
| `machines.list` / `machines.get` *(additive output)* | `GET /v1/machines[/:machineId]` | `compute:read` | Yes | `MachineRuntimeCapabilitiesSchema` adds optional `availableArtifactProviders?: string[]` and `artifactPluginsLocked?: boolean` (with depth-3 `.describe(...)`). |

- **Agent wall check:** Internal `run_worker` and `run_advisor` principals stay structurally denied (`403 FORBIDDEN`) across Door, REST, MCP, and plugin endpoints. `machines.set_artifact_plugins` emits standard `thermite_audit` entries; when exposed to Thermy, it obeys `callerGrant ∩ thermyGrant` (`compute:manage`) plus mandatory per-call human approval (`THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS` — see Open Question #3).

### 3.2 Workstream Specifications

#### W1 — Zero-SSH Runner Artifact Plugins (`REQ-193`)
1. **Core (`packages/core/src/{plugin/types,machine/types,api/actions}.ts`):**
   - Widen `MachineArtifactOpKind` with `"set_artifact_plugins"`.
   - Add optional `availableArtifactProviders?: readonly string[]` and `artifactPluginsLocked?: boolean` to `MachineRuntimeCapabilities` & `MachineRuntimeCapabilitiesSchema` (with depth-3 `.describe()`).
   - Register `machines.set_artifact_plugins` in `CORE_ACTIONS` (with scope/CLI path `thermite machines set-artifact-plugins` and depth-3 `.describe()`).
   - Add optional `recommendedArtifactPlugins?: string[]` to `machines.enroll` output schema.
2. **Runner (`packages/runner/src/{runtime,runtime-provisioner,worker,join}.ts`):**
   - Add `lockArtifactPlugins?: boolean` to `RunnerRuntimePolicy` and `parseRunnerConfig`.
   - Add `discoverInstalledArtifactPlugins(env)` scanning bundled/configured `plugins/*/plugin.json` for manifests declaring `extensions["com.usethermite"].runner` AND (`category === "artifacts"` or `provides?.includes("artifact_provider")`) — never importing arbitrary directories without manifest match.
   - Update `bootRunnerDaemon` (`runtime.ts:716`): use `effectivePolicy?.artifactPlugins ?? cfg.artifactPlugins ?? []` (so `runtimePolicy.artifactPlugins: []` stays empty across restarts), pass `availableArtifactProviders` and `loadArtifactProvider: (slug) => loadRunnerArtifactPlugin(slug, ...)` into `createRunnerWorker` → `createRuntimeProvisioner`, and update `persistRuntimePolicy` to delete legacy top-level `artifactPlugins` whenever `nextPolicy.artifactPlugins !== undefined`.
   - Update `runtime-provisioner.ts`:
     - Store `providers` in a mutable array rebuilt atomically during `runArtifactOp({ op: "set_artifact_plugins" })`.
     - `getCapabilities()` emits `artifactProviders`, `availableArtifactProviders`, and `artifactPluginsLocked: currentPolicy.lockArtifactStorage === true ? ...` → specifically `currentPolicy.lockArtifactPlugins === true`.
     - `runArtifactOp("set_artifact_plugins")`: enforce `lockArtifactPlugins` (`403 FORBIDDEN`), `activeRefs.size > 0` (`409 CONFLICT`), slug validation (`400 INVALID_INPUT`), local disk load via `loadArtifactProvider` (`404 NOT_FOUND` if missing), atomic `persistPolicy`, live provider swap + `refreshArtifacts(true)`, and return `{ ok: true, artifactPlugins, previousArtifactPlugins, availableArtifactProviders, artifacts }`.
   - Update `worker.ts`: on successful `set_artifact_plugins`, immediately call `emitHeartbeat()` so Control reflects the new providers and cached volumes without waiting 5s.
   - Update `join.ts`: accept explicit `artifactPluginSlugs` + optional `noArtifactPlugins?: boolean`; when `artifactPluginSlugs` is not explicitly provided and `!noArtifactPlugins`, intersect `en.recommendedArtifactPlugins` with `discoverInstalledArtifactPlugins(env)` and persist them into `runner.json`.
3. **CLI & `join.sh` (`packages/cli/src/ergonomic.ts`, `join.sh`):**
   - Add repeatable `--artifact-plugin <slug>` (and `--no-artifact-plugins`) to `thermite join` / `pair` and `join.sh` (including `--dry-run` output), matching `--device-plugin`.
4. **Control (`packages/control/src/{door/handlers,runtime}.ts`):**
   - Implement `setMachineArtifactPlugins` in `runtime.ts` (mirroring `setMachineArtifactStorage` lines `3436-3540`), mapping runner unknown-op errors cleanly to `409 CONFLICT` with a `join.sh --upgrade` hint, and updating `MachineState` via `machine.heartbeat` on success.
   - In `machines.enroll`, derive `recommendedArtifactPlugins` from currently loaded plugins whose manifest declares `runner` AND (`category === "artifacts"` or `provides?.includes("artifact_provider")`).
5. **UI & `plugins/machinelearning-models` (`packages/ui/src/app/MachineDetailView.tsx`, `packages/ui/src/mockup/mock-control.ts`, `plugins/machinelearning-models/{plugin.json,ui/client.mjs}`):**
   - Add `"category": "artifacts"` and `"provides": ["artifact_provider"]` to `plugins/machinelearning-models/plugin.json`.
   - In `MachineDetailView.tsx` Section 3 (**Runtime Storage & Caches**): add a compact **Artifact providers** hairline row/toggle list when `availableArtifactProviders.length > 0 || artifactProviders.length > 0` (showing `Locked by host` when `artifactPluginsLocked`, disabled while active jobs run or machine offline, calling `machines.set_artifact_plugins`).
   - In `plugins/machinelearning-models/ui/client.mjs`:
     - `MlMachineDetailSlot`: detect `providerEnabled = (machine?.runtimeCapabilities?.artifactProviders ?? []).includes(PLUGIN_NAME)`. When `!providerEnabled`, render a flat-hairline `M.Callout tone="needs"` explaining that `machinelearning-models` is not enabled on this runner with a 1-click **`Enable on <machineName>`** button calling `machines.set_artifact_plugins` (preserving any other enabled providers) — or actionable error callout if the runner needs `join.sh --upgrade` or is locked.
     - `MlMachineSummarySlot`: display `"Provider off"` when `!providerEnabled` and `mlArtifacts.length === 0`.

#### W2 — Two-Phase Runtime Guidance in `$campaign-setup` (`REQ-194`)
- Update `packages/control/src/plugins/thermy/skills/campaign-setup/SKILL.md` and `packages/control/src/plugins/thermy/src/soul.ts`:
  - Add explicit **Runtime & artifact packaging** guidance:
    - On container runners with `allowDockerfileBuild: true`, prefer **`runtime.dockerfile_inline`** (or repo `runtime.dockerfile`) to download, SHA-256-verify, and install compilers, toolchains, or SDKs during Phase 1 online `prepare_runtime` — Phase 2 worker/Judge execution is strictly offline (`--network=none --read-only`) against the content-addressed image with zero SSH or `runner.json` edits.
    - Use **`runtime.mounts[]`** (with `provider:` + `source:` + `digest:`) for multi-GB reusable assets (model weights, large datasets). Never invent host-only `runtime.mounts[]` (without `provider:`/`source:`) unless `thermite_machines_get` already lists that artifact on the target machine.
    - When staging a reusable artifact on a machine missing the needed `artifactProviders` entry, check `availableArtifactProviders` and offer to enable it via `thermite_machines_set_artifact_plugins` (or note `join.sh --upgrade` for older runners).

#### W3 — Safe Dynamic Plugin Tool Exposure in Thermy (`REQ-195`)
- **Core `ActionDef` metadata (`packages/core/src/api/types.ts`):**
  - Add optional `thermy?: Readonly<{ exposed?: boolean; mandatoryHold?: boolean }>` to `ActionDef`.
- **Thermy `door-bridge.ts` & `index.ts`:**
  - Wire `resolveInstalledPluginPrefixes` from Control's `PluginHost` into `createThermyPlugin` → `createThermyDoorBridge`.
  - Update `isActionExposedToThermy(action, baseGrant, nowMs, installedPluginPrefixes)` and `intersectPolicyGrants(...)`:
    - Keep hard structural blocks: never expose `thermy:*`, `tokens:manage`, `settings:write`, `plugins:manage`, `terminal:input`, or `THERMY_EXCLUDED_ACTIONS`.
    - For non-core, non-bundled plugin actions (where capability prefix is in `installedPluginPrefixes` and not in `CORE_CAPABILITY_PREFIXES ∪ CORE_BUNDLED_PLUGIN_PREFIX_SET`):
      - Expose automatically when `action.mcp?.readOnly === true` (read-only inspection).
      - Expose mutating plugin actions **only** when `action.thermy?.exposed === true` (explicit plugin opt-in; default-deny!).
      - Intersect cleanly against `callerGrant` using `checkPolicyAccess(callerGrant, action.capability, nowMs, { installedPluginPrefixes })` so a caller holding `"*"` (`owner`) or `"plugin:*"` (`autonomous_delegate`) or explicit `"<plugin>:<verb>"` passes, while `viewer`/`operator` without that plugin capability fails closed (`403 FORBIDDEN`).
    - Honor `action.thermy?.mandatoryHold === true` in `preflightTool` identically to `THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS` (and add `"machines.set_artifact_plugins"` per Open Question #3).
    - Keep `isToolAllowedForAutonomousTurn` strictly unchanged (only `mcp.readOnly === true` non-`web.*`, non-`thermy.*` tools allowed in background briefings; zero mutations!).
- **Live tool sync in `fxbot-bridge/server.js` & Control `runtime.ts`:**
  - Extract `registerDoorTools()` helper inside `fxbot-bridge/server.js` that registers any new `handoff.doorBridge.buildTools()` entry via `fx.tool(...)` with `offered: () => (isWebTool ? !handoff.isOfflineMode?.() : true) && handoff.doorBridge.hasAction(tool.actionName)` (guarding `seen` so re-syncing is idempotent).
  - Expose `syncDoorTools()` on the bridge handle and invoke it from Control `runtime.ts` whenever `registerPluginActions` / `unregisterPluginActions` runs, so installing/enabling/disabling a plugin updates Thermy's live tool catalog immediately with `0` Control restart.
- **Opt-in in `plugins/machinelearning-models/src/actions.ts`:**
  - Mark `ml.models.{pin,unpin,prewarm,verify,prune,scan}` with `thermy: { exposed: true }` (`ml.models.{list,get,resolve}` already have `mcp: { readOnly: true }` and auto-expose when enabled).

### 3.3 UX & IA check (Gate 4)

- **Nav / plugin slot:** Existing Core **Compute › Machine Detail** (`#/compute/:machineId`, Section 3 **Runtime Storage & Caches**) + existing `compute.machine.detail` & `compute.machine.summary` slots in `plugins/machinelearning-models`. Zero new nav items, zero new plugin UI slots (`PLUGIN_UI_SLOTS = 14`).
- **Clutter & subtraction:**
  - **Subtracted:** Removes the misleading *"No ML models cached on `<machine>` yet"* dead-end message when the runner lacks the provider; removes manual SSH/`runner.json` friction.
  - **Added:** One compact hairline **Artifact providers** row inside Section 3 (hidden completely — `0` DOM — when no runner artifact plugins are available/enabled) and one flat-hairline `M.Callout tone="needs"` + **Enable on `<machine>`** button inside `ML Models & Cache` only when the provider is off.
  - **Left-border rule:** Zero colored or thick left borders on static callouts or rows (uniform `1px` semantic hairline + `6px` `M.Dot`/`M.Status` only).
- **One home, one word:** Machine-level artifact provider configuration lives in **Compute › Machine Detail** (`#/compute/:machineId`) and uses the single term **Artifact providers**; `ML Models & Cache` links/delegates to the exact same `machines.set_artifact_plugins` action.
- **Empty, dense, and error states:**
  - *No artifact plugins installed/enabled:* `Artifact providers` toggle row hides completely (`0` DOM).
  - *Provider off on runner:* `ML Models & Cache` shows calm `needs` callout with 1-click **Enable on `<machine>`**; `Rescan`/`Prune` stay disabled until enabled.
  - *Error states:* `409` active jobs → inline `M.Callout tone="needs"` (*"Active jobs hold artifact mounts — retry once idle"*); `403` host-locked → `Locked by host` indicator + clear callout; `409` older runner → actionable `join.sh --upgrade` command; `404` missing on disk → clear reinstall/upgrade hint.
- **Gate 4 real-app mockup:** Before Gate 5 sign-off, author commit-pinned `docs/plan/v1/mockups/_completed/runner-artifact-plugins-and-thermy-staging/{mockup.json,ui.patch,mock.tsx}` via `npm run ui:mockup:patch` covering `#/compute/:machineId` across `Provider off`, `Provider enabled`, `Active jobs (409)`, `Locked by host (403)`, and `Older runner upgrade required` states at `1440px` & `390px` in Light & Dark.

### 3.4 Files, schema & cut line

| Package / path | Change | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/{api/types,api/actions,machine/types,plugin/types}.ts` | `machines.set_artifact_plugins` `ActionDef`, `ActionDef.thermy`, `"set_artifact_plugins"` op, `availableArtifactProviders`/`artifactPluginsLocked`, `recommendedArtifactPlugins` | `~95` |
| `packages/runner/src/{runtime,runtime-provisioner,worker,join}.ts`, `packages/cli/src/ergonomic.ts`, `join.sh` | Boot discovery, live hot-load/unload `set_artifact_plugins`, authoritative `runtimePolicy.artifactPlugins` persistence, `--artifact-plugin` + enroll auto-enable | `~210` |
| `packages/control/src/{door/handlers,runtime}.ts` | `setMachineArtifactPlugins` RPC + heartbeat sync, `recommendedArtifactPlugins` on `machines.enroll`, dynamic `onPluginActionsChanged` hook | `~115` |
| `packages/ui/src/app/MachineDetailView.tsx`, `packages/ui/src/mockup/mock-control.ts` | Inline **Artifact providers** toggles in Section 3 + mockup parity | `~85` |
| `plugins/machinelearning-models/{plugin.json,src/actions.ts,ui/client.mjs}` | Manifest `category`/`provides`, `thermy: { exposed: true }`, honest disabled-provider callout + 1-click enable | `~85` |
| `packages/control/src/plugins/thermy/{skills/campaign-setup/SKILL.md,src/soul.ts,src/door-bridge.ts,src/index.ts,fxbot-bridge/server.js}` | Two-phase `dockerfile_inline` guidance, generic read-only + opted-in mutating plugin tool exposure, live `syncDoorTools()` | `~190` |
| Tests (`packages/{core,control,runner,cli,ui}/tests/*`, `plugins/machinelearning-models/tests/*`) | Unit, PGlite/NATS integration, runner hot-load/restart, CLI/join, UI, and Thermy security/grant-intersection tests | `~650` |

- **Schema / migrations:** `None` (`CONTROL_TABLES = 32`, `0` SQL migrations).
- **Not in this phase:**
  - Remote installation of arbitrary runner plugin code over NATS (runners strictly load plugins already installed on disk via `join.sh` / package install).
  - Adding a generic HTTP artifact uploader into Control's PostgreSQL/disk attempt-artifact store (`runtime.dockerfile_inline` + runner-side SHA-256 `runtime.mounts` remain the two clean staging paths).
  - Enabling mutating actions for `compute-ssh`, `compute-runpod`, `p2p-webrtc`, or `net-wireguard` in Thermy (only read-only actions auto-expose; mutating opt-in is scoped strictly to `machinelearning-models` in this phase).
- **Cut order if LOC bound is pressured:** Drop `machines.enroll` `recommendedArtifactPlugins` auto-enable first (keep `--artifact-plugin` + live `machines.set_artifact_plugins` + 1-click UI); **never** cut live `machines.set_artifact_plugins`, `$campaign-setup` `dockerfile_inline` guidance, or Thermy's `callerGrant ∩ thermyGrant` plugin-tool security boundary.

### 3.5 Docs, Screenshots & Registries Impact

| Surface | Impact |
| --- | --- |
| **Canonical Guides (`docs/`)** | Update [`docs/how-to/configure-runtimes-and-artifacts.md`](../../../../how-to/configure-runtimes-and-artifacts.md) (document live UI/CLI `machines.set_artifact_plugins`, `lockArtifactPlugins`, and `dockerfile_inline` vs `runtime.mounts` guidance), [`docs/how-to/add-a-runner.md`](../../../../how-to/add-a-runner.md) (`--artifact-plugin` & enroll auto-enable), [`docs/how-to/use-thermy-and-pages.md`](../../../../how-to/use-thermy-and-pages.md) (Thermy plugin-action exposure & approval), [`docs/how-to/troubleshoot.md`](../../../../how-to/troubleshoot.md) (missing artifact provider & pre-alpha.4 runner upgrade), and [`docs/reference/plugin-api-and-slots.md`](../../../../reference/plugin-api-and-slots.md) (`ActionDef.thermy`, `provides: ["artifact_provider"]`). |
| **Package & Plugin `README.md`s** | Update [`plugins/machinelearning-models/README.md`](../../../../../plugins/machinelearning-models/README.md) (1-click Compute › Machine Detail enablement + `thermite machines set-artifact-plugins` alongside `runner.json`), [`packages/runner/README.md`](../../../../../packages/runner/README.md), and [`packages/control/src/plugins/thermy/README.md`](../../../../../packages/control/src/plugins/thermy/README.md). |
| **Portal & Thermy Manifest (`docs/manifest.json`)** | `None` (no new doc pages or Dockerfile root dirs). |
| **Screenshots (`docs/assets/screenshots/`)** | Check whether `compute-machine-detail` screenshots change visibly; regenerate targeted shots via `npm run docs:screenshots -- --filter <target-id>` if needed. |
| **Registries & API Docs** | Run `npm run docs:generate` (adds `machines.set_artifact_plugins` & updated `thermite join` flags to [`docs/reference/api-mcp-cli.md`](../../../../reference/api-mcp-cli.md)) and `npm run registries:generate` (reflects `plugins/machinelearning-models/plugin.json` `category`/`provides` in `plugins/registry.json`). |

---

## 4. Checklist (Gate 6)

**M0. Gate 4 Real-App Interactive Mockup (before Gate 5 sign-off)**
- [x] Author commit-pinned real-app mockup in `docs/plan/v1/mockups/_completed/runner-artifact-plugins-and-thermy-staging/{mockup.json,ui.patch,mock.tsx}` via `npm run ui:mockup:patch` covering `#/compute/:machineId` across enabled, disabled, `409` active-jobs, `403` locked, and upgrade-required states.
- [x] Verify mockup in Chromium at `1440px` & `390px` in Light & Dark (`0` console errors, `0` failed requests, `0px` overflow) and pass `npm run ui:mockup:patch -- check`.

**M1. Core logic, Runner & Contract (W1 + W3)**
- [x] Pure Sans-I/O tests prove `machines.set_artifact_plugins` schema, `PolicyGrant` enforcement, and `ActionDef.thermy` metadata parity across REST, policy-filtered MCP, `ThermiteClient`, and CLI.
- [x] Runner tests prove boot-time `discoverInstalledArtifactPlugins`, live hot-load/unload via `artifact_op: "set_artifact_plugins"`, authoritative `runtimePolicy.artifactPlugins` persistence across restart (removed plugins stay removed), fail-closed `404` for uninstalled plugins, `409` while active mounts are held, `403` on `lockArtifactPlugins: true`, and `joinMachine` `--artifact-plugin` + `recommendedArtifactPlugins` auto-enable.
- [x] Control integration tests prove `machines.set_artifact_plugins` end-to-end (including graceful `409` upgrade guidance for older runners), `machines.enroll` `recommendedArtifactPlugins`, and Thermy `door-bridge` + `fxbot-bridge` live tool sync, `callerGrant ∩ thermyGrant` intersection, default-deny for non-opted-in mutating plugins, mandatory hold enforcement, and strict read-only wall for autonomous background briefings.

**M2. Integration, UI & docs**
- [x] Real browser check at `1440px` & `390px` in Light & Dark: zero console errors, zero overflow, disabled/enabled/error states verified on `#/compute/:machineId` (verified in headless Chromium on real Control + `machinelearning-models` and `dev:portal`, `#40`).
- [x] `< 2 min` checks pass: `npm run check -- --all` (`1673 pass / 0 fail / 2 skipped`, `build:ui`, `build:website`) and `node scripts/checks/public.mjs --untracked` (`0` hits), plus `bash -n setup.sh deploy/thermite && sh -n join.sh` (`#40`).
- [x] Generated API, MCP & CLI reference (`npm run docs:generate -- --check`) and public registries (`npm run registries:generate -- --check`) are up to date.
- [x] Structural docs check (`npm run check:docs`) and website build (`npm run build:website`, 241 HTML pages) pass (`#40`).
- [x] Canonical `docs/` and affected package/plugin `README.md` files updated in the same commit.
- [x] Fresh subagent docs review completed against the phase diff (auditing canonical `docs/`, `docs/manifest.json`, and `README.md`s for stale claims, changed UI labels/flags, and missed secondary pages) with all 10 findings resolved (`#34`, commits `bac72b88` & `ae859337`).
- [x] Linked `REQ-193`–`REQ-195` status updated in [`requirements.md`](../../requirements.md).

**Human checks (owner runs before moving to `phases/_completed/` and `mockups/_completed/`)**
- [ ] Upgrade a container runner (`join.sh --upgrade`), open **Compute › Machine Detail** (`#/compute/:machineId`), toggle `machinelearning-models` ON in 1 click without SSH or restarting `thermite-runner`, and confirm `machines.get` immediately reports `artifactProviders: ["machinelearning-models"]` and persists across a runner restart.
- [ ] In Guided Campaign Studio, ask Thermy to draft a campaign needing a pinned compiler tarball on a container runner (`allowDockerfileBuild: true`): confirm Thermy proposes `runtime.dockerfile_inline` (Phase 1 SHA-256 download → Phase 2 offline) without inventing manual `runner.json` host mounts.
- [ ] In Thermy chat, ask Thermy to list or prewarm a pinned URL/HF artifact on an enabled runner: confirm read-only tools execute automatically and mutating `ml.models.*` / `machines.set_artifact_plugins` calls obey permissions (`ask` / mandatory hold).

---

## 5. Locked Decisions & Owner Sign-Off (Gate 5 — Hard Stop)

Owner confirmed decisions on `2026-12-30` (`1a, 2a, 3a, 4a`):

1. **Auto-enable on fresh `join` (`1a`):** `machines.enroll` returns generic `recommendedArtifactPlugins` (enabled Control plugins declaring runner artifact provider capability), and `thermite join` / `join.sh` auto-enable any matching plugin already present on the runner's disk unless `--artifact-plugin` or `--no-artifact-plugins` is passed (`0` idle cost when disabled on Control).
2. **Thermy optional plugin tool exposure (`2a`):** Auto-expose read-only actions (`mcp.readOnly === true`) from enabled non-core plugins (intersected with `callerGrant`), and expose mutating plugin actions only via explicit `thermy: { exposed: true }` opt-in on `ActionDef` (opting in `ml.models.{pin,unpin,prewarm,verify,prune,scan}` in this phase; default-deny for infra/network plugins; zero hardcoded optional plugin names in Thermy).
3. **Thermy approval gate for `machines.set_artifact_plugins` (`3a`):** Include `machines.set_artifact_plugins` in `THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS` (alongside `machines.local_host_configure` and `machines.token_create`) so remote runner `artifactPlugins` changes always require an explicit per-call human approval click even in `auto`/`yolo`.
4. **Existing runner enablement (`4a`):** Keep runner enablement explicit per machine (1-click toggle in **Compute › Machine Detail** `#/compute/:machineId`, CLI `thermite machines set-artifact-plugins`, or Thermy approval) rather than silently pushing `artifact_op` across all online runners when toggling a plugin in **Setup › Plugins**.

- **Owner Final Gate 5 Sign-Off (after reviewing Gate 4 mockup):** `[x] Approved to build` — Owner · Date: `2026-12-30`.

---

## What the build changed

### Final commit stack (`v1/alpha.4`, `08b9b081..HEAD`)

- `2472d866` `feat(core,runner,control,cli): add live machines.set_artifact_plugins, enroll auto-recommend, and W3 plugin-action hooks (REQ-193, REQ-195)`
- `9d36bcf2` `feat(thermy): add two-phase runtime setup guidance and dynamic optional plugin tool exposure (REQ-194, REQ-195)`
- `afc4c092` `feat(ui,ml-models): add runner artifact-provider toggles, mockup parity, and ml-models opt-in`
- `2f8936dd` `refactor(ui,control,ml-models): drop temporary bridges and add live bootControlRuntime thermy integration test`
- `f45f83e4` `fix(thermy): normalize nullable anyOf schemas to keep Door tool payload under 64 KiB and sync 96-action assertion`
- `f9cdd765` `docs(runner,thermy,ml-models): update canonical guides, generated API/registry docs, REQ-193..195, and phase notes`
- `bac72b88` `fix(p2p-webrtc): forward artifactPluginSlugs, noArtifactPlugins, and pluginEnv in pairRunner (REQ-193)`
- `ae859337` `docs: resolve Gate 6 fresh docs audit findings across guides, references, manifest, and READMEs`
- *(followed by this Gate 6 phase-doc close-out commit)*

### Built scope & plan-vs-built deltas

- **Contract & invariants matched plan exactly:** `CORE_ACTIONS` `95 → 96` (`machines.set_artifact_plugins`; `154 → 155` total default-on actions), `CONTROL_TABLES = 32` (`0` SQL migrations), `PLUGIN_UI_SLOTS = 14` (`0` new slots), `0` new runtime npm dependencies, `plugin-breaks.json: []`, and `0` hardcoded optional plugin names in Core (`packages/core/src/`, `packages/runner/src/`, `packages/ui/src/app/`) or bundled `thermy`.
- **W1 (`REQ-193`) — Zero-SSH Runner Artifact Plugins & Join Wiring:** Implemented `machines.set_artifact_plugins` (`PATCH /v1/machines/:machineId/artifact-plugins`, `compute:manage`, idempotent, audited), widened `MachineArtifactOpKind` with `"set_artifact_plugins"` (blocked via `PluginHost.dispatchMachineArtifactOp` with `403 FORBIDDEN` so mutations stay audited through Door), added `PluginHost.listPlugins()`, added `availableArtifactProviders` & `artifactPluginsLocked` to `MachineRuntimeCapabilities`, added manifest-derived `recommendedArtifactPlugins` to `machines.enroll`, wired `discoverInstalledArtifactPlugins`, live hot-load/unload `set_artifact_plugins`, authoritative `runtimePolicy.artifactPlugins` persistence (clearing legacy top-level `artifactPlugins`), immediate heartbeat sync, `--artifact-plugin` / `--no-artifact-plugins` across `join.ts`, `packages/cli/src/ergonomic.ts`, `join.sh`, and `plugins/p2p-webrtc/src/runner-adapter.ts` (`pairRunner`), inline **Artifact providers** toggles in `MachineDetailView.tsx` + `mock-control.ts`, and 1-click **Enable on `<machine>`** + `"Provider off"` / `"Provider off on runner"` states in `plugins/machinelearning-models/ui/client.mjs`.
  - *Delta:* Control `runtime.ts` extracted shared `runCoreArtifactPolicyOp` and `syncMachineHeartbeatFromOp` helpers to deduplicate `set_storage_target` and `set_artifact_plugins`. The fresh Gate 6 docs audit (`#34`) also caught a real code-vs-docs parity gap where `plugins/p2p-webrtc/src/runner-adapter.ts` dropped `artifactPluginSlugs`, `noArtifactPlugins`, and `pluginEnv` during `thermite join --pair` / `thermite pair`, fixed in `bac72b88` with a dedicated unit test.
- **W2 (`REQ-194`) — Two-Phase Runtime Guidance:** Updated `packages/control/src/plugins/thermy/skills/campaign-setup/SKILL.md` (`2774/2800 B`) and `src/soul.ts` (`2680/2800 B`) with Phase-1 `runtime.dockerfile_inline` vs. `runtime.mounts[]` guidance and `thermite_machines_set_artifact_plugins` readiness checks.
- **W3 (`REQ-195`) — Safe Dynamic Plugin Tool Exposure in Thermy:** Added `ActionDef.thermy?: { exposed?: boolean; mandatoryHold?: boolean }`, wired `resolveInstalledPluginPrefixes` and `subscribePluginActionsChanged` from Control `runtime.ts` into `createThermyPlugin` → `createThermyDoorBridge` + live `fxbot-bridge/server.js` `syncDoorTools()` / `offered()` hot-sync (`0` edits to `fxbot-backend.ts`), added `machines.set_artifact_plugins` to `THERMY_ALWAYS_MANDATORY_HOLD_ACTIONS`, and marked `ml.models.{pin,unpin,prewarm,verify,prune,scan}` with `thermy: { exposed: true }` (`+6` LOC).
  - *Delta:* Adding the 96th Core action pushed serialized Door tool schemas 85 B over `thermy-context-backend.test.ts`'s `<= 64 KiB` budget (`65,621 B`). Instead of loosening the budget, `stripSchemaMeta` in `door-bridge.ts` (`+21` LOC after formatting) now normalizes 2-branch nullable `anyOf`/`oneOf` (`[{ type: T }, { type: "null" }]`) into compact standard JSON Schema `type: [T, "null"]`, keeping Door tool schemas under `64 KiB` while preserving every field, enum, and description.

### LOC breakdown vs. Gate 3/4 bound (`git diff --stat 08b9b081..HEAD`, excluding this phase doc)

- **Gate 3/4 rough estimate:** `<= 780` prod LOC (`W1 <= 440`, `W2 <= 40`, `W3 <= 300`) + `<= 650` test LOC.
- **Actual prod LOC (`26` files):** `+1,671 / -333` (`+1,338` net):
  - **W1 Core + Runner + Control + CLI + `join.sh` + `p2p-webrtc`:** `+791 / -129` (`+662` net) — above the rough `<= 440` estimate due to shared `runCoreArtifactPolicyOp`/`syncMachineHeartbeatFromOp` deduplication in Control `runtime.ts`, full runner disk discovery + atomic rollback/persistence, `join.sh` dry-run/validation, `PluginHost` guards, and `p2p-webrtc` `pairRunner` forwarding (`+5`).
  - **W1 UI + Mockup + `machinelearning-models` UI/manifest:** `+559 / -125` (`+434` net) — above estimate due to full `mock-control.ts` validation/error parity (`+118/-4`), `MachineDetailView.tsx` (`+185/-3`), typed `api.ts` helpers (`+16`), `plugin.json` (`+2`), and `machinelearning-models/ui/client.mjs` (`+238/-118`, `+120` net for 1-click enable, disabled controls, and merged 409 upgrade callout with `M.CopyId`).
  - **W2 Thermy `$campaign-setup` & `soul.ts`:** `+36 / -36` (`0` net; within `<= 40` bound).
  - **W3 Thermy Dynamic Plugin Tools + `ActionDef.thermy` + `ml.models.*` opt-in:** `+285 / -43` (`+242` net; within `<= 300` bound).
- **Actual test LOC (`26` files):** `+3,014 / -22` (`+2,992` net) — comprehensive Core, Runner, Join, CLI, `join.sh`, `p2p-webrtc`, UI SSR/mock-control, `machinelearning-models`, Thermy unit/security, and live `bootControlRuntime` + real `thermy` + real `machinelearning-models` E2E hot-sync & mandatory hold coverage.
- **Docs, READMEs, manifest, requirements & registries (`20` files, excl. this phase doc):** `+133 / -38` (`+95` net) across canonical `docs/`, `docs/manifest.json`, `docs/reference/api-mcp-cli.md`, `plugins/registry.json`, `docs/plan/v1/requirements.md`, and 6 package/plugin `README.md`s.

### Fresh docs audit (`#34`) & release-grade QA (`#40`) results

- **Fresh subagent docs audit (`#34`):** Audited all canonical `docs/`, `docs/manifest.json`, root `README.md`, `agent-setup.txt`, all package/plugin `README.md`s, and `REQ-193`–`REQ-195` against `08b9b081..HEAD`. All 10 findings resolved and verified clean in `bac72b88` & `ae859337` (9 doc drift fixes across `security-and-isolation.md`, `plugin-api-and-slots.md`, `packages/cli/README.md`, `troubleshoot.md`, `docs/manifest.json`, `plugins/README.md`, `use-cloud-and-hardware-plugins.md`, `manage-plugins-and-themes.md`, `architecture.md`, `packages/ui/README.md`, and `author-a-plugin.md`, plus the `plugins/p2p-webrtc/src/runner-adapter.ts` `pairRunner` fix).
- **Full workspace check pipeline (`#40`):**
  - `npm run check -- --all`: **PASS** (`270.36s`) — `typecheck` (18 configs), `lint` (856 files, 0 errors), `check:public`, `check:design`, `check:boundaries`, `docs:generate -- --check`, `registries:generate -- --check`, `check:docs` (`65` manifest, `71` docs, `538` links, `28` READMEs, `14` YAML, `48` shots [`2.71 MiB`], `155` actions / `1,273` depth-3 fields), full `npm test` (**1,673 pass / 0 fail / 2 skipped** across 285 suites), `build:ui`, `check:plugin-css`, and `build:website` (`241` HTML pages, `155` API actions).
  - `bash -n setup.sh deploy/thermite && sh -n join.sh`: **PASS**.
  - `node scripts/checks/public.mjs --untracked`: **PASS** (`1,534` files, `40` patterns, `0` hits).
- **Headless Chromium QA (`#40`):** Verified built production `packages/ui/dist/` at `1440×900` Light/Dark and `390×844` Light/Dark on `#/compute` and `#/compute/:machineId` against both real `createControlServer` + `plugins/machinelearning-models` (`off`, `enabled`, `locked`, `busy`, `legacy`, `bare` runners) and live `dev:portal`: `0` console errors, `0` page errors, `0` unexpected HTTP `>= 400` responses, `0px` horizontal overflow, `0` clipped controls, `0` colored left borders on static callouts/rows, `0` extra DOM on bare runners, and live 1-click enable/disable, `403` locked, `409` active-jobs, and `409` upgrade-required states all verified.
- **Remaining:** Owner Human Checks above before moving `docs/plan/v1/phases/runner-artifact-plugins-and-thermy-staging.md` and `docs/plan/v1/mockups/_completed/runner-artifact-plugins-and-thermy-staging/` to `_completed/`.
