---
title: Configure runtimes and artifacts
description: Declare campaign container runtimes (image, dockerfile, or dockerfile_inline), use two-phase online prepare and offline execution, pass through GPUs via CDI, and mount read-only host or ML model artifacts.
diataxis: how-to
---

Keep your compute runners generic (`git`, `podman`, CDI drivers, and `thermite-runner`) and declare per-campaign compilers, SDKs, GPU libraries, and read-only weights directly inside `thermite.yaml` under `runtime:`.

## Declare a campaign `runtime:` block

Pick at most **one** container source in `runtime:` — `image`, `dockerfile`, or `dockerfile_inline` (mutually exclusive):

- **`image`** — pull a prebuilt OCI image (pin `@sha256:...` digests when runner policy sets `requireDigestPin: true`).
- **`dockerfile`** — build from a `Dockerfile` inside the campaign repository (Control automatically excludes `runtime.dockerfile` from worker `editable_paths`, snapshots the bytes into the epoch Judge snapshot, and builds strictly from the immutable `(epochBaseCommitRef, snapshot.dockerfileBytes)` with `fs.realpath` containment — never from worker candidate edits). Optional `context` defaults to `"."`.
- **`dockerfile_inline`** — embed a compact Dockerfile directly in `thermite.yaml` (`<= 16 KiB` UTF-8).

**Choosing between `runtime.dockerfile_inline` and `runtime.mounts[]`:**

- Use **`runtime.dockerfile_inline`** (or repo `runtime.dockerfile`) for compilers, toolchains, language runtimes, and build SDKs on container runners (`allowDockerfileBuild: true`). Phase 1 online `prepare` downloads, SHA-256-verifies, and installs those tools from the immutable epoch base commit into a content-addressed local image (`localhost/thermite-rt:<hash16>`) with zero host edits or `runner.json` changes, then Phase 2 executes workers and Judge strictly offline (`--network=none`).
- Reserve **`runtime.mounts[]`** for multi-GB reusable assets (model weights, large datasets) staged via an artifact provider (`provider:` + `source:` + `digest:`) or pre-configured host aliases already advertised by `thermite machines get <machineId>`.

You can also tune container limits (`tmpfs_mb`, `tmpfs_exec`, `max_procs`), non-secret runtime `env`, and read-only `mounts`:

```yaml title="thermite.yaml"
name: kernel-bench-v1
mode: goal
repo: https://github.com/org/kernel-bench.git
device: cuda
editable_paths:
  - src/**
runtime:
  dockerfile_inline: |
    FROM nvidia/cuda:12.9.0-devel-ubuntu24.04
    RUN apt-get update && apt-get install -y --no-install-recommends python3
  tmpfs_mb: 1024
  max_procs: 1024
  mounts:
    - { artifact: models/llama-3, target: /models/llama-3, env: MODEL_PATH }
  env:
    OPTIMIZE_ARCH: sm_70
build: zig build -Doptimize=fast
check: zig build test
goals:
  - { id: smoke, run: "python3 bench.py smoke --out $THERMITE_ATTEMPT_ARTIFACTS/smoke.json" }
  - { id: verify, run: "python3 bench.py verify --dir $THERMITE_ATTEMPT_ARTIFACTS", review: true }
```

Defaults when omitted: `tmpfs_mb: 512` (`64`–`16384`), `tmpfs_exec: false`, `max_procs: 1024` (`64`–`8192`). Set `tmpfs_exec: true` only when a build tool must execute binaries out of `/tmp`.

### Optional: Let Teacher propose the runtime (`runtime.bootstrap: true` — CLI, MCP, and `--no-thermy`)

