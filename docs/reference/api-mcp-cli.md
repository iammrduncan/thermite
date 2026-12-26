# Thermite v1 — API, MCP & CLI Reference

> **Auto-generated file — do not edit by hand.** Regenerate with `npm run docs:generate` (`node --experimental-strip-types scripts/generate-api-docs.mjs`) and verify freshness in CI with `--check`.

Thermite v1 defines one typed action surface across `packages/core/src/api/actions.ts` (`CORE_ACTIONS`) and its six default-on bundled Control plugins (`thermy`, `notebooks`, `nats`, `web`, `dashboards`, `git-sync`). The same Zod input/output schemas and `PolicyGrant` capabilities automatically back REST (`/v1/*`), policy-filtered Streamable HTTP MCP (`POST /mcp`), the browser-safe client (`@thermite/core/client`), the unified CLI (`packages/cli`), the live Control Portal (`/docs`, `/v1/openapi.json`, `/v1/catalog.json`), the public API docs (`/api/`), and this reference.

## Surface Summary

| Metric | Value |
| --- | --- |
| Schema / Core version | `1.0.0-alpha.1` |
| Core actions (`CORE_ACTIONS`) | **90** |
| Bundled Control plugin actions (6 default-on plugins) | **56** |
| Total default-on actions | **146** |
| MCP tool coverage | **146 / 146 (100%)** |
| Special non-MCP endpoints | **33** |
| First-class ergonomic CLI commands | **20** |
| Host wrapper lifecycle commands | **4** |

## Policy Profile Coverage Matrix

Every Core and bundled plugin action checks a single capability through `@thermite/core/policy` (`evaluatePolicy`). Built-in profiles compose cleanly without hardcoded `OWNER_ONLY_KINDS`, while internal run agents (`run_worker` and `run_advisor`) are structurally blocked from the Control Door regardless of grant.

| Profile / Principal | Kind | Allowed Actions | Coverage | Summary |
| --- | --- | --- | --- | --- |
| `viewer` | Read-only token | **55 / 146** | 38% | Inspect campaigns, runs, attempts, needs, machines, KB, settings, providers, and plugins. |
| `operator` | Day-to-day operator | **110 / 146** | 75% | Viewer capabilities plus starting/pausing runs, rejudging attempts, and managing compute. |
| `autonomous_delegate` | Full campaign delegation | **117 / 146** | 80% | End-to-end campaign operations (including promotions, needs, settings, terminal, and plugins) excluding `tokens:manage` and `plugins:manage`. |
| `owner` | Full control (`*`) | **146 / 146** | 100% | Unrestricted access including policy grant token lifecycle and plugin install/uninstall. |
| `run_worker` | Internal agent (blocked) | **0 / 146** | 0% | Structurally denied all Control Door actions regardless of grant; interacts only through sandboxed tools. |
| `run_advisor` | Internal agent (blocked) | **0 / 146** | 0% | Structurally denied all Control Door actions regardless of grant; emits advisory directives only. |

