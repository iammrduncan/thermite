# `@thermite/runner`

Hardware-only Thermite worker daemon (`thermite-runner`) that enrolls compute machines, probes local devices, prepares declarative campaign runtimes and read-only artifacts, pulls NATS JetStream `JOBS`, fetches target commits over read-only Git HTTP, executes build/measure commands inside an isolated execution wall, and supervises remote Jupyter notebook kernels.

## Role & boundaries

**Belongs here**

- **Enrollment (`src/join.ts`):** `joinMachine()` (invoked by `thermite join`) runs non-destructive `/v1/health`, `/v1/machines/preflight`, device probes, and active wall `selfTest()` before creating a local Ed25519 NKey (`runner.nk`, `0600`, seed never transmitted) and consuming the single-use join token at `/v1/machines/enroll`. Supports repeatable `--artifact-plugin <slug>` / `--no-artifact-plugins` and automatically intersects `machines.enroll` `recommendedArtifactPlugins` with boot-discovered local runner artifact plugins when neither override flag is passed.
- **Device plugins, host probing & CDI passthrough (`src/devices/`):** Built-in `device-cpu` (`cpu-0`, core/RAM probe, load-based drain check), `device-cuda` (`nvidia-smi` GPU & MIG discovery, `CUDA_VISIBLE_DEVICES`, and Container Device Interface probing of `/etc/cdi/nvidia.yaml` / `/var/run/cdi/nvidia.yaml` + `nvidia-ctk cdi list` emitting `nvidia.com/gpu=<idx>` container devices), and `device-metal` (macOS `sysctl`/`system_profiler` Apple Silicon GPU plus optional `mlx` probe, `MLX_METAL_DEVICE=0`). `detectHostHardware()` pairs device probes with `probeHostContainerEngine()` (`podman info` / `docker info`, respecting `THERMITE_ENGINE`) on Linux so hosts report `containerEngine` and default `wallMode` to `"container"` when an engine is reachable (falling back honestly to `"host"` on macOS or container-less hosts). Device plugins return a vendor-neutral `DeviceAllocation` (`{ deviceIds, env, containerDevices, containerGroups, readOnlyMounts, deviceSocketMounts, release }`) passed directly to `WallPlugin`, plus last-line JSON metric parsing (`parseLastLineMetrics`).
- **Declarative `runtime:` two-phase provisioner (`src/runtime-provisioner.ts`):** Separates online environment preparation (`executionRole: "prepare"`) from offline execution (`--network=none`):
  - **Images & Dockerfiles:** Pulls policy-allowed or digest-pinned OCI images (`RunnerRuntimePolicy`: `imagePolicyMode`, `allowedImages`, `allowDockerfileBuild`, `requireDigestPin`) or builds content-addressed `Dockerfile` / `dockerfile_inline` images strictly from immutable `(epochBaseCommitRef, snapshot.dockerfileBytes)` during `prepare` (canonicalizing `rt.dockerfile` and `rt.context` via `fs.realpath` inside the workspace, exempting local `localhost/thermite-rt:<hash16>` tags from remote allowlist/pull checks, and never rebuilding from candidate worker edits) with bounded disk cache eviction (`maxCacheGb`, `minFreeDiskGb`, `machines.prune_runtime_cache`).
  - **Named `:ro` artifact mounts, on-demand hidden mounts & trust-domain build caches:** Discovers installed runner artifact plugins on disk (`discoverInstalledArtifactPlugins` → `availableArtifactProviders`), supports live hot-load/unload via synchronous `artifact_op: "set_artifact_plugins"` with authoritative `runtimePolicy.artifactPlugins` persistence (zero daemon restart; guarded by `lockArtifactPlugins: true` and active-mount checks), and stages pinned datasets/weights via pluggable `RuntimeArtifactProvider` backends (such as `plugins/machinelearning-models`) in either `container_volume` (engine-managed named volumes with zero host-FS writes) or `runner_host` (content-addressed blob store) mode, mounting them read-only under allowlisted container prefixes. `hiddenArtifactMounts` are staged strictly on-demand inside `judge`/`clean_room` jobs using per-provider `artifactPrepTokens` (failing closed with `FORBIDDEN` on raw `kind: "bind"`, non-judge roles, or target collisions with `runtime.mounts`). Build-cache volumes (`prepareBuildCache`) partition by trust domain (`w` for `worker_preview`; `j` for `judge`/`baseline`; forbidden on `prepare`/`clean_room`), verify on-disk `volume inspect` `thermite.cache_domain` labels before mounting, and strip both `cacheMounts` and `buildCache.env` whenever `clean_room` or any hidden input is present. See [Configure runtimes and artifacts](../../docs/how-to/configure-runtimes-and-artifacts.md).