When Thermy (or another `campaign.guided` assistant) is enabled in the Web UI, the **Let bootstrap choose runtime** toggle is hidden in Full Manual and `runtime.bootstrap: true` is rejected in Guided Studio — ask Thermy to configure an explicit `runtime.image`, `Dockerfile`, or `:ro` mount directly instead. On `--no-thermy` deployments (or headless CLI/MCP runs), Full Manual setup in **Campaigns › New campaign** defaults to `runtime.bootstrap: false` so your declared `runtime:` (or the runner's default container) runs as written; enable **Let bootstrap choose runtime** (`runtime.bootstrap: true`) with an optional `guidance` hint (up to `2,000` characters, for example `"CUDA 12.9 sm_70, Zig 0.14, Python 3.11"`) to let Teacher inspect your repository and matched runner capabilities and propose an OCI image or Dockerfile on the **Bootstrap Confirmation** screen (`thermite runs confirm-bootstrap <runId> --runtime ...`) before any container image builds.

## Run two-phase online prepare and offline execution

Under `--wall container`, runners strictly separate network-enabled preparation from network-isolated candidate and Judge execution:

1. **Phase 1 — Online `prepare` (`executionRole: "prepare"`, zero secrets, zero GPU devices, zero hidden judge mounts):** Runs on fresh starts, bootstrap confirmation, Tier 3 runtime edits, and automatically on cold peer runners after LRU eviction, mid-epoch join, failover, or `rejudge` (with a `30`-minute minimum upfront staging timeout floor). Pulls/inspects `runtime.image`, builds the immutable `(epochBaseCommitRef, snapshot.dockerfileBytes)` `Dockerfile` / `dockerfile_inline` into a content-addressed local tag (`localhost/thermite-rt:<hash16>`, exempted from remote registry allowlist/pull checks) with `fs.realpath` containment on `dockerfile` and `context`, and stages public `runtime.mounts` while streaming progress to the Run Initialization screen before workers start.
2. **Phase 2 — Offline execution (`--network=none`):** Every worker build, correctness check, and Judge evaluation runs strictly offline against the pinned `@sha256:...` or epoch-built local image with `--network=none --cap-drop=ALL --security-opt=no-new-privileges`. Non-CDI container jobs also enforce `--read-only` rootfs; NVIDIA CDI GPU jobs run in an ephemeral writable container overlay so `nvidia-cdi-hook` can mount device symlinks and update `ldcache`, while still enforcing `--network=none`, dropped capabilities, and `:ro` mounts. Candidate jobs never rebuild `runtime.dockerfile` from worker-edited files.

Under `--wall host` (such as macOS Apple Silicon), container builds are skipped and `runtime.host_env_allowlist` forwards non-secret host environment variables only when also permitted by the runner's local `allowedHostEnv` list in `runner.json`.

## Configure CDI GPU passthrough on Linux runners

Container jobs never mount the host Docker/Podman socket; device plugins pass only leased GPUs into the offline container:

- **NVIDIA CUDA (`device-cuda`, built-in):** Generate the Container Device Interface spec once on the Linux runner host (`join.sh` runs this automatically when invoked with `sudo` and `nvidia-ctk` is installed):

  ```sh
  sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml
  ```

- **AMD ROCm (`device-rocm`) and Vulkan (`device-vulkan`):** Join with `--device-plugin device-rocm` or `--device-plugin device-vulkan`, ensure the runner user belongs to the host `video` and `render` groups, and verify `/dev/kfd` or `/dev/dri` readiness with `thermite detect-devices`.

Check **Compute › Machine Detail** to confirm each GPU shows **Ready** before attaching it to a campaign.

## Mount named read-only host artifacts

Campaign manifests never reference arbitrary host filesystem paths. Instead, map logical artifact names on each runner under `runtimePolicy.artifacts` in `runner.json` (`/var/lib/thermite/runner/runner.json` on standalone `join.sh` runners, or `/var/lib/thermite-runner/runner.json` on a `setup.sh` local host runner):

```json
{
  "runtimePolicy": {
    "artifacts": {
      "models/llama-3": "/srv/artifacts/llama-3",
      "datasets/imagenet-val": "/srv/datasets/imagenet-val"
    }
  }
}
```

Runners advertise only logical metadata (`name`, `kind`, `sizeBytes`, `available`) to Control. Reference those aliases in `runtime.mounts[]`:

- **`target`** must sit under `/artifacts/`, `/models/`, or `/data/` with no path traversal (`..`).
- **`env`** (optional, uppercase `ENV_VAR`) injects the mounted container path into job commands.
- **`optional: true`** allows a job to run if a runner does not advertise that artifact; otherwise `campaigns.dry_run` blocks launch until every target machine has the artifact ready.

All mounts attach `:ro` (read-only) inside the offline execution container.

### Hidden judge mounts (`judge.hidden.mounts`)

`judge.hidden.mounts` uses the same logical artifact contract as `runtime.mounts[]` (`artifact`, `target` under `/artifacts/`, `/models/`, or `/data/`, optional `provider`/`source`/`revision`/`digest`, and no target collisions with `runtime.mounts[]`) — raw host bind paths are rejected (`FORBIDDEN`).

- **Preflight readiness:** `campaigns.dry_run` checks `judge.hidden.mounts` against Judge-eligible machines alongside `runtime.mounts[]`.
- **On-demand Judge/Clean-Room staging only:** Because runners dynamically serve both worker and judge jobs, Control never attaches `judge.hidden.mounts` to upfront `prepare` jobs (and runs no judge-only prepare pass). Instead, Control issues per-provider `artifactPrepTokens` and stages hidden logical mounts strictly **on-demand inside `judge` and `clean_room` jobs** across `runJob`, `rejudge`, and `reattach`.
- **`wall-host` default refusal:** Runners on `wall-host` (`boundary: "app"`) refuse hidden judge inputs (`judge.hidden.repo`, `judge.hidden.mounts`, and hidden files) unless `runtimePolicy.allowHostHiddenInputs: true` is explicitly configured in `runner.json`.

### Trust-domain build caches (`runtime.build_cache`)

When `runtime.build_cache` is enabled (on by default in `goal` mode; opt-in for `hill_climb`), Control and Runner isolate persistent `:rw` build-cache volumes by execution trust domain:

- **Separate `worker` and `judge` volumes:** `worker_preview` jobs mount `w`-domain volumes (`thermite.cache_domain=worker`), `judge` and `baseline` jobs mount `j`-domain volumes (`thermite.cache_domain=judge`), and `prepare` / `clean_room` jobs forbid build-cache mounts entirely. Runners verify both the volume name domain tag and the on-disk `volume inspect` `thermite.cache_domain` label before mounting.
- **Full strip on hidden-input & Clean-Room jobs:** Any `clean_room` job or job carrying hidden inputs (`hiddenRepo`, `hiddenArtifactMounts`, or `hiddenFiles`) strips **both** `cacheMounts` (`[]`) and `buildCache.env` (`CCACHE_DIR`, `CARGO_TARGET_DIR`, etc.) on Control and Runner so hidden evaluations never share `:rw` cache state or fail writing to an unmounted cache path.

## Provision pinned weights with `machinelearning-models`

To fetch and cache Hugging Face or direct-URL model weights declaratively with SHA-256 verification instead of copying files onto every runner by hand, enable the optional [`plugins/machinelearning-models`](../../plugins/machinelearning-models/README.md) plugin under **Setup › Plugins**.

### Enable runner artifact providers without SSH

Fresh runners joined via `join.sh` or `thermite join` automatically enable Control's active artifact plugins (`recommendedArtifactPlugins`) when those plugins are installed on the runner's disk (override with `--artifact-plugin <slug>` or `--no-artifact-plugins`).

For already-enrolled runners, enable or disable installed artifact providers live over NATS with zero SSH and zero daemon restarts:

- **Web UI:** Open **Compute › Machine Detail** (`#/compute/:machineId`), scroll to **Runtime Storage & Caches › Artifact providers**, and toggle any installed runner provider (or click **Enable on `<machine>`** inside the **ML Models & Cache** panel).
- **CLI, REST, or MCP (`machines.set_artifact_plugins`):**

  ```sh
  thermite machines set-artifact-plugins \
    --machine-id <machineId> \
    --artifact-plugins '["machinelearning-models"]' --json
  ```

Runners load strictly from artifact plugins already installed on local disk (`404 NOT_FOUND` otherwise), persist the active list atomically to `runtimePolicy.artifactPlugins` in `runner.json`, and refuse swaps while active jobs hold mounts (`409 CONFLICT`) or on older runners that need `join.sh --upgrade` (`409 CONFLICT`). To prevent remote changes from Control on a locked-down host, set `"lockArtifactPlugins": true` under `runtimePolicy` in `runner.json` (Control and the UI then display **Locked by host** and return `403 FORBIDDEN`).

### Pin weights directly in `runtime.mounts[]`

Declare `provider: machinelearning-models` alongside the Hugging Face `source`, pinned `revision` commit, `files` glob filter, and `sha256` `digest`:

```yaml title="thermite.yaml"
name: quant-bench
mode: hill_climb
repo: https://github.com/org/quant-bench.git
device: cuda
editable_paths:
  - src/quant.cu
runtime:
  image: nvcr.io/nvidia/pytorch:24.10-py3@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
  mounts:
    - artifact: ml/qwen2.5-7b-q4
      target: /models/qwen2.5-7b-q4
      env: MODEL_PATH
      provider: machinelearning-models
      source: "hf:Qwen/Qwen2.5-7B-Instruct-GGUF"
      revision: "a1b2c3d4e5f60123456789abcdef0123456789ab"
      files: ["*Q4_K_M*.gguf", "config.json"]
      digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
build: make quant
run: ./bench --model "$MODEL_PATH" --out {out}/res.json
check: ./check.sh {out}/res.json
score: { metric: tok_s, direction: max }
```

### Manage runner storage mode and weight cache

The plugin supports two per-machine storage targets (configurable in **Compute › Machine Detail** or via `thermite machines set-artifact-storage`):

- **`container_volume`** *(default for `--wall container`)* — stages verified weights into container-managed `thermite-art-*` volumes isolated from the host filesystem.
- **`runner_host`** *(default for `--wall host`)* — caches weights on the runner host and can scan local `$HF_HOME`, Ollama, and configured `scanRoots` directories for existing safetensors/GGUF models.

Manage pinned models and prewarm runners from the **Models** sidebar view (`Setup › ML Models`) or via dynamic plugin CLI commands (`thermite plugin ml.models.list`, `resolve`, `pin`, `prewarm`, `verify`, `scan`, `prune`). By default, the ML artifact cache budget is `200 GiB` (separate from the `40 GiB` OCI runtime image cache) with a `10 GiB` minimum free-disk guard.

## Update a runtime mid-run and prune runner caches

Editing `runtime.*` on an active run is a **Tier 3 (Judge)** edit — Control stages the new image or mounts, bumps `judgeEpoch`, and re-baselines cleanly:

```sh
# Switch an active run to a pinned OCI image digest (Tier 3 edit)
thermite edit <runId> \
  --image ghcr.io/org/cuda-env@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  --confirm-comparability-break

# Reclaim unused runtime images, build caches, or artifacts without disrupting active jobs
thermite machines prune-cache <machineId>
```

You are done when `thermite run thermite.yaml --dry-run` confirms image/artifact readiness on your target machines and Phase 1 preparation completes cleanly at run start.

## Next steps

- [Campaign YAML reference](../reference/campaign-yaml.md) — complete `runtime:` and `build_cache` field schema.
- [Add a runner](add-a-runner.md) — enroll Linux GPU and Apple Silicon machines.
- [ML Models plugin README](../../plugins/machinelearning-models/README.md) — full `ml.models.*` action and settings reference.
- [Security and isolation](../explanation/security-and-isolation.md) — how two-phase container walls and digest pinning protect runners.