<details>
<summary>Per-action PolicyGrant matrix (146 actions across 4 profiles + 2 blocked internal principals)</summary>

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
| `thermy.status` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.briefing_get` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.sessions_list` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.session_get` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.send` | `thermy:chat` | — | Yes | — | Yes | — | — |
| `thermy.stop` | `thermy:chat` | — | Yes | — | Yes | — | — |
| `thermy.new_session` | `thermy:chat` | — | Yes | — | Yes | — | — |
| `thermy.permissions_get` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.permissions_resolve` | `thermy:approve` | — | Yes | — | Yes | — | — |
| `thermy.permissions_set_mode` | `thermy:manage` | — | — | — | Yes | — | — |
| `thermy.permissions_rule_delete` | `thermy:manage` | — | — | — | Yes | — | — |
| `thermy.config_get` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.config_update` | `thermy:manage` | — | — | — | Yes | — | — |
| `thermy.inbox_list` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.inbox_update` | `thermy:chat` | — | Yes | — | Yes | — | — |
| `thermy.inbox_reply` | `thermy:chat` | — | Yes | — | Yes | — | — |
| `thermy.memories_list` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.memories_add` | `thermy:manage` | — | — | — | Yes | — | — |
| `thermy.memories_delete` | `thermy:manage` | — | — | — | Yes | — | — |
| `thermy.library_list` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.library_delete` | `thermy:manage` | — | — | — | Yes | — | — |
| `thermy.bot_plugins_list` | `thermy:read` | Yes | Yes | — | Yes | — | — |
| `thermy.bot_plugins_set_enabled` | `thermy:manage` | — | — | — | Yes | — | — |
| `notebooks.list` | `notebooks:read` | Yes | Yes | Yes | Yes | — | — |
| `notebooks.get` | `notebooks:read` | Yes | Yes | Yes | Yes | — | — |
| `notebooks.create` | `notebooks:write` | — | Yes | Yes | Yes | — | — |
| `notebooks.save` | `notebooks:write` | — | Yes | Yes | Yes | — | — |
| `notebooks.delete` | `notebooks:write` | — | Yes | Yes | Yes | — | — |
| `notebooks.import` | `notebooks:write` | — | Yes | Yes | Yes | — | — |
| `notebooks.sessions_list` | `notebooks:read` | Yes | Yes | Yes | Yes | — | — |
| `notebooks.kernel_start` | `notebooks:execute` | — | Yes | Yes | Yes | — | — |
| `notebooks.kernel_stop` | `notebooks:execute` | — | Yes | Yes | Yes | — | — |
| `notebooks.kernel_restart` | `notebooks:execute` | — | Yes | Yes | Yes | — | — |
| `notebooks.kernel_interrupt` | `notebooks:execute` | — | Yes | Yes | Yes | — | — |
| `notebooks.cell_execute` | `notebooks:execute` | — | Yes | Yes | Yes | — | — |
| `notebooks.files_list` | `notebooks:read` | Yes | Yes | Yes | Yes | — | — |
| `notebooks.reset_workspace` | `notebooks:execute` | — | Yes | Yes | Yes | — | — |
| `notebooks.snapshot_kb` | `notebooks:write` | — | Yes | Yes | Yes | — | — |
| `nats.overview` | `nats:read` | — | — | Yes | Yes | — | — |
| `nats.streams` | `nats:read` | — | — | Yes | Yes | — | — |
| `nats.connections` | `nats:read` | — | — | Yes | Yes | — | — |
| `nats.subscriptions` | `nats:read` | — | — | Yes | Yes | — | — |
| `nats.get_stream_config` | `nats:read` | — | — | Yes | Yes | — | — |
| `nats.update_stream_config` | `nats:configure` | — | — | Yes | Yes | — | — |
| `nats.reset_stream_config` | `nats:configure` | — | — | Yes | Yes | — | — |
| `web.status` | `web:read` | — | — | Yes | Yes | — | — |
| `web.providers_list` | `web:read` | — | — | Yes | Yes | — | — |
| `web.search` | `web:search` | — | — | Yes | Yes | — | — |
| `web.fetch` | `web:search` | — | — | Yes | Yes | — | — |
| `web.research` | `web:search` | — | — | Yes | Yes | — | — |
| `dashboards.list` | `dashboards:read` | Yes | Yes | Yes | Yes | — | — |
| `dashboards.save` | `dashboards:write` | — | Yes | Yes | Yes | — | — |
| `dashboards.delete` | `dashboards:write` | — | Yes | Yes | Yes | — | — |
| `git-sync.sync_now` | `git-sync:write` | — | — | Yes | Yes | — | — |
| `git-sync.pull_bundle` | `git-sync:read` | — | — | Yes | Yes | — | — |
| `git-sync.push_to_remote` | `git-sync:write` | — | — | Yes | Yes | — | — |

</details>

## Core Actions (90)

All Core actions are exposed simultaneously via REST (`/v1/...`), MCP (`POST /mcp`, filtered per caller `PolicyGrant`), and CLI (`thermite <group> <subcommand>` with `--json` output and `--camelCase` / `--kebab-case` / `--snake_case` flags).

### `campaigns`

*5 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`campaigns.list`**<br>List stored campaigns. | `GET /v1/campaigns` | `campaigns_list` | `thermite campaigns list` | `runs:read`<br>read-only | _None_ |
| **`campaigns.validate`**<br>Validate campaign yaml. | `POST /v1/campaigns/validate` | `campaigns_validate` | `thermite campaigns validate` | `runs:read`<br>read-only | `yaml` (string, required) — Campaign YAML document to parse and validate.<br>`repoUrl` (string, optional) — Optional repository URL used to validate Git and runtime references. |
| **`campaigns.dry_run`**<br>Dry-run campaign plan. | `POST /v1/campaigns/dry-run` | `campaigns_dry_run` | `thermite campaigns dry-run` | `runs:read`<br>read-only | `yaml` (string, required) — Campaign YAML document to dry-run against current workspace state.<br>`machineIds` (string[], optional) — Optional subset of enrolled machine IDs to evaluate scheduling against.<br>`repoUrl` (string, optional) — Optional Git repository URL to preflight alongside the campaign.<br>`gitCredentialId` (string, optional) — Optional saved Git credential ID used for repository preflight. |
| **`campaigns.inspect_repo`**<br>Inspect repository file tree and text snippets read-only. | `POST /v1/campaigns/inspect-repo` | `campaigns_inspect_repo` | `thermite campaigns inspect-repo` | `runs:read`<br>read-only | `repoUrl` (string, required) — Git repository HTTPS, SSH, or local URL to inspect.<br>`gitCredentialId` (string, optional) — Optional saved Git credential ID for authenticating private repos.<br>`ref` (string, optional) — Optional Git branch, tag, or commit ref (defaults to HEAD).<br>`paths` (string[], optional) — Up to 10 repo-relative file paths whose bounded text contents should be returned.<br>`maxFiles` (integer, optional, default `100`) — Maximum number of file paths returned from the repository tree (1–200, default 100).<br>`maxBytesPerFile` (integer, optional, default `8192`) — Maximum UTF-8 bytes returned per requested snippet (256–16384, default 8192). |
| **`campaigns.create`**<br>Create a campaign. | `POST /v1/campaigns` | `campaigns_create` | `thermite campaigns create` | `runs:write`<br>mutating | `name` (string, required) — Human-readable campaign name.<br>`yaml` (string, required) — Campaign YAML manifest defining mode, commands, metrics, goals, or research config.<br>`repoUrl` (string, optional) — Optional Git repository URL attached to this campaign.<br>`gitCredentialId` (string, optional) — Optional saved Git credential ID used for cloning and champion delivery.<br>`readableCollectionIds` (string[], optional) — Existing Knowledge Base collection IDs granted read access to runs of this campaign. |

### `runs`

*17 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`runs.list`**<br>List campaign runs. | `GET /v1/runs` | `runs_list` | `thermite runs list` | `runs:read`<br>read-only | `campaignId` (string, optional) — Filter runs belonging to a specific campaign ID.<br>`status` (`bootstrapping` \| `awaiting_confirmation` \| `running` \| `paused` \| `completed` \| `closed`, optional) — Filter by lifecycle status (bootstrapping, awaiting_confirmation, running, paused, completed, closed).<br>`mode` (`hill_climb` \| `goal` \| `research`, optional) — Filter by campaign mode (hill_climb, goal, or research).<br>`q` (string, optional) — Case-insensitive search substring matched against run and campaign names.<br>`archived` (boolean, optional) — Include archived runs when true; omit or false to show active navigation runs.<br>`limit` (integer, optional) — Maximum number of runs to return (1–200). |
| **`runs.get`**<br>Get run details and config. | `GET /v1/runs/:runId` | `runs_get` | `thermite runs get` | `runs:read`<br>read-only | `runId` (string, required) — Unique run identifier. |
| **`runs.start`**<br>Start a campaign run. | `POST /v1/campaigns/:campaignId/runs` | `runs_start` | `thermite runs start` | `runs:write`<br>mutating | `campaignId` (string, required) — Saved campaign ID to launch a run from.<br>`live` (boolean, optional) — Enable live streaming updates for this run.<br>`resources` (object, optional) — Override compute resource limits, pinned machine(s), or role-scoped GPU pools.<br>`parallelism` (object, optional) — Override worker lane count, judge concurrency, per-job demand, and submission policy.<br>`models` (object, optional) — Override default, fallback, per-role, per-lane, or advisor model routing.<br>`configOverrides` (Record<string, unknown>, optional) — Additional run-level configuration key/value overrides merged at launch.<br>`readableCollectionIds` (string[], optional) — Additional Knowledge Base collection IDs readable by agents in this run.<br>`briefingItemIds` (integer[], optional) — Up to 50 Knowledge Base item IDs injected into the run's initial briefing.<br>`briefingText` (string, optional) — Free-form operator briefing text provided to workers at run startup (up to 16,000 chars).<br>`ownRunOnly` (boolean, optional) — Restrict agent Knowledge Base reads strictly to this run's own items.<br>`parentRunId` (string, optional) — Optional upstream run ID this run chains from.<br>`parentHandoffRef` (string, optional) — Optional handoff artifact path or ref produced by parentRunId.<br>`workflowGroupId` (string, optional) — Optional workflow identifier grouping related chained runs.<br>`requireRemotePush` (boolean, optional) — Fail preflight if the remote Git repository cannot be pushed to when champion delivery is configured. |
| **`runs.pause`**<br>Pause an active run. | `POST /v1/runs/:runId/pause` | `runs_pause` | `thermite runs pause` | `runs:write`<br>idempotent | `runId` (string, required) — Unique run identifier.<br>`reason` (string, optional) — Optional audit reason recorded with this lifecycle transition. |
| **`runs.resume`**<br>Resume a paused run. | `POST /v1/runs/:runId/resume` | `runs_resume` | `thermite runs resume` | `runs:write`<br>idempotent | `runId` (string, required) — Unique run identifier.<br>`reason` (string, optional) — Optional audit reason recorded with this lifecycle transition. |
| **`runs.close`**<br>Permanently close a run. | `POST /v1/runs/:runId/close` | `runs_close` | `thermite runs close` | `runs:close`<br>idempotent, destructive | `runId` (string, required) — Unique run identifier.<br>`reason` (string, optional) — Optional audit reason recorded with this lifecycle transition. |
| **`runs.archive`**<br>Archive a run to hide it from the left navigation rail. | `POST /v1/runs/:runId/archive` | `runs_archive` | `thermite runs archive` | `runs:write`<br>idempotent | `runId` (string, required) — Unique run identifier. |
| **`runs.unarchive`**<br>Restore an archived run to the left navigation rail. | `POST /v1/runs/:runId/unarchive` | `runs_unarchive` | `thermite runs unarchive` | `runs:write`<br>idempotent | `runId` (string, required) — Unique run identifier. |
| **`runs.update_config`**<br>Patch run config. | `PATCH /v1/runs/:runId/config` | `runs_update_config` | `thermite runs update-config` | `runs:write`<br>idempotent | `runId` (string, required) — Run ID whose live runtime configuration will be patched.<br>`patch` (Record<string, unknown>, required) — Live runtime configuration fields to merge into the run config.<br>`applyMode` (`next_attempt` \| `apply_now`, optional) — When to apply model changes: next_attempt (default) or apply_now. |
| **`runs.get_campaign`**<br>Inspect run campaign manifest, mutability, and history. | `GET /v1/runs/:runId/campaign` | `runs_get_campaign` | `thermite runs get-campaign` | `runs:read`<br>read-only | `runId` (string, required) — Unique run identifier.<br>`includeHistory` (boolean, optional) — Include past campaign manifest revisions in the response. |
| **`runs.update_campaign`**<br>Edit a run campaign manifest in place with tiered mutability. | `PATCH /v1/runs/:runId/campaign` | `runs_update_campaign` | `thermite runs update-campaign` | `runs:write`<br>idempotent | `runId` (string, required) — Unique run identifier.<br>`yaml` (string, optional) — Full replacement campaign YAML (mutually exclusive with patch).<br>`patch` (object, optional) — Structured partial campaign manifest patch (mutually exclusive with yaml).<br>`expectedRevision` (integer, optional) — Optional optimistic concurrency check against the run's current campaign revision.<br>`applyMode` (`next_attempt` \| `apply_now`, optional) — When to apply model edits: next_attempt or apply_now.<br>`confirmComparabilityBreak` (boolean, optional) — Required true for judge-tier edits once attempts exist in the current judge epoch.<br>`calibrateAA` (boolean, optional) — Run A/A noise floor calibration after bumping the judge epoch.<br>`resume` (boolean, optional) — Automatically resume a paused run after applying the campaign edit.<br>`resolveBlockingNeeds` (boolean, optional) — Automatically resolve open blocking Needs addressed by this edit.<br>`reason` (string, optional) — Short operator rationale recorded in the campaign revision history.<br>`dryRun` (boolean, optional) — Preview tier classification, unified diff, and warnings without persisting changes. |
| **`runs.directives_mutate`**<br>Add or dismiss scoped steering directives on a run. | `POST /v1/runs/:runId/directives` | `runs_directives_mutate` | `thermite runs directives-mutate` | `runs:write`<br>mutating | `runId` (string, required) — Run identifier whose steering directives to mutate.<br>`action` (`add` \| `remove`, required) — Mutation action: "add" a new directive or "remove" an existing one.<br>`kind` (`avoid` \| `focus` \| `constraint`, optional) — Directive type ("avoid", "focus", or "constraint"); required when action is "add".<br>`instruction` (string, optional) — Natural-language steering rule (1–2000 chars); required when action is "add".<br>`laneId` (string, optional) — Optional worker lane ID to scope the directive to.<br>`pathPattern` (string, optional) — Optional repo-relative glob pattern the directive applies to.<br>`condition` (string, optional) — Optional situational condition describing when the directive triggers.<br>`directiveId` (string, optional) — Existing directive ID to dismiss; required when action is "remove". |
| **`runs.set_frontier`**<br>Pin, advance, or revert the Goal working base without terminating the run. | `POST /v1/runs/:runId/frontier` | `runs_set_frontier` | `thermite runs set-frontier` | `runs:write`<br>idempotent | `runId` (string, required) — Goal-mode run identifier.<br>`attemptId` (string \| null, required) — Attempt ID to pin as the working base commit, or null to unpin and follow the frontier.<br>`laneId` (string, optional) — Optional single worker lane ID to pin; omit to apply across all lanes.<br>`reason` (string, optional) — Optional operator note recorded with the frontier change. |
| **`runs.trigger_teacher`**<br>Trigger an on-demand Teacher research and review round on a run. | `POST /v1/runs/:runId/trigger-teacher` | `runs_trigger_teacher` | `thermite runs trigger-teacher` | `runs:write`<br>idempotent | `runId` (string, required) — Running campaign run ID to trigger a Teacher round on.<br>`topic` (string, optional) — Optional specific question or focus topic for the Teacher review.<br>`laneId` (string, optional) — Optional specific worker lane ID to focus the Teacher on. |
| **`runs.confirm_bootstrap`**<br>Confirm Teacher bootstrap config and start run. | `POST /v1/runs/:runId/bootstrap/confirm` | `runs_confirm_bootstrap` | `thermite runs confirm-bootstrap` | `runs:write`<br>idempotent | `runId` (string, required) — Run ID currently in awaiting_confirmation status.<br>`yaml` (string, optional) — Optional edited campaign YAML replacing the Teacher-proposed draft.<br>`runtime` (object \| null, optional) — Optional resolved runtime override (bootstrap cannot remain true), or null to clear.<br>`patch` (Record<string, unknown>, optional) — Optional config patch applied when confirming bootstrap. |
| **`runs.retry_bootstrap`**<br>Ask Teacher to revise the bootstrap config. | `POST /v1/runs/:runId/bootstrap/retry` | `runs_retry_bootstrap` | `thermite runs retry-bootstrap` | `runs:write`<br>mutating | `runId` (string, required) — Run ID currently in awaiting_confirmation or failed bootstrap state.<br>`feedback` (string, optional) — Operator revision notes telling the Teacher what to change in the proposal.<br>`models` (object \| null, optional) — Optional model routing override for the next Teacher bootstrap attempt. |
| **`runs.bootstrap_log`**<br>Fetch buffered Teacher bootstrap live log entries. | `GET /v1/runs/:runId/bootstrap/log` | `runs_bootstrap_log` | `thermite runs bootstrap-log` | `runs:read`<br>read-only | `runId` (string, required) — Unique run identifier. |

### `ideas`

*4 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`ideas.list`**<br>List priority queue ideas for a run. | `GET /v1/runs/:runId/ideas` | `ideas_list` | `thermite ideas list` | `runs:read`<br>read-only | `runId` (string, required) — Run identifier whose Ideas Queue to list.<br>`status` (`queued` \| `claimed` \| `completed` \| `dismissed` \| `superseded` \| `stalled`, optional) — Filter by idea status (queued, claimed, completed, dismissed, superseded, or stalled).<br>`priority` (`urgent` \| `high` \| `normal` \| `low`, optional) — Filter by priority level (urgent, high, normal, or low).<br>`producerKind` (`owner` \| `worker` \| `teacher` \| `reviewer` \| `auditor` \| `mcp` \| `thermy` \| `system`, optional) — Filter by originator role (owner, worker, teacher, reviewer, auditor, mcp, thermy, system).<br>`targetGoalId` (string, optional) — Filter Goal-mode ideas targeting a specific goal ID.<br>`laneId` (string, optional) — Filter ideas pinned to or claimed by a specific worker lane ID.<br>`limit` (integer, optional) — Maximum number of ideas to return (1–200).<br>`order` (`priority` \| `newest` \| `oldest`, optional) — Sort order (priority, newest, or oldest). |
| **`ideas.enqueue`**<br>Enqueue a prioritized work idea on a run. | `POST /v1/runs/:runId/ideas` | `ideas_enqueue` | `thermite ideas enqueue` | `runs:write`<br>idempotent | `runId` (string, required) — Run identifier whose Ideas Queue will receive this idea.<br>`ideaId` (string, optional) — Optional client-supplied unique idea ID.<br>`title` (string, required) — Concise one-line title of the work idea.<br>`body` (string, optional) — Optional detailed rationale, plan, or implementation notes.<br>`priority` (`urgent` \| `high` \| `normal` \| `low`, optional, default `"normal"`) — Queue priority tier (urgent, high, normal, or low; default normal).<br>`score` (number, optional) — Optional numeric tie-break score (0–1000) within the same priority tier.<br>`laneId` (string, optional) — Optional worker lane ID pinned to claim this idea.<br>`payload` (object, optional) — Optional explicit mode-discriminated idea payload (otherwise derived from shorthand fields).<br>`targetGoalIds` (string[], optional) — Shorthand: Goal IDs targeted by this idea (Goal mode).<br>`baseAttemptId` (string, optional) — Shorthand: attempt ID to branch from instead of current champion/frontier.<br>`forceBase` (boolean, optional) — Shorthand: require branching from baseAttemptId even if a newer frontier exists.<br>`filesHint` (string[], optional) — Shorthand: suggested repo-relative file paths.<br>`strategyTag` (string, optional) — Shorthand: short strategy label (Goal mode).<br>`hypothesis` (string, optional) — Shorthand: optimization hypothesis (Hill-climb mode).<br>`expectedDirection` (`min` \| `max`, optional) — Shorthand: expected primary metric direction (min or max).<br>`questionId` (string, optional) — Shorthand: target research question ID (Research mode).<br>`hypothesisId` (string, optional) — Shorthand: target research hypothesis ID (Research mode).<br>`researchPath` (string, optional) — Shorthand: specific research angle (Research mode).<br>`seedUrls` (string[], optional) — Shorthand: up to 32 primary-source URLs (Research mode).<br>`stance` (`support` \| `refute` \| `explore` \| `verify`, optional) — Shorthand: research stance (support, refute, explore, or verify).<br>`producerKind` (`owner` \| `worker` \| `teacher` \| `reviewer` \| `auditor` \| `mcp` \| `thermy` \| `system`, optional) — Originating producer classification (defaults to caller role).<br>`novel` (boolean, optional) — Flag marking this idea as a novel exploratory direction. |
| **`ideas.update`**<br>Update priority, lane, or details of a queued idea. | `PATCH /v1/runs/:runId/ideas/:ideaId` | `ideas_update` | `thermite ideas update` | `runs:write`<br>idempotent | `runId` (string, required) — Run identifier owning the idea.<br>`ideaId` (string, required) — Queued idea identifier to update.<br>`title` (string, optional) — Updated concise idea title.<br>`body` (string \| null, optional) — Updated detailed notes, or null to clear.<br>`priority` (`urgent` \| `high` \| `normal` \| `low`, optional) — Updated priority tier (urgent, high, normal, or low).<br>`score` (number \| null, optional) — Updated numeric tie-break score (0–1000), or null to clear.<br>`laneId` (string \| null, optional) — Pin to a worker lane ID, or pass null to unpin.<br>`targetGoalIds` (string[], optional) — Updated target goal IDs (Goal mode).<br>`filesHint` (string[], optional) — Updated suggested repo-relative file paths.<br>`payload` (object, optional) — Replacement mode-specific structured payload. |
| **`ideas.dismiss`**<br>Dismiss or supersede an idea on a run. | `POST /v1/runs/:runId/ideas/:ideaId/dismiss` | `ideas_dismiss` | `thermite ideas dismiss` | `runs:write`<br>idempotent | `runId` (string, required) — Run identifier owning the idea.<br>`ideaId` (string, required) — Idea identifier to dismiss or supersede.<br>`reason` (string, optional, default `"dismissed"`) — Reason recorded for dismissing the idea (default "dismissed").<br>`supersededByIdeaId` (string, optional) — Optional replacement idea ID that supersedes this one. |

### `attempts`

*7 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`attempts.list`**<br>List run attempts. | `GET /v1/runs/:runId/attempts` | `attempts_list` | `thermite attempts list` | `runs:read`<br>read-only | `runId` (string, required) — Unique run identifier.<br>`limit` (integer, optional) — Maximum number of attempts to return (1–200).<br>`offset` (integer, optional) — Zero-based pagination offset.<br>`order` (`asc` \| `desc`, optional) — Chronological sort order (asc or desc).<br>`status` (`submitted` \| `judged` \| `held` \| `promoted` \| `declined` \| `invalidated` \| `aborted`, optional) — Filter by attempt status (submitted, judged, held, promoted, declined, invalidated, aborted).<br>`epoch` (integer, optional) — Filter attempts to a specific positive judge epoch number. |
| **`attempts.diff`**<br>Inspect unified git diff for an attempt. | `GET /v1/runs/:runId/attempts/:attemptId/diff` | `attempts_diff` | `thermite attempts diff` | `runs:read`<br>read-only | `runId` (string, required) — Run identifier owning the attempt.<br>`attemptId` (string, required) — Attempt identifier whose unified Git diff to inspect.<br>`compareTo` (`parent` \| `epoch_base`, optional) — Diff base commit: immediate parent attempt (default) or current judge epoch_base. |
| **`attempts.logs`**<br>Inspect durable stdout, stderr, and optional agent trace logs for an attempt. | `GET /v1/runs/:runId/attempts/:attemptId/logs` | `attempts_logs` | `thermite attempts logs` | `runs:read`<br>read-only | `runId` (string, required) — Run identifier owning the attempt.<br>`attemptId` (string, required) — Attempt identifier whose logs to inspect.<br>`jobId` (string, optional) — Restrict logs to a specific runner job ID.<br>`stepId` (string, optional) — Restrict logs to a specific build, check, or goal step ID.<br>`stream` (`stdout` \| `stderr`, optional) — Filter by output stream (stdout or stderr).<br>`includeAgentTrace` (boolean, optional, default `false`) — Include worker agent reasoning/tool trace lines alongside runner output.<br>`tailLines` (integer, optional) — Return only the trailing N lines (1–1000).<br>`limit` (integer, optional, default `200`) — Maximum log entries per page (1–500, default 200).<br>`cursor` (string, optional) — Opaque pagination cursor returned by the previous page. |
| **`attempts.artifacts`**<br>List bounded judge-captured artifacts for an attempt. | `GET /v1/runs/:runId/attempts/:attemptId/artifacts` | `attempts_artifacts` | `thermite attempts artifacts` | `runs:read`<br>read-only | `runId` (string, required) — Run identifier owning the attempt.<br>`attemptId` (string, required) — Attempt identifier whose judge artifacts to list. |
| **`attempts.artifact_get`**<br>Fetch a judge-captured artifact for an attempt (raw bytes over REST; base64 JSON envelope via MCP or x-thermite-artifact-format: json). | `GET /v1/runs/:runId/attempts/:attemptId/artifacts/:name` | `attempts_artifact_get` | `thermite attempts artifact-get` | `runs:read`<br>read-only | `runId` (string, required) — Run identifier owning the attempt.<br>`attemptId` (string, required) — Attempt identifier owning the artifact.<br>`name` (string, required) — Exact filename of the judge-captured artifact to download. |
| **`attempts.rejudge`**<br>Rejudge an attempt. | `POST /v1/runs/:runId/attempts/:attemptId/rejudge` | `attempts_rejudge` | `thermite attempts rejudge` | `attempts:rejudge`<br>mutating | `runId` (string, required) — Run ID owning the attempt.<br>`attemptId` (string, required) — Target attempt identifier.<br>`reason` (string, required) — Required operator explanation recorded in audit and verdict history. |
| **`attempts.invalidate`**<br>Invalidate verdict. | `POST /v1/runs/:runId/attempts/:attemptId/invalidate` | `attempts_invalidate` | `thermite attempts invalidate` | `attempts:invalidate`<br>idempotent, destructive | `runId` (string, required) — Run ID owning the attempt.<br>`attemptId` (string, required) — Target attempt identifier.<br>`reason` (string, required) — Required operator explanation recorded in audit and verdict history. |

### `promotions`

*1 action.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`promotions.approve`**<br>Approve promotion. | `POST /v1/runs/:runId/attempts/:attemptId/promote` | `promotions_approve` | `thermite promotions approve` | `promotions:approve`<br>mutating | `runId` (string, required) — Run ID owning the held candidate attempt.<br>`attemptId` (string, required) — Candidate attempt ID to approve for promotion.<br>`note` (string, optional) — Optional operator note recorded with the promotion approval. |

### `events`

*1 action.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`events.list`**<br>Query persisted control domain events. | `GET /v1/events` | `events_list` | `thermite events list` | `runs:read`<br>read-only | `runId` (string, optional) — Restrict events to a specific run ID.<br>`type` (string, optional) — Filter by domain event type (for example run.created, attempt.judged).<br>`sinceSeq` (integer, optional) — Return only events with sequence number strictly greater than sinceSeq.<br>`limit` (number, optional) — Maximum number of events to return. |

### `logs`

*3 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`logs.query`**<br>Query unified logs, agent traces, LLM requests, events, and system records. | `GET /v1/logs` | `logs_query` | `thermite logs query` | `runs:read`<br>read-only | `sources` (`attempt_log` \| `llm_request` \| `agent_trace` \| `prepare_log` \| `domain_event` \| `system_log`[], optional) — Telemetry sources to include.<br>`streams` (`stdout` \| `stderr` \| `llm` \| `trace` \| `event` \| `audit` \| `system`[], optional) — Output streams to include.<br>`levels` (`debug` \| `info` \| `warn` \| `error`[], optional) — Severity levels to include.<br>`runId` (string, optional) — Filter to a single run ID.<br>`campaignId` (string, optional) — Filter to a single campaign ID.<br>`attemptId` (string, optional) — Filter to a single attempt ID.<br>`jobId` (string, optional) — Filter to a single runner job ID.<br>`stepId` (string, optional) — Filter to a build, check, or goal step ID.<br>`machineId` (string, optional) — Filter to a compute machine ID.<br>`laneId` (string, optional) — Filter to a worker lane ID.<br>`modelId` (string, optional) — Filter to a model identifier.<br>`providerId` (string, optional) — Filter to a model provider ID.<br>`outcome` (string, optional) — Filter by job or verdict outcome.<br>`exclude` (string[], optional) — Up to 20 field:value exclusion filters.<br>`q` (string, optional) — Explorer full-text or structured search query.<br>`fromMs` (integer, optional) — Inclusive start epoch ms.<br>`toMs` (integer, optional) — Inclusive end epoch ms.<br>`order` (`desc` \| `asc`, optional, default `"desc"`) — Sort direction (desc or asc, default desc).<br>`sort` (`time` \| `duration`, optional) — Sort key (time or duration).<br>`limit` (integer, optional, default `100`) — Maximum entries per page (1–500, default 100).<br>`cursor` (string, optional) — Opaque pagination cursor returned by the previous page.<br>`includeHistogram` (boolean, optional, default `false`) — Include bucketed log volume histogram in the response.<br>`buckets` (integer, optional, default `24`) — Number of time-series histogram buckets when includeHistogram is true (6–60, default 24).<br>`includeContentPreview` (boolean, optional) — Include bounded message preview snippets for each entry. |
| **`logs.facets`**<br>Aggregate facet counts and histogram buckets for unified log queries. | `GET /v1/logs/facets` | `logs_facets` | `thermite logs facets` | `runs:read`<br>read-only | `sources` (`attempt_log` \| `llm_request` \| `agent_trace` \| `prepare_log` \| `domain_event` \| `system_log`[], optional) — Telemetry sources to include.<br>`streams` (`stdout` \| `stderr` \| `llm` \| `trace` \| `event` \| `audit` \| `system`[], optional) — Output streams to include.<br>`levels` (`debug` \| `info` \| `warn` \| `error`[], optional) — Severity levels to include.<br>`runId` (string, optional) — Filter to a single run ID.<br>`campaignId` (string, optional) — Filter to a single campaign ID.<br>`attemptId` (string, optional) — Filter to a single attempt ID.<br>`jobId` (string, optional) — Filter to a single runner job ID.<br>`stepId` (string, optional) — Filter to a build, check, or goal step ID.<br>`machineId` (string, optional) — Filter to a compute machine ID.<br>`laneId` (string, optional) — Filter to a worker lane ID.<br>`modelId` (string, optional) — Filter to a model identifier.<br>`providerId` (string, optional) — Filter to a model provider ID.<br>`outcome` (string, optional) — Filter by job or verdict outcome.<br>`exclude` (string[], optional) — Up to 20 field:value exclusion filters.<br>`q` (string, optional) — Explorer full-text or structured search query.<br>`fromMs` (integer, optional) — Inclusive start epoch ms.<br>`toMs` (integer, optional) — Inclusive end epoch ms.<br>`buckets` (integer, optional, default `24`) — Number of time-series histogram buckets to compute (6–60, default 24).<br>`topN` (integer, optional, default `12`) — Maximum top values returned per facet dimension (1–50, default 12). |
| **`logs.context`**<br>Fetch surrounding lines before and after a log entry. | `GET /v1/logs/:entryId/context` | `logs_context` | `thermite logs context` | `runs:read`<br>read-only | `entryId` (string, required) — Target log entry ID to fetch surrounding lines around.<br>`before` (integer, optional, default `20`) — Number of preceding lines to include (0–200, default 20).<br>`after` (integer, optional, default `20`) — Number of following lines to include (0–200, default 20). |

### `llm_requests`

*2 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`llm_requests.list`**<br>List captured LLM request/response exchanges (metadata only). | `GET /v1/llm-requests` | `llm_requests_list` | `thermite llm-requests list` | `runs:read`<br>read-only | `runId` (string, optional) — Filter exchanges to a specific run ID.<br>`campaignId` (string, optional) — Filter exchanges to a specific campaign ID.<br>`attemptId` (string, optional) — Filter exchanges to a specific attempt ID.<br>`laneId` (string, optional) — Filter exchanges to a specific worker lane ID.<br>`role` (string, optional) — Filter by agent role (for example worker, teacher, auditor, reviewer).<br>`providerId` (string, optional) — Filter by configured model provider ID.<br>`modelId` (string, optional) — Filter by resolved model identifier.<br>`httpStatus` (integer, optional) — Filter by exact HTTP status code returned by the provider (100–599).<br>`errorsOnly` (boolean, optional, default `false`) — Return only failed LLM requests when true (default false).<br>`fromMs` (integer, optional) — Inclusive start timestamp in Unix epoch milliseconds.<br>`toMs` (integer, optional) — Inclusive end timestamp in Unix epoch milliseconds.<br>`limit` (integer, optional, default `50`) — Maximum records per page (1–200, default 50).<br>`cursor` (string, optional) — Opaque pagination cursor returned by the previous page. |
| **`llm_requests.get`**<br>Fetch a captured LLM request/response exchange with scrubbed payloads. | `GET /v1/llm-requests/:requestId` | `llm_requests_get` | `thermite llm-requests get` | `runs:read`<br>read-only | `requestId` (string, required) — Captured LLM request identifier. |

### `explorer`

*3 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`explorer.views_list`**<br>List persisted Explorer saved views. | `GET /v1/explorer/views` | `explorer_views_list` | `thermite explorer views` | `runs:read`<br>read-only | `runId` (string, optional) — Filter saved views applicable to a specific run ID.<br>`campaignId` (string, optional) — Filter saved views applicable to a specific campaign ID. |
| **`explorer.views_save`**<br>Create or update a persisted Explorer saved view. | `POST /v1/explorer/views` | `explorer_views_save` | `thermite explorer view-save` | `runs:write`<br>idempotent | `id` (string, optional) — Optional saved view slug; omit to create a new view or pass an existing ID to update.<br>`name` (string, required) — Human-readable display name for the saved view.<br>`description` (string, optional, default `""`) — Short summary of what this saved view inspects.<br>`scopeRunIds` (string[] \| null, optional) — Optional list of run IDs this view is scoped to, or null for workspace-wide.<br>`scopeCampaignIds` (string[] \| null, optional) — Optional list of campaign IDs this view is scoped to, or null for workspace-wide.<br>`querySpec` (object, required) — Structured Explorer filter, search, time window, and sort specification. |
| **`explorer.views_delete`**<br>Delete a persisted Explorer saved view. | `DELETE /v1/explorer/views/:viewId` | `explorer_views_delete` | `thermite explorer view-delete` | `runs:write`<br>idempotent, destructive | `viewId` (string, required) — Saved Explorer view identifier to delete. |

### `analytics`

*1 action.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`analytics.query`**<br>Run an allowlisted parameterized analytics aggregation query. | `POST /v1/analytics/query` | `analytics_query` | `thermite analytics query` | `runs:read`<br>read-only | `dataset` (`llm_requests` \| `logs` \| `attempts` \| `events` \| `machines`, required) — Telemetry dataset to aggregate (llm_requests, logs, attempts, events, or machines).<br>`measures` (object[], required) — One to six metric aggregations to compute over the dataset.<br>`groupBy` (`model` \| `provider` \| `run_id` \| `campaign_id` \| `lane_id` \| `role` \| `machine_id` \| `source` \| `stream` \| `level` \| `outcome` \| `status` \| `step_id`[], optional, default `[]`) — Up to three allowlisted dataset dimensions to group rows by.<br>`timeBucketSec` (integer, optional) — Time-series bucket width in seconds (60–86400); auto-widened if >240 buckets.<br>`filters` (object[], optional, default `[]`) — Up to 16 field filter predicates applied before aggregation.<br>`timeRange` (`15m` \| `1h` \| `6h` \| `24h` \| `7d` \| `14d` \| `30d` \| `90d`, optional) — Relative lookback window preset (15m–90d) used when explicit timestamps are omitted.<br>`fromMs` (integer, optional) — Inclusive start of time window in Unix epoch milliseconds.<br>`toMs` (integer, optional) — Inclusive end of time window in Unix epoch milliseconds (max 90-day span).<br>`orderBy` (object[], optional, default `[]`) — Up to three sort clauses referencing bucket_ms, groupBy keys, or measure aliases.<br>`limit` (integer, optional, default `100`) — Maximum number of aggregated rows to return (1–500, default 100). |

### `needs`

*2 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`needs.list`**<br>List open or resolved needs. | `GET /v1/needs` | `needs_list` | `thermite needs list` | `runs:read`<br>read-only | `runId` (string, optional) — Restrict Needs to a specific run ID.<br>`status` (`open` \| `resolved`, optional) — Filter by Need status (open or resolved). |
| **`needs.resolve`**<br>Resolve open need. | `POST /v1/needs/:needId/resolve` | `needs_resolve` | `thermite needs resolve` | `needs:resolve`<br>idempotent | `needId` (string, required) — Unique Need identifier to resolve.<br>`runId` (string, optional) — Optional run ID for disambiguation or scoped token enforcement.<br>`resolution` (`approve` \| `decline` \| `override` \| `resume` \| `dismiss`, required) — Resolution action (approve, decline, override, resume, or dismiss).<br>`note` (string, optional) — Optional operator note explaining the resolution decision. |

### `machines`

*12 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`machines.list`**<br>List enrolled machines. | `GET /v1/machines` | `machines_list` | `thermite machines list` | `compute:read`<br>read-only | `status` (`online` \| `draining` \| `offline` \| `retired`, optional) — Filter machines by lifecycle status (online, draining, offline, or retired). |
| **`machines.local_host_get`**<br>Inspect local host hardware, runner status, and device constraints. | `GET /v1/machines/local-host` | `machines_local_host_get` | `thermite machines local-host-get` | `compute:read`<br>read-only | _None_ |
| **`machines.local_host_configure`**<br>Queue local host runner enrollment or update allowed devices. | `POST /v1/machines/local-host/configure` | `machines_local_host_configure` | `thermite machines local-host-configure` | `compute:manage`<br>mutating | `name` (string, optional) — Optional machine display name for the local host runner (1–64 chars).<br>`devices` (string[] \| null, optional) — Explicit list of allowed local device IDs, or null to allow all detected devices.<br>`wall` (`host` \| `container`, optional) — Execution wall mode for the local runner (host or container). |
| **`machines.get`**<br>Get machine details. | `GET /v1/machines/:machineId` | `machines_get` | `thermite machines get` | `compute:read`<br>read-only | `machineId` (string, required) — Unique enrolled machine identifier. |
| **`machines.token_create`**<br>Mint join token. | `POST /v1/machines/tokens` | `machines_token_create` | `thermite machine token` | `compute:manage`<br>mutating | `label` (string, required) — Human-readable label for the runner machine joining with this token.<br>`ttlSeconds` (integer, optional) — Token lifetime in seconds (60–86400). |
| **`machines.enroll`**<br>Enroll machine runner. | `POST /v1/machines/enroll` | `machines_enroll` | `thermite machines enroll` | `compute:manage`<br>mutating | `token` (string, required) — Single-use join token minted by machines.token_create.<br>`publicKey` (string, required) — Runner Ed25519 NKey user public key authorized on NATS JetStream.<br>`name` (string, required) — Human-readable hostname or label for this compute runner.<br>`wallPlugin` (string, required) — Execution wall plugin name (for example wall-container or wall-host).<br>`wallVersion` (string, required) — Semantic version of the execution wall plugin.<br>`devices` (object[], required) — Hardware devices (CPU, CUDA, Metal, ROCm, Vulkan) probed by the runner.<br>`runnerVersion` (string, optional) — Semantic version reported by the enrolling thermite-runner daemon. |
| **`machines.reverify`**<br>Queue immediate wall self-test reverification on a runner. | `POST /v1/machines/:machineId/reverify` | `machines_reverify` | `thermite machines reverify` | `compute:manage`<br>idempotent | `machineId` (string, required) — Unique enrolled machine identifier. |
| **`machines.prune_runtime_cache`**<br>Queue runtime OCI image or artifact cache prune on a compute runner. | `POST /v1/machines/:machineId/runtime-cache/prune` | `machines_prune_runtime_cache` | `thermite machines prune-cache` | `compute:manage`<br>idempotent | `machineId` (string, required) — Enrolled compute machine ID whose runtime cache to prune.<br>`maxCacheGb` (number, optional) — Target maximum retained cache size in GiB.<br>`all` (boolean, optional) — Prune all unused cached images, artifacts, or build caches when true.<br>`scope` (`images` \| `artifacts` \| `build_cache` \| `all`, optional) — Cache subsystem to prune (images, artifacts, build_cache, or all). |
| **`machines.set_artifact_storage`**<br>Configure per-machine artifact storage target (container_volume or runner_host). | `PATCH /v1/machines/:machineId/artifact-storage` | `machines_set_artifact_storage` | `thermite machines set-artifact-storage` | `compute:manage`<br>idempotent | `machineId` (string, required) — Enrolled compute machine ID to configure.<br>`artifactStorage` (`container_volume` \| `runner_host`, required) — Target artifact storage backend (container_volume or runner_host). |
| **`machines.drain`**<br>Drain compute machine. | `POST /v1/machines/:machineId/drain` | `machines_drain` | `thermite machines drain` | `compute:manage`<br>idempotent | `machineId` (string, required) — Unique enrolled machine identifier.<br>`reason` (string, optional) — Optional operator reason recorded in the machine audit trail. |
| **`machines.undrain`**<br>Restore a draining compute machine to online or offline without clearing degraded state. | `POST /v1/machines/:machineId/undrain` | `machines_undrain` | `thermite machines undrain` | `compute:manage`<br>idempotent | `machineId` (string, required) — Unique enrolled machine identifier.<br>`reason` (string, optional) — Optional operator reason recorded in the machine audit trail. |
| **`machines.retire`**<br>Retire compute machine. | `DELETE /v1/machines/:machineId` | `machines_retire` | `thermite machines retire` | `compute:manage`<br>idempotent, destructive | `machineId` (string, required) — Unique enrolled machine identifier.<br>`reason` (string, optional) — Optional operator reason recorded in the machine audit trail. |

### `kb`

*13 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`kb.collections_list`**<br>List KB collections. | `GET /v1/kb/collections` | `kb_collections_list` | `thermite kb collections-list` | `kb:read`<br>read-only | `kind` (`campaign` \| `shared` \| `private`, optional) — Filter by collection kind (campaign, shared, or private).<br>`campaignId` (string, optional) — Filter collections linked to a specific campaign ID. |
| **`kb.collection_create`**<br>Create KB collection. | `POST /v1/kb/collections` | `kb_collection_create` | `thermite kb collection-create` | `kb:write`<br>mutating | `name` (string, required) — Display name for the new Knowledge Base collection.<br>`kind` (`campaign` \| `shared` \| `private`, required) — Collection visibility scope (campaign, shared, or private).<br>`campaignId` (string, optional) — Owning campaign ID when kind is campaign.<br>`description` (string, optional) — Optional summary describing what this collection stores.<br>`autoGrantNewCampaigns` (boolean, optional) — Automatically grant read access to this collection for newly created campaigns. |
| **`kb.collection_update`**<br>Update KB collection metadata or auto-grant policy. | `PATCH /v1/kb/collections/:collectionId` | `kb_collection_update` | `thermite kb collection-update` | `kb:write`<br>idempotent | `collectionId` (string, required) — Knowledge Base collection ID to update.<br>`name` (string, optional) — Updated display name for the collection.<br>`description` (string \| null, optional) — Updated collection summary, or null to clear.<br>`autoGrantNewCampaigns` (boolean, optional) — Automatically grant read access to newly created campaigns when true. |
| **`kb.tree`**<br>Browse hierarchical folders, documents, and virtual attempt-log entries in a KB collection. | `GET /v1/kb/tree` | `kb_tree` | `thermite kb tree` | `kb:read`<br>read-only | `collectionId` (string, required) — Knowledge Base collection ID to browse.<br>`runId` (string, optional) — Optional run ID to include virtual per-run attempt logs in the tree.<br>`prefix` (string, optional) — Optional POSIX folder path prefix to list beneath.<br>`depth` (integer, optional) — Maximum folder traversal depth (1–16). |
| **`kb.search`**<br>Search knowledge collections. | `POST /v1/kb/search` | `kb_search` | `thermite kb search` | `kb:read`<br>read-only | `query` (string, optional, default `""`) — Full-text search query string (empty string lists recent items).<br>`collectionIds` (string[], optional) — Restrict search to these Knowledge Base collection IDs.<br>`campaignId` (string, optional) — Scope search to collections readable by this campaign ID.<br>`runId` (string, optional) — Scope search to collections and run-local items readable by this run ID.<br>`collectionKind` (`campaign` \| `shared` \| `private`, optional) — Filter results to a collection kind (campaign, shared, or private).<br>`includeGranted` (boolean, optional) — Include items from collections granted read access to the scope.<br>`pathPrefix` (string, optional) — Restrict hits to items whose logical path starts with this prefix.<br>`includeAttemptLog` (boolean, optional) — Include synthetic attempt-log summary entries in search hits.<br>`include_transcripts` (boolean, optional, default `false`) — Include raw agent transcripts in search results (false by default).<br>`limit` (integer, optional, default `10`) — Maximum number of search hits to return (1–100, default 10). |
| **`kb.item_write`**<br>Write knowledge item. | `POST /v1/kb/collections/:collectionId/items` | `kb_item_write` | `thermite kb item-write` | `kb:write`<br>idempotent | `collectionId` (string, required) — Target Knowledge Base collection ID.<br>`title` (string, required) — Short human-readable item title.<br>`content` (string, required) — UTF-8 Markdown or plain-text body content of the item.<br>`kind` (`note` \| `lesson` \| `plan` \| `finding` \| `decision` \| `experiment` \| `attempt` \| `verdict` \| `doc` \| `source` \| `transcript`, optional, default `"note"`) — Semantic item kind (note, lesson, plan, finding, decision, experiment, attempt, verdict, doc, source, or transcript).<br>`campaignId` (string, optional) — Optional campaign ID associated with this item.<br>`runId` (string, optional) — Optional run ID associated with this item.<br>`path` (string, optional) — Optional logical POSIX path within the collection (for example lessons/cache.md).<br>`ref` (string, optional) — Optional external reference URI, commit SHA, or citation key.<br>`mime` (string, optional) — Optional MIME media type (for example text/markdown).<br>`expectedVersion` (integer, optional) — Optional expected current version number for optimistic concurrency control.<br>`tags` (string[], optional) — Optional searchable keyword tags attached to the item. |
| **`kb.item_get`**<br>Get knowledge item details. | `GET /v1/kb/items/:itemId` | `kb_item_get` | `thermite kb item-get` | `kb:read`<br>read-only | `itemId` (string, required) — Knowledge Base item ID to fetch.<br>`maxChars` (integer, optional) — Maximum content characters returned in this slice (200–5,000,000).<br>`offset` (integer, optional) — Zero-based character offset for reading long items in chunks.<br>`includeVersions` (boolean, optional) — Include historical item version snapshots in the response. |
| **`kb.item_update`**<br>Update or move a knowledge item and append a new version. | `PATCH /v1/kb/items/:itemId` | `kb_item_update` | `thermite kb item-update` | `kb:write`<br>idempotent | `itemId` (string, required) — Knowledge Base item ID to update.<br>`title` (string, optional) — Updated item title.<br>`content` (string, optional) — Updated UTF-8 text content appended as a new version.<br>`path` (string \| null, optional) — New logical POSIX path to move the item to, or null to clear.<br>`kind` (`note` \| `lesson` \| `plan` \| `finding` \| `decision` \| `experiment` \| `attempt` \| `verdict` \| `doc` \| `source` \| `transcript`, optional) — Updated semantic item kind.<br>`tags` (string[], optional) — Replacement list of keyword tags.<br>`expectedVersion` (integer, optional) — Optional expected current version number for optimistic concurrency control. |
| **`kb.item_delete`**<br>Delete a knowledge item and reclaim orphaned blobs. | `DELETE /v1/kb/items/:itemId` | `kb_item_delete` | `thermite kb item-delete` | `kb:write`<br>idempotent, destructive | `itemId` (string, required) — Knowledge Base item ID to permanently delete. |
| **`kb.item_upload`**<br>Upload a bounded binary or text document into a KB collection. | `POST /v1/kb/collections/:collectionId/upload` | `kb_item_upload` | `thermite kb item-upload` | `kb:write`<br>mutating | `collectionId` (string, required) — Target Knowledge Base collection ID.<br>`filename` (string, required) — Original filename with extension (for example paper.pdf).<br>`mime` (string, optional) — Optional explicit MIME type of the uploaded file.<br>`contentBase64` (string, required) — Base64-encoded raw file bytes (total request body capped at 14 MiB).<br>`path` (string, optional) — Optional logical destination path inside the collection.<br>`title` (string, optional) — Optional display title overriding the filename.<br>`kind` (`note` \| `lesson` \| `plan` \| `finding` \| `decision` \| `experiment` \| `attempt` \| `verdict` \| `doc` \| `source` \| `transcript`, optional) — Optional semantic item kind (defaults by MIME/extension).<br>`tags` (string[], optional) — Optional searchable keyword tags attached to the uploaded item.<br>`runId` (string, optional) — Optional run ID associated with the uploaded document. |
| **`kb.grants_list`**<br>List knowledge collection grants. | `GET /v1/kb/grants` | `kb_grants_list` | `thermite kb grants-list` | `kb:read`<br>read-only | `granteeCollection` (string, optional) — Filter grants received by this collection ID.<br>`targetCollection` (string, optional) — Filter grants pointing to this target collection ID. |
| **`kb.grant_create`**<br>Grant collection read access. | `POST /v1/kb/grants` | `kb_grant_create` | `thermite kb grant-create` | `kb:write`<br>idempotent | `granteeCollection` (string, required) — Collection ID receiving read access (usually a campaign collection).<br>`targetCollection` (string, required) — Target Knowledge Base collection ID being shared read-only. |
| **`kb.grant_revoke`**<br>Revoke collection read access. | `DELETE /v1/kb/grants` | `kb_grant_revoke` | `thermite kb grant-revoke` | `kb:write`<br>idempotent, destructive | `granteeCollection` (string, required) — Collection ID losing read access.<br>`targetCollection` (string, required) — Target collection ID whose grant is revoked. |

### `settings`

*2 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`settings.get`**<br>Read control settings. | `GET /v1/settings` | `settings_get` | `thermite settings get` | `settings:read`<br>read-only | `section` (string, optional) — Optional settings section key (for example observability, registries, theme). |
| **`settings.update`**<br>Update control settings. | `PATCH /v1/settings` | `settings_update` | `thermite settings update` | `settings:write`<br>idempotent | `patch` (Record<string, unknown>, required) — Partial settings object merged into workspace settings (supports section keys such as theme, observability, registries). |

### `providers`

*4 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`providers.list`**<br>List connected model providers. | `GET /v1/providers` | `providers_list` | `thermite providers list` | `settings:read`<br>read-only | _None_ |
| **`providers.catalog`**<br>List bundled model provider catalog definitions. | `GET /v1/providers/catalog` | `providers_catalog` | `thermite providers catalog` | `settings:read`<br>read-only | _None_ |
| **`providers.models`**<br>List available models for a provider. | `GET /v1/providers/:providerId/models` | `providers_models` | `thermite providers models` | `settings:read`<br>read-only | `providerId` (string, required) — Connected model provider ID.<br>`refresh` (boolean, optional) — Bypass cached model list and query the provider API live. |
| **`providers.update`**<br>Update non-secret provider defaults. | `PATCH /v1/providers/:providerId` | `providers_update` | `thermite providers update` | `settings:write`<br>idempotent | `providerId` (string, required) — Connected model provider ID to update.<br>`name` (string, optional) — Updated display name for the provider.<br>`enabled` (boolean, optional) — Enable or disable this provider for new runs.<br>`defaultModel` (string \| null, optional) — Default model ID for this provider, or null to clear.<br>`defaultEffort` (`default` \| `off` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` \| null, optional) — Default reasoning effort for this provider, or null to clear.<br>`modelIds` (string[], optional) — Explicit custom allowlist of up to 200 model IDs for this provider.<br>`contextWindow` (integer \| null, optional) — Override context window size in tokens, or null for model default.<br>`temperature` (number \| null, optional) — Default sampling temperature (0–2), or null for provider default.<br>`topP` (number \| null, optional) — Default nucleus sampling top-p (0 < topP <= 1), or null for default.<br>`setAsWorkspaceDefault` (boolean, optional) — Set this provider as the workspace default provider when true. |

