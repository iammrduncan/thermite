# Notebooks

Interactive Jupyter Notebook 7 workbench and VS Code-compatible Jupyter Server API that runs isolated Python kernels on your enrolled GPU, Apple Silicon MLX, or CPU runners over NATS.

## Install & enable

`notebooks` is bundled with Thermite Control and enabled by default. You can disable or re-enable it in **Setup › Plugins** (`#/setup/plugins`) or via the CLI:

```sh
# Disable Notebooks
thermite plugins set-enabled notebooks --enabled false --json

# Re-enable Notebooks
thermite plugins set-enabled notebooks --enabled true --json
```

Target runners require either a container engine (`docker` or `podman`) with a Python + `ipykernel` image (`--wall container`) or a local Python environment with `ipykernel` installed (`--wall host`, such as macOS Apple Silicon MLX). Control itself requires zero Python runtime.

## Configuration & secrets

This plugin has no Control `plugin.json` manifest settings or secrets. Per-runner notebook execution policies are configured in the runner's `runner.json` (under `runtimePolicy` or top-level fields):

| Runner config field | Default | Description |
| --- | --- | --- |
| `allowNotebookEgress` | `false` | Opt in to allow `"egress"` network mode for notebook kernels on this runner. |
| `allowedNotebookEgressDomains` | *(unset)* | Optional domain allowlist enforced by the runner's egress proxy when `allowNotebookEgress` is `true`. |
| `defaultNotebookImage` | *(runner default)* | Default container image used for container-walled notebook kernels. |
| `notebookPythonBin` | *(auto-detected)* | Explicit Python interpreter path for `--wall host` notebook kernels. |

## Usage

### Control UI

- **Notebooks workspace (`#/plugins/notebooks`):** Create notebooks from templates (`champion_inspect`, `gpu_benchmark`, `blank`), import/export standard `.ipynb` files, pick any online runner and GPU/CPU allocation, run cells in the embedded Jupyter Notebook 7 canvas, browse workspace files, and snapshot findings into a Knowledge Base collection.
- **Run & Machine entry points:** Launch a pre-attached notebook from a run header (**Run › Open Notebook**) or inspect active kernel sessions on a machine's detail page.

For a full walkthrough, see [Run interactive notebooks on remote runners](../../../../../docs/how-to/run-notebooks.md).

### Connect VS Code ("Existing Jupyter Server")

1. Mint a `PolicyGrant` token with the `operator` profile (or explicit `notebooks:read`, `notebooks:write`, `notebooks:execute` capabilities) in **Setup › Policy & Grants** (`#/setup/tokens`).
2. In VS Code, open a `.ipynb` file → **Select Another Kernel → Existing Jupyter Server**.
3. Enter `https://<your-control-host>/v1/plugins/notebooks/jupyter-api`, paste your token when prompted, and select any online `thermite-<machine>-<device>` kernelspec.

### CLI & API actions

Manage notebooks and execute cells via `thermite notebooks <subcommand>` (or `thermite plugin notebooks <subcommand>`), REST, or MCP:

