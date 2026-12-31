---
title: Plugin API, manifest schema, and UI slots reference
description: Reference for plugin.json, all PLUGIN_UI_SLOTS, PluginApi methods, lifecycle hooks, durable event reactors, endpoint auth policies, and theme CSS sanitizer rules.
diataxis: reference
---

Complete technical reference for Thermite's plugin contract, derived from `packages/core/src/plugin/`. For a step-by-step build walkthrough, see [Author a plugin](../how-to/author-a-plugin.md).

## `plugin.json` manifest schema

Validated by `PluginManifestSchema` (`packages/core/src/plugin/manifest.ts`).

| Field | Type | Required | Rules / Notes |
| --- | --- | --- | --- |
| `name` | `string` | Yes | Matches `/^[a-z][a-z0-9-]*$/`. Drives Postgres schema `plugin_<name>` (hyphens replaced with `_`). |
| `version` | `string` | Yes | Valid SemVer (`SEMVER_RE`). |
| `description` | `string` | Yes | Non-empty summary shown in **Setup › Plugins** and `plugins/registry.json`. |
| `license` | `string` | No | SPDX license identifier (e.g. `"Apache-2.0"`). |
| `extensions["com.usethermite"].minThermite` | `string` | Yes | Minimum compatible Thermite SemVer. |
| `extensions["com.usethermite"].category` | `string` | No | Standard categories: `networking`, `knowledge`, `compute`, `device`, `artifacts`, `theme`, `judge`, `sync`, `transport`, `observability`, `extensions`. |
| `extensions["com.usethermite"].control` | `string` | No | Relative path to Control plugin entry module (no leading `/` or `..`). |
| `extensions["com.usethermite"].runner` | `string` | No | Relative path to Runner plugin entry module. |
| `extensions["com.usethermite"].page` | `string` | No | Relative path to browser ESM UI module. |
| `extensions["com.usethermite"].uiEntry` | `string` | No | Mounted URL path; must start with `/v1/plugins/<name>/` with no `//` or `..`. |
| `extensions["com.usethermite"].ui` | `string \| { entry?, slots? }` | No | Relative path or structured `{ entry, slots }` object. |
| `extensions["com.usethermite"].uiSlots` | `PluginUiSlot[]` | No | Declared UI slot IDs from `PLUGIN_UI_SLOTS`. |
| `extensions["com.usethermite"].css` | `string` | No | Relative path to `theme.css` (required whenever `theme` is present). |
| `extensions["com.usethermite"].theme` | `ThemeMeta` | No | `{ label, modes?: ("light" \| "dark")[], swatches?: { bg, fg, accent, card? }, author?, gpuEffect?: boolean }`. `gpuEffect: true` shows **Canvas / GPU effect** in **Setup › Appearance**. Hex colors only (`#RGB`, `#RRGGBB`, `#RRGGBBAA`). |
| `extensions["com.usethermite"].migrations` | `string` | No | Relative directory for plugin SQL migrations (executed inside `plugin_<name>`; cannot be combined with `database: false`). |
| `extensions["com.usethermite"].database` | `boolean` | No | `false` when the plugin stores nothing: Control creates no `plugin_<name>` schema and `t.sql` rejects (cannot be combined with `migrations`). |
| `extensions["com.usethermite"].provides` | `string[]` | No | Logical capability tags advertised to dependents and registries (max `64`). Include `"artifact_provider"` alongside a non-empty `runner` entry (or set `category: "artifacts"` with a non-empty `runner` entry) to advertise a runner-capable artifact provider for `machines.enroll` `recommendedArtifactPlugins` and runner boot-time discovery. |
| `extensions["com.usethermite"].settings` | `SettingDef[]` | No | Array of `{ name, description, default?, secret? }`. |
| `extensions["com.usethermite"].needs` | `Record<slug, string \| { optional?, range? }>` | No | Plugin dependencies by slug. |
| `extensions["com.usethermite"].defaultEnabled` | `boolean` | No | Whether a bundled plugin is enabled by default. |
| `extensions["com.usethermite"].core` | `boolean` | No | Marks bundled always-on core plugins (`dashboards`, `notebooks`, `thermy`). |

## UI slots (`PLUGIN_UI_SLOTS`)

Defined in `packages/core/src/plugin/manifest.ts`. Browser ESM modules register components into these slots via `window.__THERMITE_PLUGIN_RUNTIME__`, rendered inside `PluginErrorBoundary`. Modules that attach side effects outside a slot (observers, listeners, timers, styles, or canvases) register a teardown callback via `window.__THERMITE_PLUGIN_RUNTIME__.registerCleanup(pluginName, cleanup)`, which runs once on disable, update, uninstall, failed load, or sign-out.