- **Execution walls & honest `selfTest()` (`src/wall/container.ts`, `src/runtime.ts`):**
  - `wall-container`: probes container engine reachability via `podman info` / `docker info` under the active UID (never `--version` alone) and runs jobs offline with `--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit`, `--memory`, `--tmpfs`, CDI `--device` passthrough, and read-only `:ro` artifact mounts (`--read-only` rootfs enforced on all non-CDI containers; CDI GPU jobs use an ephemeral writable overlay so `nvidia-cdi-hook` can initialize).
  - `wall-host` (`createWallHostPlugin` / `createHostTestWallPlugin`): for hosts without container runtimes (such as native macOS Metal/MLX or Docker-only Linux hosts where `thermite-runner` stays out of group `docker`). Reports **honest** `boundary: "app"` proofs (never claiming passing `boundary: "os"` or `network_egress: "blocked"` isolation), emits `UNISOLATED_HOST_WARNING`, scrubs secret-like host environment variables (`SECRET_HOST_ENV_RE`), enforces path jailing plus `-pgid` process-group cleanup, and refuses hidden judge inputs (`hiddenRepo`, `hiddenMounts`/`hiddenArtifactMounts`, `hiddenFiles`) by default unless runner-local `runtimePolicy.allowHostHiddenInputs: true` is set in `runner.json`.
  - `runActiveWallSelfTest()` runs on daemon boot (refusing startup on failure) and on Control's nonce-signed `self_test` jobs, probing `secret_read`, `state_write`, `sibling_read`, `network_egress`, `orphan_kill`, and Git availability.
- **Notebook kernel supervisor (`src/notebooks/`):** Launches and supervises isolated target-machine Jupyter kernels over NATS for Control's bundled `notebooks` plugin (`supervisor.ts`, `bridge-client.ts`, `:ro` Python 5-channel `bridge.py`, `chunker.ts`, and optional domain-allowlisted `egress-proxy.ts` when `allowNotebookEgress` is enabled in `RunnerRuntimePolicy`).
- **Process-group timeout kill (`src/pgid.ts`):** `spawnInProcessGroup()` launches detached POSIX process groups and signals `-pid` (`SIGTERM`, then `SIGKILL` after `killGraceMs`) on timeout or cancellation so orphaned grandchild processes are terminated.
- **Bus & pluggable transports (`src/nats.ts`, `src/runtime.ts`, `src/worker.ts`):** `createNatsRunnerBus()` dials direct NATS TLS first and falls back to WebSocket (`wsFallbackUrl`), or delegates to a `RunnerTransportFactory` loaded by `loadRunnerPluginModule()` when `runner.json` sets `transport.plugin` (e.g., `p2p-webrtc` or `net-wireguard`).
- **Idempotent job execution (`src/worker.ts`, `src/git-fetch.ts`):** Pulls from `JOBS` consumer `runner-<machineId>`, fetches commits via `fetchCommitFromControl()` (shallow detached fetch with per-job Bearer `jobToken` and hardened Git env/flags: `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ATTR_NOSYSTEM=1`, `-c filter.lfs.smudge=`, `-c filter.lfs.process=`, `-c core.autocrlf=false`), streams live chunks, uploads bounded judge-captured attempt artifacts, persists completed results in `<configDir>/dedup.json` (`0600`, up to `1000` entries), and publishes results with deterministic `jobMsgId`.
- **OS service files (`src/service.ts`):** Generates hardened Linux `systemd` units (`KillMode=control-group`, `PrivateTmp=yes`, `ProtectKernelTunables=yes`, `ProtectKernelModules=yes`, optional `EnvironmentFile`, wall-aware `Delegate=yes` under `--wall container` vs. `NoNewPrivileges=yes` under `--wall host`) and macOS `launchd` plists.

**Stays out**

- PostgreSQL access, campaign scheduling, LLM/provider API keys, agent loops, statistical judging, and Web UI serving. Runners never receive model secrets or push to Git remotes.

## Exports & layout

`package.json` exports `.` -> [`src/index.ts`](src/index.ts) and provides the `thermite-runner` binary at [`src/bin.ts`](src/bin.ts).

