# Bundled `notebooks` Plugin

Core bundled plugin (`core: true`, `packages/control/src/plugins/notebooks/`) for interactive Jupyter notebooks executing on enrolled Thermite target machines over least-privilege NATS subjects. Stores canonical `nbformat` v4.5 `.ipynb` documents in isolated `plugin_notebooks` PostgreSQL tables (`0` Core migrations) and exposes:

- **15 unified `notebooks.*` Door actions** (REST `/v1/plugins/notebooks/*`, policy-filtered MCP `notebooks_*`, `/v1/catalog.json`, `ThermiteClient`, and `thermite notebooks <subcommand>` CLI)
- **Standard Jupyter Server REST + WebSocket API** (`/v1/plugins/notebooks/jupyter-api/*`, including binary `v1.kernel.websocket.jupyter.org`) compatible with both the embedded **Jupyter Notebook 7** canvas and **VS Code's Jupyter extension ("Existing Jupyter Server")**
- **Pinned BSD-3-Clause Jupyter Notebook 7 static frontend** (`/v1/plugins/notebooks/jupyter-ui/*`, extracted by `scripts/build-notebooks-ui.mjs` with zero Python on Control and zero initial bundle weight outside `#/plugins/notebooks`)

```sh
# Create a notebook, start a remote GPU kernel, execute a cell synchronously, and snapshot to Knowledge
thermite notebooks create --title "Roofline check" --template gpu_benchmark --json
thermite notebooks kernel-start <notebookId> --machine-id <machineId> --device-ids cuda-0 --json
thermite notebooks cell-execute <sessionId> --code "print(2 + 2)" --json
thermite notebooks snapshot-kb <notebookId> --collection-id <collectionId> --json
```

## Unified Actions (`PluginApi.registerActions`)

All 15 actions are declared once in [`src/actions.ts`](src/actions.ts) (`NOTEBOOKS_PLUGIN_ACTIONS`). Every command also accepts `thermite plugin notebooks.<verb> --json`.

| Action | HTTP route | MCP tool | Canonical CLI | Capability |
| --- | --- | --- | --- | --- |
| `notebooks.list` | `GET /v1/plugins/notebooks/items` | `notebooks_list` | `thermite notebooks list` | `notebooks:read` |
| `notebooks.get` | `GET /v1/plugins/notebooks/items/:notebookId` | `notebooks_get` | `thermite notebooks get <notebookId>` | `notebooks:read` |
| `notebooks.create` | `POST /v1/plugins/notebooks/items` | `notebooks_create` | `thermite notebooks create` | `notebooks:write` |
| `notebooks.save` | `PATCH /v1/plugins/notebooks/items/:notebookId` | `notebooks_save` | `thermite notebooks save <notebookId>` | `notebooks:write` |
| `notebooks.delete` | `DELETE /v1/plugins/notebooks/items/:notebookId` | `notebooks_delete` | `thermite notebooks delete <notebookId>` | `notebooks:write` |
| `notebooks.import` | `POST /v1/plugins/notebooks/import` | `notebooks_import` | `thermite notebooks import` | `notebooks:write` |
| `notebooks.sessions_list` | `GET /v1/plugins/notebooks/sessions` | `notebooks_sessions_list` | `thermite notebooks sessions-list` | `notebooks:read` |
| `notebooks.kernel_start` | `POST /v1/plugins/notebooks/items/:notebookId/kernel/start` | `notebooks_kernel_start` | `thermite notebooks kernel-start <notebookId>` | `notebooks:execute` |
| `notebooks.kernel_stop` | `POST /v1/plugins/notebooks/sessions/:sessionId/stop` | `notebooks_kernel_stop` | `thermite notebooks kernel-stop <sessionId>` | `notebooks:execute` |
| `notebooks.kernel_restart` | `POST /v1/plugins/notebooks/sessions/:sessionId/restart` | `notebooks_kernel_restart` | `thermite notebooks kernel-restart <sessionId>` | `notebooks:execute` |
| `notebooks.kernel_interrupt` | `POST /v1/plugins/notebooks/sessions/:sessionId/interrupt` | `notebooks_kernel_interrupt` | `thermite notebooks kernel-interrupt <sessionId>` | `notebooks:execute` |
| `notebooks.cell_execute` | `POST /v1/plugins/notebooks/sessions/:sessionId/execute` | `notebooks_cell_execute` | `thermite notebooks cell-execute <sessionId>` | `notebooks:execute` |
| `notebooks.files_list` | `GET /v1/plugins/notebooks/sessions/:sessionId/files` | `notebooks_files_list` | `thermite notebooks files-list <sessionId>` | `notebooks:read` |
| `notebooks.reset_workspace` | `POST /v1/plugins/notebooks/items/:notebookId/reset-workspace` | `notebooks_reset_workspace` | `thermite notebooks reset-workspace <notebookId>` | `notebooks:execute` |
| `notebooks.snapshot_kb` | `POST /v1/plugins/notebooks/items/:notebookId/snapshot-kb` | `notebooks_snapshot_kb` | `thermite notebooks snapshot-kb <notebookId>` | `notebooks:write` |

