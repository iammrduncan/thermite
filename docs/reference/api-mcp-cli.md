# Thermite v1 — API, MCP & CLI Reference

> **Auto-generated file — do not edit by hand.** Regenerate with `npm run docs:generate` (`node --experimental-strip-types scripts/generate-api-docs.mjs`) and verify freshness in CI with `--check`.

Thermite v1 defines one typed action registry in `packages/core/src/api/actions.ts` (`CORE_ACTIONS`). The same Zod input/output schemas and `PolicyGrant` capabilities automatically back REST (`/v1/*`), policy-filtered Streamable HTTP MCP (`POST /mcp`), the browser-safe client (`@thermite/core/client`), the unified CLI (`packages/cli`), the live Control Portal (`/docs`, `/v1/openapi.json`, `/v1/catalog.json`), and this reference.

## Surface Summary

| Metric | Value |
| --- | --- |
| Schema / Core version | `1.0.0-alpha.0` |
| Core actions (`CORE_ACTIONS`) | **90** |
| MCP tool coverage | **90 / 90 (100%)** |
| Special non-MCP endpoints | **33** |
| First-class ergonomic CLI commands | **20** |

## Policy Profile Coverage Matrix

Every Core action checks a single capability through `@thermite/core/policy` (`evaluatePolicy`). Built-in profiles compose cleanly without hardcoded `OWNER_ONLY_KINDS`, while internal run agents (`run_worker` and `run_advisor`) are structurally blocked from the Control Door regardless of grant.

| Profile / Principal | Kind | Allowed Core Actions | Coverage | Summary |
| --- | --- | --- | --- | --- |
| `viewer` | Read-only token | **40 / 90** | 44% | Inspect campaigns, runs, attempts, needs, machines, KB, settings, providers, and plugins. |
| `operator` | Day-to-day operator | **76 / 90** | 84% | Viewer capabilities plus starting/pausing runs, rejudging attempts, and managing compute. |
| `autonomous_delegate` | Full campaign delegation | **84 / 90** | 93% | End-to-end campaign operations (including promotions, needs, settings, terminal, and plugins) excluding `tokens:manage` and `plugins:manage`. |
| `owner` | Full control (`*`) | **90 / 90** | 100% | Unrestricted access including policy grant token lifecycle and plugin install/uninstall. |
| `run_worker` | Internal agent (blocked) | **0 / 90** | 0% | Structurally denied all Control Door actions regardless of grant; interacts only through sandboxed tools. |
| `run_advisor` | Internal agent (blocked) | **0 / 90** | 0% | Structurally denied all Control Door actions regardless of grant; emits advisory directives only. |

<details>
<summary>Per-action PolicyGrant matrix (90 actions across 4 profiles + 2 blocked internal principals)</summary>