| Path | Responsibility |
| --- | --- |
| [`src/bin.ts`](src/bin.ts) | Daemon CLI entrypoint (`thermite-runner`, flags/env parsing, `SIGINT`/`SIGTERM` shutdown) |
| [`src/runtime.ts`](src/runtime.ts) | `bootRunnerDaemon()`, config/NKey/CA loading, `createWallHostPlugin()`, dynamic `loadRunnerPluginModule()` |
| [`src/worker.ts`](src/worker.ts) | `createRunnerWorker()`, two-phase `prepare` + job execution, `runActiveWallSelfTest()`, `resolveJobRepoUrl()`, heartbeats, dedup cache |
| [`src/runtime-provisioner.ts`](src/runtime-provisioner.ts) | Declarative `runtime:` OCI pull/Dockerfile build, named `:ro` artifact staging, build cache volumes, and cache pruning |
| [`src/notebooks/`](src/notebooks/index.ts) | Remote Jupyter kernel supervisor (`supervisor.ts`, `bridge-client.ts`, `bridge.py`, `chunker.ts`, `egress-proxy.ts`, `types.ts`) |
| [`src/join.ts`](src/join.ts) | `joinMachine()`, `resolveRunnerWsFallbackUrl()`, `runner.json` & `runner.nk` persistence |
| [`src/nats.ts`](src/nats.ts) | `createNatsRunnerBus()`, `RunnerTransportFactory`, `ActiveRunnerTransport`, notebook bus subjects, TLS-to-WSS fallback |
| [`src/git-fetch.ts`](src/git-fetch.ts) | `fetchCommitFromControl()` (shallow detached fetch using per-job Bearer token) |
| [`src/pgid.ts`](src/pgid.ts) | `spawnInProcessGroup()` (detached POSIX process-group `-pgid` timeout/abort termination) |
| [`src/service.ts`](src/service.ts) | `renderSystemdUnit()`, `renderLaunchdPlist()`, `writeServiceFile()` |
| [`src/version.ts`](src/version.ts) | Runner build version and compatibility metadata reported in heartbeats and enrollment |
| [`src/devices/`](src/devices/index.ts) | `device-cpu.ts`, `device-cuda.ts` (with CDI checks), `device-metal.ts`, `tracker.ts`, `createBuiltinDevicePlugins()`, `probeHostContainerEngine()`, `detectHostHardware()` |
| [`src/wall/`](src/wall/index.ts) | `createWallContainerPlugin()`, `buildContainerArgs()`, CDI/mount/step-session handling, honest `createHostTestWallPlugin()` (`src/wall/container.ts`) |

## Running / configuration

Enroll first via `thermite join` (or `join.sh`; see [Add a runner](../../docs/how-to/add-a-runner.md)), which creates `<configDir>` (`0700`) containing `runner.json` (`0600`), `runner.nk` (`0600`), optional `bus-ca.pem` (`0600`), runtime `dedup.json`, and generated `service/` unit files.

```sh
# Start the enrolled runner daemon (from the repository root)
npm run runner -- --config-dir ~/.config/thermite/runner
```

| CLI flag | Environment variable | Default | Purpose |
| --- | --- | --- | --- |
| `--config-dir <path>` | `THERMITE_RUNNER_CONFIG_DIR` or `THERMITE_RUNNER_DIR` | `~/.config/thermite/runner` | Directory holding `runner.json`, `runner.nk`, `bus-ca.pem`, `dedup.json` |
| `--work-dir <path>` | `THERMITE_RUNNER_WORK_DIR` | `<configDir>/work` | Ephemeral per-job workspace and scratch root |
| `--wall <mode>` | `THERMITE_RUNNER_WALL` | `runner.json` `wallPlugin` (`wall-container`) | Execution wall override: `container` or `host` |
| `--heartbeat-ms <ms>` | `THERMITE_RUNNER_HEARTBEAT_MS` | `5000` (min `100`) | Heartbeat publish interval in milliseconds |
| — | `THERMITE_NATS_PREFER_WS` | *(unset)* | Set to `1` to connect via `wsFallbackUrl` before trying direct NATS TLS |
| — | `THERMITE_WS_FALLBACK_URL` | *(from `runner.json`)* | Optional `ws://` / `wss://` WebSocket fallback override |
| — | `THERMITE_PLUGINS_DIR` | repo `plugins/` / package resolution | Explicit directory for resolving runner transport/device/artifact plugin adapters |

See [Configuration and environment variables](../../docs/reference/configuration-and-env.md) for all runner policy fields.

## Testing & checks

Run from the repository root (Node.js `>= 22.19`):

```sh
npm run typecheck
npm --workspace=@thermite/runner run typecheck
node scripts/test.mjs packages/runner/tests/*.test.ts
```

The test suite covers device probes & CDI (`devices.test.ts`, `device-wall-steps.test.ts`, `p2-fractional-runner.test.ts`), enrollment & Git preflight (`join.test.ts`, `git-fetch.test.ts`, `git-preflight.test.ts`), runtime provisioner & artifact/build-cache staging (`runtime-provisioner.test.ts`, `artifact-staging.test.ts`, `p1-build-cache-hidden-reuse.test.ts`, `attempt-artifacts-hidden-files.test.ts`), adversarial wall/cache/hidden-input boundaries (`wall-boundaries.test.ts`, plus opt-in `THERMITE_LIVE_WALL_TESTS=1` `live-wall-conformance.test.ts`), notebook kernel supervision (`notebooks-runner.test.ts`), wall self-tests and `-pgid` kills (`wall-pgid.test.ts`), transport plugin seams (`transport-seam.test.ts`), version upgrades (`version-upgrade.test.ts`), daemon runtime (`runtime.test.ts`), worker logic (`runner.test.ts`, `worker.test.ts`), and end-to-end execution (`e2e-runner.test.ts`).
