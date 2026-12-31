# Machine Learning Models

Pinned Hugging Face and HTTPS URL model provisioning, local runner model discovery (`$HF_HOME`, Ollama, safetensors/GGUF), and SHA-256-verified read-only weight caching for offline experiment containers.

## Install & enable

`machinelearning-models` is an optional plugin (disabled by default). Install and enable it in **Setup › Plugins** (`#/setup/plugins`) or via the CLI:

```sh
thermite plugins install --source machinelearning-models --json
thermite plugins set-enabled machinelearning-models --enabled true --json
```

To enable `machinelearning-models` on compute runners so they can stage, cache, and scan models on disk:

- **Fresh runners:** Once `machinelearning-models` is enabled on Control, `machines.enroll` returns it in `recommendedArtifactPlugins` and `join.sh` / `thermite join` enables it automatically when staged on disk (override with `--artifact-plugin <slug>` or `--no-artifact-plugins`).
- **Already-enrolled runners (zero SSH, zero restart):** Open **Compute › Machine Detail** (`#/compute/:machineId`) and toggle `machinelearning-models` on under **Runtime Storage & Caches › Artifact providers** (or click **Enable on `<machine>`** in the **ML Models & Cache** section), or run:

  ```sh
  thermite machines set-artifact-plugins \
    --machine-id <machineId> \
    --artifact-plugins '["machinelearning-models"]' --json
  ```

- **Host-level configuration / lock:** You can also configure `runtimePolicy.artifactPlugins` directly in `runner.json` (`/var/lib/thermite-runner/runner.json` on a `setup.sh` local host runner, or `/var/lib/thermite/runner/runner.json` on standalone `join.sh` runners), or set `"lockArtifactPlugins": true` under `runtimePolicy` to block remote updates from Control (`403 FORBIDDEN`). See [Configure runtimes and artifacts](../../docs/how-to/configure-runtimes-and-artifacts.md) for runner artifact policies.

## Configuration & secrets

Configure plugin defaults in **Setup › ML Models** or via `plugins.install` settings:

| Setting | Secret | Default | Description |
| --- | --- | --- | --- |
| `showNavItem` | No | `"true"` | Show **Models** in the left navigation rail (still reachable via **Setup › ML Models** when hidden). |
| `defaultStorageTarget` | No | `"container_volume"` | Default runner storage target (`"container_volume"` for `--wall container`, `"runner_host"` for `--wall host` or local scans). |
| `maxArtifactCacheGb` | No | `"200"` | Per-runner ML model cache budget in GiB (tracked separately from the OCI image cache). |
| `minFreeDiskGb` | No | `"10"` | Minimum free disk space in GiB required on a runner before starting a download. |
| `requireSha256` | No | `"true"` | Require verified SHA-256 checksums on every staged weight file before container mount. |
| `autoDiscoverHeartbeat` | No | `"true"` | Sync runner cached and local model inventory from runner heartbeats (zero background timers). |
| `scanRoots` | No | `"[]"` | JSON array of extra runner-local directory roots to scan (active in `runner_host` mode only). |

### Gated Hugging Face token (never sent to runners)

To download gated Hugging Face repositories, save a read-only Hugging Face token in **Setup › ML Models** (backed by owner-only `POST /v1/plugins/machinelearning-models/token`). Control encrypts the token with AES-256-GCM in its sealed secrets store and never sends raw `hf_*` tokens to runners. During prewarm or prepare steps, Control issues a short-lived HMAC-signed `thm_ml_v2.*` prepare token scoped strictly to `(jobId, machineId, artifactSlugs, commitShas)` and revokes it automatically when the job finishes.

## Usage

### Control UI surfaces

- **Models workspace:** Browse pinned models and discovered runner-local models (`$HF_HOME/hub`, `~/.ollama/models`, `safetensors`, `gguf`, `mlx`), resolve Hugging Face repos to immutable 40-character commit SHAs without downloading weights, pin models, and inspect file checksums.
- **Compute › Machine Detail › ML Models & Cache:** Enable the runner-side provider in 1 click when off, prewarm weights onto specific GPUs/nodes, re-verify SHA-256 integrity, trigger local scans, or prune unused cache entries.
- **Campaign Setup › Model artifacts & weights:** Pick pinned or local models and generate normalized `runtime.mounts[]` entries automatically.

### Campaign manifest (`thermite.yaml`)

Mount verified weights read-only into `--network=none` experiment containers using `runtime.mounts[]`:

```yaml
runtime:
  image: ghcr.io/example/pytorch-cuda:latest
  mounts:
    - artifact: ml/qwen2-5-7b-instruct
      target: /models/qwen2-5-7b-instruct
      env: MODEL_PATH
      provider: machinelearning-models
      source: hf:Qwen/Qwen2.5-7B-Instruct
      revision: a09a35458c702b33eeacc393d103063234e8bc28
```

