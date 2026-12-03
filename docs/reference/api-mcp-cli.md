# Thermite v1 — API, MCP & CLI Reference

> **Auto-generated file — do not edit by hand.** Regenerate with `npm run docs:generate` (`node --experimental-strip-types scripts/generate-api-docs.mjs`) and verify freshness in CI with `--check`.

Thermite v1 defines one typed action registry in `packages/core/src/api/actions.ts` (`CORE_ACTIONS`). The same Zod input/output schemas and `PolicyGrant` capabilities automatically back REST (`/v1/*`), policy-filtered Streamable HTTP MCP (`POST /mcp`), the browser-safe client (`@thermite/core/client`), the unified CLI (`packages/cli`), the live Control Portal (`/docs`, `/v1/openapi.json`, `/v1/catalog.json`), and this reference.

## Surface Summary

| Metric | Value |
| --- | --- |
| Schema / Core version | `1.0.0-alpha.0` |
| Core actions (`CORE_ACTIONS`) | **45** |
| MCP tool coverage | **45 / 45 (100%)** |
| Special non-MCP endpoints | **33** |
| First-class ergonomic CLI commands | **15** |

## Policy Profile Coverage Matrix

Every Core action checks a single capability through `@thermite/core/policy` (`evaluatePolicy`). Built-in profiles compose cleanly without hardcoded `OWNER_ONLY_KINDS`, while internal run agents (`run_worker` and `run_advisor`) are structurally blocked from the Control Door regardless of grant.

| Profile / Principal | Kind | Allowed Core Actions | Coverage | Summary |
| --- | --- | --- | --- | --- |
| `viewer` | Read-only token | **16 / 45** | 36% | Inspect campaigns, runs, attempts, needs, machines, KB, settings, providers, and plugins. |
| `operator` | Day-to-day operator | **32 / 45** | 71% | Viewer capabilities plus starting/pausing runs, rejudging attempts, and managing compute. |
| `autonomous_delegate` | Full campaign delegation | **40 / 45** | 89% | End-to-end campaign operations (including promotions, needs, settings, terminal, and plugins) excluding `tokens:manage` and `plugins:manage`. |
| `owner` | Full control (`*`) | **45 / 45** | 100% | Unrestricted access including policy grant token lifecycle and plugin install/uninstall. |
| `run_worker` | Internal agent (blocked) | **0 / 45** | 0% | Structurally denied all Control Door actions regardless of grant; interacts only through sandboxed tools. |
| `run_advisor` | Internal agent (blocked) | **0 / 45** | 0% | Structurally denied all Control Door actions regardless of grant; emits advisory directives only. |

<details>
<summary>Per-action PolicyGrant matrix (45 actions across 4 profiles + 2 blocked internal principals)</summary>

