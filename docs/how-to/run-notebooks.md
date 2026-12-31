---
title: Run interactive Notebooks on remote runners
description: Launch isolated Jupyter kernels on enrolled GPU, Apple Silicon MLX, or CPU runners over NATS, attach VS Code, and snapshot findings to Knowledge.
diataxis: how-to
---

Use the bundled **Notebooks** plugin (`#/plugins/notebooks`) to inspect champion code, profile kernels, or run ad-hoc experiments directly on enrolled Linux CUDA, Apple Silicon MLX, or CPU runners over NATS — without exposing runner ports or installing JupyterLab on target machines.

**Prerequisites:** A running Control instance, at least one online runner built with notebook support (see [troubleshooting](troubleshoot.md) if you receive `RUNNER_UPGRADE_REQUIRED`), and a session or `PolicyGrant` token with `notebooks:read`, `notebooks:write`, and `notebooks:execute` (included in `operator`, `autonomous_delegate`, and `owner`).

## Launch a notebook from a run or the sidebar

To inspect an active or finished run with its champion code pre-mounted:

1. Open the run in **Campaigns › `<run>`**.
2. Click **`⋯ → Open in Notebooks`** in the run header. Thermite creates a notebook pre-wired with the run's frontier commit mounted read-only at `/workspace/repo`, the run's target machine, and its runtime image.
3. Choose a `machine › device` allocation (whole or fractional GPU share) and optional read-only model/artifact mounts, then start the kernel.

To start a standalone notebook instead:

1. Open **Notebooks** (`#/plugins/notebooks`) from the left sidebar.
2. Click **New notebook**, choose a starter template (such as `champion_inspect` or `gpu_benchmark`), and pick a target runner and device.
3. Work inside the embedded **Jupyter Notebook 7** canvas (automatically synced to your Light/Dark mode).

Active notebook kernels register device leases with Control's scheduler so exclusive Hill-Climb Judge evaluations never collide with an interactive GPU notebook. When `machineId` is omitted, Control prefers isolated runners (`wall-container`, `wall-os`, or `wall-microsandbox`) and excludes `wall-host` machines whenever any isolated notebook-capable runner is online. By default, container kernels execute with `--network=none`, persist `/workspace` in a per-notebook volume (`thermite-nbws-<id>`), and auto-stop after `30m` idle (`idleTimeoutSec: 1800`).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/screenshots/plugin-notebooks-dark.webp" />
  <img src="../assets/screenshots/plugin-notebooks-light.webp" alt="Bundled Notebooks plugin showing the notebook sidebar, target GPU runner selector, embedded Jupyter Notebook 7 cells, and Connect VS Code action" />
</picture>

## Run notebook workflows from the CLI

You can create notebooks, manage remote kernels, execute cells synchronously (bounded to `<= 300s`), and snapshot outputs into the Knowledge Base from the terminal or MCP:

```sh
# List notebooks and create one from a starter template
thermite notebooks list --json
thermite notebooks create --title "Profile champion" --template champion_inspect --json

# Start a kernel on an enrolled GPU runner
thermite notebooks kernel-start <notebookId> --machine-id <machineId> --device-ids cuda-0 --json

# Execute a cell synchronously and inspect output
thermite notebooks cell-execute <sessionId> \
  --code "import torch; print(torch.cuda.get_device_name(0))" \
  --json

# Stop the kernel when finished to release the device lease
thermite notebooks kernel-stop <sessionId> --json
```

## Connect VS Code ("Existing Jupyter Server")

Because Control exposes a standard Jupyter Server REST and WebSocket API (`/v1/plugins/notebooks/jupyter-api`), you can attach local `.ipynb` files in VS Code to any remote Thermite runner:

1. Open **Setup › Policy & Grants** (`#/setup/tokens`) in Control and create a `PolicyGrant` token with the `operator` profile (or explicit `notebooks:read`, `notebooks:write`, and `notebooks:execute` capabilities) — see [Manage policy tokens and connect MCP clients](manage-tokens-and-mcp.md).
2. In VS Code with the Jupyter extension installed, open an `.ipynb` file and click **Select Kernel → Select Another Kernel → Existing Jupyter Server**.
3. Enter your Control Jupyter API URL:
   ```text
   https://<control-host>/v1/plugins/notebooks/jupyter-api
   ```
4. Paste the `PolicyGrant` token when prompted for the server password/token.
5. Select any online runner from the synthesized kernelspec list (for example `thermite-gpu-box-1-cuda0`).

VS Code sessions enforce the same `PolicyScope`, register the same GPU leases in **Compute › Machine Detail**, and obey the same idle timeout as browser notebooks.

## Snapshot notebook findings to the Knowledge Base

Once a notebook produces benchmark tables, plots, or diagnostic notes you want campaigns and Thermy to retrieve later, save a clean Markdown snapshot into a KB collection:

```sh
thermite notebooks snapshot-kb <notebookId> --collection-id <collectionId> --json
```

Or click **Snapshot to Knowledge** in the notebook toolbar and select the destination collection.

## Optional filtered egress for container kernels

Containerized kernels run with `--network=none` by default. If a runner explicitly permits controlled outbound HTTP fetches during interactive exploration:

1. Set `"allowNotebookEgress": true` in that runner's `runner.json` and restart the runner.
2. Start the notebook session with `networkMode: "egress"`.

Even with `networkMode: "egress"`, containers still launch with `--network=none` and route outbound requests through a runner-hosted SSRF-filtered Unix-socket HTTP proxy. Filtered egress is always denied (`403`) on `viaWebPairing` sessions.

## Verify it worked

- Run `thermite notebooks sessions-list --json` and confirm your kernel session reports an active lease on the chosen `machineId` and `deviceIds`.
- Open **Compute › `<machine>`** and verify the active notebook lease appears alongside running jobs, then stop the kernel and confirm the device returns to idle.
- Open **Knowledge** (`#/knowledge`) and confirm the snapshot item is searchable in the target collection.

For the complete `notebooks.*` action table and Jupyter Server API endpoints, see [`packages/control/src/plugins/notebooks/README.md`](../../packages/control/src/plugins/notebooks/README.md).