| Action | Capability | `viewer` | `operator` | `autonomous_delegate` | `owner` | `run_worker` | `run_advisor` |
| --- | --- | :---: | :---: | :---: | :---: | :---: | :---: |
| `campaigns.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `campaigns.validate` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `campaigns.dry_run` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `campaigns.inspect_repo` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `campaigns.create` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `events.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `logs.query` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `logs.facets` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `logs.context` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `llm_requests.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `llm_requests.get` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `runs.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `runs.get` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `runs.start` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.pause` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.resume` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.close` | `runs:close` | — | — | Yes | Yes | — | — |
| `runs.archive` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.unarchive` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.update_config` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.get_campaign` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `runs.update_campaign` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.directives_mutate` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.set_frontier` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.trigger_teacher` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `ideas.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `ideas.enqueue` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `ideas.update` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `ideas.dismiss` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.confirm_bootstrap` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.retry_bootstrap` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.bootstrap_log` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `attempts.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `attempts.diff` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `attempts.logs` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `attempts.artifacts` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `attempts.artifact_get` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `attempts.rejudge` | `attempts:rejudge` | — | Yes | Yes | Yes | — | — |
| `attempts.invalidate` | `attempts:invalidate` | — | — | Yes | Yes | — | — |
| `promotions.approve` | `promotions:approve` | — | — | Yes | Yes | — | — |
| `needs.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `needs.resolve` | `needs:resolve` | — | — | Yes | Yes | — | — |
| `machines.list` | `compute:read` | Yes | Yes | Yes | Yes | — | — |
| `machines.local_host_get` | `compute:read` | Yes | Yes | Yes | Yes | — | — |
| `machines.local_host_configure` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.get` | `compute:read` | Yes | Yes | Yes | Yes | — | — |
| `machines.token_create` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.enroll` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.reverify` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.prune_runtime_cache` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.set_artifact_storage` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.drain` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.undrain` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.retire` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `kb.collections_list` | `kb:read` | Yes | Yes | Yes | Yes | — | — |
| `kb.collection_create` | `kb:write` | — | Yes | Yes | Yes | — | — |
| `kb.collection_update` | `kb:write` | — | Yes | Yes | Yes | — | — |
| `kb.tree` | `kb:read` | Yes | Yes | Yes | Yes | — | — |
| `kb.search` | `kb:read` | Yes | Yes | Yes | Yes | — | — |
| `kb.item_write` | `kb:write` | — | Yes | Yes | Yes | — | — |
| `kb.item_get` | `kb:read` | Yes | Yes | Yes | Yes | — | — |
| `kb.item_update` | `kb:write` | — | Yes | Yes | Yes | — | — |
| `kb.item_delete` | `kb:write` | — | Yes | Yes | Yes | — | — |
| `kb.item_upload` | `kb:write` | — | Yes | Yes | Yes | — | — |
| `kb.grants_list` | `kb:read` | Yes | Yes | Yes | Yes | — | — |
| `kb.grant_create` | `kb:write` | — | Yes | Yes | Yes | — | — |
| `kb.grant_revoke` | `kb:write` | — | Yes | Yes | Yes | — | — |
| `settings.get` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `settings.update` | `settings:write` | — | — | Yes | Yes | — | — |
| `providers.list` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `providers.catalog` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `providers.models` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `providers.update` | `settings:write` | — | — | Yes | Yes | — | — |
| `tokens.list` | `tokens:manage` | — | — | — | Yes | — | — |
| `tokens.create` | `tokens:manage` | — | — | — | Yes | — | — |
| `tokens.revoke` | `tokens:manage` | — | — | — | Yes | — | — |
| `plugins.list` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `plugins.install` | `plugins:manage` | — | — | — | Yes | — | — |
| `plugins.set_enabled` | `settings:write` | — | — | Yes | Yes | — | — |
| `plugins.update` | `plugins:manage` | — | — | — | Yes | — | — |
| `plugins.uninstall` | `plugins:manage` | — | — | — | Yes | — | — |
| `terminal.input` | `terminal:input` | — | — | Yes | Yes | — | — |
| `samples.matmul_cpu` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `templates.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `templates.get` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `system.updates` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `explorer.views_list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `explorer.views_save` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `explorer.views_delete` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `analytics.query` | `runs:read` | Yes | Yes | Yes | Yes | — | — |

</details>

## Core Actions (90)

All Core actions are exposed simultaneously via REST (`/v1/...`), MCP (`POST /mcp`, filtered per caller `PolicyGrant`), and CLI (`thermite <group> <subcommand>` with `--json` output and `--camelCase` / `--kebab-case` / `--snake_case` flags).

### `campaigns` (5)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`campaigns.list`**<br>List stored campaigns. | `GET /v1/campaigns` | `campaigns_list` | `thermite campaigns list` | `runs:read`<br>read-only | _None_ |
| **`campaigns.validate`**<br>Validate campaign yaml. | `POST /v1/campaigns/validate` | `campaigns_validate` | `thermite campaigns validate` | `runs:read`<br>read-only | `yaml` (string, required)<br>`repoUrl` (string, optional) |
| **`campaigns.dry_run`**<br>Dry-run campaign plan. | `POST /v1/campaigns/dry-run` | `campaigns_dry_run` | `thermite campaigns dry-run` | `runs:read`<br>read-only | `yaml` (string, required)<br>`machineIds` (string[], optional)<br>`repoUrl` (string, optional)<br>`gitCredentialId` (string, optional) |
| **`campaigns.inspect_repo`**<br>Inspect repository file tree and text snippets read-only. | `POST /v1/campaigns/inspect-repo` | `campaigns_inspect_repo` | `thermite campaigns inspect-repo` | `runs:read`<br>read-only | `repoUrl` (string, required)<br>`gitCredentialId` (string, optional)<br>`ref` (string, optional)<br>`paths` (string[], optional)<br>`maxFiles` (integer, optional, default `100`)<br>`maxBytesPerFile` (integer, optional, default `8192`) |
| **`campaigns.create`**<br>Create a campaign. | `POST /v1/campaigns` | `campaigns_create` | `thermite campaigns create` | `runs:write`<br>mutating | `name` (string, required)<br>`yaml` (string, required)<br>`repoUrl` (string, optional)<br>`gitCredentialId` (string, optional)<br>`readableCollectionIds` (string[], optional) |

### `runs` (17)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`runs.list`**<br>List campaign runs. | `GET /v1/runs` | `runs_list` | `thermite runs list` | `runs:read`<br>read-only | `campaignId` (string, optional)<br>`status` (`bootstrapping` \| `awaiting_confirmation` \| `running` \| `paused` \| `completed` \| `closed`, optional)<br>`mode` (`hill_climb` \| `goal` \| `research`, optional)<br>`q` (string, optional)<br>`archived` (boolean, optional)<br>`limit` (integer, optional) |
| **`runs.get`**<br>Get run details and config. | `GET /v1/runs/:runId` | `runs_get` | `thermite runs get` | `runs:read`<br>read-only | `runId` (string, required) |
| **`runs.start`**<br>Start a campaign run. | `POST /v1/campaigns/:campaignId/runs` | `runs_start` | `thermite runs start` | `runs:write`<br>mutating | `campaignId` (string, required)<br>`live` (boolean, optional)<br>`resources` (object, optional)<br>`parallelism` (object, optional)<br>`models` (object, optional)<br>`configOverrides` (Record<string, unknown>, optional)<br>`readableCollectionIds` (string[], optional)<br>`briefingItemIds` (integer[], optional)<br>`briefingText` (string, optional)<br>`ownRunOnly` (boolean, optional)<br>`parentRunId` (string, optional)<br>`parentHandoffRef` (string, optional)<br>`workflowGroupId` (string, optional)<br>`requireRemotePush` (boolean, optional) |
| **`runs.pause`**<br>Pause an active run. | `POST /v1/runs/:runId/pause` | `runs_pause` | `thermite runs pause` | `runs:write`<br>idempotent | `runId` (string, required)<br>`reason` (string, optional) |
| **`runs.resume`**<br>Resume a paused run. | `POST /v1/runs/:runId/resume` | `runs_resume` | `thermite runs resume` | `runs:write`<br>idempotent | `runId` (string, required)<br>`reason` (string, optional) |
| **`runs.close`**<br>Permanently close a run. | `POST /v1/runs/:runId/close` | `runs_close` | `thermite runs close` | `runs:close`<br>idempotent, destructive | `runId` (string, required)<br>`reason` (string, optional) |
| **`runs.archive`**<br>Archive a run to hide it from the left navigation rail. | `POST /v1/runs/:runId/archive` | `runs_archive` | `thermite runs archive` | `runs:write`<br>idempotent | `runId` (string, required) |
| **`runs.unarchive`**<br>Restore an archived run to the left navigation rail. | `POST /v1/runs/:runId/unarchive` | `runs_unarchive` | `thermite runs unarchive` | `runs:write`<br>idempotent | `runId` (string, required) |
| **`runs.update_config`**<br>Patch run config. | `PATCH /v1/runs/:runId/config` | `runs_update_config` | `thermite runs update-config` | `runs:write`<br>idempotent | `runId` (string, required)<br>`patch` (Record<string, unknown>, required)<br>`applyMode` (`next_attempt` \| `apply_now`, optional) |
| **`runs.get_campaign`**<br>Inspect run campaign manifest, mutability, and history. | `GET /v1/runs/:runId/campaign` | `runs_get_campaign` | `thermite runs get-campaign` | `runs:read`<br>read-only | `runId` (string, required)<br>`includeHistory` (boolean, optional) |
| **`runs.update_campaign`**<br>Edit a run campaign manifest in place with tiered mutability. | `PATCH /v1/runs/:runId/campaign` | `runs_update_campaign` | `thermite runs update-campaign` | `runs:write`<br>idempotent | `runId` (string, required)<br>`yaml` (string, optional)<br>`patch` (object, optional)<br>`expectedRevision` (integer, optional)<br>`applyMode` (`next_attempt` \| `apply_now`, optional)<br>`confirmComparabilityBreak` (boolean, optional)<br>`calibrateAA` (boolean, optional)<br>`resume` (boolean, optional)<br>`resolveBlockingNeeds` (boolean, optional)<br>`reason` (string, optional)<br>`dryRun` (boolean, optional) |
| **`runs.directives_mutate`**<br>Add or dismiss scoped steering directives on a run. | `POST /v1/runs/:runId/directives` | `runs_directives_mutate` | `thermite runs directives-mutate` | `runs:write`<br>mutating | `runId` (string, required)<br>`action` (`add` \| `remove`, required)<br>`kind` (`avoid` \| `focus` \| `constraint`, optional)<br>`instruction` (string, optional)<br>`laneId` (string, optional)<br>`pathPattern` (string, optional)<br>`condition` (string, optional)<br>`directiveId` (string, optional) |
| **`runs.set_frontier`**<br>Pin, advance, or revert the Goal working base without terminating the run. | `POST /v1/runs/:runId/frontier` | `runs_set_frontier` | `thermite runs set-frontier` | `runs:write`<br>idempotent | `runId` (string, required)<br>`attemptId` (string \| null, required)<br>`laneId` (string, optional)<br>`reason` (string, optional) |
| **`runs.trigger_teacher`**<br>Trigger an on-demand Teacher research and review round on a run. | `POST /v1/runs/:runId/trigger-teacher` | `runs_trigger_teacher` | `thermite runs trigger-teacher` | `runs:write`<br>idempotent | `runId` (string, required)<br>`topic` (string, optional)<br>`laneId` (string, optional) |
| **`runs.confirm_bootstrap`**<br>Confirm Teacher bootstrap config and start run. | `POST /v1/runs/:runId/bootstrap/confirm` | `runs_confirm_bootstrap` | `thermite runs confirm-bootstrap` | `runs:write`<br>idempotent | `runId` (string, required)<br>`yaml` (string, optional)<br>`runtime` (object \| null, optional)<br>`patch` (Record<string, unknown>, optional) |
| **`runs.retry_bootstrap`**<br>Ask Teacher to revise the bootstrap config. | `POST /v1/runs/:runId/bootstrap/retry` | `runs_retry_bootstrap` | `thermite runs retry-bootstrap` | `runs:write`<br>mutating | `runId` (string, required)<br>`feedback` (string, optional)<br>`models` (object \| null, optional) |
| **`runs.bootstrap_log`**<br>Fetch buffered Teacher bootstrap live log entries. | `GET /v1/runs/:runId/bootstrap/log` | `runs_bootstrap_log` | `thermite runs bootstrap-log` | `runs:read`<br>read-only | `runId` (string, required) |

### `events` (1)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`events.list`**<br>Query persisted control domain events. | `GET /v1/events` | `events_list` | `thermite events list` | `runs:read`<br>read-only | `runId` (string, optional)<br>`type` (string, optional)<br>`sinceSeq` (integer, optional)<br>`limit` (number, optional) |

### `attempts` (7)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`attempts.list`**<br>List run attempts. | `GET /v1/runs/:runId/attempts` | `attempts_list` | `thermite attempts list` | `runs:read`<br>read-only | `runId` (string, required)<br>`limit` (integer, optional)<br>`offset` (integer, optional)<br>`order` (`asc` \| `desc`, optional)<br>`status` (`submitted` \| `judged` \| `held` \| `promoted` \| `declined` \| `invalidated` \| `aborted`, optional)<br>`epoch` (integer, optional) |
| **`attempts.diff`**<br>Inspect unified git diff for an attempt. | `GET /v1/runs/:runId/attempts/:attemptId/diff` | `attempts_diff` | `thermite attempts diff` | `runs:read`<br>read-only | `runId` (string, required)<br>`attemptId` (string, required)<br>`compareTo` (`parent` \| `epoch_base`, optional) |
| **`attempts.logs`**<br>Inspect durable stdout, stderr, and optional agent trace logs for an attempt. | `GET /v1/runs/:runId/attempts/:attemptId/logs` | `attempts_logs` | `thermite attempts logs` | `runs:read`<br>read-only | `runId` (string, required)<br>`attemptId` (string, required)<br>`jobId` (string, optional)<br>`stepId` (string, optional)<br>`stream` (`stdout` \| `stderr`, optional)<br>`includeAgentTrace` (boolean, optional, default `false`)<br>`tailLines` (integer, optional)<br>`limit` (integer, optional, default `200`)<br>`cursor` (string, optional) |
| **`attempts.artifacts`**<br>List bounded judge-captured artifacts for an attempt. | `GET /v1/runs/:runId/attempts/:attemptId/artifacts` | `attempts_artifacts` | `thermite attempts artifacts` | `runs:read`<br>read-only | `runId` (string, required)<br>`attemptId` (string, required) |
| **`attempts.artifact_get`**<br>Fetch a judge-captured artifact for an attempt (raw bytes over REST; base64 JSON envelope via MCP or x-thermite-artifact-format: json). | `GET /v1/runs/:runId/attempts/:attemptId/artifacts/:name` | `attempts_artifact_get` | `thermite attempts artifact-get` | `runs:read`<br>read-only | `runId` (string, required)<br>`attemptId` (string, required)<br>`name` (string, required) |
| **`attempts.rejudge`**<br>Rejudge an attempt. | `POST /v1/runs/:runId/attempts/:attemptId/rejudge` | `attempts_rejudge` | `thermite attempts rejudge` | `attempts:rejudge`<br>mutating | `runId` (string, required)<br>`attemptId` (string, required)<br>`reason` (string, required) |
| **`attempts.invalidate`**<br>Invalidate verdict. | `POST /v1/runs/:runId/attempts/:attemptId/invalidate` | `attempts_invalidate` | `thermite attempts invalidate` | `attempts:invalidate`<br>idempotent, destructive | `runId` (string, required)<br>`attemptId` (string, required)<br>`reason` (string, required) |

### `promotions` (1)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`promotions.approve`**<br>Approve promotion. | `POST /v1/runs/:runId/attempts/:attemptId/promote` | `promotions_approve` | `thermite promotions approve` | `promotions:approve`<br>mutating | `runId` (string, required)<br>`attemptId` (string, required)<br>`note` (string, optional) |

### `needs` (2)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`needs.list`**<br>List open or resolved needs. | `GET /v1/needs` | `needs_list` | `thermite needs list` | `runs:read`<br>read-only | `runId` (string, optional)<br>`status` (`open` \| `resolved`, optional) |
| **`needs.resolve`**<br>Resolve open need. | `POST /v1/needs/:needId/resolve` | `needs_resolve` | `thermite needs resolve` | `needs:resolve`<br>idempotent | `needId` (string, required)<br>`runId` (string, optional)<br>`resolution` (`approve` \| `decline` \| `override` \| `resume` \| `dismiss`, required)<br>`note` (string, optional) |

### `machines` (12)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`machines.list`**<br>List enrolled machines. | `GET /v1/machines` | `machines_list` | `thermite machines list` | `compute:read`<br>read-only | `status` (`online` \| `draining` \| `offline` \| `retired`, optional) |
| **`machines.local_host_get`**<br>Inspect local host hardware, runner status, and device constraints. | `GET /v1/machines/local-host` | `machines_local_host_get` | `thermite machines local-host-get` | `compute:read`<br>read-only | _None_ |
| **`machines.local_host_configure`**<br>Queue local host runner enrollment or update allowed devices. | `POST /v1/machines/local-host/configure` | `machines_local_host_configure` | `thermite machines local-host-configure` | `compute:manage`<br>mutating | `name` (string, optional)<br>`devices` (string[] \| null, optional)<br>`wall` (`host` \| `container`, optional) |
| **`machines.get`**<br>Get machine details. | `GET /v1/machines/:machineId` | `machines_get` | `thermite machines get` | `compute:read`<br>read-only | `machineId` (string, required) |
| **`machines.token_create`**<br>Mint join token. | `POST /v1/machines/tokens` | `machines_token_create` | `thermite machine token` | `compute:manage`<br>mutating | `label` (string, required)<br>`ttlSeconds` (integer, optional) |
| **`machines.enroll`**<br>Enroll machine runner. | `POST /v1/machines/enroll` | `machines_enroll` | `thermite machines enroll` | `compute:manage`<br>mutating | `token` (string, required)<br>`publicKey` (string, required)<br>`name` (string, required)<br>`wallPlugin` (string, required)<br>`wallVersion` (string, required)<br>`devices` (object[], required)<br>`runnerVersion` (string, optional) |
| **`machines.reverify`**<br>Queue immediate wall self-test reverification on a runner. | `POST /v1/machines/:machineId/reverify` | `machines_reverify` | `thermite machines reverify` | `compute:manage`<br>idempotent | `machineId` (string, required) |
| **`machines.prune_runtime_cache`**<br>Queue runtime OCI image or artifact cache prune on a compute runner. | `POST /v1/machines/:machineId/runtime-cache/prune` | `machines_prune_runtime_cache` | `thermite machines prune-cache` | `compute:manage`<br>idempotent | `machineId` (string, required)<br>`maxCacheGb` (number, optional)<br>`all` (boolean, optional)<br>`scope` (`images` \| `artifacts` \| `build_cache` \| `all`, optional) |
| **`machines.set_artifact_storage`**<br>Configure per-machine artifact storage target (container_volume or runner_host). | `PATCH /v1/machines/:machineId/artifact-storage` | `machines_set_artifact_storage` | `thermite machines set-artifact-storage` | `compute:manage`<br>idempotent | `machineId` (string, required)<br>`artifactStorage` (`container_volume` \| `runner_host`, required) |
| **`machines.drain`**<br>Drain compute machine. | `POST /v1/machines/:machineId/drain` | `machines_drain` | `thermite machines drain` | `compute:manage`<br>idempotent | `machineId` (string, required)<br>`reason` (string, optional) |
| **`machines.undrain`**<br>Restore a draining compute machine to online or offline without clearing degraded state. | `POST /v1/machines/:machineId/undrain` | `machines_undrain` | `thermite machines undrain` | `compute:manage`<br>idempotent | `machineId` (string, required)<br>`reason` (string, optional) |
| **`machines.retire`**<br>Retire compute machine. | `DELETE /v1/machines/:machineId` | `machines_retire` | `thermite machines retire` | `compute:manage`<br>idempotent, destructive | `machineId` (string, required)<br>`reason` (string, optional) |

### `kb` (13)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`kb.collections_list`**<br>List KB collections. | `GET /v1/kb/collections` | `kb_collections_list` | `thermite kb collections-list` | `kb:read`<br>read-only | `kind` (`campaign` \| `shared` \| `private`, optional)<br>`campaignId` (string, optional) |
| **`kb.collection_create`**<br>Create KB collection. | `POST /v1/kb/collections` | `kb_collection_create` | `thermite kb collection-create` | `kb:write`<br>mutating | `name` (string, required)<br>`kind` (`campaign` \| `shared` \| `private`, required)<br>`campaignId` (string, optional)<br>`description` (string, optional)<br>`autoGrantNewCampaigns` (boolean, optional) |
| **`kb.collection_update`**<br>Update KB collection metadata or auto-grant policy. | `PATCH /v1/kb/collections/:collectionId` | `kb_collection_update` | `thermite kb collection-update` | `kb:write`<br>idempotent | `collectionId` (string, required)<br>`name` (string, optional)<br>`description` (string \| null, optional)<br>`autoGrantNewCampaigns` (boolean, optional) |
| **`kb.tree`**<br>Browse hierarchical folders, documents, and virtual attempt-log entries in a KB collection. | `GET /v1/kb/tree` | `kb_tree` | `thermite kb tree` | `kb:read`<br>read-only | `collectionId` (string, required)<br>`runId` (string, optional)<br>`prefix` (string, optional)<br>`depth` (integer, optional) |
| **`kb.search`**<br>Search knowledge collections. | `POST /v1/kb/search` | `kb_search` | `thermite kb search` | `kb:read`<br>read-only | `query` (string, optional, default `""`)<br>`collectionIds` (string[], optional)<br>`campaignId` (string, optional)<br>`runId` (string, optional)<br>`collectionKind` (`campaign` \| `shared` \| `private`, optional)<br>`includeGranted` (boolean, optional)<br>`pathPrefix` (string, optional)<br>`includeAttemptLog` (boolean, optional)<br>`include_transcripts` (boolean, optional, default `false`)<br>`limit` (integer, optional, default `10`) |
| **`kb.item_write`**<br>Write knowledge item. | `POST /v1/kb/collections/:collectionId/items` | `kb_item_write` | `thermite kb item-write` | `kb:write`<br>idempotent | `collectionId` (string, required)<br>`title` (string, required)<br>`content` (string, required)<br>`kind` (`note` \| `lesson` \| `plan` \| `finding` \| `decision` \| `experiment` \| `attempt` \| `verdict` \| `doc` \| `source` \| `transcript`, optional, default `"note"`)<br>`campaignId` (string, optional)<br>`runId` (string, optional)<br>`path` (string, optional)<br>`ref` (string, optional)<br>`mime` (string, optional)<br>`expectedVersion` (integer, optional)<br>`tags` (string[], optional) |
| **`kb.item_get`**<br>Get knowledge item details. | `GET /v1/kb/items/:itemId` | `kb_item_get` | `thermite kb item-get` | `kb:read`<br>read-only | `itemId` (string, required)<br>`maxChars` (integer, optional)<br>`offset` (integer, optional)<br>`includeVersions` (boolean, optional) |
| **`kb.item_update`**<br>Update or move a knowledge item and append a new version. | `PATCH /v1/kb/items/:itemId` | `kb_item_update` | `thermite kb item-update` | `kb:write`<br>idempotent | `itemId` (string, required)<br>`title` (string, optional)<br>`content` (string, optional)<br>`path` (string \| null, optional)<br>`kind` (`note` \| `lesson` \| `plan` \| `finding` \| `decision` \| `experiment` \| `attempt` \| `verdict` \| `doc` \| `source` \| `transcript`, optional)<br>`tags` (string[], optional)<br>`expectedVersion` (integer, optional) |
| **`kb.item_delete`**<br>Delete a knowledge item and reclaim orphaned blobs. | `DELETE /v1/kb/items/:itemId` | `kb_item_delete` | `thermite kb item-delete` | `kb:write`<br>idempotent, destructive | `itemId` (string, required) |
| **`kb.item_upload`**<br>Upload a bounded binary or text document into a KB collection. | `POST /v1/kb/collections/:collectionId/upload` | `kb_item_upload` | `thermite kb item-upload` | `kb:write`<br>mutating | `collectionId` (string, required)<br>`filename` (string, required)<br>`mime` (string, optional)<br>`contentBase64` (string, required)<br>`path` (string, optional)<br>`title` (string, optional)<br>`kind` (`note` \| `lesson` \| `plan` \| `finding` \| `decision` \| `experiment` \| `attempt` \| `verdict` \| `doc` \| `source` \| `transcript`, optional)<br>`tags` (string[], optional)<br>`runId` (string, optional) |
| **`kb.grants_list`**<br>List knowledge collection grants. | `GET /v1/kb/grants` | `kb_grants_list` | `thermite kb grants-list` | `kb:read`<br>read-only | `granteeCollection` (string, optional)<br>`targetCollection` (string, optional) |
| **`kb.grant_create`**<br>Grant collection read access. | `POST /v1/kb/grants` | `kb_grant_create` | `thermite kb grant-create` | `kb:write`<br>idempotent | `granteeCollection` (string, required)<br>`targetCollection` (string, required) |
| **`kb.grant_revoke`**<br>Revoke collection read access. | `DELETE /v1/kb/grants` | `kb_grant_revoke` | `thermite kb grant-revoke` | `kb:write`<br>idempotent, destructive | `granteeCollection` (string, required)<br>`targetCollection` (string, required) |

### `settings` (2)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`settings.get`**<br>Read control settings. | `GET /v1/settings` | `settings_get` | `thermite settings get` | `settings:read`<br>read-only | `section` (string, optional) |
| **`settings.update`**<br>Update control settings. | `PATCH /v1/settings` | `settings_update` | `thermite settings update` | `settings:write`<br>idempotent | `patch` (Record<string, unknown>, required) |

### `providers` (4)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`providers.list`**<br>List connected model providers. | `GET /v1/providers` | `providers_list` | `thermite providers list` | `settings:read`<br>read-only | _None_ |
| **`providers.catalog`**<br>List bundled model provider catalog definitions. | `GET /v1/providers/catalog` | `providers_catalog` | `thermite providers catalog` | `settings:read`<br>read-only | _None_ |
| **`providers.models`**<br>List available models for a provider. | `GET /v1/providers/:providerId/models` | `providers_models` | `thermite providers models` | `settings:read`<br>read-only | `providerId` (string, required)<br>`refresh` (boolean, optional) |
| **`providers.update`**<br>Update non-secret provider defaults. | `PATCH /v1/providers/:providerId` | `providers_update` | `thermite providers update` | `settings:write`<br>idempotent | `providerId` (string, required)<br>`name` (string, optional)<br>`enabled` (boolean, optional)<br>`defaultModel` (string \| null, optional)<br>`defaultEffort` (`default` \| `off` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` \| null, optional)<br>`modelIds` (string[], optional)<br>`contextWindow` (integer \| null, optional)<br>`temperature` (number \| null, optional)<br>`topP` (number \| null, optional)<br>`setAsWorkspaceDefault` (boolean, optional) |

