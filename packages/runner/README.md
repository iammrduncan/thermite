# `@thermite/runner`

Hardware-only Thermite worker daemon (`thermite-runner`) that enrolls compute machines, probes local devices, pulls NATS JetStream `JOBS`, fetches target commits over read-only Git HTTP, and runs build/measure commands inside an isolated execution wall.

## Role & boundaries

**Belongs here**

- **Enrollment (`src/join.ts`):** `joinMachine()` (invoked by `thermite join`) runs non-destructive `/v1/health`, `/v1/machines/preflight`, device probes, and active wall `selfTest()` before creating a local Ed25519 NKey (`runner.nk`, `0600`, seed never transmitted) and consuming the single-use join token at `/v1/machines/enroll`.
- **Device plugins (`src/devices/`):** Built-in `device-cpu` (`cpu-0`, core/RAM probe, load-based drain check), `device-cuda` (`nvidia-smi` GPU discovery, `CUDA_VISIBLE_DEVICES`, compute-app and utilization drain checks), and `device-metal` (macOS `sysctl`/`system_profiler` Apple Silicon GPU plus optional `mlx` probe, `MLX_METAL_DEVICE=0`). Parses last-line JSON metrics from job stdout (`parseLastLineMetrics`).
- **Execution walls (`src/wall/container.ts`, `src/runtime.ts`):**
  - `wall-container`: auto-detects `podman` or `docker` and runs jobs with `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, `--pids-limit`, `--memory`, and `--tmpfs=/tmp:rw,noexec,nosuid,size=64m`.
  - `wall-host` (`createWallHostPlugin` / `createHostTestWallPlugin`): runs host commands inside a path-jailed workspace for hosts without container runtimes (e.g., native macOS Metal/MLX).
  - `runActiveWallSelfTest()` runs on daemon boot (refusing startup on failure) and on Control's nonce-signed `self_test` jobs, checking `secret_read`, `state_write`, `sibling_read`, `network_egress`, and `orphan_kill`.
- **Process-group timeout kill (`src/pgid.ts`):** `spawnInProcessGroup()` launches detached POSIX process groups and signals `-pid` (`SIGTERM`, then `SIGKILL` after `killGraceMs`) on timeout or cancellation so orphaned grandchild processes are terminated.
- **Bus & pluggable transports (`src/nats.ts`, `src/runtime.ts`, `src/worker.ts`):** `createNatsRunnerBus()` dials direct NATS TLS first and falls back to WebSocket (`wsFallbackUrl`), or delegates to a `RunnerTransportFactory` loaded by `loadRunnerPluginModule()` when `runner.json` sets `transport.plugin`. If a transport sets `loopbackControlUrl` and `forceControlGitProxy: true`, `resolveJobRepoUrl()` routes `/git/*` fetches through the transport's loopback proxy.
- **Idempotent job execution (`src/worker.ts`, `src/git-fetch.ts`):** Pulls from `JOBS` consumer `runner-<machineId>`, fetches commits via `fetchCommitFromControl()` (shallow detached fetch with per-job Bearer `jobToken`), streams live chunks, persists completed results in `<configDir>/dedup.json` (`0600`, up to `1000` entries), and publishes results with deterministic `jobMsgId`.
- **OS service files (`src/service.ts`):** Generates Linux `systemd` units (`KillMode=control-group`, `NoNewPrivileges=yes`) and macOS `launchd` plists.

**Stays out**

- PostgreSQL access, campaign scheduling, LLM/provider API keys, agent loops, statistical judging, and Web UI serving. Runners never receive model secrets or push to Git remotes.

## Exports & layout

`package.json` exports `.` -> [`src/index.ts`](src/index.ts) and provides the `thermite-runner` binary at [`src/bin.ts`](src/bin.ts).

| Path | Responsibility |
| --- | --- |
| [`src/bin.ts`](src/bin.ts) | Daemon CLI entrypoint (`thermite-runner`, flags/env parsing, `SIGINT`/`SIGTERM` shutdown) |
| [`src/runtime.ts`](src/runtime.ts) | `bootRunnerDaemon()`, config/NKey/CA loading, `createWallHostPlugin()`, dynamic `loadRunnerPluginModule()` |
| [`src/worker.ts`](src/worker.ts) | `createRunnerWorker()`, `runActiveWallSelfTest()`, `resolveJobRepoUrl()`, heartbeats, dedup cache |
| [`src/join.ts`](src/join.ts) | `joinMachine()`, `resolveRunnerWsFallbackUrl()`, `runner.json` & `runner.nk` persistence |
| [`src/nats.ts`](src/nats.ts) | `createNatsRunnerBus()`, `RunnerTransportFactory`, `ActiveRunnerTransport`, TLS-to-WSS fallback |
| [`src/git-fetch.ts`](src/git-fetch.ts) | `fetchCommitFromControl()` (shallow detached fetch using per-job Bearer token) |
| [`src/pgid.ts`](src/pgid.ts) | `spawnInProcessGroup()` (detached POSIX process-group `-pgid` timeout/abort termination) |
| [`src/service.ts`](src/service.ts) | `renderSystemdUnit()`, `renderLaunchdPlist()`, `writeServiceFile()` |
| [`src/devices/`](src/devices/index.ts) | `device-cpu.ts`, `device-cuda.ts`, `device-metal.ts`, `createBuiltinDevicePlugins()` |
| [`src/wall/container.ts`](src/wall/container.ts) | `createWallContainerPlugin()`, `buildContainerArgs()`, `createHostTestWallPlugin()` |

## Running / configuration

Enroll first via `thermite join` (or `joinMachine()`), which creates `<configDir>` (`0700`) containing:

- `runner.json` (`0600`): `machineId`, `controlUrl`, `natsUrl`, optional `wsFallbackUrl`, `wallPlugin`, `wallVersion`, optional `transport` (`{ plugin, mode, config }`)
- `runner.nk` (`0600`): Ed25519 NATS user seed
- `bus-ca.pem` (`0600`, optional): Control bus CA certificate
- `dedup.json` (`0600`, created at runtime): completed job result cache
- `service/`: generated `thermite-runner.service` (Linux) or `com.usethermite.runner.plist` (macOS)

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
| — | `THERMITE_PLUGINS_DIR` | repo `plugins/` / package resolution | Explicit directory for resolving `transport.plugin` runner adapters |

## Testing & checks

Run from the repository root (Node.js `>= 22.19`):

```sh
npm run typecheck
npm --workspace=@thermite/runner run typecheck
node scripts/test.mjs packages/runner/tests/*.test.ts
```

The test suite covers device probes (`devices.test.ts`), enrollment (`join.test.ts`), wall self-tests and `-pgid` kills (`wall-pgid.test.ts`), transport plugin seams (`transport-seam.test.ts`), daemon runtime (`runtime.test.ts`), worker logic (`runner.test.ts`), and end-to-end execution (`e2e-runner.test.ts`).