| Action | Capability | `viewer` | `operator` | `autonomous_delegate` | `owner` | `run_worker` | `run_advisor` |
| --- | --- | :---: | :---: | :---: | :---: | :---: | :---: |
| `campaigns.validate` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `campaigns.dry_run` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `campaigns.create` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `runs.get` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `runs.start` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.pause` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.resume` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.close` | `runs:close` | — | — | Yes | Yes | — | — |
| `runs.update_config` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.confirm_bootstrap` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `runs.retry_bootstrap` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `attempts.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `attempts.rejudge` | `attempts:rejudge` | — | Yes | Yes | Yes | — | — |
| `attempts.invalidate` | `attempts:invalidate` | — | — | Yes | Yes | — | — |
| `promotions.approve` | `promotions:approve` | — | — | Yes | Yes | — | — |
| `needs.list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `needs.resolve` | `needs:resolve` | — | — | Yes | Yes | — | — |
| `machines.list` | `compute:read` | Yes | Yes | Yes | Yes | — | — |
| `machines.get` | `compute:read` | Yes | Yes | Yes | Yes | — | — |
| `machines.token_create` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.enroll` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.drain` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `machines.retire` | `compute:manage` | — | Yes | Yes | Yes | — | — |
| `kb.collections_list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `kb.collection_create` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `kb.search` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `kb.item_write` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `kb.item_get` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `kb.grants_list` | `runs:read` | Yes | Yes | Yes | Yes | — | — |
| `kb.grant_create` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `kb.grant_revoke` | `runs:write` | — | Yes | Yes | Yes | — | — |
| `settings.get` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `settings.update` | `settings:write` | — | — | Yes | Yes | — | — |
| `providers.list` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `providers.models` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `providers.update` | `settings:write` | — | — | Yes | Yes | — | — |
| `tokens.list` | `tokens:manage` | — | — | — | Yes | — | — |
| `tokens.create` | `tokens:manage` | — | — | — | Yes | — | — |
| `tokens.revoke` | `tokens:manage` | — | — | — | Yes | — | — |
| `plugins.list` | `settings:read` | Yes | Yes | Yes | Yes | — | — |
| `plugins.install` | `plugins:manage` | — | — | — | Yes | — | — |
| `plugins.set_enabled` | `settings:write` | — | — | Yes | Yes | — | — |
| `plugins.uninstall` | `plugins:manage` | — | — | — | Yes | — | — |
| `terminal.input` | `terminal:input` | — | — | Yes | Yes | — | — |

</details>

## Core Actions (45)

All Core actions are exposed simultaneously via REST (`/v1/...`), MCP (`POST /mcp`, filtered per caller `PolicyGrant`), and CLI (`thermite <group> <subcommand>` with `--json` output and `--camelCase` / `--kebab-case` / `--snake_case` flags).

### `campaigns` (3)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`campaigns.validate`**<br>Validate campaign yaml. | `POST /v1/campaigns/validate` | `campaigns_validate` | `thermite campaigns validate` | `runs:read`<br>read-only | `yaml` (string, required)<br>`repoUrl` (string, optional) |
| **`campaigns.dry_run`**<br>Dry-run campaign plan. | `POST /v1/campaigns/dry-run` | `campaigns_dry_run` | `thermite campaigns dry_run` | `runs:read`<br>read-only | `yaml` (string, required)<br>`machineIds` (string[], optional) |
| **`campaigns.create`**<br>Create a campaign. | `POST /v1/campaigns` | `campaigns_create` | `thermite campaigns create` | `runs:write`<br>mutating | `name` (string, required)<br>`yaml` (string, required)<br>`repoUrl` (string, optional)<br>`readableCollectionIds` (string[], optional) |

### `runs` (9)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`runs.list`**<br>List campaign runs. | `GET /v1/runs` | `runs_list` | `thermite runs list` | `runs:read`<br>read-only | `campaignId` (string, optional)<br>`status` (`bootstrapping` \| `awaiting_confirmation` \| `running` \| `paused` \| `completed` \| `closed`, optional)<br>`limit` (integer, optional) |
| **`runs.get`**<br>Get run details and config. | `GET /v1/runs/:runId` | `runs_get` | `thermite runs get` | `runs:read`<br>read-only | `runId` (string, required) |
| **`runs.start`**<br>Start a campaign run. | `POST /v1/campaigns/:campaignId/runs` | `runs_start` | `thermite runs start` | `runs:write`<br>mutating | `campaignId` (string, required)<br>`live` (boolean, optional)<br>`resources` (object, optional)<br>`models` (object, optional)<br>`configOverrides` (Record<string, unknown>, optional)<br>`readableCollectionIds` (string[], optional)<br>`briefingItemIds` (integer[], optional)<br>`briefingText` (string, optional)<br>`ownRunOnly` (boolean, optional) |
| **`runs.pause`**<br>Pause an active run. | `POST /v1/runs/:runId/pause` | `runs_pause` | `thermite runs pause` | `runs:write`<br>idempotent | `runId` (string, required)<br>`reason` (string, optional) |
| **`runs.resume`**<br>Resume a paused run. | `POST /v1/runs/:runId/resume` | `runs_resume` | `thermite runs resume` | `runs:write`<br>idempotent | `runId` (string, required)<br>`reason` (string, optional) |
| **`runs.close`**<br>Permanently close a run. | `POST /v1/runs/:runId/close` | `runs_close` | `thermite runs close` | `runs:close`<br>idempotent, destructive | `runId` (string, required)<br>`reason` (string, optional) |
| **`runs.update_config`**<br>Patch run config. | `PATCH /v1/runs/:runId/config` | `runs_update_config` | `thermite runs update_config` | `runs:write`<br>idempotent | `runId` (string, required)<br>`patch` (Record<string, unknown>, required)<br>`applyMode` (`next_attempt` \| `apply_now`, optional) |
| **`runs.confirm_bootstrap`**<br>Confirm Teacher bootstrap config and start run. | `POST /v1/runs/:runId/bootstrap/confirm` | `runs_confirm_bootstrap` | `thermite runs confirm_bootstrap` | `runs:write`<br>idempotent | `runId` (string, required)<br>`yaml` (string, optional)<br>`patch` (Record<string, unknown>, optional) |
| **`runs.retry_bootstrap`**<br>Ask Teacher to revise the bootstrap config. | `POST /v1/runs/:runId/bootstrap/retry` | `runs_retry_bootstrap` | `thermite runs retry_bootstrap` | `runs:write`<br>mutating | `runId` (string, required)<br>`feedback` (string, optional)<br>`models` (object \| null, optional) |

### `attempts` (3)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`attempts.list`**<br>List run attempts. | `GET /v1/runs/:runId/attempts` | `attempts_list` | `thermite attempts list` | `runs:read`<br>read-only | `runId` (string, required)<br>`limit` (integer, optional) |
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

### `machines` (6)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`machines.list`**<br>List enrolled machines. | `GET /v1/machines` | `machines_list` | `thermite machines list` | `compute:read`<br>read-only | `status` (`online` \| `draining` \| `offline` \| `retired`, optional) |
| **`machines.get`**<br>Get machine details. | `GET /v1/machines/:machineId` | `machines_get` | `thermite machines get` | `compute:read`<br>read-only | `machineId` (string, required) |
| **`machines.token_create`**<br>Mint join token. | `POST /v1/machines/tokens` | `machines_token_create` | `thermite machine token` | `compute:manage`<br>mutating | `label` (string, required)<br>`ttlSeconds` (integer, optional) |
| **`machines.enroll`**<br>Enroll machine runner. | `POST /v1/machines/enroll` | `machines_enroll` | `thermite machines enroll` | `compute:manage`<br>mutating | `token` (string, required)<br>`publicKey` (string, required)<br>`name` (string, required)<br>`wallPlugin` (string, required)<br>`wallVersion` (string, required)<br>`devices` (object[], required) |
| **`machines.drain`**<br>Drain compute machine. | `POST /v1/machines/:machineId/drain` | `machines_drain` | `thermite machines drain` | `compute:manage`<br>idempotent | `machineId` (string, required)<br>`reason` (string, optional) |
| **`machines.retire`**<br>Retire compute machine. | `DELETE /v1/machines/:machineId` | `machines_retire` | `thermite machines retire` | `compute:manage`<br>idempotent, destructive | `machineId` (string, required)<br>`reason` (string, optional) |

### `kb` (8)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`kb.collections_list`**<br>List KB collections. | `GET /v1/kb/collections` | `kb_collections_list` | `thermite kb collections_list` | `runs:read`<br>read-only | `kind` (`campaign` \| `shared`, optional)<br>`campaignId` (string, optional) |
| **`kb.collection_create`**<br>Create KB collection. | `POST /v1/kb/collections` | `kb_collection_create` | `thermite kb collection_create` | `runs:write`<br>mutating | `name` (string, required)<br>`kind` (`campaign` \| `shared`, required)<br>`campaignId` (string, optional)<br>`description` (string, optional) |
| **`kb.search`**<br>Search knowledge collections. | `POST /v1/kb/search` | `kb_search` | `thermite kb search` | `runs:read`<br>read-only | `query` (string, optional, default `""`)<br>`collectionIds` (string[], optional)<br>`campaignId` (string, optional)<br>`runId` (string, optional)<br>`include_transcripts` (boolean, optional, default `false`)<br>`limit` (integer, optional, default `10`) |
| **`kb.item_write`**<br>Write knowledge item. | `POST /v1/kb/collections/:collectionId/items` | `kb_item_write` | `thermite kb item_write` | `runs:write`<br>mutating | `collectionId` (string, required)<br>`title` (string, required)<br>`content` (string, required)<br>`kind` (`note` \| `finding` \| `decision` \| `experiment` \| `attempt` \| `verdict` \| `doc` \| `source` \| `transcript`, optional, default `"note"`)<br>`campaignId` (string, optional)<br>`tags` (string[], optional) |
| **`kb.item_get`**<br>Get knowledge item details. | `GET /v1/kb/items/:itemId` | `kb_item_get` | `thermite kb item_get` | `runs:read`<br>read-only | `itemId` (string, required) |
| **`kb.grants_list`**<br>List knowledge collection grants. | `GET /v1/kb/grants` | `kb_grants_list` | `thermite kb grants_list` | `runs:read`<br>read-only | `granteeCollection` (string, optional)<br>`targetCollection` (string, optional) |
| **`kb.grant_create`**<br>Grant collection read access. | `POST /v1/kb/grants` | `kb_grant_create` | `thermite kb grant_create` | `runs:write`<br>idempotent | `granteeCollection` (string, required)<br>`targetCollection` (string, required) |
| **`kb.grant_revoke`**<br>Revoke collection read access. | `DELETE /v1/kb/grants` | `kb_grant_revoke` | `thermite kb grant_revoke` | `runs:write`<br>idempotent, destructive | `granteeCollection` (string, required)<br>`targetCollection` (string, required) |

### `settings` (2)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`settings.get`**<br>Read control settings. | `GET /v1/settings` | `settings_get` | `thermite settings get` | `settings:read`<br>read-only | `section` (string, optional) |
| **`settings.update`**<br>Update control settings. | `PATCH /v1/settings` | `settings_update` | `thermite settings update` | `settings:write`<br>idempotent | `patch` (Record<string, unknown>, required) |

### `providers` (3)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`providers.list`**<br>List connected model providers. | `GET /v1/providers` | `providers_list` | `thermite providers list` | `settings:read`<br>read-only | _None_ |
| **`providers.models`**<br>List available models for a provider. | `GET /v1/providers/:providerId/models` | `providers_models` | `thermite providers models` | `settings:read`<br>read-only | `providerId` (string, required)<br>`refresh` (boolean, optional) |
| **`providers.update`**<br>Update non-secret provider defaults. | `PATCH /v1/providers/:providerId` | `providers_update` | `thermite providers update` | `settings:write`<br>idempotent | `providerId` (string, required)<br>`name` (string, optional)<br>`enabled` (boolean, optional)<br>`defaultModel` (string \| null, optional)<br>`defaultEffort` (`default` \| `off` \| `low` \| `medium` \| `high` \| `xhigh` \| null, optional)<br>`modelIds` (string[], optional)<br>`contextWindow` (integer \| null, optional)<br>`setAsWorkspaceDefault` (boolean, optional) |

### `tokens` (3)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`tokens.list`**<br>List policy grants. | `GET /v1/tokens` | `tokens_list` | `thermite tokens list` | `tokens:manage`<br>read-only | `includeRevoked` (boolean, optional) |
| **`tokens.create`**<br>Mint policy grant token. | `POST /v1/tokens` | `tokens_create` | `thermite tokens create` | `tokens:manage`<br>mutating | `label` (string, required)<br>`principalKind` (`owner_session` \| `delegated_agent` \| `operator_token` \| `ci_token`, required)<br>`profile` (`viewer` \| `operator` \| `autonomous_delegate` \| `owner`, optional)<br>`capabilities` (string[], optional)<br>`scope` (object, optional)<br>`expiresAt` (string, optional) |
| **`tokens.revoke`**<br>Revoke policy grant. | `DELETE /v1/tokens/:grantId` | `tokens_revoke` | `thermite tokens revoke` | `tokens:manage`<br>idempotent, destructive | `grantId` (string, required) |

### `plugins` (4)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`plugins.list`**<br>List installed plugins. | `GET /v1/plugins` | `plugins_list` | `thermite plugins list` | `settings:read`<br>read-only | _None_ |
| **`plugins.install`**<br>Install plugin package. | `POST /v1/plugins/install` | `plugins_install` | `thermite plugins install` | `plugins:manage`<br>mutating | `source` (string, required)<br>`settings` (Record<string, string>, optional) |
| **`plugins.set_enabled`**<br>Enable or disable an installed plugin. | `PATCH /v1/plugins/:name` | `plugins_set_enabled` | `thermite plugins set_enabled` | `settings:write`<br>idempotent | `name` (string, required)<br>`enabled` (boolean, required) |
| **`plugins.uninstall`**<br>Uninstall plugin package. | `DELETE /v1/plugins/:pluginName` | `plugins_uninstall` | `thermite plugins uninstall` | `plugins:manage`<br>idempotent, destructive | `pluginName` (string, required) |

### `terminal` (1)

| Action | HTTP | MCP Tool | CLI Command | Capability & Mode | Input Fields |
| --- | --- | --- | --- | --- | --- |
| **`terminal.input`**<br>Send terminal input. | `POST /v1/runs/:runId/terminal` | `terminal_input` | `thermite terminal input` | `terminal:input`<br>mutating | `runId` (string, required)<br>`laneId` (string, optional)<br>`data` (string, required) |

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
| `GET /v1/machines/local-host`<br>(`machines.local_host`) | `machines` | `compute:read` | Inspect detected local host hardware, enrolled runner status, and device constraints. | Reads host hardware probe metadata from Control's data directory outside MCP. |
| `POST /v1/machines/local-host/configure`<br>(`machines.local_host_configure`) | `machines` | `compute:manage` | Queue local host runner enrollment or update allowed device constraints. | Writes a host-applied local runner enrollment request with a short-lived join token outside MCP. |
| `POST /v1/machines/:machineId/reverify`<br>(`machines.reverify`) | `machines` | `compute:manage` | Queue an immediate wall self-test reverification probe on an enrolled runner. | Dispatches a fresh JetStream self_test probe outside MCP to re-verify runner isolation. |
| `GET /v1/runs/:runId/live`<br>(`runs.live`) | `runs` | `runs:read` | Stream live run events over Server-Sent Events (SSE). | Long-lived SSE event stream forwarding NATS live subjects to browsers, not an RPC MCP tool. |
| `GET /v1/runs/:runId/bootstrap/log`<br>(`runs.bootstrap_log`) | `runs` | `runs:read` | Fetch buffered Teacher bootstrap live log entries for late-joining clients. | Read-only SSE backfill snapshot for Teacher bootstrap streams outside MCP. |
| `GET /v1/campaigns`<br>(`campaigns.list`) | `runs` | `runs:read` | List stored campaign manifests ordered by newest first. | Read-only campaign catalog query over thermite_campaigns powering the Campaigns and Explorer screens. |
| `GET /v1/events`<br>(`events.list`) | `runs` | `runs:read` | Query persisted Control domain events with optional runId, type, sinceSeq, and limit filters. | Read-only event ledger slice powering the Explorer histogram, event log, and live trace backfill. |
| `GET /v1/runs/:runId/attempts/:attemptId/diff`<br>(`attempts.diff`) | `runs` | `runs:read` | Inspect the unified git diff and changed files for a submitted run attempt. | Read-only bare-mirror git diff extraction powering the Run workbench diff viewer outside MCP. |
| `POST /v1/runs/:runId/directives`<br>(`runs.directives`) | `runs` | `runs:write` | Add or dismiss scoped steering directives on a run. | Interactive owner steering route dispatching strategist directives or dismissing active ones outside MCP. |
| `GET /v1/providers/catalog`<br>(`providers.catalog`) | `settings` | `settings:read` | List bundled model provider catalog definitions. | Static provider catalog metadata powering onboarding and Setup forms outside MCP. |
| `POST /v1/providers`<br>(`providers.connect`) | `settings` | `settings:write` | Connect or update a model provider and seal its credentials at rest. | Ingests raw provider credentials directly into Control's encrypted secrets store outside MCP. |
| `POST /v1/providers/test`<br>(`providers.test`) | `settings` | `settings:write` | Run an SSRF-hardened live connectivity check against a model provider. | Credentialed outbound connectivity probe for Setup and onboarding outside MCP. |
| `DELETE /v1/providers/:providerId`<br>(`providers.remove`) | `settings` | `settings:write` | Remove a connected model provider and delete its sealed credentials. | Credentialed provider removal route managed by Control outside MCP. |
| `PATCH /v1/providers/:providerId/endpoint`<br>(`providers.endpoint_update`) | `settings` | `session_cookie` | Update a connected model provider's custom base URL endpoint. | Owner browser session route outside MCP so bearer tokens cannot redirect sealed provider credentials. |
| `POST /v1/providers/signin/start`<br>(`providers.signin_start`) | `settings` | `settings:write` | Start an OAuth or device-code provider sign-in session. | Initiates interactive browser or device-code sign-in inside Control; OAuth secrets never leave Control. |
| `GET /v1/providers/signin/:id`<br>(`providers.signin_poll`) | `settings` | `settings:write` | Poll an active provider sign-in session once without blocking. | Checks interactive OAuth or device-code completion inside Control without exposing tokens or device secrets. |
| `POST /v1/providers/signin/:id/finish`<br>(`providers.signin_finish`) | `settings` | `settings:write` | Complete a paste-based provider sign-in with an authorization code or callback URL. | Exchanges pasted OAuth codes inside Control and seals credentials directly into the secrets store. |
| `DELETE /v1/providers/signin/:id`<br>(`providers.signin_cancel`) | `settings` | `settings:write` | Cancel and discard an in-progress provider sign-in session. | Clears in-memory OAuth/device-code session secrets inside Control outside MCP. |
| `GET /v1/providers/signin/callback`<br>(`providers.signin_callback`) | `settings` | `none` | Browser OAuth redirect callback completing a PKCE sign-in session. | Browser redirect target validated by single-use 192-bit session/state token; returns static CSP-locked HTML. |
| `GET /v1/samples/matmul-cpu`<br>(`samples.matmul_cpu`) | `runs` | `runs:read` | Fetch the bundled matmul-cpu starter campaign YAML. | Bundled starter campaign manifest helper for onboarding and quick-start flows. |
| `POST /mcp`<br>(`system.mcp`) | `system` | `bearer_or_session` | Streamable HTTP JSON-RPC 2.0 endpoint for policy-filtered MCP tools. | This endpoint is the MCP protocol transport itself, not a tool invoked inside MCP. |
| `GET/POST /git/:repoId.git/*`<br>(`system.git`) | `system` | `job_token` | Read-only Git Smart HTTP fetch gated by short-lived job tokens. | Binary Git Smart HTTP wire transport for runner clones; pushes (git-receive-pack) are disabled. |
| `WS /nats`<br>(`system.nats`) | `system` | `nats_nkey` | WebSocket fallback tunnel proxying runner NATS/JetStream frames. | Full-duplex binary WebSocket framing for runner bus connectivity, not a Control RPC action. |

## First-Class Ergonomic CLI Commands (15)

In addition to auto-generating commands for all 45 Core actions, the `thermite` CLI (`packages/cli`) and host lifecycle wrapper (`deploy/thermite`, installed to `/usr/local/bin/thermite` by `setup.sh`) ship first-class workflows for campaign authoring, runner enrollment, and day-2 host operations. Pass `--json` to CLI commands for machine-readable output.

| Command | Usage | Layer | Purpose |
| --- | --- | --- | --- |
| **`thermite init`** | `thermite init [--mode hill_climb\|goal\|research] [--name <name>] [--out <file>] [--force]` | CLI (`packages/cli`) | Scaffold a minimal starter `thermite.yaml` campaign manifest. |
| **`thermite run`** | `thermite run [file] [--dry-run] [--name <name>] [--repo-url <url>] [--no-live] [--machine-ids <ids>] [--provider <id>] [--model <id>] [--effort <level>]` | CLI (`packages/cli`) | Validate, dry-run, or create and start a campaign run from `thermite.yaml` (with optional per-run provider, model, and effort overrides). |
| **`thermite status`** | `thermite status [--json] [--url <url>] [--token <tok>]` | CLI / Host | Show Control health, active runs, open needs, and enrolled compute machines (host wrapper forwards `--json`/`--url`/`--token` to Node CLI). |
| **`thermite pull`** | `thermite pull <runId> [--since <commit>] [--out <file.bundle>]` | CLI (`packages/cli`) | Fetch an incremental Git bundle of champion commits from Control's `git-sync` mirror. |
| **`thermite machine token`** | `thermite machine token --label <label> [--ttl <seconds>]` | CLI (`packages/cli`) | Mint a single-use runner join token and print the copyable `thermite join` command. |
| **`thermite join`** | `thermite join <controlUrl> --token <tok> [--name <label>] [--wall container\|host] [--config-dir <dir>] [--skip-service]` | CLI (`packages/cli`) | Run preflight, probe hardware devices, mint a local Ed25519 NKey, enroll a runner (respecting `--wall` / `THERMITE_RUNNER_WALL`), and write its OS service file. |
| **`thermite leave`** | `thermite leave [--retire] [--machine-id <id>] [--config-dir <dir>]` | CLI (`packages/cli`) | Remove local runner credentials and optionally retire the machine on Control. |
| **`thermite runner`** | `thermite runner [--config-dir <dir>] [--work-dir <dir>] [--wall container\|host] [--heartbeat-ms <ms>]` | CLI / Daemon | Run the enrolled hardware runner daemon (reads `THERMITE_RUNNER_{CONFIG_DIR,WORK_DIR,WALL,HEARTBEAT_MS}`; invoked by `systemd` on Linux and `launchd` on macOS). |
| **`thermite up`** | `thermite up [--compose-file <path>] [--runtime docker\|podman] [--dry-run]` | CLI / Host | Bootstrap authenticated NATS NKeys/`users.conf` (`thermite-control --init-nats-config`) on host installs and start the 3-service Compose stack (`control`, `nats`, `db`). |
| **`thermite down`** | `thermite down [--volumes] [--compose-file <path>] [--runtime docker\|podman]` | CLI / Host | Stop the Thermite Compose stack (preserving volumes unless `--volumes` is passed). |
| **`thermite logs`** | `thermite logs [service] [--follow] [--tail <n>]` | CLI / Host | Inspect container logs for `control`, `nats`, or `db`. |
| **`thermite update`** | `thermite update [version]` | CLI / Host | Snapshot PostgreSQL, pull and start the target release, wait for `/v1/health`, and automatically roll back on failure. |
| **`thermite backup`** | `thermite backup [--out <file.sql> \| <file.sql>]` | CLI / Host | Write an atomic `0600` PostgreSQL logical dump (`pg_dump`) of the Control database. |
| **`thermite restore`** | `thermite restore [--in <file.sql> \| <file.sql>]` | CLI / Host | Restore the Control PostgreSQL database from a SQL dump (`psql -v ON_ERROR_STOP=1`). |
| **`thermite apply`** | `thermite apply` | Host (`deploy/thermite`) | Atomically move and process validated JSON control requests in `/var/lib/thermite/control/requests/` into root-owned `processed/` and `receipts/` (`O_NOFOLLOW`; triggered by `thermite-control.path` for automated or future UI-initiated updates). |

Host installs provisioned by `setup.sh` also expose `thermite rotate-key` (secret key rotation guidance/checks) and `thermite uninstall [--purge]` (with canonical path safety guards) via `/usr/local/bin/thermite`, and use `thermite-control --init-nats-config` before first NATS startup so `nats` never starts unauthenticated.