### `tokens` (3)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`tokens.list`**<br>List policy grants. | `GET /v1/tokens` | `tokens_list` | `thermite tokens list` | `tokens:manage`<br>read-only | `includeRevoked` (boolean, optional) |
| **`tokens.create`**<br>Mint policy grant token. | `POST /v1/tokens` | `tokens_create` | `thermite tokens create` | `tokens:manage`<br>mutating | `label` (string, required)<br>`principalKind` (`owner_session` \| `delegated_agent` \| `operator_token` \| `ci_token`, required)<br>`profile` (`viewer` \| `operator` \| `autonomous_delegate` \| `owner`, optional)<br>`capabilities` (string[], optional)<br>`scope` (object, optional)<br>`expiresAt` (string, optional) |
| **`tokens.revoke`**<br>Revoke policy grant. | `DELETE /v1/tokens/:grantId` | `tokens_revoke` | `thermite tokens revoke` | `tokens:manage`<br>idempotent, destructive | `grantId` (string, required) |

### `plugins` (5)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`plugins.list`**<br>List installed plugins. | `GET /v1/plugins` | `plugins_list` | `thermite plugins list` | `settings:read`<br>read-only | `refresh` (boolean, optional) |
| **`plugins.install`**<br>Install plugin package from slug or Git URL. | `POST /v1/plugins/install` | `plugins_install` | `thermite plugins install` | `plugins:manage`<br>mutating | `source` (string, required)<br>`ref` (string, optional)<br>`gitCredentialId` (string, optional)<br>`settings` (Record<string, string>, optional) |
| **`plugins.set_enabled`**<br>Enable or disable an installed plugin. | `PATCH /v1/plugins/:name` | `plugins_set_enabled` | `thermite plugins set-enabled` | `settings:write`<br>idempotent | `name` (string, required)<br>`enabled` (boolean, required) |
| **`plugins.update`**<br>Upgrade an installed plugin package safely in place. | `POST /v1/plugins/:name/update` | `plugins_update` | `thermite plugins update` | `plugins:manage`<br>idempotent | `name` (string, required)<br>`version` (string, optional)<br>`source` (`auto` \| `remote` \| `bundled` \| `local`, optional) |
| **`plugins.uninstall`**<br>Uninstall plugin package. | `DELETE /v1/plugins/:pluginName` | `plugins_uninstall` | `thermite plugins uninstall` | `plugins:manage`<br>idempotent, destructive | `pluginName` (string, required) |

