---
title: Explore logs, export telemetry, and view Dashboards
description: Query unified logs and LLM requests in Explorer, save filter views, export JSONL or CSV within OSS and Pro limits, and drill down from Core Dashboards.
diataxis: how-to
---

Use **Explorer** (`#/explorer`) to filter attempt logs, runtime prepare logs, agent traces, domain events, and scrubbed LLM requests in one timeline, export matching records as JSONL or CSV, and monitor spend, reliability, and GPU utilization in **Dashboards** (`#/plugins/dashboards`).

**Prerequisites:** A running Control instance with at least one completed or active run, and a user session or `PolicyGrant` token holding `runs:read` (plus `dashboards:read` for Dashboards).

## Filter telemetry in Explorer

Open **Explorer** (`#/explorer`) and combine free-text search with structured chips in the query bar. Multiple values for a chip are comma-separated, and prefixing with `-` excludes matches:

```text
level:error,warn source:attempt_log,prepare_log run:run_01JXYZ -source:system
```

Common filter chips:

- `source:` — `attempt_log`, `prepare_log`, `agent_trace`, `domain_event`, `llm_request`, `system`
- `level:` — `error`, `warn`, `info`, `debug`
- `run:`, `campaign:`, `attempt:`, `machine:`, `lane:`, `model:`, `provider:`, `outcome:`

Click any row to open the right-hand **Inspector** showing structured metadata, correlated attempt/job IDs, and scrubbed LLM prompts, tool calls, and responses (subject to your observability payload capture setting in **Setup**).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/explorer-logs-llm-dark.webp" />
  <img src="../assets/screenshots/explorer-logs-llm-light.webp" alt="Explorer telemetry view showing activity histogram, facet rail, filtered LLM requests stream, and right-hand Inspector with scrubbed prompt and latency details" />
</picture>

You can also query and live-tail from the CLI:

```sh
# Query matching log rows as JSON
thermite logs query --query "level:error,warn" --limit 50 --json

# Live-tail unified logs over SSE
thermite logs tail --query "run:<runId>"
```

## Save and share Explorer views

1. Build your filter query and time range in **Explorer**.
2. Click **Save view**, enter a name, and save it to PostgreSQL (`explorer.views_save`).
3. Copy the deep link `#/explorer?view=<viewId>` to share the exact filter state with teammates (enforced against each caller's `PolicyScope`).

Manage saved views and run grouped analytics rollups from the CLI:

```sh
thermite explorer views --json
thermite analytics query \
  --dataset llm_requests \
  --measures '[{"agg":"sum","field":"cost_usd","alias":"spend"}]' \
  --group-by '["model"]' \
  --json
```

## Export filtered logs as JSONL or CSV

Explorer exports telemetry streams via `POST /v1/explorer/export` (or `thermite explorer export`) in **JSONL** (`application/x-ndjson`) or **CSV** (RFC 4180 with spreadsheet formula neutralization on string cells). Every exported row includes `gitClonePath` (`/git/runs/<runId>.git`) so you can cross-link telemetry back to the exact Git repository mirror.

```sh
# Export filtered error and warning rows to JSONL
thermite explorer export --query "level:error,warn" --format jsonl --out errors.jsonl

# Export a single run's logs to CSV
thermite explorer export --run <runId> --format csv --out run-logs.csv
```

### OSS Community vs. Pro (`distill-sft`) export limits

| Capability | Community (OSS Apache-2.0) | Pro (`distill-sft`) / Enterprise |
| --- | --- | --- |
| **Max rows per export** | `1,000` rows (`OSS_FREE_MAX_EXPORT_ROWS`) | `50,000` rows (`MAX_EXPORT_ROWS`) |
| **Max bytes per export** | `100 MiB` (`MAX_EXPORT_BYTES`) | `100 MiB` (`MAX_EXPORT_BYTES`) |
| **Full LLM request/response payloads (`--include-payloads`)** | Blocked (`403 FORBIDDEN`) | Included when payload capture is enabled (still blocked over web pairing) |
| **SFT / DPO training dataset exports** | Not included | Judge-verified JSONL & Parquet trajectories with secret/PII redaction |

When an export reaches the row or byte limit, JSONL appends a final `_thermiteExportNotice: "truncated"` line containing `rowsWritten`, `bytesWritten`, and `nextCursor`, and the HTTP response reports `X-Thermite-Export-Max-Rows` and `X-Thermite-Export-Max-Bytes`.

To export full repository commits and champion code outside Plane 2 telemetry, use `git clone` against the Control Git mirror or `thermite pull <runId> --out champion.bundle`.

## View and drill down from Core Dashboards

The bundled **Dashboards** plugin (`#/plugins/dashboards`) ships enabled by default with three protected read-only starter dashboards:

1. **Token & LLM Request Analytics** — total spend, token volume, cache reads, p50/p95 latency, spend by run/model, and a live table of the last 20 LLM requests.
2. **Run Reliability & Failure Triage** — attempt counts, failed/invalid/regressed attempts, error spikes over time, and live `level:error,warn` triage rows.
3. **Compute & GPU Utilization** — mean/peak GPU utilization (`%`), VRAM/RAM usage, GPU temperatures (`°C`), and per-machine telemetry rollups.

To investigate an anomaly from any dashboard:

1. Pick a time window at the top of **Dashboards** (default `24h`).
2. Click any chart bar, series point, or table row. Dashboards routes directly into `#/explorer` with the clicked dimensions (`run_id`, `model`, `machine_id`, `outcome`, or `level`) pre-filled as filter chips, or opens the row directly in the Inspector.

In Community (OSS), the three starter dashboards are **read-only**: `dashboards.save` and `dashboards.delete` return `403 FORBIDDEN` unless the commercial **`dashboards-pro`** plugin (`dashboards.editable` capability) is installed to create, edit, duplicate, and share custom 12-column dashboards. See [Open-core and plugins](../explanation/open-core-and-plugins.md) for tier boundaries.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/plugin-dashboards-dark.webp" />
  <img src="../assets/screenshots/plugin-dashboards-light.webp" alt="Core Dashboards plugin showing Compute and GPU Utilization KPIs, Chart.js utilization and memory charts, and per-machine telemetry rollups" />
</picture>

## Verify it worked

- Confirm `thermite explorer export --query "level:error,warn" --format jsonl --out errors.jsonl` writes valid JSONL lines (and includes `gitClonePath` on run-scoped entries).
- Open **Dashboards** (`#/plugins/dashboards`), click a row in **Last 20 LLM Requests** or a bar in **Attempt Verdicts by Run**, and confirm **Explorer** opens with matching filter chips applied.

For full `logs.*`, `llm_requests.*`, `explorer.*`, and `analytics.*` action schemas, see the [API, MCP & CLI reference](../reference/api-mcp-cli.md) and [`packages/control/src/plugins/dashboards/README.md`](../../packages/control/src/plugins/dashboards/README.md).
