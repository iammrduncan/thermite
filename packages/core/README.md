# `@thermite/core`

Pure Sans-I/O state machine, NATS JetStream contract, typed `CORE_ACTIONS` API registry, `PolicyGrant` evaluator, browser-safe HTTP client, campaign YAML/diff/patch primitives, provider/telemetry/registry/SSRF helpers, knowledge primitives, Git remote parser, and plugin host for Thermite.

## Role & boundaries

**Belongs here**

- Deterministic domain logic and shared TypeScript contracts with a single runtime dependency (`zod`).
- Zero `node:*` imports, zero filesystem, database, network, or NATS driver I/O, zero implicit clock/RNG/env reads (`now` / `nowMs` are passed by callers), and zero `fetch` outside the injectable browser-safe [`src/client.ts`](src/client.ts). Safe to import from Control, Runner, CLI, and browser code.
- **State machine (`./machine`):** Pure `reduce(state, event, now)` and `replay(initial, events)` over `DOMAIN_EVENT_TYPES` (persisted run/attempt/need/idea/machine lifecycle events plus ephemeral heartbeat and clock-tick events). Returns immutable `ControlState` and explicit `Effect` descriptors (`EFFECT_KINDS`: `persist_pg`, `publish_nats`, `dispatch_job`, `cancel_job`, `trigger_advisor`, `notify_live`, `sync_git`) alongside safety circuit breakers (infra crash streak, normalized diagnostic/build loops, planner invalid-epoch fallback, research oscillation freeze, audit holds/timeouts, advisor cooldowns, and stale heartbeats), goal frontier selection, idea queues, and resource allocation helpers.
- **Bus contract (`./bus`):** `THERMITE` and `SYS` accounts, JetStream stream specs (`EVENTS`, `JOBS`, `LIVE`) with validated retention overrides, core NATS heartbeat/cancel subjects, subject token validation (`assertSubjectToken`), headers (`Thermite-Attempt`, `Thermite-Job`, `Thermite-Need`), and least-privilege `NKeyPrincipalSpec` templates (`control`, `runner`, `live-reader`, `backup`, `system`) with `isPrincipalAllowed()`.
- **API registry & Door (`./api`, `./client`):** Single-source `ActionDef` list (`CORE_ACTIONS`), `CORE_READ_ACTION_NAMES` / `CoreReadActionName` read-only subset, and canonical resource group metadata (`API_RESOURCE_GROUPS`, `API_RESOURCE_GROUP_IDS`, `API_RESOURCE_GROUP_MAP`, `isCoreApiResourceGroup`) compiled to REST paths (`/v1/*`), policy-filtered MCP tool descriptors (`compileMcpTools`), JSON Schema (`actionToJsonSchema`), and CLI paths (`cliCommandPath`). `createDoorExecutor()` validates inputs/outputs, enforces policy, and supports dynamic plugin actions (`registerPluginActions` / `unregisterPluginActions`). See the auto-generated [API, MCP & CLI Reference](../../docs/reference/api-mcp-cli.md) for the live action list.
- **Campaign primitives (`./campaign`):** Pure `zod`-only campaign YAML parser/renderer (`parseCampaignYaml`, `renderCampaignYaml`), `base_ref` and `editable_paths` validation (`isValidGitBaseRef`), bootstrap classification (`explainTeacherBootstrap`, `needsTeacherBootstrap`), surgical top-level YAML patching (`patchCampaignYamlTopLevel`), 4-tier diff classifier (`classifyCampaignDiff`, `canonicalizeJudgeContract`), unified diff generator (`buildUnifiedDiff`), and Goal frontier/candidate helpers.
- **Authorization (`./policy`):** `PolicyGrant` evaluation (`evaluatePolicy`, `checkPolicyAccess`) with profiles (`viewer`, `operator`, `autonomous_delegate`, `owner`), `excludedCapabilities`, `CORE_BUNDLED_PLUGIN_PREFIXES` wildcard isolation, and `campaignIds` / `runIds` / `collectionIds` scope checks. Internal `run_worker` and `run_advisor` principals are unconditionally excluded from the Door.
- **Plugin host (`./plugin`):** `PluginApi`, `PluginManifestSchema` (`extensions["com.usethermite"]`, `uiEntry`, `PLUGIN_UI_SLOTS`, `PLUGIN_CATEGORIES`), explicit endpoint auth contracts (`PluginEndpointAuth` on `route()` / `socket()`), fail-open priority-ordered lifecycle hooks (`t.registerHook`, `PLUGIN_HOOK_EVENTS`: `run.started`, `teacher.before_round`, `teacher.after_round`, `worker.research_requested`; `createPluginHookRegistry`, `runPluginHooks`), durable post-commit async event reactor contracts (`t.registerEventReactor`, `EventReactorSpec`, `EventReactorHandle`, `EventReactorSkipError`, `normalizeEventReactorSpec`, `createContiguousWatermarkTracker`, `createEventReactorCircuitBreaker` in `reactors.ts`), semver/compatibility checks (`unfit()` against `plugin-breaks.json`), CSS theme sanitizer (`theme-css.ts`), typed interfaces (`HarnessPlugin`, `WallPlugin`, `DevicePlugin`, `ComputePlugin`, `JudgePlugin`, `CampaignPlugin`, `AuthPlugin`, `KbPluginHooks`, `AgentRoleExtension`, `RuntimeArtifactProvider`), and verification gates (`verifyWall` / `getVerifiedWall`, `verifyJudge` / `getVerifiedJudge`). See [Plugin API and UI slots](../../docs/reference/plugin-api-and-slots.md).
- **Providers (`./providers`):** OAuth/credential health projection (`deriveProviderAuthStatus`, `needsProactiveProviderRefresh`, `decodeJwtExpMs`), model-family context window metadata (`MODEL_FAMILY_METADATA_TABLE`, `resolveModelFamilyMetadata`), OpenCode Go URL/session/User-Agent helpers (`isOpenCodeGoUrl`, `isOpenCodeGoProvider`, `resolveOpenCodeGoModelsUrl`, `formatOpenCodeSessionId`, `formatOpenCodeGoUserAgent`), and API pricing tables & effective cost helpers (`API_MODEL_PRICING_TABLE`, `PricingSettingsSchema`, `resolveEffectiveModelCostUsd`).
- **Registries & Docs Manifest (`./registries`):** `DEFAULT_SYSTEM_REGISTRIES`, `SystemRegistriesSettingsSchema`, template/plugin/release registry Zod schemas, semver release/runner version classification (`compareSemver`, `resolveLatestControlVersion`, `classifyRunnerVersion`), and the single-source documentation manifest contract (`DocsManifestSchema`, `DocsManifestEntrySchema`, `DOCS_MANIFEST_SECTIONS`, `THERMY_DOCS_SECTIONS`, `THERMY_EXTERNAL_DOCS_LINKS`, `resolveThermySection`).
- **Telemetry (`./telemetry`):** Unified Explorer log/trace query parsing (`parseLogQuery`), secret scrubbing and UTF-8 slicing (`scrubLogText`, `sliceUtf8HeadTail`), allowlisted analytics aggregation schemas (`analytics.ts`), dashboard schemas (`dashboards.ts`), and streaming export contracts (`OSS_FREE_MAX_EXPORT_ROWS`, `MAX_EXPORT_ROWS`, `MAX_EXPORT_BYTES`, `formatCsvCell`, `neutralizeCsvFormula`).
- **SSRF / Network validation (`./net`):** Pure hostname, IPv4/IPv6 parsing, loopback/private-range detection, and HTTPS URL safety checks (`isPublicIp`, `isLoopbackHost`, `isBlockedHostName`, `isValidSafeHttpsUrl`).
- **Knowledge primitives (`./kb`):** Heading-aware Markdown chunker (`chunkKbDocument`), filter/phrase query parser (`parseKbQuery`), PostgreSQL `tsquery`/trigram compiler (`compilePgTsQueries`), authority-weighted Reciprocal Rank Fusion (`fuseRrfCandidates`), and safe KB path normalization.
- **Git remote contracts (`./git`):** Pure Git remote URL parser, safety validator, and credential matcher (`parseGitRemoteUrl`, `validateSafeRepoUrl`, `matchGitCredential`).