### `terminal` (1)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`terminal.input`**<br>Send terminal input. | `POST /v1/runs/:runId/terminal` | `terminal_input` | `thermite terminal input` | `terminal:input`<br>mutating | `runId` (string, required)<br>`laneId` (string, optional)<br>`data` (string, required) |

### `samples` (1)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`samples.matmul_cpu`**<br>Fetch bundled matmul-cpu starter campaign YAML. | `GET /v1/samples/matmul-cpu` | `samples_matmul_cpu` | `thermite samples matmul-cpu` | `runs:read`<br>read-only | _None_ |

### `templates` (2)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`templates.list`**<br>List curated campaign starter templates. | `GET /v1/templates` | `templates_list` | `thermite templates list` | `runs:read`<br>read-only | `category` (string, optional)<br>`mode` (`hill_climb` \| `goal` \| `research`, optional)<br>`q` (string, optional)<br>`refresh` (boolean, optional) |
| **`templates.get`**<br>Fetch a verified campaign starter template YAML by slug. | `GET /v1/templates/:templateId` | `templates_get` | `thermite templates get` | `runs:read`<br>read-only | `templateId` (string, required)<br>`refresh` (boolean, optional) |

### `system` (1)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`system.updates`**<br>Check Control release, runner version drift, and plugin updates. | `GET /v1/system/updates` | `system_updates` | `thermite system updates` | `settings:read`<br>read-only | `refresh` (boolean, optional) |

