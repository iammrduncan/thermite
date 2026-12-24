# `machinelearning-models`

Optional default-OFF plugin (`@thermite/plugin-machinelearning-models`) for pinned Hugging Face and HTTPS URL ML model provisioning, local runner model discovery (`$HF_HOME`, Ollama, safetensors/GGUF), and SHA-256-verified read-only weight caching for offline experiment containers.

## What it provides

- **Manifest ([`plugin.json`](./plugin.json)):** `name: "machinelearning-models"`, `version: "1.0.0"`, `license: "Apache-2.0"`, `minThermite: "1.0.0"`, `defaultEnabled: false`, Control entry `./src/index.ts`, Runner entry `./src/runner-adapter.ts`, UI page `./ui/client.mjs`, `uiEntry: "/v1/plugins/machinelearning-models/ui.js"`, migrations `./migrations`.
- **UI slots (`uiSlots`):**
  - `nav.item` — **Models** catalog & cache workspace (visibility controlled by `showNavItem`; still reachable via Setup when hidden).
  - `runtime.artifacts` — **Model artifacts & weights** selector for campaign `runtime.mounts[]`.
  - `compute.machine.summary` — per-machine cached/local model badge in Compute list.
  - `compute.machine.detail` — **ML Models & Cache** tab on machine detail views (prewarm, verify, scan, prune).
  - `setup.section` — **Setup › ML Models** (sealed Hugging Face fetch token, default storage target, cache/disk budgets, `scanRoots`).
- **Bootstrap extension (`t.registerBootstrapExtension`, [`src/bootstrap.ts`](./src/bootstrap.ts)):**
  - Read-only `ml_resolve_hf_model` — resolves a Hugging Face repo or HTTPS URL to an immutable 40-char `commitSha`, file SHA-256 digests, format, pickle advisory, and recommended `runtime.mounts[]` entry without downloading weights.
  - Read-only `ml_list_available_models` — lists pinned and runner-local models available for mounting without exposing host paths or secrets.
  - `normalizeProposedMount` — normalizes ML mounts into pinned `:ro` `runtime.mounts[]` entries (`target: "/models/<alias>"`, `env: "MODEL_PATH"`, `HF_HUB_OFFLINE=1`).
- **Postgres schema (`plugin_machinelearning_models`):** [`migrations/001_init.sql`](./migrations/001_init.sql) creates `models`, `model_files`, `machine_models`, and `settings`. Hugging Face tokens are never stored in plugin SQL tables.

## Unified Actions & Broker Routes

All nine actions are registered in [`src/actions.ts`](./src/actions.ts) and exposed across REST, policy-filtered MCP, `/v1/catalog.json`, and `thermite plugin`:

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `ml.models.list` | `GET /v1/ml/models` | `machinelearning-models:read` | List pinned Hugging Face/URL models and discovered runner-local models with cache summary. |
| `ml.models.get` | `GET /v1/ml/models/:slug` | `machinelearning-models:read` | Inspect model metadata, file SHA-256 checksums, per-machine presence, and manifest preview. |
| `ml.models.resolve` | `POST /v1/ml/models/resolve` | `machinelearning-models:read` | Resolve Hugging Face or direct HTTPS URL metadata without downloading weights. |
| `ml.models.pin` | `POST /v1/ml/models/pin` | `machinelearning-models:write` | Pin a model at an immutable `commitSha` or SHA-256 digest and optionally prewarm target machines. |
| `ml.models.unpin` | `DELETE /v1/ml/models/:slug` | `machinelearning-models:write` | Unpin a model and optionally prune runner caches (blocked when active runs hold refs). |
| `ml.models.prewarm` | `POST /v1/ml/models/:slug/prewarm` | `machinelearning-models:manage` | Dispatch `artifact_op` `prewarm` jobs to stage and SHA-256-verify weights on target machines. |
| `ml.models.verify` | `POST /v1/ml/models/:slug/verify` | `machinelearning-models:manage` | Re-verify SHA-256 integrity of a staged model on a machine. |
| `ml.models.prune` | `POST /v1/ml/cache/prune` | `machinelearning-models:manage` | Reclaim unused ML model cache on a machine (skips active runs). |
| `ml.models.scan` | `POST /v1/ml/machines/:machineId/scan` | `machinelearning-models:manage` | Trigger an immediate local disk scan (`runner_host`) or volume refresh (`container_volume`). |