**Stays out**

- PostgreSQL drivers, NATS clients, HTTP/WebSocket servers, child process execution, secret encryption, and UI components.

## Exports & layout

`package.json` exposes `@thermite/core` plus all dedicated subpaths:

| Export subpath | Entrypoint | Contents |
| --- | --- | --- |
| `@thermite/core` | [`src/index.ts`](src/index.ts) | `THERMITE_VERSION`, `PACKAGE`, and re-exports of all subpaths below |
| `@thermite/core/errors` | [`src/errors.ts`](src/errors.ts) | `ThermiteError`, `ERROR_HTTP_STATUS`, `isThermiteError`, `isThermiteErrorCode` |
| `@thermite/core/policy` | [`src/policy/index.ts`](src/policy/index.ts) | `CORE_CAPABILITIES`, `PolicyGrant`, `POLICY_PROFILES`, `createGrantFromProfile`, `evaluatePolicy`, `checkPolicyAccess` |
| `@thermite/core/providers` | [`src/providers/index.ts`](src/providers/index.ts) | Provider auth-health projection, model-family context window metadata, OpenCode Go URL/session/User-Agent helpers, and API pricing tables/settings |
| `@thermite/core/machine` | [`src/machine/index.ts`](src/machine/index.ts) | `reduce`, `replay`, `createInitialState`, `DOMAIN_EVENT_TYPES`, `EFFECT_KINDS`, `DEFAULT_BREAKER_CONFIG`, breakers, diagnostics, goal frontier, ideas, resources |
| `@thermite/core/bus` | [`src/bus/index.ts`](src/bus/index.ts) | `JETSTREAM_STREAMS`, `CORE_NATS_SUBJECTS`, `NATS_ACCOUNTS`, subject builders, NKey principal builders, `isPrincipalAllowed` |
| `@thermite/core/api` | [`src/api/index.ts`](src/api/index.ts) | `CORE_ACTIONS`, `API_RESOURCE_GROUPS`, `ActionDef`, `defineAction`, `definePluginAction`, `createDoorExecutor`, `compileMcpTools`, `actionToJsonSchema`, `cliCommandPath`, runtime mount/artifact validators |
| `@thermite/core/client` | [`src/client.ts`](src/client.ts) | `createThermiteClient` (browser-safe typed `fetch` client for core and plugin `ActionDef`s) |
| `@thermite/core/plugin` | [`src/plugin/index.ts`](src/plugin/index.ts) | `PluginApi`, `PluginManifestSchema`, `PLUGIN_UI_SLOTS`, `createPluginHost`, `PLUGIN_HOOK_EVENTS`, `createPluginHookRegistry`, `runPluginHooks`, `EventReactorSpec`, `EventReactorSkipError`, `normalizeEventReactorSpec`, `createContiguousWatermarkTracker`, `createEventReactorCircuitBreaker`, `unfit`, plugin interfaces, CSS sanitizer |
| `@thermite/core/kb` | [`src/kb/index.ts`](src/kb/index.ts) | `chunkKbDocument`, `parseKbQuery`, `compilePgTsQueries`, `fuseRrfCandidates`, `DEFAULT_KIND_AUTHORITY`, KB path helpers |
| `@thermite/core/git` | [`src/git/index.ts`](src/git/index.ts) | `parseGitRemoteUrl`, `validateSafeRepoUrl`, `matchGitCredential`, `normalizeGitHost`, `normalizePathPrefix`, `hostsMatchWithAliases` |
| `@thermite/core/campaign` | [`src/campaign/index.ts`](src/campaign/index.ts) | `parseCampaignYaml`, `renderCampaignYaml`, `explainTeacherBootstrap`, `isValidGitBaseRef`, `applyCampaignManifestPatch`, `patchCampaignYamlTopLevel`, `classifyCampaignDiff`, `canonicalizeJudgeContract`, `buildUnifiedDiff`, goal selection |
| `@thermite/core/registries` | [`src/registries.ts`](src/registries.ts) | System registry URLs/schemas, template/plugin/release schemas, semver release helpers, plus [`src/docs-manifest.ts`](src/docs-manifest.ts) (`DocsManifestSchema`, `THERMY_EXTERNAL_DOCS_LINKS`, `resolveThermySection`) |
| `@thermite/core/telemetry` | [`src/telemetry/index.ts`](src/telemetry/index.ts) | Explorer query parser, secret redaction, analytics/dashboard schemas, streaming CSV/JSONL export contracts & OSS/Pro row limits |
| `@thermite/core/net` | [`src/net/index.ts`](src/net/index.ts) | Pure SSRF/IP/hostname and safe HTTPS URL validators (`src/net/ssrf.ts`) |