Thermite mounts the staged volume read-only at `target`, exports `MODEL_PATH` (or your chosen `env` variable), and sets `HF_HUB_OFFLINE=1` inside the offline container.

### Storage targets

- **`container_volume` (default, for `--wall container`):** Stages verified weights into labeled OCI volumes using a crash-safe staging journal and mounts them `:ro` into offline experiment containers.
- **`runner_host` (for `--wall host` or existing local caches):** Uses a runner content-addressed cache and bounded local scanner to discover existing weights under `$HF_HOME/hub`, `~/.ollama/models`, and configured `scanRoots`, flagging legacy pickle checkpoints with `hasPickleWeights: true`.

### CLI & API actions

Invoke actions via `thermite ml <subcommand>` (or `thermite plugin ml <subcommand>`), REST, MCP, or interactive Thermy chats (`ml.models.{list,get,resolve}` auto-expose read-only; `ml.models.{pin,unpin,prewarm,verify,prune,scan}` opt in via `thermy: { exposed: true }` under `callerGrant ∩ thermyGrant` and your active permission mode):

```sh
# List pinned and discovered runner-local models
thermite ml models-list --json

# Resolve Hugging Face repo metadata and SHA-256 file digests without downloading weights
thermite ml models-resolve --source-kind huggingface --repo-id Qwen/Qwen2.5-7B-Instruct --json

# Pin a model at an immutable commit SHA and prewarm a runner
thermite ml models-pin --source-kind huggingface \
  --repo-id Qwen/Qwen2.5-7B-Instruct \
  --prewarm-machine-ids '["m_demo"]' --json

# Re-verify staged checksums or prune unused cache on a machine
thermite ml models-verify ml/qwen2-5-7b-instruct --machine-id m_demo --json
thermite ml models-prune --machine-id m_demo --json
```

| Action | HTTP route | Capability | Summary |
| --- | --- | --- | --- |
| `ml.models.list` | `GET /v1/ml/models` | `machinelearning-models:read` | List pinned models and discovered runner-local models with cache totals. |
| `ml.models.get` | `GET /v1/ml/models/:slug` | `machinelearning-models:read` | Inspect model metadata, file SHA-256 digests, machine presence, and mount preview. |
| `ml.models.resolve` | `POST /v1/ml/models/resolve` | `machinelearning-models:read` | Resolve Hugging Face or direct HTTPS URL metadata without downloading weights. |
| `ml.models.pin` | `POST /v1/ml/models/pin` | `machinelearning-models:write` | Pin a model at an immutable `commitSha` or SHA-256 digest and optionally prewarm runners. |
| `ml.models.unpin` | `DELETE /v1/ml/models/:slug` | `machinelearning-models:write` | Unpin a model and optionally prune caches (blocks pruning while active runs hold references). |
| `ml.models.prewarm` | `POST /v1/ml/models/:slug/prewarm` | `machinelearning-models:manage` | Dispatch runner `prewarm` jobs to stage and SHA-256-verify weights on target machines. |
| `ml.models.verify` | `POST /v1/ml/models/:slug/verify` | `machinelearning-models:manage` | Re-verify SHA-256 integrity of a staged model on a machine. |
| `ml.models.prune` | `POST /v1/ml/cache/prune` | `machinelearning-models:manage` | Reclaim unused ML model cache on a machine (skips models referenced by active runs). |
| `ml.models.scan` | `POST /v1/ml/machines/:machineId/scan` | `machinelearning-models:manage` | Trigger an immediate bounded local disk scan or volume inventory refresh on a machine. |

## Security & isolation

- **Zero model tokens on runners:** Raw Hugging Face tokens stay sealed inside Control and never cross onto runner hosts; brokered downloads validate Hugging Face CDN redirects against an explicit host allowlist (`redirect: "manual"`) and cap non-LFS inline payloads at `32 MiB`.
- **Integrity, confinement & active-run protection:** Every staged file is SHA-256 verified before mounting when `requireSha256` is `"true"`, legacy pickle weights surface explicit warnings, local disk scans confine symlinks inside each scan root (`<= 4` depth, `<= 5000` entries), and cache pruning never removes weights held by active runs.
- **Capabilities & internal agent wall:** Actions require `machinelearning-models:{read,write,manage}`; token management requires an owner session (`auth: "owner"`). Internal `run_worker` and `run_advisor` principals are denied (`403 FORBIDDEN`) across all actions and broker endpoints.
- **Database isolation & retired-machine cleanup:** Catalog records live strictly in the isolated `plugin_machinelearning_models` PostgreSQL schema (never storing Hugging Face tokens in SQL tables) with zero idle cost when disabled. Subscribing to persisted `machine.deleted` domain events automatically removes orphaned per-machine rows in `plugin_machinelearning_models.machine_models` (and clears pending prewarm tracking) whenever a retired machine is permanently deleted.