```sh
# Create a notebook, start a remote GPU kernel, run a cell, and snapshot results to Knowledge
thermite notebooks create --title "Roofline check" --template gpu_benchmark --json
thermite notebooks kernel-start nb_demo --machine-id m_demo --device-ids cuda-0 --json
thermite notebooks cell-execute nbs_demo --code "import torch; print(torch.cuda.get_device_name(0))" --json
thermite notebooks snapshot-kb nb_demo --collection-id kbc_demo --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| [`notebooks.list`](/api/notebooks/list/) | `GET /v1/plugins/notebooks/items` | `notebooks:read` | List notebooks visible in the caller's scope. |
| [`notebooks.get`](/api/notebooks/get/) | `GET /v1/plugins/notebooks/items/:notebookId` | `notebooks:read` | Fetch a notebook's metadata and `nbformat` v4.5 document. |
| [`notebooks.create`](/api/notebooks/create/) | `POST /v1/plugins/notebooks/items` | `notebooks:write` | Create a new notebook from a starter template or empty document. |
| [`notebooks.save`](/api/notebooks/save/) | `PATCH /v1/plugins/notebooks/items/:notebookId` | `notebooks:write` | Save updated notebook content with optimistic `expectedRevision` checks. |
| [`notebooks.delete`](/api/notebooks/delete/) | `DELETE /v1/plugins/notebooks/items/:notebookId` | `notebooks:write` | Delete a notebook and stop any associated kernel session. |
| [`notebooks.import`](/api/notebooks/import/) | `POST /v1/plugins/notebooks/import` | `notebooks:write` | Import an existing `.ipynb` JSON document. |
| [`notebooks.sessions_list`](/api/notebooks/sessions-list/) | `GET /v1/plugins/notebooks/sessions` | `notebooks:read` | List active or recent remote kernel sessions. |
| [`notebooks.kernel_start`](/api/notebooks/kernel-start/) | `POST /v1/plugins/notebooks/items/:notebookId/kernel/start` | `notebooks:execute` | Start a remote kernel on a chosen runner with CPU, memory, device, and network settings. |
| [`notebooks.kernel_stop`](/api/notebooks/kernel-stop/) | `POST /v1/plugins/notebooks/sessions/:sessionId/stop` | `notebooks:execute` | Stop an active remote kernel session and release its device leases. |
| [`notebooks.kernel_restart`](/api/notebooks/kernel-restart/) | `POST /v1/plugins/notebooks/sessions/:sessionId/restart` | `notebooks:execute` | Restart a running kernel in place while keeping its workspace volume. |
| [`notebooks.kernel_interrupt`](/api/notebooks/kernel-interrupt/) | `POST /v1/plugins/notebooks/sessions/:sessionId/interrupt` | `notebooks:execute` | Interrupt a currently executing cell. |
| [`notebooks.cell_execute`](/api/notebooks/cell-execute/) | `POST /v1/plugins/notebooks/sessions/:sessionId/execute` | `notebooks:execute` | Execute a code cell synchronously and return structured outputs. |
| [`notebooks.files_list`](/api/notebooks/files-list/) | `GET /v1/plugins/notebooks/sessions/:sessionId/files` | `notebooks:read` | List files in a live kernel session's workspace. |
| [`notebooks.reset_workspace`](/api/notebooks/reset-workspace/) | `POST /v1/plugins/notebooks/items/:notebookId/reset-workspace` | `notebooks:execute` | Clear the notebook's persisted workspace volume on a target machine. |
| [`notebooks.snapshot_kb`](/api/notebooks/snapshot-kb/) | `POST /v1/plugins/notebooks/items/:notebookId/snapshot-kb` | `notebooks:write` | Export a Markdown summary of notebook outputs into a Knowledge Base collection. |

Additional Jupyter Server endpoints under `/v1/plugins/notebooks/jupyter-api/*` (`/api/status`, `/api/kernelspecs`, `/api/contents`, `/api/sessions`, `/api/kernels`, `/lab/api/settings`, and `WS /api/kernels/:kernelId/channels`) accept standard Jupyter `Authorization: token <thm_...>` credentials mapped through Thermite's `PolicyGrant` verifier.

## Security & isolation

- **Capabilities & internal agent wall:** `viewer` receives `notebooks:read` (read-only browsing, `.ipynb` export, and read-only `iopub` observation); `operator`, `autonomous_delegate`, and `owner` hold `notebooks:read`, `notebooks:write`, and `notebooks:execute`. Run/campaign `PolicyScope` is enforced across notebooks, blobs, and sessions. Internal `run_worker` and `run_advisor` principals are denied (`403 FORBIDDEN`) on every action, Jupyter API route, and WebSocket channel.
- **CSRF & WebSocket origin protection:** Cookie-authenticated writes require `X-XSRFToken` plus same-origin `Origin`. WebSocket upgrades reject cross-origin requests (`403 FORBIDDEN`) and audit every connection in `thermite_audit`.
- **Target-machine kernel isolation:** When `machineId` is omitted on kernel start, default placement prefers container/OS/microVM-isolated runners and excludes `wall-host` whenever any isolated notebook-capable runner is online. Container-walled kernels run with `--network=none` by default and communicate with the runner over a private `0700` Unix domain socket authenticated by a per-session 32-byte token scrubbed from `os.environ` before `ipykernel` starts. Opt-in `"egress"` mode requires `allowNotebookEgress: true` on the runner, is denied on web-paired sessions, and still keeps containers on `--network=none` behind a runner-hosted SSRF-filtered Unix-socket HTTP proxy.
- **Exclusive GPU lease coordination & idle cleanup:** Active notebook sessions register device leases with Control's scheduler so exclusive Judge measurements never collide with interactive notebook GPUs. Idle sessions auto-stop after `idleTimeoutSec` (default `1800s` / `30m`), with zero background timers when no sessions are running.
- **Database isolation:** Notebook documents, blobs, sessions, and per-user UI settings live strictly in the isolated `plugin_notebooks` PostgreSQL schema.