### `tokens`

*3 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`tokens.list`**<br>List policy grants. | `GET /v1/tokens` | `tokens_list` | `thermite tokens list` | `tokens:manage`<br>read-only | `includeRevoked` (boolean, optional) — Include previously revoked PolicyGrant records when true. |
| **`tokens.create`**<br>Mint policy grant token. | `POST /v1/tokens` | `tokens_create` | `thermite tokens create` | `tokens:manage`<br>mutating | `label` (string, required) — Human-readable label identifying the client, user, or CI pipeline using this token.<br>`principalKind` (`owner_session` \| `delegated_agent` \| `operator_token` \| `ci_token`, required) — Token principal kind (owner_session, delegated_agent, operator_token, or ci_token).<br>`profile` (`viewer` \| `operator` \| `autonomous_delegate` \| `owner`, optional) — Named preset capability profile (viewer, operator, autonomous_delegate, or owner).<br>`capabilities` (string[], optional) — Explicit PolicyGrant capability strings (combined with or overriding profile).<br>`scope` (object, optional) — Optional campaignIds, runIds, and collectionIds allowlist scoping this token.<br>`expiresAt` (string, optional) — Optional ISO-8601 expiration timestamp; omit for non-expiring token. |
| **`tokens.revoke`**<br>Revoke policy grant. | `DELETE /v1/tokens/:grantId` | `tokens_revoke` | `thermite tokens revoke` | `tokens:manage`<br>idempotent, destructive | `grantId` (string, required) — PolicyGrant identifier to revoke immediately. |