| Slot ID | Host surface | Purpose |
| --- | --- | --- |
| `home.main` | `#/home` | Primary workspace home surface (used by Thermy Morning Desk). |
| `nav.item` | Left navigation sidebar | Adds a top-level sidebar route (e.g. Inbox, Thermy, Dashboards, Notebooks). |
| `shell.corner` | Global app shell corner | Persistent page-aware overlay trigger/drawer (e.g. Thermy `⌘J` overlay). |
| `run.header.action` | Run Workspace topbar (`⋯`) | Contextual action on a run (e.g. **Open in Notebooks**). |
| `run.inspector.tab` | Run Workspace right Inspector | Additional tab in the right-hand Run Inspector drawer. |
| `run.summary.main` | Run Workspace **Summary** tab | Mode-scoped 1-of-1 summary view (`order: 100` overrides built-in `order: 1000` with fallback to `<GenericRunSummaryFallback>`). |
| `runtime.artifacts` | Campaign runtime / artifact picker | Artifact and ML model mount selector (`machinelearning-models`). |
| `knowledge.toolbar` | `#/knowledge` toolbar | Actions or status badges in the Knowledge Base toolbar (`knowledge-semantic`, `knowledge-ingest-pdf`). |
| `setup.section` | `#/setup` navigation & pane | Dedicated configuration tab under **Setup** (e.g. Web, P2P Runners, WireGuard & Tailscale, Thermy). |
| `compute.add_machine` | **Compute › Add machine** dialog | Transport or provider enrollment tabs (`p2p-webrtc`, `net-wireguard`, `compute-ssh`, `compute-runpod`). |
| `compute.machine.summary` | `#/compute` machine row/card | Compact status badges on a machine summary entry. |
| `compute.machine.detail` | `#/compute` Machine Detail view | Detailed per-machine panels (active notebook sessions, model caches, device plugins). |
| `campaign.advanced.section` | New Campaign **Advanced** fold | Per-campaign plugin override panel (e.g. `web`, `skills-mcp`). |
| `campaign.guided` | New Campaign guided picker | Guided campaign setup studio (`thermy`). Mounting a `campaign.guided` slot switches Core `CampaignsView` and `BootstrapView` into assistant-first mode, hiding legacy Teacher bootstrap toggles and routing incomplete or failed setups back to the slot via `initialPrompt`. |

## `PluginApi` surface (`setup(t)`)

Defined in `packages/core/src/plugin/types.ts`. `setup(t)` may return an optional cleanup callback invoked on unload.

### Properties and core helpers

| Member | Type / Signature | Description |
| --- | --- | --- |
| `t.name` | `string` | Validated plugin slug. |
| `t.settings` | `Readonly<Record<string, string>>` | Non-secret plugin settings from Control config. |
| `t.sql` | `PluginSql` | Tagged-template SQL client confined via `search_path` to `plugin_<name>` (supports `begin`, `unsafe`). Rejects when `extensions["com.usethermite"].database` is `false`. |
| `t.secrets` | `{ get(k), set(k, v) }` | AES-256-GCM sealed plugin secret store. |
| `t.localUrl` | `string` | Local Control base URL. |
| `t.signal` | `AbortSignal` | Aborted when the plugin unloads or Control shuts down. |
| `t.kb` | `KbPluginHooks` | Register KB search lanes (`registerSearchLane`), extractors (`registerExtractor`), and indexing hooks (`onItemIndexed`). |
| `t.log(...args)` | `void` | Structured plugin logger. |
| `t.provide(api)` | `void` | Publish a typed in-process API object for dependent plugins. |
| `t.need<T>(name)` | `T \| null` | Look up a dependency plugin's provided API. |
| `t.dependents()` | `readonly Dep[]` | Inspect loaded plugins that depend on this plugin (used for capability checks such as `dashboards.editable`). |
| `t.onEvent(filter, fn)` | `void` | Volatile, fire-and-forget live listener for a `DomainEvent["type"]` or `"*"` (errors isolated per subscriber). |
| `t.callAction(name, input, grant?)` | `Promise<Output>` | Invoke a registered core action in-process. |
| `t.isOfflineMode()` | `Promise<boolean>` | Returns whether Control is running in `offlineMode`. |
| `t.dispatchMachineArtifactOp(req)` | `Promise<MachineArtifactOpResult>` | Dispatch `prewarm`, `verify`, `prune`, `scan`, or `set_storage_target` ops to a runner (`set_artifact_plugins` is reserved for Control Door `machines.set_artifact_plugins` with `compute:manage` + audit). |

