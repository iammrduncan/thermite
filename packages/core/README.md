# `@thermite/core`

Pure Sans-I/O state machine, NATS JetStream contract, 58-action API registry, `PolicyGrant` evaluator, browser-safe HTTP client, campaign YAML/diff/patch primitives, knowledge query/chunking primitives, Git remote parser, and plugin host for Thermite.

## Role & boundaries

**Belongs here**

- Deterministic domain logic and shared TypeScript contracts with a single runtime dependency (`zod`).
- Zero `node:*` imports, zero filesystem, database, network, or NATS driver I/O, and zero implicit clock reads (`now` / `nowMs` are passed by callers). Safe to import from Control, Runner, CLI, and browser code (`@thermite/core/client`).
- **State machine (`./machine`):** Pure `reduce(state, event, now)` and `replay(initial, events)` over `21` `DomainEvent` types (`19` persisted plus ephemeral `machine.heartbeat` and `clock.tick`). Returns immutable `ControlState` and explicit `Effect` descriptors (`persist_pg`, `publish_nats`, `dispatch_job`, `cancel_job`, `invoke_harness_turn`, `trigger_advisor`, `notify_live`, `sync_git`) alongside safety circuit breakers (infra crash streak, identical invalid build loop, planner invalid-epoch fallback/pause, research oscillation window, audit holds/timeouts, advisor cooldowns, and stale heartbeats).
- **Bus contract (`./bus`):** `THERMITE` and `SYS` accounts, `3` JetStream stream specs (`EVENTS`, `JOBS`, `LIVE`), core NATS heartbeat/cancel subjects, subject token validation (`assertSubjectToken`), headers (`Thermite-Attempt`, `Thermite-Job`, `Thermite-Need`), and least-privilege `NKeyPrincipalSpec` templates (`control`, `runner`, `live-reader`, `backup`, `system`) with `isPrincipalAllowed()`.
- **API registry & Door (`./api`, `./client`):** Single-source `ActionDef` list (`CORE_ACTIONS`, `58` actions) compiled to REST paths (`/v1/*`), policy-filtered MCP tool descriptors (`compileMcpTools`), JSON Schema (`actionToJsonSchema`), and CLI paths (`cliCommandPath`). `createDoorExecutor()` validates inputs/outputs, enforces policy, and supports dynamic plugin actions (`registerPluginActions` / `unregisterPluginActions`).
- **Campaign primitives (`./campaign`):** Pure `zod`-only campaign YAML parser/renderer (`parseCampaignYaml`, `renderCampaignYaml`), `editable_paths` validation, surgical top-level YAML patching (`patchCampaignYamlTopLevel`), 4-tier diff classifier (`classifyCampaignDiff`, `canonicalizeJudgeContract`), and unified diff generator (`buildUnifiedDiff`).
- **Authorization (`./policy`):** `PolicyGrant` evaluation (`evaluatePolicy`, `checkPolicyAccess`) with profiles (`viewer`, `operator`, `autonomous_delegate`, `owner`) and `campaignIds` / `runIds` scope checks. Internal `run_worker` and `run_advisor` principals are unconditionally excluded from the Door.
- **Plugin host (`./plugin`):** `PluginApi`, `PluginManifestSchema` (`extensions["com.usethermite"]`, `uiEntry`, `PLUGIN_UI_SLOTS`), explicit endpoint auth contracts (`PluginEndpointAuth` on `route()` / `socket()`), semver/compatibility checks (`unfit()` against `plugin-breaks.json`), typed interfaces (`HarnessPlugin`, `WallPlugin`, `DevicePlugin`, `ComputePlugin`, `JudgePlugin`, `KbPluginHooks`), and verification gates (`verifyWall` / `getVerifiedWall`, `verifyJudge` / `getVerifiedJudge`).
- **Knowledge primitives (`./kb`):** Heading-aware Markdown chunker (`chunkKbDocument`), filter/phrase query parser (`parseKbQuery`), PostgreSQL `tsquery`/trigram compiler (`compilePgTsQueries`), and authority-weighted Reciprocal Rank Fusion (`fuseRrfCandidates`).
- **Git remote contracts (`./git`):** Pure Git remote URL parser, safety validator, and credential matcher (`parseGitRemoteUrl`, `validateSafeRepoUrl`, `matchGitCredential`).