Additional routes registered in [`src/broker.ts`](./src/broker.ts):

- `GET/POST/DELETE /v1/plugins/machinelearning-models/token` and `POST /token/test` (`auth: "owner"`) — manage and test the sealed `hf_token` (fetch-only; plaintext never returned).
- `GET /settings` (`auth: "authenticated"`) and `PATCH /settings` (`auth: { capability: "machinelearning-models:manage" }`) — read/update plugin settings.
- `POST /broker/resolve` and `POST /broker/manifest` (`auth: "public"` at Door with mandatory HMAC-signed Bearer `thm_ml_v2.*` prepare-token verification) — runner-only gated Hugging Face download/metadata broker so raw `hf_*` tokens never leave Control.

## Storage Targets & Local Discovery

- **`container_volume` (default, for `--wall container`):** Stages verified weights into labeled OCI volumes (`volume-staging.ts`) tracked by a crash-safe staging journal and mounted read-only (`:ro`) into `--network=none` experiment containers.
- **`runner_host` (for `--wall host` or local caches):** Uses the runner content-addressed cache (`cas-cache.ts`) and bounded local scanner (`scanner.ts`, `MAX_SCAN_DEPTH = 4`, `MAX_SCAN_ENTRIES = 5000`, `MAX_SCANNED_ARTIFACTS = 200`) to discover existing local models under `$HF_HOME/hub` (or `$XDG_CACHE_HOME/huggingface/hub`, `~/.cache/huggingface/hub`), `~/.ollama/models` manifests/blobs, and configured `scanRoots` (`gguf`, `safetensors`, `mlx`, `tffp6`, and legacy pickle weights flagged with `hasPickleWeights: true`).

## Plugin Settings (`plugin.json`)

| Setting | Default | Description |
| --- | --- | --- |
| `showNavItem` | `"true"` | Show **Models** in the left navigation sidebar. |
| `defaultStorageTarget` | `"container_volume"` | Default runner storage target (`container_volume` or `runner_host`). |
| `maxArtifactCacheGb` | `"200"` | Per-runner ML model cache budget in GiB (separate from the OCI image cache). |
| `minFreeDiskGb` | `"10"` | Minimum free disk space in GiB required on a runner before starting a download. |
| `requireSha256` | `"true"` | Require verified SHA-256 checksums on every staged weight file before container mount. |
| `autoDiscoverHeartbeat` | `"true"` | Sync runner cached and local model inventory from `machine.heartbeat` events (zero background timers). |
| `scanRoots` | `"[]"` | JSON array of runner-local scan root hints (active in `runner_host` mode only). |

## Security & Operational Notes

- **Zero model tokens on runners:** Control registers an `ArtifactPrepTokenProvider` that mints short-lived HMAC-SHA256 `thm_ml_v2.*` prepare tokens scoped strictly to `(jobId, machineId, artifactSlugs, commitShas)` and revokes them automatically on `job.finished`. Gated Hugging Face redirects are checked against `TRUSTED_HF_CDN_HOSTS` (`redirect: "manual"`), and non-LFS inline responses are capped at `32 MiB`.
- **Confinement & internal caller denial:** Local directory scans resolve symlinks strictly inside each scan root; broker routes reject `run_worker` / `run_advisor` headers with `403 FORBIDDEN`.
- **Zero idle cost when disabled:** Adds zero DB tables, routes, heartbeat hooks, or UI bundle bytes until explicitly enabled.

## Testing

```sh
node scripts/test.mjs 'plugins/machinelearning-models/tests/*.test.ts'
npx tsc --noEmit -p plugins/machinelearning-models/tsconfig.json
```