### `explorer` (3)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`explorer.views_list`**<br>List persisted Explorer saved views. | `GET /v1/explorer/views` | `explorer_views_list` | `thermite explorer views` | `runs:read`<br>read-only | `runId` (string, optional)<br>`campaignId` (string, optional) |
| **`explorer.views_save`**<br>Create or update a persisted Explorer saved view. | `POST /v1/explorer/views` | `explorer_views_save` | `thermite explorer view-save` | `runs:write`<br>idempotent | `id` (string, optional)<br>`name` (string, required)<br>`description` (string, optional, default `""`)<br>`scopeRunIds` (string[] \| null, optional)<br>`scopeCampaignIds` (string[] \| null, optional)<br>`querySpec` (object, required) |
| **`explorer.views_delete`**<br>Delete a persisted Explorer saved view. | `DELETE /v1/explorer/views/:viewId` | `explorer_views_delete` | `thermite explorer view-delete` | `runs:write`<br>idempotent, destructive | `viewId` (string, required) |

### `analytics` (1)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`analytics.query`**<br>Run an allowlisted parameterized analytics aggregation query. | `POST /v1/analytics/query` | `analytics_query` | `thermite analytics query` | `runs:read`<br>read-only | `dataset` (`llm_requests` \| `logs` \| `attempts` \| `events` \| `machines`, required)<br>`measures` (object[], required)<br>`groupBy` (`model` \| `provider` \| `run_id` \| `campaign_id` \| `lane_id` \| `role` \| `machine_id` \| `source` \| `stream` \| `level` \| `outcome` \| `status` \| `step_id`[], optional, default `[]`)<br>`timeBucketSec` (integer, optional)<br>`filters` (object[], optional, default `[]`)<br>`timeRange` (`15m` \| `1h` \| `6h` \| `24h` \| `7d` \| `14d` \| `30d` \| `90d`, optional)<br>`fromMs` (integer, optional)<br>`toMs` (integer, optional)<br>`orderBy` (object[], optional, default `[]`)<br>`limit` (integer, optional, default `100`) |