### `plugins`

*5 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`plugins.list`**<br>List installed plugins. | `GET /v1/plugins` | `plugins_list` | `thermite plugins list` | `settings:read`<br>read-only | `refresh` (boolean, optional) — Bypass cached plugin registry metadata and fetch fresh update info when online. |
| **`plugins.install`**<br>Install plugin package from slug or Git URL. | `POST /v1/plugins/install` | `plugins_install` | `thermite plugins install` | `plugins:manage`<br>mutating | `source` (string, required) — Plugin registry slug (for example knowledge-semantic), Git URL, or local package path.<br>`ref` (string, optional) — Optional Git branch, tag, or commit SHA when installing from Git.<br>`gitCredentialId` (string, optional) — Optional saved Git credential ID for private plugin repositories.<br>`settings` (Record<string, string>, optional) — Optional initial string settings map (manifest secret:true keys are sealed in encrypted storage). |
| **`plugins.set_enabled`**<br>Enable or disable an installed plugin. | `PATCH /v1/plugins/:name` | `plugins_set_enabled` | `thermite plugins set-enabled` | `settings:write`<br>idempotent | `name` (string, required) — Installed plugin slug.<br>`enabled` (boolean, required) — Desired enabled state (true to enable, false to disable). |
| **`plugins.update`**<br>Upgrade an installed plugin package safely in place. | `POST /v1/plugins/:name/update` | `plugins_update` | `thermite plugins update` | `plugins:manage`<br>idempotent | `name` (string, required) — Installed plugin slug to upgrade.<br>`version` (string, optional) — Optional target semantic version; omit to upgrade to latest compatible.<br>`source` (`auto` \| `remote` \| `bundled` \| `local`, optional) — Preferred package source (auto, remote, bundled, or local). |
| **`plugins.uninstall`**<br>Uninstall plugin package. | `DELETE /v1/plugins/:pluginName` | `plugins_uninstall` | `thermite plugins uninstall` | `plugins:manage`<br>idempotent, destructive | `pluginName` (string, required) — Installed plugin slug to uninstall. |