### Registration methods

| Method | Purpose |
| --- | --- |
| `t.registerActions(bindings)` | Register `definePluginAction(...)` definitions onto Control Door (REST, policy-filtered MCP, `/v1/catalog.json`, `thermite plugin`). |
| `t.route(method, path, handler, opts)` | Mount a raw HTTP route under `/v1/plugins/<name>`. **Requires explicit `opts.auth`.** |
| `t.socket(path, handler, opts)` | Mount a WebSocket handler under `/v1/plugins/<name>`. **Requires explicit `opts.auth`.** |
| `t.registerHook(event, handler, opts?)` | Subscribe to a typed lifecycle hook; returns a dispose function. |
| `t.registerEventReactor(spec)` | Register a durable post-commit async consumer of persisted `DomainEvent`s; returns an `EventReactorHandle`. |
| `t.registerCampaign(plugin)` | Register a custom campaign mode (`mode` matching `CAMPAIGN_MODE_RE`) with read-only `summarizeRun(ctx)`. |
| `t.registerJudge(plugin)` | Register a custom `JudgePlugin` (`statistical`, `deterministic`, `llm`, or `decision_s1`). |
| `t.registerHarness(plugin)` | Register an agent `HarnessPlugin`. |
| `t.registerDevice(plugin)` | Register a runner `DevicePlugin` (`probe`, `allocate`, `checkDrained`, `measure`, optional `selfTest`, `telemetry`). |
| `t.registerCompute(plugin)` | Register a `ComputePlugin` (`discover`, `provision`, `enroll`, `terminate`). |
| `t.registerWall(plugin)` | Register a `WallPlugin` (`probeAvailable`, `createZone`, `selfTest`). |
| `t.registerAuthProvider(provider)` | Register an `AuthProvider` (`resolveSession`, optional `getStatusExtension`, `handleAuthRoute`). |
| `t.registerRuntimeArtifactProvider(provider)` | Register a runner/Control `RuntimeArtifactProvider` (`listArtifacts`, `resolveArtifact`, optional `prepareArtifact`, `pruneCache`). |
| `t.registerArtifactPrepTokenProvider(id, provider)` | Issue/revoke short-lived prep tokens for staging runtime artifacts. |
| `t.registerBootstrapExtension(ext)` | Supply read-only tools/prompt context during Teacher campaign bootstrap (`writes: false`). |
| `t.registerAgentExtension(ext)` | Supply verified static `SKILL.md` packages, `getPromptSection`, or read-only tools subject to the Core Trust-Wall. |
| `t.registerHiddenInputGenerator(gen)` | Generate dynamic Judge-only hidden inputs per attempt. |
| `t.registerResourceLeaseProvider(fn)` | Report external device leases (such as active notebook kernels) into Control's scheduler admission check. |

### Action metadata for Thermy (`ActionDef.thermy`)

Plugin actions registered via `definePluginAction(...)` support an optional additive `thermy` metadata object (`packages/core/src/api/types.ts`):

```ts
thermy?: Readonly<{
  readonly exposed?: boolean;
  readonly mandatoryHold?: boolean;
}>;
```

- **Read-only auto-exposure:** Optional plugin actions with `mcp: { readOnly: true }` are automatically exposed to interactive Thermy sessions (intersected with `callerGrant`) unless the action sets `thermy: { exposed: false }`.
- **Default-deny mutations:** Mutating optional plugin actions are hidden from Thermy by default. Set `thermy: { exposed: true }` to opt a mutating plugin action into interactive Thermy sessions (still gated by `callerGrant ∩ thermyGrant` and the active permission mode).
- **Mandatory per-call hold:** Set `thermy: { exposed: true, mandatoryHold: true }` to require an interactive per-call human approval click (**Allow once** / **Deny** only) even when permission mode is `auto` or `yolo`.
- **Structural bounds & live sync:** Structurally blocked capabilities (`*`, `plugin:*`, `thermy:*`, `tokens:manage`, `settings:write`, `plugins:manage`, `terminal:input`) are never exposed regardless of `ActionDef.thermy`, and autonomous background briefings remain strictly read-only. Enabling or disabling a plugin hot-syncs Thermy's live tool catalog immediately with zero Control restart.

## Lifecycle hooks (`t.registerHook`)

Defined in `packages/core/src/plugin/hooks.ts`. Hooks execute in ascending `priority` (default `100`), then registration `order`. Execution is **fail-open** (errors and timeouts are recorded without crashing Control), per-hook `timeoutMs` defaults to `5,000` ms (clamped to `1..60,000` ms), and combined `extraPrompt` output is scrubbed and capped at `4,096` UTF-8 bytes (`MAX_HOOK_EXTRA_PROMPT_BYTES`).