### `ideas` (4)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`ideas.list`**<br>List priority queue ideas for a run. | `GET /v1/runs/:runId/ideas` | `ideas_list` | `thermite ideas list` | `runs:read`<br>read-only | `runId` (string, required)<br>`status` (`queued` \| `claimed` \| `completed` \| `dismissed` \| `superseded` \| `stalled`, optional)<br>`priority` (`urgent` \| `high` \| `normal` \| `low`, optional)<br>`producerKind` (`owner` \| `worker` \| `teacher` \| `reviewer` \| `auditor` \| `mcp` \| `thermy` \| `system`, optional)<br>`targetGoalId` (string, optional)<br>`laneId` (string, optional)<br>`limit` (integer, optional)<br>`order` (`priority` \| `newest` \| `oldest`, optional) |
| **`ideas.enqueue`**<br>Enqueue a prioritized work idea on a run. | `POST /v1/runs/:runId/ideas` | `ideas_enqueue` | `thermite ideas enqueue` | `runs:write`<br>idempotent | `runId` (string, required)<br>`ideaId` (string, optional)<br>`title` (string, required)<br>`body` (string, optional)<br>`priority` (`urgent` \| `high` \| `normal` \| `low`, optional, default `"normal"`)<br>`score` (number, optional)<br>`laneId` (string, optional)<br>`payload` (object, optional)<br>`targetGoalIds` (string[], optional)<br>`baseAttemptId` (string, optional)<br>`forceBase` (boolean, optional)<br>`filesHint` (string[], optional)<br>`strategyTag` (string, optional)<br>`hypothesis` (string, optional)<br>`expectedDirection` (`min` \| `max`, optional)<br>`questionId` (string, optional)<br>`hypothesisId` (string, optional)<br>`researchPath` (string, optional)<br>`seedUrls` (string[], optional)<br>`stance` (`support` \| `refute` \| `explore` \| `verify`, optional)<br>`producerKind` (`owner` \| `worker` \| `teacher` \| `reviewer` \| `auditor` \| `mcp` \| `thermy` \| `system`, optional)<br>`novel` (boolean, optional) |
| **`ideas.update`**<br>Update priority, lane, or details of a queued idea. | `PATCH /v1/runs/:runId/ideas/:ideaId` | `ideas_update` | `thermite ideas update` | `runs:write`<br>idempotent | `runId` (string, required)<br>`ideaId` (string, required)<br>`title` (string, optional)<br>`body` (string \| null, optional)<br>`priority` (`urgent` \| `high` \| `normal` \| `low`, optional)<br>`score` (number \| null, optional)<br>`laneId` (string \| null, optional)<br>`targetGoalIds` (string[], optional)<br>`filesHint` (string[], optional)<br>`payload` (object, optional) |
| **`ideas.dismiss`**<br>Dismiss or supersede an idea on a run. | `POST /v1/runs/:runId/ideas/:ideaId/dismiss` | `ideas_dismiss` | `thermite ideas dismiss` | `runs:write`<br>idempotent | `runId` (string, required)<br>`ideaId` (string, required)<br>`reason` (string, optional, default `"dismissed"`)<br>`supersededByIdeaId` (string, optional) |

### `llm_requests` (2)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`llm_requests.list`**<br>List captured LLM request/response exchanges (metadata only). | `GET /v1/llm-requests` | `llm_requests_list` | `thermite llm-requests list` | `runs:read`<br>read-only | `runId` (string, optional)<br>`campaignId` (string, optional)<br>`attemptId` (string, optional)<br>`laneId` (string, optional)<br>`role` (string, optional)<br>`providerId` (string, optional)<br>`modelId` (string, optional)<br>`httpStatus` (integer, optional)<br>`errorsOnly` (boolean, optional, default `false`)<br>`fromMs` (integer, optional)<br>`toMs` (integer, optional)<br>`limit` (integer, optional, default `50`)<br>`cursor` (string, optional) |
| **`llm_requests.get`**<br>Fetch a captured LLM request/response exchange with scrubbed payloads. | `GET /v1/llm-requests/:requestId` | `llm_requests_get` | `thermite llm-requests get` | `runs:read`<br>read-only | `requestId` (string, required) |

### `logs` (3)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`logs.query`**<br>Query unified logs, agent traces, LLM requests, events, and system records. | `GET /v1/logs` | `logs_query` | `thermite logs query` | `runs:read`<br>read-only | `sources` (`attempt_log` \| `llm_request` \| `agent_trace` \| `prepare_log` \| `domain_event` \| `system_log`[], optional)<br>`streams` (`stdout` \| `stderr` \| `llm` \| `trace` \| `event` \| `audit` \| `system`[], optional)<br>`levels` (`debug` \| `info` \| `warn` \| `error`[], optional)<br>`runId` (string, optional)<br>`campaignId` (string, optional)<br>`attemptId` (string, optional)<br>`jobId` (string, optional)<br>`stepId` (string, optional)<br>`machineId` (string, optional)<br>`laneId` (string, optional)<br>`modelId` (string, optional)<br>`providerId` (string, optional)<br>`outcome` (string, optional)<br>`exclude` (string[], optional)<br>`q` (string, optional)<br>`fromMs` (integer, optional)<br>`toMs` (integer, optional)<br>`order` (`desc` \| `asc`, optional, default `"desc"`)<br>`sort` (`time` \| `duration`, optional)<br>`limit` (integer, optional, default `100`)<br>`cursor` (string, optional)<br>`includeHistogram` (boolean, optional, default `false`)<br>`buckets` (integer, optional, default `24`)<br>`includeContentPreview` (boolean, optional) |
| **`logs.facets`**<br>Aggregate facet counts and histogram buckets for unified log queries. | `GET /v1/logs/facets` | `logs_facets` | `thermite logs facets` | `runs:read`<br>read-only | `sources` (`attempt_log` \| `llm_request` \| `agent_trace` \| `prepare_log` \| `domain_event` \| `system_log`[], optional)<br>`streams` (`stdout` \| `stderr` \| `llm` \| `trace` \| `event` \| `audit` \| `system`[], optional)<br>`levels` (`debug` \| `info` \| `warn` \| `error`[], optional)<br>`runId` (string, optional)<br>`campaignId` (string, optional)<br>`attemptId` (string, optional)<br>`jobId` (string, optional)<br>`stepId` (string, optional)<br>`machineId` (string, optional)<br>`laneId` (string, optional)<br>`modelId` (string, optional)<br>`providerId` (string, optional)<br>`outcome` (string, optional)<br>`exclude` (string[], optional)<br>`q` (string, optional)<br>`fromMs` (integer, optional)<br>`toMs` (integer, optional)<br>`buckets` (integer, optional, default `24`)<br>`topN` (integer, optional, default `12`) |
| **`logs.context`**<br>Fetch surrounding lines before and after a log entry. | `GET /v1/logs/:entryId/context` | `logs_context` | `thermite logs context` | `runs:read`<br>read-only | `entryId` (string, required)<br>`before` (integer, optional, default `20`)<br>`after` (integer, optional, default `20`) |

## Special Non-MCP Endpoints (33)

The Control server exposes 33 non-MCP HTTP/WebSocket endpoints for unauthenticated health/bootstrap probes, browser cookie auth, Server-Sent Events (SSE), sealed provider credential management, interactive provider OAuth/device-code sign-in, the MCP transport itself, read-only Git Smart HTTP runner clones, and the NATS WebSocket tunnel. None are exposed as MCP tools by design.