### `terminal`

*1 action.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`terminal.input`**<br>Send terminal input. | `POST /v1/runs/:runId/terminal` | `terminal_input` | `thermite terminal input` | `terminal:input`<br>mutating | `runId` (string, required) — Active run identifier receiving terminal input.<br>`laneId` (string, optional) — Optional specific worker lane ID.<br>`data` (string, required) — Raw UTF-8 terminal input text to deliver (include trailing newline if executing a command). |

### `samples`

*1 action.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`samples.matmul_cpu`**<br>Fetch bundled matmul-cpu starter campaign YAML. | `GET /v1/samples/matmul-cpu` | `samples_matmul_cpu` | `thermite samples matmul-cpu` | `runs:read`<br>read-only | _None_ |

### `templates`

*2 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`templates.list`**<br>List curated campaign starter templates. | `GET /v1/templates` | `templates_list` | `thermite templates list` | `runs:read`<br>read-only | `category` (string, optional) — Filter templates by category slug.<br>`mode` (`hill_climb` \| `goal` \| `research`, optional) — Filter templates by campaign mode (hill_climb, goal, or research).<br>`q` (string, optional) — Case-insensitive search substring matched against title, summary, and tags.<br>`refresh` (boolean, optional) — Bypass cached template registry and fetch fresh entries when online. |
| **`templates.get`**<br>Fetch a verified campaign starter template YAML by slug. | `GET /v1/templates/:templateId` | `templates_get` | `thermite templates get` | `runs:read`<br>read-only | `templateId` (string, required) — Lowercase template slug to fetch (for example matmul-cpu).<br>`refresh` (boolean, optional) — Bypass cached template YAML and fetch fresh content when online. |

### `system`

*1 action.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`system.updates`**<br>Check Control release, runner version drift, and plugin updates. | `GET /v1/system/updates` | `system_updates` | `thermite system updates` | `settings:read`<br>read-only | `refresh` (boolean, optional) — Bypass cached release and plugin feeds and check upstream registries live. |

## Bundled Plugin Actions (56)

The six bundled default-on Control plugins register their actions through `PluginApi.registerActions` using the same Zod schemas and `PolicyGrant` enforcement as Core actions. Invoke them over REST (`/v1/plugins/...`), policy-filtered MCP (`POST /mcp`), or CLI (`thermite plugin <group> <subcommand>`).

### `thermy`