| Event | Input payload | Allowed return fields |
| --- | --- | --- |
| `run.started` | `{ runId, campaignId, mode, objective?, hasActiveWebTools }` | `{ triggerTeacher?: { reason, topic? } }` |
| `teacher.before_round` | `{ runId, mode, reason, targetId?, focusTopic?, pendingRequests }` | `{ skip?, skipReason?, extraPrompt? }` |
| `teacher.after_round` | `{ runId, mode, reason, sessionId?, directiveCount, summary? }` | `undefined` (observer only) |
| `worker.research_requested` | `{ runId, laneId, attemptId?, request }` | `{ suppressTrigger?, topicOverride?, extraPrompt? }` |

## Event reactors (`t.registerEventReactor`)

Defined in `packages/core/src/plugin/reactors.ts` and hosted by `packages/control/src/record/event-reactors.ts`. External plugins using `t.registerEventReactor` require `minThermite: "1.0.0-alpha.4"`. When no plugin registers a reactor, Control pays zero timers, zero SQL queries, and zero allocations.

### Choosing an observation seam

| Seam | Execution & delivery | Restart catch-up | Cancellation & backoff | Door access |
| --- | --- | --- | --- | --- |
| `t.onEvent(filter, fn)` | Volatile fire-and-forget live listener (per-subscriber error isolation) | None | None | Caller-supplied only |
| `t.registerHook(event, fn, opts?)` | Inline fail-open lifecycle interception (priority ASC, `5,000` ms default timeout) | N/A | Timeout only | Hook input payload only |
| `t.registerEventReactor(spec)` | Post-commit, non-blocking, bounded-concurrency async consumer over persisted `StoredEvent`s | Paginated `thermite_events` cursor (`seq > cursor`) | Multi-key `cancelOn`, `cancelByKey`, exponential retry, circuit breaker | `ctx.callReadAction` (read-only, event-`runId`-scoped, audited) |

### `EventReactorSpec` fields and bounds

| Field | Type | Default / Bounds | Behavior |
| --- | --- | --- | --- |
| `id` | `string` | Required (`/^[a-z][a-z0-9_-]{0,63}$/`, optional `"<plugin>:"` prefix) | Unique reactor ID per plugin, canonicalized to `qualifiedId = "<plugin>:<localId>"`. |
| `events` | `readonly PersistedEventType[] \| "*"` | Required | Persisted domain event types to consume. Ephemeral events (`machine.heartbeat`, `clock.tick`) are rejected with `VALIDATION_ERROR`. |
| `filter` | `(stored: StoredEvent) => boolean` | Optional | Synchronous pre-enqueue predicate; returning `false` settles `stored.seq` immediately. |
| `key` | `(stored: StoredEvent) => string` | `ev:<seq>` | Deduplication key for queued work. |
| `cancelKeys` | `(stored: StoredEvent) => readonly string[]` | `[key(stored)]` | Multi-tag cancellation keys indexed for `cancelOn` and `cancelByKey` (for example `["need:<id>", "run:<id>"]`). |
| `cancelOn` | `{ events: readonly PersistedEventType[]; keys: (stored) => readonly string[] }` | Optional | Cancels queued, catch-up, and in-flight entries sharing any returned key and aborts their `AbortSignal`. |
| `concurrency` | `number` | Default `1` (`1..4`) | Maximum concurrent `handle()` executions for this reactor. |
| `maxQueueSize` | `number` | Default `64` (`1..256`) | In-memory queue bound. Cursor-backed reactors spill excess events to `thermite_events` (`watermark <= spilledFromSeq - 1`) and drain in ascending `seq` order once queue length drops to `<= floor(maxQueueSize / 2)`. |
| `timeoutMs` | `number` | Default `120_000` (`1_000..600_000`) | Per-attempt execution timeout triggering `ctx.signal` abort. |
| `maxRetries` | `number` | Default `2` (`0..5`) | Retry count for non-skip, non-cancelled errors (`retryBaseMs` default `2_000`, clamped `1..300_000`, exponential backoff capped at `900_000` ms). |
| `failureThreshold` | `number` | Default `3` (`1..20`) | Consecutive failures required to open the circuit breaker (`cooldownMs` default `60_000`, clamped `1..900_000`, exponential up to `15` min). |
| `cursor` | `EventReactorCursor` | Optional | `{ load(), save(seq), initialPosition?: "latest" \| "beginning" (default "latest"), catchUpBatchSize?: 1..500 (default 100) }`. Watermark advances strictly to the highest contiguous settled `seq`. |
| `handle` | `(stored: StoredEvent, ctx: EventReactorContext) => Promise<void>` | Required | Async handler. Throwing `EventReactorSkipError(reason)` settles the event cleanly without retrying or tripping the circuit breaker. |