| Endpoint | Group | Auth | Summary | Why Non-MCP |
| --- | --- | --- | --- | --- |
| `GET /v1/health`<br>(`system.health`) | `system` | `none` | Liveness probe returning version, NATS URL, WS fallback, and bus CA. | Unauthenticated HTTP probe for load balancers, containers, and runner bootstrap. |
| `GET /v1/auth/status`<br>(`auth.status`) | `auth` | `none` | Check whether an owner exists and whether the current request is authenticated. | Public bootstrap and session probe used by web UIs to resume onboarding or sign-in cleanly. |
| `POST /v1/auth/bootstrap`<br>(`auth.bootstrap`) | `auth` | `none` | One-time owner account creation issuing an HttpOnly session cookie. | First-run credential bootstrap sets browser cookie before any PolicyGrant token exists. |
| `POST /v1/auth/login`<br>(`auth.login`) | `auth` | `none` | Authenticate owner credentials and issue an HttpOnly session cookie. | Interactive browser cookie login; MCP callers authenticate with Bearer PolicyGrant tokens. |
| `POST /v1/auth/logout`<br>(`auth.logout`) | `auth` | `session_cookie` | Invalidate the current browser session and clear its cookie. | Browser cookie lifecycle route; stateless MCP tokens are revoked via tokens.revoke. |
| `GET /v1/auth/me`<br>(`auth.me`) | `auth` | `bearer_or_session` | Inspect the authenticated principal and active PolicyGrant. | HTTP auth introspection helper used by web UIs and diagnostics to verify credentials. |
| `GET /v1/auth/profile`<br>(`auth.profile_get`) | `auth` | `session_cookie` | Read the signed-in owner's profile details. | Owner browser session account route; Bearer tokens cannot read or mutate owner credentials. |
| `PATCH /v1/auth/profile`<br>(`auth.profile_update`) | `auth` | `session_cookie` | Update the signed-in owner's username, display name, or avatar. | Owner browser session account route; Bearer tokens cannot read or mutate owner credentials. |
| `POST /v1/auth/password`<br>(`auth.password_change`) | `auth` | `session_cookie` | Change the signed-in owner's password and invalidate other sessions. | Interactive owner credential rotation requiring the active browser session and current password. |
| `POST /v1/machines/preflight`<br>(`machines.preflight`) | `machines` | `join_token` | Non-destructively check a runner join token before enrollment. | Pre-enrollment runner bootstrap check using a one-time join token before any PolicyGrant exists. |
| `GET /v1/runs/:runId/live`<br>(`runs.live`) | `runs` | `runs:read` | Stream live run events over Server-Sent Events (SSE). | Long-lived SSE event stream forwarding NATS live subjects to browsers, not an RPC MCP tool. |
| `GET /v1/logs/live`<br>(`logs.live`) | `runs` | `runs:read` | Stream live scrubbed logs, traces, events, and LLM metadata over Server-Sent Events (SSE). | Long-lived unified SSE live tail filtered by PolicyGrant scope, not an RPC MCP tool. |
| `POST /v1/explorer/export`<br>(`explorer.export`) | `runs` | `runs:read` | Stream filtered Explorer logs, events, and optional LLM payloads as JSONL or CSV. | Streaming Plane 2 NDJSON/CSV download bounded at 50,000 rows and 100 MiB with PolicyGrant scoping and Plane 1 Git clone cross-links, not an RPC MCP tool. |
| `GET /v1/git/credentials`<br>(`git.credentials_list`) | `settings` | `session_cookie` | List non-secret Git credential summaries configured on Control. | Owner browser session route returning host/prefix metadata and public keys outside MCP; raw secrets are never returned. |
| `POST /v1/git/credentials`<br>(`git.credentials_create`) | `settings` | `session_cookie` | Create a sealed Git HTTPS PAT, pasted SSH key, or generated Ed25519 deploy key. | Owner browser session route sealing Git credentials into Control's encrypted secrets store outside MCP. |
| `PATCH /v1/git/credentials/:credentialId`<br>(`git.credentials_update`) | `settings` | `session_cookie` | Update Git credential metadata or rotate its sealed secret. | Owner browser session route mutating or rotating sealed Git credentials outside MCP. |
| `DELETE /v1/git/credentials/:credentialId`<br>(`git.credentials_delete`) | `settings` | `session_cookie` | Delete a Git credential and its sealed secret. | Owner browser session route removing sealed Git credentials outside MCP. |
| `POST /v1/git/credentials/test`<br>(`git.credentials_test`) | `settings` | `session_cookie` | Test Git repository connectivity via git ls-remote with host-matched credentials. | Owner browser session SSRF-hardened connectivity probe enforcing strict host matching for stored credentials outside MCP. |
| `POST /v1/providers`<br>(`providers.connect`) | `settings` | `session_cookie` | Connect or update a model provider and seal its credentials at rest. | Owner browser session route ingesting raw provider credentials into Control's encrypted secrets store outside MCP. |
| `POST /v1/providers/test`<br>(`providers.test`) | `settings` | `session_cookie` | Run an SSRF-hardened live connectivity check against a model provider (auto-refreshing OAuth tokens when needed). | Owner browser session outbound connectivity probe for Setup and onboarding outside MCP. |
| `DELETE /v1/providers/:providerId`<br>(`providers.remove`) | `settings` | `session_cookie` | Remove a connected model provider and delete its sealed credentials. | Owner browser session provider removal route outside MCP. |
| `PATCH /v1/providers/:providerId/endpoint`<br>(`providers.endpoint_update`) | `settings` | `session_cookie` | Update a connected model provider's custom base URL endpoint. | Owner browser session route outside MCP so bearer tokens cannot redirect sealed provider credentials. |
| `PATCH /v1/providers/:providerId/credentials`<br>(`providers.credentials_update`) | `settings` | `session_cookie` | Rotate sealed API key or service-account credentials for an existing model provider in place. | Owner browser session route rotating sealed provider credentials without changing provider ID, defaults, or active runs outside MCP. |
| `POST /v1/providers/signin/start`<br>(`providers.signin_start`) | `settings` | `session_cookie` | Start an OAuth or device-code provider sign-in session (optionally updating an existing providerId in place). | Owner browser session OAuth/device-code start inside Control; OAuth secrets never leave Control. |
| `GET /v1/providers/signin/:id`<br>(`providers.signin_poll`) | `settings` | `session_cookie` | Poll an active provider sign-in session once without blocking. | Owner browser session OAuth/device-code status poll without exposing tokens or device secrets. |
| `POST /v1/providers/signin/:id/finish`<br>(`providers.signin_finish`) | `settings` | `session_cookie` | Complete a paste-based provider sign-in with an authorization code or callback URL. | Owner browser session OAuth code exchange sealing credentials directly into Control's secrets store. |
| `DELETE /v1/providers/signin/:id`<br>(`providers.signin_cancel`) | `settings` | `session_cookie` | Cancel and discard an in-progress provider sign-in session. | Owner browser session cleanup discarding in-memory OAuth/device-code secrets outside MCP. |
| `GET /v1/providers/signin/callback`<br>(`providers.signin_callback`) | `settings` | `none` | Browser OAuth redirect callback completing a PKCE sign-in session. | Browser redirect target validated by single-use 192-bit session/state token; returns static CSP-locked HTML. |
| `POST /mcp`<br>(`system.mcp`) | `system` | `bearer_or_session` | Streamable HTTP JSON-RPC 2.0 endpoint for policy-filtered MCP tools. | This endpoint is the MCP protocol transport itself, not a tool invoked inside MCP. |
| `GET/POST /git/:repoId.git/*`<br>(`system.git`) | `system` | `job_token` | Read-only Git Smart HTTP fetch gated by short-lived job tokens. | Binary Git Smart HTTP wire transport for runner clones; pushes (git-receive-pack) are disabled. |
| `PUT /v1/jobs/:jobId/artifacts/:name`<br>(`jobs.artifact_upload`) | `runs` | `job_token` | Upload a bounded judge-captured attempt artifact verified by scoped job token and SHA-256. | Binary runner-to-Control upload transport restricted to judge/clean_room job tokens (<= 2 MiB/file, <= 4 MiB/attempt, <= 16 files). |
| `GET/POST /git/runs/:runId.git/*`<br>(`runs.git`) | `runs` | `runs:read` | Read-only PolicyGrant-authenticated Git Smart HTTP fetch for a run repository. | Binary Git Smart HTTP wire transport gated by PolicyGrant runs:read Bearer/Basic tokens (cookies, runner job tokens, internal principals, and git-receive-pack return 403). |
| `WS /nats`<br>(`system.nats`) | `system` | `nats_nkey` | WebSocket fallback tunnel proxying runner NATS/JetStream frames. | Full-duplex binary WebSocket framing for runner bus connectivity, not a Control RPC action. |