### NATS stream & subject contract (`src/bus/`)

| Stream / channel | Retention & storage | Subjects |
| --- | --- | --- |
| `EVENTS` (JetStream) | `limits`, `file` (`s2`, `discard: new`, `allowDirect`, `allowAtomic`) | `t.run.*.ev.*`, `t.run.*.attempt.*`, `t.run.*.need.*`, `t.machine.*.ev.*` |
| `JOBS` (JetStream) | `workqueue`, `file` (`discard: new`, 7d max age, 1 MiB max msg) | `t.machine.*.job.dispatch`, `t.machine.*.job.result` |
| `LIVE` (JetStream) | `limits`, `file` (`discard: old`, 1h max age, 256 MiB max) | `t.run.*.live.*`, `t.machine.*.job.*.live`, `t.need.*.live`, `t.live.*.*` |
| Core NATS (ephemeral) | Pub/sub (unpersisted) | `t.machine.*.hb`, `t.machine.*.cancel` |

## Running / configuration

`@thermite/core` is a library package with no CLI binary and no environment variables. Key entrypoints used by other workspaces:

```ts
import { API_RESOURCE_GROUPS, createDoorExecutor } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { createInitialState, reduce } from "@thermite/core/machine";
import { createPluginHost, PLUGIN_UI_SLOTS } from "@thermite/core/plugin";
import { DocsManifestSchema } from "@thermite/core/registries";
```

- Pass explicit `now` / `nowMs` timestamps to `reduce()`, `evaluatePolicy()`, `compileMcpTools()`, and `door.execute()`.
- Use `@thermite/core/client` in browser bundles; it accepts a custom `fetch` implementation and validates both request inputs and response payloads against each action's Zod schema.

## Testing & checks

Run from the repository root (Node.js `>= 22.19`):

```sh
npm run typecheck
npm --workspace=@thermite/core run typecheck
npm run check:boundaries
node scripts/test.mjs packages/core/tests/*.test.ts
```

The test suite covers metadata, state-machine reducers/breakers/recovery, NATS contracts & stream overrides, action registry & Door executor, campaign YAML/diff/patch/runtime/progress, policy profiles & scopes, plugin host/hooks/event reactors/agent extensions/CSS sanitization, KB chunking/query/RRF, Git remote parsing, provider auth-status, OpenCode Go helpers (`tests/opencode-go.test.ts`), & pricing, registries & docs manifest, telemetry/export contracts, and SSRF validation.