### `EventReactorContext` and `EventReactorHandle`

- **`EventReactorContext`:** `{ signal: AbortSignal, delivery: "live" | "catchup", attempt: number, headSeq: number, isOfflineMode(): Promise<boolean>, callReadAction(action, input): Promise<Output> }`.
  - `ctx.callReadAction` validates at runtime that `action` is in `CoreReadActionName` (`mcp.readOnly === true` with capability in `runs:read`, `compute:read`, `kb:read`, `dashboards:read`, `notebooks:read`; excludes `tokens:manage`, `thermy:*`, and all writes), attaches `scope: { runIds: [ev.runId] }` (plus `campaignIds` when known, including scoped `machines.{list,get}`), and records every execution in `thermite_audit` under `principalId: "reactor:<plugin>"`.
- **`EventReactorHandle`:** `{ dispose(): void, cancelByKey(key: string): Promise<void>, resetCircuit(): void }`.
- **Loop guard & drain lifecycle:** Control suppresses self-re-delivery (`originReactor`) and deliveries past `MAX_REACTION_DEPTH = 2` while exiting reactor `AsyncLocalStorage` before invoking `effectRouter.execute` so spawned run loops never inherit stale causal metadata. On runtime `PluginHost.unload(name)`, Control aborts and drains that plugin's reactors (`3,000` ms grace) **before** calling `cleanup()`; on Control shutdown, Control drains all reactors (`5,000` ms grace) **before** unloading plugins and closing PostgreSQL.

## Endpoint `auth` policies (`t.route` and `t.socket`)

| `auth` value | Behavior |
| --- | --- |
| *(omitted)* | **Fail-closed (`403 FORBIDDEN`)** at runtime and flagged by `npm run check:boundaries`. |
| `"public"` | Unauthenticated access (use only for static public browser assets such as `/ui.js`). |
| `"authenticated"` | Any valid non-internal session or `PolicyGrant` token. |
| `"owner"` | Interactive owner session or owner grant (plugins handling secrets also block `req.auth.viaWebPairing`). |
| `{ capability: "<cap>" }` | Enforces `PolicyGrant` capability and `PolicyScope` (pass `deferScopeToHandler: true` only when the handler enforces scope explicitly). |

Additional endpoint options:

- `acceptJupyterToken: true` — allows `Authorization: token <thm_...>` or `?token=<thm_...>` mapped strictly through Control's `PolicyGrant` verifier.
- `subprotocols?: readonly string[]`, `maxPayloadBytes?: number` — WebSocket options on `t.socket`.
- Non-public WebSockets enforce same-origin `Origin` checks, and internal `run_worker` / `run_advisor` principals receive `403 FORBIDDEN` across every plugin action, route, and socket.

## Theme CSS sanitizer rules

Enforced by `validateAndSanitizeThemeCss` (`packages/core/src/plugin/theme-css.ts`) before serving `GET /v1/plugins/<name>/theme.css?v=<hash>` (`X-Content-Type-Options: nosniff`):

- **Size limit:** `<= 65,536` UTF-8 bytes (`64 KiB`).
- **Pre-processing:** Strips CSS block comments (rejecting unclosed comments/strings) and decodes CSS backslash escapes before inspection; rejects ASCII control characters and backslash escapes in values.
- **Allowed selectors:** `:root`, `html`, `:root.light`, `:root.dark`, `html.light`, `html.dark`, `:root[data-theme="<pluginName>"]` (and `.light` / `.dark` variants), and `.lucide` (cannot be mixed with root selectors in one rule).
- **Allowed at-rules:** `@media (prefers-color-scheme: light)` and `@media (prefers-color-scheme: dark)` only (no nesting).
- **Allowed declarations:**
  - Inside root selectors: CSS custom properties (`--[a-zA-Z0-9_-]+`) and `color-scheme` (`light`, `dark`, or `light dark`).
  - Inside `.lucide`: `stroke-width` only (numeric length or `var(--*)`).
- **Blocked tokens and constructs:** `url(`, `image-set(`, `src(`, `cross-fade(`, `element(`, `expression(`, `@import`, `javascript:`, `vbscript:`, `data:`, `http://`, `https://`, `//`, `behavior`, `-moz-binding`, `</style`, `<!--`, nested blocks, and any non-allowlisted selector or property. Unsafe stylesheets throw `VALIDATION_ERROR`.