## Standard Jupyter Server API & Static Host Routes

All routes under `/v1/plugins/notebooks/jupyter-api/*` declare `acceptJupyterToken: true` (mapping `Authorization: token <thm_...>` or `?token=<thm_...>` strictly through Thermite's `PolicyGrant` verifier when no Bearer header or `thermite_session` cookie is present).

| Endpoint | Auth policy | Purpose |
| --- | --- | --- |
| `GET /v1/plugins/notebooks/ui.js` | `public` | Zero-bare-import Magnesium outer workbench (`nav.item`, `compute.machine.detail`, `run.header.action`). |
| `GET /v1/plugins/notebooks/jupyter-ui/static/*path` | `public` | Pinned BSD-3-Clause Notebook 7 static JS/CSS/fonts (`immutable`, `nosniff`, `frame-ancestors 'self'`). |
| `GET /v1/plugins/notebooks/jupyter-ui/notebooks/*path` | `notebooks:read` | Single-document Notebook 7 HTML shell with `<script id="jupyter-config-data">`, theme sync, `_xsrf` cookie, and strict CSP. |
| `GET /v1/plugins/notebooks/jupyter-api/api`, `/api/status`, `/api/me` | `notebooks:read` | Server status, active kernel count, and authenticated principal metadata. |
| `GET /v1/plugins/notebooks/jupyter-api/api/kernelspecs` | `notebooks:read` | Synthesizes per-machine kernelspecs (`thermite-<machine>-<device>`) for online `notebooksSupported` runners. |
| `GET/POST/PUT/PATCH/DELETE /v1/plugins/notebooks/jupyter-api/api/contents[/*path]` | `notebooks:read` / `notebooks:write` | PostgreSQL-backed Contents API (`plugin_notebooks.notebooks`) with `PolicyScope`, revision checks, and blob hydration/offload. |
| `GET/POST/PATCH/DELETE /v1/plugins/notebooks/jupyter-api/api/{sessions,kernels*}` | `notebooks:read` / `notebooks:execute` | Kernel and session lifecycle backed by `SessionManager`, `canAdmitJobOnMachine`, and Core NATS `t.machine.<m>.nb.*`. |
| `GET/PUT /v1/plugins/notebooks/jupyter-api/lab/api/settings[/*pluginId]` | `notebooks:read` / `notebooks:write` | Per-principal Notebook 7 UI settings persisted in `plugin_notebooks.user_settings`. |
| `WS /v1/plugins/notebooks/jupyter-api/api/kernels/:kernelId/channels` | `notebooks:read` *(per-frame `notebooks:execute`)* | Multiplexed Jupyter channels supporting binary `v1.kernel.websocket.jupyter.org` and legacy JSON frames (`2 MiB` `maxPayload`, `thermite_audit` on connect). |
| `GET /v1/plugins/notebooks/items/:notebookId/export.ipynb` | `notebooks:read` | Lossless `.ipynb` attachment download enforcing `PolicyScope`. |
| `GET /v1/plugins/notebooks/blobs/:sha256` | `notebooks:read` | Content-addressed output blob download (`CSP: default-src 'none'`, `PolicyScope` enforced). |

### Connecting VS Code ("Existing Jupyter Server")

1. Create a `PolicyGrant` token with `operator` profile (or explicit `notebooks:{read,write,execute}` capabilities).
2. In VS Code, open any `.ipynb` file → **Select Another Kernel → Existing Jupyter Server** → enter:
   `https://<control>/v1/plugins/notebooks/jupyter-api`
3. Paste your `PolicyGrant` token when prompted and choose any online `thermite-<machine>-<device>` kernelspec.

## Security, Isolation & Resource Coordination

- **`PolicyGrant` profiles:** `viewer` receives `notebooks:read` (can browse notebooks, export `.ipynb`, and observe live `iopub` output read-only on WS); `operator` receives `notebooks:{read,write,execute}`; `autonomous_delegate` (`plugin:*`) and `owner` (`*`) hold full access. Run/campaign `PolicyScope` is enforced across notebooks, blobs, sessions, and attached Run checkouts.
- **Agent wall:** Internal `run_worker` and `run_advisor` principals are unconditionally denied (`403 FORBIDDEN`) across Door actions, `/jupyter-api/*`, `/jupyter-ui/*`, and WS channels.
- **CSRF & WS origin guards:** Cookie-authenticated mutating requests under `/jupyter-api/*` enforce `X-XSRFToken` + same-origin `Origin`. Cookie-authenticated WebSocket upgrades enforce same-origin `Origin`; non-browser VS Code token clients may omit `Origin` and are still rejected (`403`) if a cross-origin `Origin` is sent.
- **Target-machine isolation & lease coordination:**
  - `runner:<m>` NKey ACLs restrict notebook traffic strictly to `t.machine.<m>.nb.{ctrl,ctrl.reply,*.in,*.out}`. Envelopes `> 512 KiB` chunk with SHA-256 verification (`<= 16 MiB`/msg, `<= 32 MiB`/session, `15s` stale eviction).
  - Runner kernels execute inside `WallContainer` (`--network=none` default; `:ro` Python `bridge.py` over a private `0700` Unix domain socket with 32-byte auth token scrubbed from `os.environ` before spawning `ipykernel`) or `WallHost` (native macOS Apple Silicon MLX / bare metal).
  - Opt-in `"egress"` mode requires runner `allowNotebookEgress: true` (default `false`), is denied (`403`) on `viaWebPairing`, and still runs containers with `--network=none` via a runner-hosted SSRF-filtered Unix-socket HTTP CONNECT proxy.
  - Active notebook sessions register via `PluginApi.registerResourceLeaseProvider` into Control's `canAdmitJobOnMachine` and `deriveDeviceLeaseSummary` so exclusive Hill-Climb Judges never collide with interactive notebook GPUs.
  - Idle sessions auto-stop after `idleTimeoutSec` (default `1800s` / `30m`), with `0` background timers when `0` sessions are active.

## Building Notebook 7 Static Assets & Testing

```sh
# Download & verify SHA-256-pinned BSD-3-Clause Notebook 7 + JupyterLab static frontend assets
npm run build:notebooks-ui
npm run build:notebooks-ui -- --check

# Run Control seams, plugin, Jupyter Server API, build-script, and runner test suites (0 network calls)
node scripts/test.mjs \
  packages/control/tests/notebooks-seams.test.ts \
  packages/control/tests/notebooks-plugin.test.ts \
  packages/control/tests/notebooks-jupyter-api.test.ts \
  packages/control/tests/notebooks-build-script.test.ts \
  packages/runner/tests/notebooks-runner.test.ts
```