**Stays out**

- PostgreSQL drivers, NATS clients, HTTP/WebSocket servers, child process execution, secret encryption, and UI components.

## Exports & layout

| Export subpath | Entrypoint | Contents |
| --- | --- | --- |
| `@thermite/core` | [`src/index.ts`](src/index.ts) | `THERMITE_VERSION`, `PACKAGE`, and re-exports of all subpaths below |
| `@thermite/core/errors` | [`src/errors.ts`](src/errors.ts) | `ThermiteError`, `ERROR_HTTP_STATUS`, `isThermiteError`, `isThermiteErrorCode` |
| `@thermite/core/machine` | [`src/machine/index.ts`](src/machine/index.ts) | `reduce`, `replay`, `createInitialState`, `DOMAIN_EVENT_TYPES`, `EFFECT_KINDS`, `DEFAULT_BREAKER_CONFIG`, breakers |
| `@thermite/core/bus` | [`src/bus/index.ts`](src/bus/index.ts) | `JETSTREAM_STREAMS`, `CORE_NATS_SUBJECTS`, `NATS_ACCOUNTS`, subject builders, NKey principal builders, `isPrincipalAllowed` |
| `@thermite/core/api` | [`src/api/index.ts`](src/api/index.ts) | `CORE_ACTIONS`, `ActionDef`, `defineAction`, `definePluginAction`, `createDoorExecutor`, `compileMcpTools`, `actionToJsonSchema`, `cliCommandPath` |
| `@thermite/core/campaign` | [`src/campaign/index.ts`](src/campaign/index.ts) | `parseCampaignYaml`, `renderCampaignYaml`, `applyCampaignManifestPatch`, `patchCampaignYamlTopLevel`, `classifyCampaignDiff`, `canonicalizeJudgeContract`, `buildUnifiedDiff` |
| `@thermite/core/client` | [`src/client.ts`](src/client.ts) | `createThermiteClient` (browser-safe typed `fetch` client for core and plugin `ActionDef`s) |
| `@thermite/core/policy` | [`src/policy/index.ts`](src/policy/index.ts) | `CORE_CAPABILITIES`, `PolicyGrant`, `POLICY_PROFILES`, `createGrantFromProfile`, `evaluatePolicy`, `checkPolicyAccess` |
| `@thermite/core/plugin` | [`src/plugin/index.ts`](src/plugin/index.ts) | `PluginApi`, `PluginManifestSchema`, `createPluginHost`, `unfit`, `HarnessPlugin`, `WallPlugin`, `DevicePlugin`, `ComputePlugin`, `JudgePlugin`, `KbPluginHooks` |
| `@thermite/core/kb` | [`src/kb/index.ts`](src/kb/index.ts) | `chunkKbDocument`, `parseKbQuery`, `compilePgTsQueries`, `fuseRrfCandidates`, `DEFAULT_KIND_AUTHORITY` |
| `@thermite/core/git` | [`src/git/index.ts`](src/git/index.ts) | `parseGitRemoteUrl`, `validateSafeRepoUrl`, `matchGitCredential`, `normalizeGitHost`, `normalizePathPrefix`, `hostsMatchWithAliases` |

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
import { createDoorExecutor } from "@thermite/core/api";
import { createThermiteClient } from "@thermite/core/client";
import { createInitialState, reduce } from "@thermite/core/machine";
import { createPluginHost } from "@thermite/core/plugin";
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

The test suite covers metadata (`core.test.ts`), reducers and breakers (`machine.test.ts`), NATS contracts (`bus.test.ts`), action registry and Door executor (`api.test.ts`), campaign YAML/diff/patch and epoch rules (`campaign-edit.test.ts`), policy profiles and scopes (`policy.test.ts`), plugin host and compatibility rules (`plugin.test.ts`), KB chunking/query/RRF (`kb.test.ts`), and Git remote parsing (`git-remote.test.ts`).
