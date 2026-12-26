# Dashboards

Built-in observability dashboards for Thermite Control with three protected starter views (LLM token spend, run reliability, and GPU utilization), lazy-loaded charts, and one-click drill-down into **Explorer**.

## Install & enable

`dashboards` is bundled with Thermite Control and enabled by default. You can disable or re-enable it in **Setup › Plugins** (`#/setup/plugins`) or from the CLI:

```sh
# Disable Dashboards (removes the sidebar tab and routes until re-enabled)
thermite plugins set-enabled dashboards --enabled false --json

# Re-enable Dashboards
thermite plugins set-enabled dashboards --enabled true --json
```

See [Manage plugins and themes](../../../../../docs/how-to/manage-plugins-and-themes.md) for plugin lifecycle details.

## Configuration & secrets

This plugin requires no manifest settings or API secrets.

- **Community Edition (default):** Ships the three built-in starter dashboards in read-only mode (`editable: false`).
- **Thermite Pro (`dashboards-pro`):** Installing `dashboards-pro` unlocks custom 12-column dashboard creation, editing, duplication, and deletion while keeping the three built-in starters protected. See [Open-core model and plugin boundaries](../../../../../docs/explanation/open-core-and-plugins.md) and the [commercial plugin catalog](../../../../../plugins/commercial.json).

## Usage

### Control UI

Open **Dashboards** (`#/plugins/dashboards`) from the left navigation rail. Three protected starter dashboards are seeded automatically:

1. **Token & LLM Request Analytics (`builtin-token-llm-analytics`):** Total LLM spend, total and cached tokens, p50/p95 request latency trends, spend and token rollups by run and model, and a live table of recent `source:llm_request` entries.
2. **Run Reliability & Failure Triage (`builtin-run-reliability`):** Total, failed, and invalid attempts, error/warning log volume, stacked attempt verdicts by run, hourly error trends, and a live `level:error,warn` table.
3. **Compute & GPU Utilization (`builtin-compute-utilization`):** Fleet mean and peak GPU utilization, peak VRAM usage, peak GPU temperature, per-machine trends, and hardware telemetry rollups.

Click any stat card, chart series, or table row to jump straight into **Explorer** (`#/explorer`) with matching filter chips (`run_id`, `model`, `machine_id`, `level`, `outcome`, `source`). For walkthroughs, see [Explore logs, export telemetry, and view dashboards](../../../../../docs/how-to/explore-logs-and-dashboards.md).

### CLI & API actions

Invoke actions with `thermite dashboards <subcommand>` (or `thermite plugin dashboards <subcommand>`), REST, or MCP:

```sh
# List built-in starter and custom dashboards visible to your token
thermite dashboards list --json

# Filter dashboards to workspace scope
thermite dashboards list --scope workspace --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| [`dashboards.list`](/api/dashboards/list/) | `GET /v1/plugins/dashboards/items` | `dashboards:read` | List built-in starter and custom dashboards within the caller's scope plus `{ editable }`. |
| [`dashboards.save`](/api/dashboards/save/) | `POST /v1/plugins/dashboards/items` | `dashboards:write` | Create or update a custom 12-column dashboard (requires `dashboards.editable`; built-in starters stay read-only). |
| [`dashboards.delete`](/api/dashboards/delete/) | `DELETE /v1/plugins/dashboards/items/:dashboardId` | `dashboards:write` | Delete a custom dashboard (requires `dashboards.editable`; built-in starters cannot be deleted). |

## Security & isolation

- **Capabilities & `PolicyGrant` scope:** Reads require `dashboards:read`; mutations require `dashboards:write` and the `dashboards.editable` extension. Run- and campaign-scoped tokens only see dashboards matching their `PolicyScope` and cannot access or modify workspace-wide dashboards.
- **Internal agent wall:** `run_worker` and `run_advisor` principals are denied (`403 FORBIDDEN`) across all dashboard actions and routes.
- **Read-only fail-closed boundary:** Without `dashboards-pro`, `dashboards.save` and `dashboards.delete` fail closed with `403 FORBIDDEN`.
- **Database & bundle isolation:** Dashboard records live strictly in the isolated `plugin_dashboards` PostgreSQL schema. Chart assets load lazily only when viewing **Dashboards**, and disabling the plugin removes its routes, UI slot, and actions with zero background timers.