## First-Class Ergonomic CLI Commands (20)

In addition to auto-generating commands for all 90 Core actions, the `thermite` CLI (`packages/cli`) and host lifecycle wrapper (`deploy/thermite`, installed to `/usr/local/bin/thermite` by `setup.sh`) ship first-class workflows for campaign authoring, runner enrollment, and day-2 host operations. Pass `--json` to CLI commands for machine-readable output.

| Command | Usage | Layer | Purpose |
| --- | --- | --- | --- |
| **`thermite init`** | `thermite init [--template <id>] [--mode hill_climb\|goal\|research] [--name <name>] [--out <file>] [--force]` | CLI (`packages/cli`) | Scaffold a starter `thermite.yaml` campaign manifest from a curated template (`--template <id>`) or minimal mode scaffold. |
| **`thermite run`** | `thermite run [file] [--dry-run] [--name <name>] [--repo-url <url>] [--no-live] [--machine-ids <ids>] [--provider <id>] [--model <id>] [--effort <level>]` | CLI (`packages/cli`) | Validate, dry-run, or create and start a campaign run from `thermite.yaml` (with optional per-run provider, model, and effort overrides). |
| **`thermite edit`** | `thermite edit <runId> [--yaml <file\|->] [--editable-paths <glob,...>] [--apply-mode next_attempt\|apply_now] [--confirm-comparability-break] [--calibrate-aa] [--resume] [--resolve-blocking-needs] [--dry-run] [--reason <text>] [--json]` | CLI (`packages/cli`) | Inspect and edit a run's per-run campaign manifest in place (interactive `$VISUAL`/`$EDITOR` with `--dry-run` diff preview, or non-interactive flags/stdin with `expectedRevision` CAS and paused-run recovery). |
| **`thermite status`** | `thermite status [--json] [--url <url>] [--token <tok>]` | CLI / Host | Show Control health, active runs, open needs, and enrolled compute machines (host wrapper forwards `--json`/`--url`/`--token` to Node CLI). |
| **`thermite pull`** | `thermite pull <runId> [--since <commit>] [--out <file.bundle>]` | CLI (`packages/cli`) | Fetch an incremental Git bundle of champion commits from Control's `git-sync` mirror. |
| **`thermite explorer export`** | `thermite explorer export [--format jsonl\|csv] [--query <q>] [--run <runId>] [--since <ms\|iso>] [--until <ms\|iso>] [--include-payloads] [--out <file>] [--json]` | CLI (`packages/cli`) | Stream scrubbed Explorer logs, LLM metadata, and events as JSONL or CSV (up to 50,000 rows / 100 MiB) to stdout or `--out`. |
| **`thermite machine token`** | `thermite machine token --label <label> [--ttl <seconds>]` | CLI (`packages/cli`) | Mint a single-use runner join token and print the copyable `thermite join` command. |
| **`thermite join`** | `thermite join [<controlUrl> --token <tok> \| --pair <tok>] [--name <label>] [--wall container\|host] [--devices <id>] [--via auto\|direct\|tailscale\|wireguard\|webrtc] [--config-dir <dir>] [--skip-service]` | CLI (`packages/cli`) | Run preflight, probe hardware devices, mint a local Ed25519 NKey, enroll a runner (directly or via P2P pairing, respecting `--wall`, `--devices`, and `--via`), and write its OS service file. |
| **`thermite pair`** | `thermite pair [<pairToken>] [--name <label>] [--wall container\|host] [--devices <id>] [--via auto\|direct\|tailscale\|wireguard\|webrtc] [--config-dir <dir>] [--skip-service]` | CLI (`packages/cli`) | Pair a compute runner with Control via P2P (`p2p-webrtc` / `net-wireguard`) using a pairing token. |
| **`thermite detect-devices`** | `thermite detect-devices [--json]` | CLI (`packages/cli`) | Probe local host hardware devices (`cpu`, `cuda`, `metal`) and wall mode without enrolling. |
| **`thermite plugin`** | `thermite plugin [list \| <action> [args] [flags]]` | CLI (`packages/cli`) | Discover and invoke actions registered dynamically by loaded Control plugins via `/v1/catalog.json` (also supports `plugin-call` and direct `thermite <group> <subcommand>` dispatch). |
| **`thermite leave`** | `thermite leave [--retire] [--machine-id <id>] [--config-dir <dir>]` | CLI (`packages/cli`) | Remove local runner credentials and optionally retire the machine on Control. |
| **`thermite runner`** | `thermite runner [--config-dir <dir>] [--work-dir <dir>] [--wall container\|host] [--heartbeat-ms <ms>]` | CLI / Daemon | Run the enrolled hardware runner daemon (reads `THERMITE_RUNNER_{CONFIG_DIR,WORK_DIR,WALL,HEARTBEAT_MS}`; invoked by `systemd` on Linux and `launchd` on macOS). |
| **`thermite up`** | `thermite up [--compose-file <path>] [--runtime docker\|podman] [--dry-run]` | CLI / Host | Bootstrap authenticated NATS NKeys/`users.conf` (`thermite-control --init-nats-config`) on host installs and start the 3-service Compose stack (`control`, `nats`, `db`). |
| **`thermite down`** | `thermite down [--volumes] [--compose-file <path>] [--runtime docker\|podman]` | CLI / Host | Stop the Thermite Compose stack (preserving volumes unless `--volumes` is passed). |
| **`thermite logs`** | `thermite logs [service] [--follow] [--tail <n>]` | CLI / Host | Inspect container logs for `control`, `nats`, or `db`. |
| **`thermite update`** | `thermite update [version]` | CLI / Host | Snapshot PostgreSQL, pull and start the target release, wait for `/v1/health`, and automatically roll back on failure. |
| **`thermite backup`** | `thermite backup [--out <file.sql\|file.sql.gz> \| <file.sql\|file.sql.gz>]` | CLI / Host | Write an atomic `0600` PostgreSQL logical dump (`pg_dump`) of the Control database, plus a companion `<name>.thermy.sql.gz` (or `<name>.thermy.sql`) archive (`--clean --if-exists`) when Thermy's `thermy_fxbot` database is enabled. |
| **`thermite restore`** | `thermite restore [--in <file.sql\|file.sql.gz> \| <file.sql\|file.sql.gz>]` | CLI / Host | Restore the Control PostgreSQL database from a SQL dump (`psql -v ON_ERROR_STOP=1`), automatically ensuring `thermy_fxbot` exists and restoring its companion `<name>.thermy.sql.gz` (or `<name>.thermy.sql`) archive when present. |
| **`thermite apply`** | `thermite apply` | Host (`deploy/thermite`) | Atomically move and process validated JSON control requests in `/var/lib/thermite/control/requests/` into root-owned `processed/` and `receipts/` (`O_NOFOLLOW`; triggered by `thermite-control.path` for automated or future UI-initiated updates). |

Host installs provisioned by `setup.sh` also expose `thermite rotate-key` (secret key rotation guidance/checks) and `thermite uninstall [--purge]` (with canonical path safety guards) via `/usr/local/bin/thermite`, and use `thermite-control --init-nats-config` before first NATS startup so `nats` never starts unauthenticated.
