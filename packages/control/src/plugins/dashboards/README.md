# Bundled `dashboards` Plugin

Bundled core observability plugin (`core: true`, `defaultEnabled: true`, `packages/control/src/plugins/dashboards/`) providing telemetry dashboards with protected built-in starters, lazy Chart.js visualizations via `@iammrduncan/magnesium/charts`, and click-to-drill-down navigation into Core's **Explorer** (`#/explorer`).

## Unified Actions (`PluginApi.registerActions`)

All three actions are declared in [`src/actions.ts`](./src/actions.ts) (`DASHBOARDS_PLUGIN_ACTIONS`) and exposed across REST, policy-filtered MCP (`dashboards_*`), `/v1/catalog.json`, and `thermite plugin dashboards <subcommand>`:

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `dashboards.list` | `GET /v1/plugins/dashboards/items` | `dashboards:read` | List built-in starter and custom dashboards visible within the caller's `PolicyScope`, along with `{ editable: boolean }`. |
| `dashboards.save` | `POST /v1/plugins/dashboards/items` | `dashboards:write` | Create or update a custom 12-column dashboard (`FORBIDDEN` unless `dashboards.editable` is provided; built-in starters are always read-only). |
| `dashboards.delete` | `DELETE /v1/plugins/dashboards/items/:dashboardId` | `dashboards:write` | Delete a custom dashboard (`FORBIDDEN` unless `dashboards.editable` is provided; built-in starters cannot be deleted). |

## Protected Built-In Starters (`src/starters.ts`)

On setup, [`src/store.ts`](./src/store.ts) runs [`migrations/001_init.sql`](./migrations/001_init.sql) inside `plugin_dashboards.dashboards` and idempotently seeds three protected `builtin = TRUE` workspace dashboards (validated against `DashboardSchema` from `@thermite/core/telemetry`):

1. **`builtin-token-llm-analytics` (Token & LLM Request Analytics):** Total LLM spend, total/cached tokens, p50/p95 latency trends, spend & tokens rollup by run and model (`llm_requests`), and a live `source:llm_request` Explorer query table for the last 20 LLM requests.
2. **`builtin-run-reliability` (Run Reliability & Failure Triage):** Total and failed/invalid attempts, error/warning log volume, stacked attempt verdicts by run, hourly error/warning trends, and a live `level:error,warn` Explorer query table.
3. **`builtin-compute-utilization` (Compute & GPU Utilization):** Fleet mean/peak GPU utilization (`gpu_util_pct`), peak memory (`gpu_mem_bytes`), peak GPU temperature (`gpu_temp_c`), per-machine trends, and hardware telemetry rollups (`machines`).

## UI, Lazy Charts & Explorer Drill-Down

- **UI slot ([`plugin.json`](./plugin.json)):** Serves zero-bare-import browser ESM at `GET /v1/plugins/dashboards/ui.js` (`auth: "public"`) into `nav.item` as **Dashboards** (`#/plugins/dashboards`, placed immediately before **Explorer**).
- **Lazy Chart.js loading:** Charts (`line`, `bar`, `stacked_bar`) load `@iammrduncan/magnesium/charts` on demand through `window.__THERMITE_PLUGIN_RUNTIME__.magnesium.loadCharts()`, adding zero chart bundle bytes to other Control views.
- **Dual-mode tables & drill-down:** Widgets support both aggregated analytics rollups (`analytics.query` across `llm_requests`, `attempts`, `logs`, `events`, `machines`) and live Explorer queries (`tableMode: "query"`). Clicking stat cards, chart series, or table rows drills directly into `#/explorer` with pre-filled filter chips (`run_id`, `model`, `machine_id`, `level`, `outcome`, `source`) or opens the payload Inspector.

## Open-Core Read-Only Boundary (`dashboards.editable`)

- **Open-Source Community Edition (default):** Ships the three built-in starter dashboards in **read-only** mode (`editable: false`). Calling `dashboards.save` or `dashboards.delete` fails closed with `403 FORBIDDEN`.
- **Thermite Pro (`dashboards-pro`):** When a dependent plugin provides the `dashboards.editable` capability through `t.dependents()` (see [`plugins/commercial.json`](../../../../../plugins/commercial.json)), `isEditable()` flips to `true`, unlocking 12-column custom dashboard creation, editing, duplication, and deletion.
- **Scope isolation:** `PolicyScope` (`runIds` / `campaignIds`) is enforced on reads, writes, and deletes; scoped grants cannot access or overwrite workspace-wide or cross-scope custom dashboards, and internal `run_worker` / `run_advisor` principals are denied (`403`).

## Testing

```sh
node scripts/test.mjs \
  packages/control/tests/dashboards-plugin.test.ts \
  packages/control/tests/dashboards-readonly.test.ts
```