*23 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`thermy.status`**<br>Return Thermy copilot health, active model, permission mode, and unread counts. | `GET /v1/plugins/thermy/status` | `thermy_status` | `thermite plugin thermy status` | `thermy:read`<br>read-only | _None_ |
| **`thermy.briefing_get`**<br>Build a deterministic zero-token morning brief from runs, needs, and inbox. | `GET /v1/plugins/thermy/briefing` | `thermy_briefing_get` | `thermite plugin thermy briefing` | `thermy:read`<br>read-only | _None_ |
| **`thermy.sessions_list`**<br>List durable Thermy chat sessions owned by the caller. | `GET /v1/plugins/thermy/sessions` | `thermy_sessions_list` | `thermite plugin thermy sessions` | `thermy:read`<br>read-only | `limit` (integer, optional) — Maximum number of sessions to return (1-100).<br>`before` (string, optional) — Opaque pagination cursor returning sessions older than this marker.<br>`scopeKind` (`general` \| `campaign` \| `inbox` \| `page`, optional) — Filter sessions by scope kind.<br>`scopeId` (string, optional) — Filter sessions matching this scope identifier (e.g. campaignId or itemId).<br>`includeSuperseded` (boolean, optional) — Include older sessions superseded by compaction. |
| **`thermy.session_get`**<br>Inspect a single Thermy chat session and its turns. | `GET /v1/plugins/thermy/sessions/:sessionId` | `thermy_session_get` | `thermite plugin thermy session` | `thermy:read`<br>read-only | `sessionId` (string, required) — Identifier of the Thermy session to fetch. |
| **`thermy.send`**<br>Send a chat turn to Thermy with optional page routeContext and attachments. | `POST /v1/plugins/thermy/send` | `thermy_send` | `thermite plugin thermy send` | `thermy:chat`<br>mutating | `text` (string, required) — Prompt text or slash command to send to Thermy.<br>`shown` (string, optional) — Optional shorter display text recorded in the UI transcript.<br>`sessionId` (string, optional) — Target Thermy session ID (creates or resumes current session when omitted).<br>`scopeKind` (`general` \| `campaign` \| `inbox` \| `page`, optional) — Scope kind for routing or creating the session.<br>`scopeId` (string, optional) — Scope identifier paired with scopeKind (e.g. campaignId or inbox item ID).<br>`clientId` (string, optional) — Browser client identifier for deduplicating streaming updates.<br>`files` (object[], optional) — Optional file attachments (up to 16) included with the message.<br>`routeContext` (object, optional) — Active Control UI route and screen context for grounding Thermy's response. |
| **`thermy.stop`**<br>Stop an active Thermy turn. | `POST /v1/plugins/thermy/stop` | `thermy_stop` | `thermite plugin thermy stop` | `thermy:chat`<br>idempotent | `sessionId` (string, optional) — Session ID to cancel (defaults to the caller's active session). |
| **`thermy.new_session`**<br>Start a fresh Thermy conversation session. | `POST /v1/plugins/thermy/sessions/new` | `thermy_new_session` | `thermite plugin thermy new-session` | `thermy:chat`<br>mutating | `title` (string, optional) — Optional display title for the new session.<br>`inboxItemId` (string, optional) — Inbox item ID to link with the new session.<br>`scopeKind` (`general` \| `campaign` \| `inbox` \| `page`, optional) — Scope kind for the new session.<br>`scopeId` (string, optional) — Scope identifier paired with scopeKind.<br>`runId` (string, optional) — Run ID associated with the new session.<br>`handoff` (string, optional) — Optional handoff summary seeded as initial context for the new session. |
| **`thermy.permissions_get`**<br>Get Thermy permission mode, reviewer model, open asks, and saved allow rules. | `GET /v1/plugins/thermy/permissions` | `thermy_permissions_get` | `thermite plugin thermy permissions` | `thermy:read`<br>read-only | _None_ |
| **`thermy.permissions_resolve`**<br>Resolve a pending Thermy permission ask card (once, always, deny, or dismiss). | `POST /v1/plugins/thermy/permissions/asks/:askId/resolve` | `thermy_permissions_resolve` | `thermite plugin thermy permissions-resolve` | `thermy:approve`<br>mutating | `askId` (string, required) — Pending permission ask identifier to resolve.<br>`answer` (`once` \| `always` \| `deny` \| `dismiss`, required) — Decision for a pending Thermy tool permission ask.<br>`note` (string, optional) — Optional operator note attached to the permission decision. |
| **`thermy.permissions_set_mode`**<br>Update Thermy permission mode (ask, auto, yolo) and optional reviewer model. | `PATCH /v1/plugins/thermy/permissions/mode` | `thermy_permissions_set_mode` | `thermite plugin thermy permissions-mode` | `thermy:manage`<br>idempotent | `mode` (`ask` \| `auto` \| `yolo`, optional) — New tool approval mode to apply.<br>`reviewerProvider` (string, optional) — Provider ID for the automated reviewer used in auto mode.<br>`reviewerModel` (string, optional) — Model ID for the automated reviewer used in auto mode.<br>`reviewerEffort` (string, optional) — Reasoning effort level for the automated reviewer. |
| **`thermy.permissions_rule_delete`**<br>Delete a saved Thermy always-allow permission rule. | `DELETE /v1/plugins/thermy/permissions/rules/:ruleId` | `thermy_permissions_rule_delete` | `thermite plugin thermy permissions-rule-delete` | `thermy:manage`<br>idempotent, destructive | `ruleId` (string, required) — Identifier of the saved allow rule to delete. |
| **`thermy.config_get`**<br>Get Thermy model, thinking effort, instructions, soul, compaction, and daily spend cap. | `GET /v1/plugins/thermy/config` | `thermy_config_get` | `thermite plugin thermy config` | `thermy:read`<br>read-only | _None_ |
| **`thermy.config_update`**<br>Update Thermy model, thinking effort, instructions, soul, compaction, or daily spend cap. | `PATCH /v1/plugins/thermy/config` | `thermy_config_update` | `thermite plugin thermy config-update` | `thermy:manage`<br>idempotent | `providerId` (string, optional) — Configured LLM provider ID for Thermy.<br>`model` (string, optional) — Model ID used by Thermy for chat turns.<br>`effort` (string, optional) — Reasoning effort level passed to the model (e.g. low, medium, high).<br>`instructions` (string, optional) — Custom system instructions appended to Thermy's prompt.<br>`dailySpendCapUsd` (number \| null, optional) — Optional daily spend cap in USD for Thermy (null removes the cap).<br>`soulOverride` (string \| null, optional) — Custom persona override text (null restores the default soul).<br>`idleCompactMinutes` (integer, optional) — Idle timeout in minutes before auto-compacting sessions (0 disables; 5-1440).<br>`idleCompactTokens` (integer, optional) — Minimum estimated session tokens before idle compaction runs.<br>`compactProvider` (string \| null, optional) — Provider ID for session compaction (null uses Thermy's main provider).<br>`compactModel` (string \| null, optional) — Model ID for session compaction (null uses Thermy's main model). |
| **`thermy.inbox_list`**<br>List Gmail-style Inbox items (needs, alerts, and run escalations). | `GET /v1/plugins/thermy/inbox` | `thermy_inbox_list` | `thermite plugin thermy inbox` | `thermy:read`<br>read-only | `filter` (`inbox` \| `starred` \| `done` \| `all`, optional) — Inbox folder filter to apply.<br>`query` (string, optional) — Substring filter matched against item subjects, campaigns, and bodies.<br>`limit` (integer, optional) — Maximum number of Inbox items to return (1-200). |
| **`thermy.inbox_update`**<br>Batch update read, starred, or archived flags on Inbox items. | `POST /v1/plugins/thermy/inbox/update` | `thermy_inbox_update` | `thermite plugin thermy inbox-update` | `thermy:chat`<br>idempotent | `ids` (string[], required) — Inbox item IDs to update (1-200).<br>`unread` (boolean, optional) — Mark matching items as unread (true) or read (false).<br>`starred` (boolean, optional) — Star (true) or unstar (false) matching items.<br>`archived` (boolean, optional) — Archive (true) or unarchive (false) matching items. |
| **`thermy.inbox_reply`**<br>Reply to an Inbox item, spawning or continuing a linked Thermy chat session. | `POST /v1/plugins/thermy/inbox/:itemId/reply` | `thermy_inbox_reply` | `thermite plugin thermy inbox-reply` | `thermy:chat`<br>mutating | `itemId` (string, required) — Inbox item identifier to reply to.<br>`text` (string, required) — Reply message sent to Thermy in the linked session. |
| **`thermy.memories_list`**<br>List or search persistent Thermy memories. | `GET /v1/plugins/thermy/memories` | `thermy_memories_list` | `thermite plugin thermy memories` | `thermy:read`<br>read-only | `query` (string, optional) — Optional search query filtering persistent memories by text.<br>`limit` (integer, optional) — Maximum number of memories to return (1-200). |
| **`thermy.memories_add`**<br>Add a persistent memory to Thermy. | `POST /v1/plugins/thermy/memories` | `thermy_memories_add` | `thermite plugin thermy memories-add` | `thermy:manage`<br>mutating | `text` (string, required) — Fact, preference, or convention to store in Thermy's persistent memory. |
| **`thermy.memories_delete`**<br>Delete a persistent Thermy memory. | `DELETE /v1/plugins/thermy/memories/:memoryId` | `thermy_memories_delete` | `thermite plugin thermy memories-delete` | `thermy:manage`<br>idempotent, destructive | `memoryId` (string, required) — Identifier of the persistent memory to delete. |
| **`thermy.library_list`**<br>List uploaded files in Thermy's Library. | `GET /v1/plugins/thermy/library` | `thermy_library_list` | `thermite plugin thermy library` | `thermy:read`<br>read-only | `query` (string, optional) — Optional search query filtering library files by filename or content.<br>`limit` (integer, optional) — Maximum number of library items to return (1-200). |
| **`thermy.library_delete`**<br>Delete an uploaded file from Thermy's Library. | `DELETE /v1/plugins/thermy/library/:itemId` | `thermy_library_delete` | `thermite plugin thermy library-delete` | `thermy:manage`<br>idempotent, destructive | `itemId` (string, required) — Identifier of the Thermy Library file to delete. |
| **`thermy.bot_plugins_list`**<br>List allowlisted first-class fxbot plugins available to Thermy. | `GET /v1/plugins/thermy/bot-plugins` | `thermy_bot_plugins_list` | `thermite plugin thermy bot-plugins` | `thermy:read`<br>read-only | _None_ |
| **`thermy.bot_plugins_set_enabled`**<br>Enable or disable an allowlisted first-class fxbot plugin. | `POST /v1/plugins/thermy/bot-plugins/:pluginId/enabled` | `thermy_bot_plugins_set_enabled` | `thermite plugin thermy bot-plugins-set-enabled` | `thermy:manage`<br>idempotent | `pluginId` (string, required) — Identifier of the allowlisted fxbot plugin to toggle.<br>`enabled` (boolean, required) — Desired enabled state (true to enable, false to disable). |

### `notebooks`

*15 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`notebooks.list`**<br>List notebooks visible within caller scope with active kernel summaries. | `GET /v1/plugins/notebooks/items` | `notebooks_list` | `thermite notebooks list` | `notebooks:read`<br>read-only | `scope` (`workspace` \| `run` \| `campaign`, optional) — Filter notebooks by visibility scope.<br>`scopeId` (string, optional) — Filter notebooks matching this run or campaign scope ID.<br>`runId` (string, optional) — Filter notebooks linked to a specific run ID.<br>`machineId` (string, optional) — Filter notebooks whose default target or active session uses this machine ID. |
| **`notebooks.get`**<br>Fetch a notebook document (nbformat v4.5), revision, defaults, and active kernel. | `GET /v1/plugins/notebooks/items/:notebookId` | `notebooks_get` | `thermite notebooks get` | `notebooks:read`<br>read-only | `notebookId` (string, required) — Unique notebook slug or identifier. |
| **`notebooks.create`**<br>Create a new blank or starter nbformat v4.5 notebook. | `POST /v1/plugins/notebooks/items` | `notebooks_create` | `thermite notebooks create` | `notebooks:write`<br>mutating | `id` (string, optional) — Optional custom notebook slug (auto-generated when omitted).<br>`title` (string, required) — Display title for the new notebook.<br>`description` (string, optional) — Optional summary describing the notebook's purpose.<br>`template` (`blank` \| `champion_inspect` \| `gpu_benchmark`, optional) — Starter template used to seed initial cells (blank, champion_inspect, or gpu_benchmark).<br>`scope` (`workspace` \| `run` \| `campaign`, optional) — Visibility scope (defaults to workspace).<br>`scopeId` (string \| null, optional) — Run or campaign ID when scope is run or campaign.<br>`scopeRunIds` (string[] \| null, optional) — Additional run IDs granted scoped access to this notebook.<br>`scopeCampaignIds` (string[] \| null, optional) — Additional campaign IDs granted scoped access to this notebook.<br>`defaultTarget` (object, optional) — Default compute target, container image, and mounts for kernel launches.<br>`doc` (Record<string, unknown>, optional) — Optional initial nbformat v4.5 JSON document. |
| **`notebooks.save`**<br>Save notebook cells, metadata, defaults, or HTML trust with expectedRevision CAS. | `PATCH /v1/plugins/notebooks/items/:notebookId` | `notebooks_save` | `thermite notebooks save` | `notebooks:write`<br>idempotent | `notebookId` (string, required) — Unique notebook slug or identifier.<br>`expectedRevision` (integer, optional) — Expected current revision number for optimistic compare-and-swap protection.<br>`title` (string, optional) — Updated notebook display title.<br>`description` (string, optional) — Updated notebook description.<br>`scope` (`workspace` \| `run` \| `campaign`, optional) — Updated visibility scope.<br>`scopeId` (string \| null, optional) — Updated primary run or campaign scope ID.<br>`scopeRunIds` (string[] \| null, optional) — Updated list of scoped run IDs.<br>`scopeCampaignIds` (string[] \| null, optional) — Updated list of scoped campaign IDs.<br>`defaultTarget` (object, optional) — Updated default hardware, image, and mount configuration.<br>`doc` (Record<string, unknown>, optional) — Updated nbformat v4.5 notebook JSON document.<br>`trustHtml` (boolean, optional) — Mark rich HTML cell outputs as trusted (requires notebooks:execute capability). |
| **`notebooks.delete`**<br>Delete a notebook, stop any active kernel, and remove its persistent workspace. | `DELETE /v1/plugins/notebooks/items/:notebookId` | `notebooks_delete` | `thermite notebooks delete` | `notebooks:write`<br>idempotent, destructive | `notebookId` (string, required) — Unique notebook slug or identifier. |
| **`notebooks.import`**<br>Import and normalize an nbformat v4.x .ipynb notebook (always untrusted on import). | `POST /v1/plugins/notebooks/import` | `notebooks_import` | `thermite notebooks import` | `notebooks:write`<br>mutating | `id` (string, optional) — Optional custom notebook slug (auto-generated when omitted).<br>`title` (string, required) — Display title for the imported notebook.<br>`description` (string, optional) — Optional notebook description.<br>`scope` (`workspace` \| `run` \| `campaign`, optional) — Visibility scope (defaults to workspace).<br>`scopeId` (string \| null, optional) — Run or campaign ID when scope is run or campaign.<br>`scopeRunIds` (string[] \| null, optional) — Additional run IDs granted scoped access.<br>`scopeCampaignIds` (string[] \| null, optional) — Additional campaign IDs granted scoped access.<br>`defaultTarget` (object, optional) — Default compute target and mounts for kernel launches.<br>`ipynb` (Record<string, unknown>, required) — Raw nbformat v4.x .ipynb JSON payload to normalize and import as untrusted. |
| **`notebooks.sessions_list`**<br>List active and recent notebook kernel sessions across enrolled target machines. | `GET /v1/plugins/notebooks/sessions` | `notebooks_sessions_list` | `thermite notebooks sessions-list` | `notebooks:read`<br>read-only | `notebookId` (string, optional) — Filter sessions belonging to this notebook ID.<br>`machineId` (string, optional) — Filter sessions running on this machine ID.<br>`state` (`starting` \| `idle` \| `busy` \| `restarting` \| `disconnected` \| `stopped`, optional) — Filter sessions by kernel lifecycle state.<br>`activeOnly` (boolean, optional) — When true, exclude stopped kernel sessions. |
| **`notebooks.kernel_start`**<br>Start an isolated notebook kernel session on an eligible target machine. | `POST /v1/plugins/notebooks/items/:notebookId/kernel/start` | `notebooks_kernel_start` | `thermite notebooks kernel-start` | `notebooks:execute`<br>mutating | `notebookId` (string, required) — Unique notebook slug or identifier.<br>`machineId` (string, optional) — Override target machine ID (defaults to notebook's defaultTarget.machineId).<br>`deviceIds` (string[], optional) — Specific device IDs on the target machine to lease for this kernel.<br>`gpuMilliShare` (integer, optional) — GPU share in milli-devices (1000 = 1 GPU; 0 for CPU-only).<br>`cpuCores` (number, optional) — CPU cores allocated to the kernel container.<br>`memoryMb` (integer, optional) — Memory limit in MiB for the kernel container.<br>`exclusive` (boolean, optional) — Request exclusive device reservation for this kernel session.<br>`image` (string, optional) — Container image reference for launching the kernel.<br>`kernelSpec` (string, optional) — Jupyter kernelspec name to launch inside the container.<br>`networkMode` (`offline` \| `egress`, optional) — Container network policy override.<br>`workspaceMode` (`persistent` \| `ephemeral`, optional) — Workspace volume persistence override.<br>`idleTimeoutSec` (integer, optional) — Idle auto-shutdown timeout in seconds (0 disables).<br>`attachRun` (object \| null, optional) — Run repository checkout to mount read-only (null disables attachment).<br>`mounts` (object[], optional) — Artifact or model mounts to attach for this session.<br>`clientKind` (`web` \| `vscode` \| `mcp` \| `cli` \| `api`, optional) — Originating client surface (web, vscode, mcp, cli, or api). |
| **`notebooks.kernel_stop`**<br>Stop a running notebook kernel session and release its device lease. | `POST /v1/plugins/notebooks/sessions/:sessionId/stop` | `notebooks_kernel_stop` | `thermite notebooks kernel-stop` | `notebooks:execute`<br>idempotent | `sessionId` (string, required) — Live notebook kernel session identifier.<br>`reason` (string, optional) — Optional audit reason recorded for stopping the kernel. |
| **`notebooks.kernel_restart`**<br>Restart a running notebook kernel in place while preserving /workspace and mounts. | `POST /v1/plugins/notebooks/sessions/:sessionId/restart` | `notebooks_kernel_restart` | `thermite notebooks kernel-restart` | `notebooks:execute`<br>idempotent | `sessionId` (string, required) — Live notebook kernel session identifier. |
| **`notebooks.kernel_interrupt`**<br>Interrupt the currently executing cell on a notebook kernel session. | `POST /v1/plugins/notebooks/sessions/:sessionId/interrupt` | `notebooks_kernel_interrupt` | `thermite notebooks kernel-interrupt` | `notebooks:execute`<br>idempotent | `sessionId` (string, required) — Live notebook kernel session identifier. |
| **`notebooks.cell_execute`**<br>Execute code synchronously on an active notebook kernel (bounded <= 300s). | `POST /v1/plugins/notebooks/sessions/:sessionId/execute` | `notebooks_cell_execute` | `thermite notebooks cell-execute` | `notebooks:execute`<br>mutating | `sessionId` (string, required) — Live notebook kernel session identifier.<br>`code` (string, required) — Source code string to execute on the kernel.<br>`cellId` (string, optional) — Optional notebook cell ID to persist execution outputs onto.<br>`timeoutMs` (integer, optional) — Maximum synchronous execution timeout in milliseconds (1000-300000).<br>`storeHistory` (boolean, optional) — Record this execution in the kernel's IPython history.<br>`stopOnError` (boolean, optional) — Abort queued executions if this cell raises an unhandled error. |
| **`notebooks.files_list`**<br>List read-only workspace files in a live notebook kernel session. | `GET /v1/plugins/notebooks/sessions/:sessionId/files` | `notebooks_files_list` | `thermite notebooks files-list` | `notebooks:read`<br>read-only | `sessionId` (string, required) — Live notebook kernel session identifier.<br>`path` (string, optional) — Relative directory path inside /workspace to list (defaults to workspace root).<br>`maxDepth` (integer, optional) — Maximum directory traversal depth (1-4).<br>`maxEntries` (integer, optional) — Maximum number of file/directory entries to return (1-500). |
| **`notebooks.reset_workspace`**<br>Stop any active kernel on a notebook and delete its persistent workspace volume. | `POST /v1/plugins/notebooks/items/:notebookId/reset-workspace` | `notebooks_reset_workspace` | `thermite notebooks reset-workspace` | `notebooks:execute`<br>idempotent, destructive | `notebookId` (string, required) — Unique notebook slug or identifier.<br>`machineId` (string, optional) — Target machine ID whose persistent workspace volume should be removed. |
| **`notebooks.snapshot_kb`**<br>Render a notebook and its outputs to Markdown and save into a Knowledge collection. | `POST /v1/plugins/notebooks/items/:notebookId/snapshot-kb` | `notebooks_snapshot_kb` | `thermite notebooks snapshot-kb` | `notebooks:write`<br>mutating | `notebookId` (string, required) — Unique notebook slug or identifier.<br>`collectionId` (string, required) — Destination Knowledge Base collection ID for the rendered snapshot.<br>`title` (string, optional) — Optional KB item title (defaults to notebook title and revision).<br>`path` (string, optional) — Optional virtual path inside the destination KB collection.<br>`tags` (string[], optional) — Optional tags attached to the created KB item.<br>`includeOutputs` (boolean, optional) — Include rendered cell outputs in the Markdown snapshot (defaults to true). |

### `nats`

*7 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`nats.overview`**<br>Inspect NATS server health, JetStream usage, throughput rates, and principal status. | `GET /v1/plugins/nats/overview` | `nats_overview` | `thermite nats overview` | `nats:read`<br>read-only | `sampleMs` (integer, optional) — Optional sampling interval in milliseconds (0-2000) to compute message/byte rates. |
| **`nats.streams`**<br>List JetStream streams, state counters, durable consumers, and optional top subjects. | `GET /v1/plugins/nats/streams` | `nats_streams` | `thermite nats streams` | `nats:read`<br>read-only | `stream` (`EVENTS` \| `JOBS` \| `LIVE`, optional) — Optional single stream name to inspect.<br>`includeSubjects` (boolean, optional) — Include top active subjects and message counts for each stream.<br>`maxSubjects` (integer, optional) — Maximum number of top subjects returned per stream when includeSubjects is true. |
| **`nats.connections`**<br>Inspect active NATS client connections with role mapping and IP redaction. | `GET /v1/plugins/nats/connections` | `nats_connections` | `thermite nats connections` | `nats:read`<br>read-only | `limit` (integer, optional) — Maximum number of active connections to return (1-200).<br>`sort` (`in_msgs` \| `out_msgs` \| `pending` \| `uptime`, optional) — Sort order for returned client connections (in_msgs, out_msgs, pending, or uptime). |
| **`nats.subscriptions`**<br>Inspect THERMITE account subject subscriptions with optional prefix filtering. | `GET /v1/plugins/nats/subscriptions` | `nats_subscriptions` | `thermite nats subscriptions` | `nats:read`<br>read-only | `prefix` (string, optional) — Optional NATS subject prefix filter (e.g. t.machine.).<br>`limit` (integer, optional) — Maximum number of subject subscriptions to return (1-500). |
| **`nats.get_stream_config`**<br>Read defaults, persisted overrides, effective/live config, and audit history for a stream. | `GET /v1/plugins/nats/streams/:stream/config` | `nats_get_stream_config` | `thermite nats get-stream-config` | `nats:read`<br>read-only | `stream` (`EVENTS` \| `JOBS` \| `LIVE`, required) — JetStream stream name whose config to inspect. |
| **`nats.update_stream_config`**<br>Validate (dryRun) or apply guarded retention and scaling overrides to a JetStream stream. | `PATCH /v1/plugins/nats/streams/:stream/config` | `nats_update_stream_config` | `thermite nats update-stream-config` | `nats:configure`<br>idempotent, destructive | `stream` (`EVENTS` \| `JOBS` \| `LIVE`, required) — JetStream stream name to update.<br>`patch` (object, required) — Partial set of mutable JetStream retention and sizing overrides to validate or apply.<br>`dryRun` (boolean, optional) — Validate and compute config diff/warnings without applying changes.<br>`allowHistoryDiscard` (boolean, optional) — Explicitly acknowledge history eviction when tightening EVENTS retention.<br>`reason` (string, optional) — Optional operator rationale recorded in the NATS stream audit log. |
| **`nats.reset_stream_config`**<br>Preview (dryRun) or reset a JetStream stream back to canonical Thermite defaults. | `POST /v1/plugins/nats/streams/:stream/reset` | `nats_reset_stream_config` | `thermite nats reset-stream-config` | `nats:configure`<br>idempotent, destructive | `stream` (`EVENTS` \| `JOBS` \| `LIVE`, required) — JetStream stream name to reset to canonical defaults.<br>`dryRun` (boolean, optional) — Preview diff and warnings without resetting the stream.<br>`reason` (string, optional) — Optional operator rationale recorded in the audit log. |

### `web`

*5 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`web.status`**<br>Inspect bundled web plugin status, active failover chains, offline state, and policies. | `GET /v1/plugins/web/status` | `web_status` | `thermite plugin web status` | `web:read`<br>read-only | _None_ |
| **`web.providers_list`**<br>List all 18 supported web search/fetch backends with configured status and health. | `GET /v1/plugins/web/providers` | `web_providers_list` | `thermite plugin web providers-list` | `web:read`<br>read-only | _None_ |
| **`web.search`**<br>Execute a web search across the ordered Search provider fallback chain. | `POST /v1/plugins/web/search` | `web_search` | `thermite plugin web search` | `web:search`<br>read-only | `query` (string, required) — Search query string.<br>`count` (integer, optional) — Maximum number of search results to return (1-20).<br>`domains` (string[], optional) — Restrict search hits to these hostnames or domains.<br>`excludeDomains` (string[], optional) — Exclude search hits from these hostnames or domains.<br>`recency` (`day` \| `week` \| `month` \| `year`, optional) — Optional publication recency window (day, week, month, or year).<br>`topic` (`general` \| `news` \| `academic`, optional) — Optional search vertical hint (general, news, or academic).<br>`provider` (`direct` \| `parallel-free` \| `keiro` \| `exa` \| `firecrawl` \| `firecrawl-local` \| `tavily` \| `brave` \| `perplexity` \| `parallel` \| `jina` \| `linkup` \| `serper` \| `serpapi` \| `you` \| `kagi` \| `valyu` \| `searxng`, optional) — Pin a specific configured search provider instead of following searchOrder. |
| **`web.fetch`**<br>Fetch a public URL as clean Markdown across the ordered Fetch fallback chain with pre-flight SSRF validation. | `POST /v1/plugins/web/fetch` | `web_fetch` | `thermite plugin web fetch` | `web:search`<br>read-only | `url` (string, required) — Public HTTP(S) URL to fetch and extract.<br>`maxChars` (integer, optional) — Maximum character length of returned content (500-55000).<br>`format` (`markdown` \| `text`, optional) — Desired extracted text format (markdown or text).<br>`onlyMainContent` (boolean, optional) — Strip page chrome and boilerplate to keep primary article content.<br>`provider` (`direct` \| `parallel-free` \| `keiro` \| `exa` \| `firecrawl` \| `firecrawl-local` \| `tavily` \| `brave` \| `perplexity` \| `parallel` \| `jina` \| `linkup` \| `serper` \| `serpapi` \| `you` \| `kagi` \| `valyu` \| `searxng`, optional) — Pin a specific configured fetch provider instead of following fetchOrder. |
| **`web.research`**<br>Run multi-source cited web research via native deep research or fan-out search + fetch. | `POST /v1/plugins/web/research` | `web_research` | `thermite plugin web research` | `web:search`<br>read-only | `question` (string, required) — Research question to investigate across primary web sources.<br>`queries` (string[], optional) — Optional explicit search queries (up to 3) overriding auto-generated queries.<br>`maxSources` (integer, optional) — Maximum number of sources to fetch and cite (1-6).<br>`maxCharsPerSource` (integer, optional) — Maximum excerpt character length retained per fetched source (500-14000).<br>`mode` (`auto` \| `native_deep` \| `local_orchestration`, optional) — Execution strategy: auto, native_deep provider API, or local_orchestration fan-out.<br>`provider` (`direct` \| `parallel-free` \| `keiro` \| `exa` \| `firecrawl` \| `firecrawl-local` \| `tavily` \| `brave` \| `perplexity` \| `parallel` \| `jina` \| `linkup` \| `serper` \| `serpapi` \| `you` \| `kagi` \| `valyu` \| `searxng`, optional) — Pin a specific research or search provider. |

### `dashboards`

*3 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`dashboards.list`**<br>List built-in starter and custom telemetry dashboards visible within caller scope. | `GET /v1/plugins/dashboards/items` | `dashboards_list` | `thermite plugin dashboards list` | `dashboards:read`<br>read-only | `scope` (`workspace` \| `run` \| `campaign`, optional) — Filter dashboards by visibility scope (workspace, run, or campaign).<br>`scopeId` (string, optional) — Filter dashboards attached to this run or campaign scope ID.<br>`includeBuiltin` (boolean, optional) — Include built-in read-only starter dashboards (defaults to true). |
| **`dashboards.save`**<br>Create or update a custom telemetry dashboard (built-in starters are read-only). | `POST /v1/plugins/dashboards/items` | `dashboards_save` | `thermite plugin dashboards save` | `dashboards:write`<br>idempotent | `id` (string, optional) — Optional dashboard slug; omit to create a new dashboard or pass an existing ID to update.<br>`name` (string, required) — Human-readable dashboard name.<br>`description` (string, optional, default `""`) — Short summary of what the dashboard tracks.<br>`scope` (`workspace` \| `run` \| `campaign`, optional, default `"workspace"`) — Visibility scope (workspace, run, or campaign).<br>`scopeId` (string \| null, optional) — Target run or campaign ID when scope is run/campaign; omit or null for workspace.<br>`scopeRunIds` (string[] \| null, optional) — Optional list of run IDs pinned to this dashboard, or null.<br>`scopeCampaignIds` (string[] \| null, optional) — Optional list of campaign IDs pinned to this dashboard, or null.<br>`defaultWindow` (`15m` \| `1h` \| `6h` \| `24h` \| `7d` \| `14d` \| `30d`, optional, default `"24h"`) — Default relative time window applied to dashboard widgets (15m–30d).<br>`widgets` (object[], required) — Ordered list of up to 24 chart, stat, or table widgets. |
| **`dashboards.delete`**<br>Delete a custom telemetry dashboard (built-in starters cannot be deleted). | `DELETE /v1/plugins/dashboards/items/:dashboardId` | `dashboards_delete` | `thermite plugin dashboards delete` | `dashboards:write`<br>idempotent, destructive | `dashboardId` (string, required) — Identifier of the custom telemetry dashboard to delete. |

### `git-sync`

*3 actions.*

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`git-sync.sync_now`**<br>Sync the champion commit of a run according to its git policy. | `POST /v1/plugins/git-sync/sync` | `git-sync_sync_now` | `thermite git-sync sync-now` | `git-sync:write`<br>mutating | `runId` (string, required) — Run ID whose champion commit should be synchronized.<br>`attemptId` (string, optional) — Optional specific attempt ID to sync (defaults to the run's current champion). |
| **`git-sync.pull_bundle`**<br>Create a full or incremental git bundle for fast thermite pull. | `POST /v1/plugins/git-sync/pull` | `git-sync_pull_bundle` | `thermite git-sync pull-bundle` | `git-sync:read`<br>mutating | `runId` (string, required) — Run ID whose bare repository commits should be bundled.<br>`sinceCommit` (string, optional) — Optional base commit SHA to generate an incremental bundle from.<br>`outputPath` (string, required) — Relative output file path confined inside Control's configured bundlesDir. |
| **`git-sync.push_to_remote`**<br>Push a run's champion, frontier, or branch to an explicit remote repository URL. | `POST /v1/plugins/git-sync/push-to-remote` | `git-sync_push_to_remote` | `thermite git-sync push-to-remote` | `git-sync:write`<br>mutating | `runId` (string, required) — Run ID whose latest champion or frontier commit to push.<br>`targetRemoteUrl` (string, required) — Destination Git remote URL (HTTPS, SSH, or permitted local path).<br>`branch` (string, optional) — Destination branch name (defaults to the run's configured Thermite branch).<br>`gitCredentialId` (string, optional) — Optional saved Control Git credential ID to authenticate the push. |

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
| `POST /v1/explorer/export`<br>(`explorer.export`) | `runs` | `runs:read` | Stream filtered Explorer logs, events, and optional LLM payloads as JSONL or CSV. | Streaming Plane 2 NDJSON/CSV download (up to 1,000 rows in OSS; up to 50,000 rows, 100 MiB, and includePayloads with the Pro distill-sft plugin) with PolicyGrant scoping and Plane 1 Git clone cross-links, not an RPC MCP tool. |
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

## First-Class Ergonomic CLI & Host Commands (20 CLI + 4 Host)

In addition to auto-generating commands for all 146 default-on actions (90 Core + 56 Bundled Plugins), the `thermite` CLI (`packages/cli`) and host lifecycle wrapper (`deploy/thermite`, installed to `/usr/local/bin/thermite` by `setup.sh`) ship first-class workflows for campaign authoring, runner enrollment, and day-2 host operations. Pass `--json` to CLI commands for machine-readable output.

| Command | Usage | Layer | Purpose |
| --- | --- | --- | --- |
| **`thermite init`** | `thermite init [flags]` | CLI (`packages/cli`) | Scaffold thermite.yaml. |
| **`thermite run`** | `thermite run [file] [flags]` | CLI (`packages/cli`) | Dry-run or start campaign. |
| **`thermite edit`** | `thermite edit <runId> [flags]` | CLI (`packages/cli`) | Edit a run's campaign manifest in place. |
| **`thermite status`** | `thermite status` | CLI / Host | Show health, runs, needs, machines. |
| **`thermite pull`** | `thermite pull <runId> [flags]` | CLI (`packages/cli`) | Fetch or clone run commits over Control Git Smart HTTP. |
| **`thermite logs tail`** | `thermite logs tail [flags]` | CLI (`packages/cli`) | Stream live unified logs, traces, LLM metadata, and events over SSE. |
| **`thermite explorer export`** | `thermite explorer export [flags]` | CLI (`packages/cli`) | Stream scrubbed Explorer logs, LLM metadata, and events as JSONL or CSV (up to 1,000 rows in OSS; up to 50,000 rows / 100 MiB and --include-payloads with Pro distill-sft). |
| **`thermite machine token`** | `thermite machine token --label <l> [flags]` | CLI (`packages/cli`) | Mint runner join token. |
| **`thermite detect-devices`** | `thermite detect-devices` | CLI / Runner | Probe local host hardware devices. |
| **`thermite leave`** | `thermite leave [flags]` | CLI / Runner | Remove runner files / retire. |
| **`thermite runner`** | `thermite runner [flags]` | CLI / Daemon | Run compute runner daemon. |
| **`thermite join`** | `thermite join [<url> --token <tok> \| --pair <tok>] [flags]` | CLI / Runner | Enroll compute runner. |
| **`thermite pair`** | `thermite pair [<pairToken>] [flags]` | CLI / Runner | Pair compute runner via P2P. |
| **`thermite up`** | `thermite up [flags]` | CLI / Host | Start Compose stack. |
| **`thermite down`** | `thermite down [flags]` | CLI / Host | Stop Compose stack. |
| **`thermite logs`** | `thermite logs [service] [flags]` | CLI / Host | Show Compose logs (use `logs query\|facets\|context\|tail` for Control telemetry). |
| **`thermite update`** | `thermite update [flags]` | CLI / Host | Pull and recreate Compose stack. |
| **`thermite backup`** | `thermite backup [flags]` | CLI / Host | Dump PostgreSQL to SQL. |
| **`thermite restore`** | `thermite restore --in <file> [flags]` | CLI / Host | Restore PostgreSQL from SQL. |
| **`thermite plugin`** | `thermite plugin [list \| <action> [args] [flags]]` | CLI (`packages/cli`) | Discover and invoke actions registered by loaded Control plugins. |
| **`thermite apply`** | `thermite apply` | Host (`deploy/thermite`) | Atomically process validated JSON control requests (`update`, `backup`, `enroll-local-runner`) in `/var/lib/thermite/control/requests/` into root-owned `processed/` and `receipts/` (`O_NOFOLLOW`; triggered by `thermite-control.path`). |
| **`thermite mint-local-token`** | `thermite mint-local-token` | Host (`deploy/thermite`) | Mint a short-lived single-use local runner join token via Control (`--mint-local-join-token`) for host runner enrollment. |
| **`thermite rotate-key`** | `thermite rotate-key [--force]` | Host (`deploy/thermite`) | Safely rotate `/etc/thermite/secret.key` (pass `--force` when encrypted secrets already exist). |
| **`thermite uninstall`** | `thermite uninstall [--purge]` | Host (`deploy/thermite`) | Stop Thermite services and remove service units safely with canonical path guards (pass `--purge` to also remove data and config directories). |

Host installs provisioned by `setup.sh` bootstrap authenticated NATS credentials via `thermite-control --init-nats-config` before first NATS startup so `nats` never starts unauthenticated, and back up/restore both the Control PostgreSQL database and companion Thermy `thermy_fxbot` database when enabled.

### Runner Join CLI (`thermite join`, `thermite pair`, `join.sh`, `thermite-runner`)

- **Direct CLI enrollment:** `thermite join <controlUrl> --token <tok> [flags]` (or set `THERMITE_JOIN_TOKEN` to keep tokens out of process argv). Global `--token` plus flags: `--name`, `--config-dir`, `--wall` (container\|host), `--devices`, `--device-plugin`, `--skip-service`, `--pair`, `--via` (auto\|direct\|tailscale\|wireguard\|webrtc), `--signal-url`, `--turn`, `--tailscale-auth-key-file`.
- **NAT / P2P / overlay pairing:** `thermite join --pair <thm_pair_v1_...> [--via auto|direct|tailscale|wireguard|webrtc]` (alias: `thermite pair <thm_pair_v1_...>`).
- **Standalone host/runner bootstrapper (`join.sh`):** `curl -fsSL https://usethermite.com/join.sh | sudo sh -s -- <controlUrl> --token <tok> [options]` (or `--pair <tok>`, or `--upgrade --version <tag>` to upgrade in place without burning a new token). Runs non-destructive `/v1/health` and `/v1/machines/preflight` checks, installs the thin runner CLI bundle at `/usr/local/bin/thermite`, executes `thermite join`, and configures `systemd` / `launchd`.
- **Container / daemon runner binary (`thermite-runner`):** `thermite-runner [--config-dir <dir>] [--work-dir <dir>] [--wall container|host] [--heartbeat-ms <ms>] [--auto-join]` (auto-joins on first boot when `THERMITE_CONTROL_URL` and `THERMITE_JOIN_TOKEN` are set, scrubbing `THERMITE_JOIN_TOKEN` from `process.env` immediately).
