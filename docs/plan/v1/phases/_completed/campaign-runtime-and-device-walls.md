# Campaign Runtime Environments, Device-Plugin-Driven Walls & Shared-Workspace Goals

**Track:** `Phase / Architecture`  
**Status:** `Completed & Verified (2026-12-09)` *(Built 2026-12-05; deployed & archived 2026-12-09)*  
**Intake (Gate 1):** Field GPU campaign runs (`2026-12-04`) · GitHub Issue `#TBD` *(link before Gate 6 merge per [`process.md`](../../process.md))* · Requirements `REQ-067`–`REQ-071` *(drafted in §3.6 below for [`requirements.md`](../../requirements.md); `requirements.md` currently ends at `REQ-064` after [`campaign-run-home.md`](campaign-run-home.md), and sibling phase doc [`feedback-20261204.md`](feedback-20261204.md) reserves `REQ-065`–`REQ-066`)* · Wave / Goal `v1.0 / Post-MVP Core`  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/_completed/campaign-runtime-and-device-walls.html`](../../mockups/_completed/campaign-runtime-and-device-walls.html) *(interactive offline Magnesium mockup at `1440×900` & `390×844` in Light & Dark covering 5 scenarios: 1. Compute device-plugin readiness & recovery, 2. Campaigns › New mode-contract runtime & bootstrap toggle, 3. Bootstrap Confirmation with editable Teacher-proposed Dockerfile, 4. Run Provisioning blocking setup → active warm-cache RunView, and 5. Run Config Sheet Tier 3 runtime edit)* · **LOC bound:** `<= 1,850` prod LOC (`core <= 340`, `runner <= 540`, `control <= 420`, `plugins/device-{rocm,vulkan} <= 90`, `cli <= 45`, `ui <= 370`, `join.sh <= 40`, `design-system = 0`; est. `~1,775`) + `<= 1,250` test LOC (est. `~1,020`) *(excluding regenerated `docs/reference/api-mcp-cli.md` and governance docs)*

- **One-command machine join, dynamic per-campaign runtimes:** A user runs `join.sh` once to install only generic host prerequisites (`git`, `podman`, NVIDIA CDI / udev hooks when GPUs are present, `thermite-runner`); the same machine then runs heterogeneous campaigns (CUDA/Zig, ROCm/PyTorch, ESP32 firmware, CPU/Rust) by declaring `device:` + `runtime:` in `campaign.yaml` (authored manually, or proposed by Teacher via `runtime.bootstrap: true` + optional `runtime.guidance` and confirmed in `BootstrapView` / `runs.confirm_bootstrap` before launch), with Control → Runner provisioning and digest-caching each runtime dynamically.
- **Vendor-neutral Plugin SDK & mode runtime contracts (zero `if (mode === "research")` hacks):** `CampaignPlugin` declares `runtimeRequirements: ModeRuntimeRequirements` (`devicePolicy`, `wallPolicy`, `supportsRuntimeConfig`, `supportsBootstrapRuntime`), `DevicePlugin.allocate()` supplies vendor-neutral container passthrough (`containerDevices`, `containerGroups`, `readOnlyMounts?`) alongside optional `selfTest?()` and `runtimeHints?`, and `PluginApi` gains optional `registerRuntimeArtifactProvider()`. Image pulls and Judge-snapshotted `Dockerfile` / `dockerfile_inline` builds happen in a separate zero-secret online `prepare_runtime` phase, while every candidate build, check, measurement, and Judge evaluation still executes strictly offline (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`) against the pinned `sha256` digest and runner-registered read-only artifacts.
- **API / MCP first, UI strictly on top, single-build shared-workspace Goal mode:** All `CORE_ACTIONS` contracts (`campaigns.validate`, `campaigns.dry_run`, `runs.confirm_bootstrap`, `runs.get_campaign`, `runs.update_campaign`, `machines.list`/`get`, `machines.prune_runtime_cache`) ship with full REST + MCP + `ThermiteClient` + CLI parity in **M1** before **M2** (Runner/Control execution) and **M3** (UI strictly on top via `ThermiteClient`). Goal attempts run `manifest.build` and `manifest.check` once into a shared attempt workspace before executing goals `1..N` sequentially, with `0` new SQL migrations and `0` additional phase-local design-system primitives.

**What prompted this:** Multi-goal GPU campaigns on newly enrolled Linux container-wall runners exposed an architectural gap immediately behind the parallel P0 bug fixes (`git` prerequisite, degraded-machine recovery, and `runGoalAttempt` infra-crash short-circuit):
> Enrolling a machine via `join.sh` should require zero per-campaign host snowflake setup. After one baseline join (`git`, `podman`, CDI/udev hooks, `thermite-runner`), the same runner should execute CUDA/Zig, ROCm/PyTorch, ESP32 firmware, or CPU/Rust campaigns dynamically from `campaign.yaml` — with device plugins driving container passthrough and readiness proofs, two-phase prepare/offline execution preserving the `--network=none` wall, and multi-goal runs building once into a shared attempt workspace instead of rebuilding N times in throwaway directories.

---

## 0. Core or plugin (Gate 3)

**Placement:** `Core Contracts + Runner Provisioner + Device Plugins` — satisfies all three Core rules in [`README.md`](../../README.md) §1 and [`decisions.md`](../../decisions.md) §1:
1. **Every run needs it:** Every containerized campaign needs declarative `runtime:` specs, two-phase prepare/offline execution, sane container resource limits (`tmpfsMb`, `maxProcs`), and Tier 3 comparability tracking; every multi-goal run needs single-build shared-workspace execution so `build`, `check`, and cross-goal receipts work reliably.
2. **Plugins plug into it:** `DevicePlugin` (`device-cuda`, `device-cpu`, `device-metal` in Runner; optional `plugins/device-rocm`, `plugins/device-vulkan`, and future community plugins like `device-esp32`) drives container device/group passthrough (`containerDevices`, `containerGroups`) and wall-readiness probes (`selfTest?`) through narrow additive interfaces. Core `wall-container` and Control **never import or name any vendor device plugin**.
3. **Thermite needs it to run:** `join.sh` baseline provisioning, runner OCI image-cache GC (`machines.prune_runtime_cache`), and runner-local named read-only artifact registries (`runner.json` `artifacts`) are foundational runner lifecycle responsibilities.

- **Smallest `PluginApi` & core contract hooks needed (100% additive, `0` breaking changes):**
  - `CampaignPlugin` (`packages/core/src/plugin/types.ts:73-75`, registered via existing `PluginApi.registerCampaign`): add optional `runtimeRequirements?: ModeRuntimeRequirements` (`{ devicePolicy: "none" | "optional" | "required", wallPolicy: "none" | "optional" | "required", supportsRuntimeConfig: boolean, supportsBootstrapRuntime?: boolean, description?: string }`), paired with Sans-I/O `resolveModeRuntimeRequirements(mode, plugin)` so Control, `campaigns.validate`, `campaigns.dry_run`, and UI never hardcode `mode === "research"` and future mode plugins declare their own device/wall/runtime policies cleanly.
  - `DeviceAllocation` (`packages/core/src/plugin/types.ts:36`): add optional `containerDevices?: readonly string[]`, `containerGroups?: readonly string[]`, and `readOnlyMounts?: readonly ReadOnlyMount[]`.
  - `DevicePlugin` (`packages/core/src/plugin/types.ts:50-52`, registered via existing `PluginApi.registerDevice`): add optional `selfTest?(ctx: DeviceSelfTestContext): Promise<DeviceSelfTestReport>` and optional `runtimeHints?: DeviceRuntimeHints` (base image/limit suggestions for bootstrap and UI without hardcoding vendor strings in Core).
  - `PluginApi` (`packages/core/src/plugin/types.ts:87-105` & `packages/core/src/plugin/host.ts:191-251`): preserve all existing registration hooks (`registerDevice`, `registerWall`, `registerCampaign`, `registerCompute`, `registerHarness`, `registerJudge`, `registerActions`, `route`, `socket`) and add optional `registerRuntimeArtifactProvider(p: RuntimeArtifactProvider): void` so future storage/model-registry plugins can resolve logical read-only artifacts alongside local `runner.json` `artifacts`.
  - `ZoneSpec` (`packages/core/src/plugin/wall.ts:7-9`): add optional `image?: string`, `devices?: readonly string[]`, `groups?: readonly string[]`, `tmpfsMb?: number`, `tmpfsExec?: boolean`, `envAllowlist?: readonly string[]`, and widen `readOnlyMounts?: readonly ReadOnlyMount[]` (`string | { readonly source: string; readonly target: string }`, backwards-compatible with `string[]`).
  - `CampaignManifestSchema` (`packages/core/src/campaign/yaml.ts`): add optional `runtime?: CampaignRuntimeSpec` (supporting manual `image` / `dockerfile` / `dockerfile_inline` OR `bootstrap: true` + optional `guidance`).
  - **Compatibility:** 100% additive and non-breaking — `packages/core/src/plugin/plugin-breaks.json` (`breaks: []`) requires **zero** break rules; existing campaign, device, and wall plugins compile and run unchanged; plugins adopting these hooks target `minThermite: "1.0.0"`.
- **Idle cost when disabled/uninstalled:** Optional hardware plugins (`plugins/device-rocm`, `plugins/device-vulkan`, future `device-esp32`) cost `0` processes, `0` timers, `0` DB tables, `0` network sockets, and `0 KB` UI bundle when disabled or uninstalled. Campaigns that omit `runtime:` incur `0` image builds, `0` extra mounts, and `0` runtime cache overhead beyond the runner's default container image.

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite today — verified codebase audit

All findings and line numbers below were verified directly against branch `v1` (`thermite@1.0.0-alpha.0`, post-`edit-existing-run` & `campaign-run-home`):

1. **`DevicePlugin` → `WallPlugin` seam cannot pass hardware devices, groups, or readiness probes:**
   - `packages/core/src/plugin/types.ts:36` defines `Alloc = { deviceIds: Strs; env: StrMap; release(): P<void> }` — device plugins can only pass environment variables (`CUDA_VISIBLE_DEVICES`, `HIP_VISIBLE_DEVICES`, `MESA_VK_DEVICE_SELECT`, `MLX_METAL_DEVICE`) and have no way to declare container device mounts or supplemental groups.
   - `packages/core/src/plugin/types.ts:50-52` defines `DevicePlugin` with `probe`, `allocate`, `checkDrained`, and `measure`, with no optional `selfTest(ctx)` hook to verify host/wall compatibility (e.g., checking `/etc/cdi/nvidia.yaml` when `device-cuda` runs under `wall-container`, or `/dev/kfd` + `video`/`render` groups for `device-rocm`).
   - `packages/core/src/plugin/wall.ts:5-9` defines `ZoneSpec` with `runId`, `laneId`, `workspaceDir`, `scratchDir`, `readOnlyMounts?: string[]`, `proxySocketOrUrl?`, and `limits: { memoryMb, diskMb, cpuCores?, maxProcs?, timeoutMs? }` — omitting `image`, `devices`, `groups`, `tmpfsMb`, `tmpfsExec`, and `envAllowlist`.
   - `packages/runner/src/devices/device-cuda.ts:45-53`, `plugins/device-rocm/src/index.ts:459-488`, and `plugins/device-vulkan/src/index.ts:389-418` all allocate devices cleanly and set vendor env vars, but emit zero container device flags.
   - `packages/runner/src/runtime.ts:210` loads only `createBuiltinDevicePlugins()` (`cpu`, `cuda`, `metal`); external device plugins (`plugins/device-rocm`, `plugins/device-vulkan`, future `device-esp32`) are not yet dynamically loaded by the runner daemon (`loadRunnerPluginModule` at `:118-140` loads transport plugins only).

2. **`wall-container` and `worker.ts` hardcode `alpine:3.20`, low limits, and zero device/mount/env routing:**
   - `packages/runner/src/runtime.ts:187` invokes `createWallContainerPlugin()` with zero options.
   - `packages/runner/src/wall/container.ts:179` hardcodes `image = "docker.io/library/alpine:3.20"` (`8.1 MB`), which has no compilers, no CUDA/ROCm user-space libraries, and no Python/Zig/Rust toolchains.
   - `packages/runner/src/wall/container.ts:48-64` (`buildContainerArgs`) emits `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`, hardcodes `--tmpfs=/tmp:rw,noexec,nosuid,size=64m` (`:60`), maps `readOnlyMounts` 1:1 (`${ro}:${ro}:ro` at `:61` — leaking host path layout and preventing logical target mapping), and **never emits `--device` or `--group-add`**, even though `join.sh:606-612` already generates `/etc/cdi/nvidia.yaml` via `nvidia-ctk cdi generate`.
   - `packages/runner/src/worker.ts:202-220` (`allocDevices`) collects only `env` and `release`; `:263` overrides `maxProcs` to **`64`** (far below typical parallel C++/CUDA/Rust/Zig/PyTorch build needs); `:265` calls `wall.createZone({ runId, laneId, workspaceDir, scratchDir, limits })` without `image`, `devices`, `groups`, `tmpfsMb`, `readOnlyMounts`, or `envAllowlist`.
   - `packages/runner/src/wall/container.ts:10,31-38` (`scrubHostEnv`) forwards only `PATH`, `LANG`, `LC_ALL`, `TERM` on `--wall host`, with no safe allowlist mechanism for non-secret host toolchain or dataset paths.

3. **Campaign YAML, Tier 3 diffing, and Teacher bootstrap have no declarative `runtime:` block:**
   - `packages/core/src/campaign/yaml.ts:375-398` (`CampaignManifestSchema`) has `device` and `limits`, but no `runtime:` section for OCI image, repo `Dockerfile`, `tmpfsMb`, `maxProcs`, named read-only artifact mounts, or non-secret campaign `env`.
   - `packages/core/src/campaign/diff.ts:54-74,107-128` (`canonicalizeJudgeContract`, `RULES`) classifies `device` (except `research`) and raw `env` as Tier 3 (`judge`), but has no `runtime.*` rules. `packages/core/src/campaign/patch.ts:27-56` (`RENDER_ORDER`) does not render or patch `runtime:`.
   - `packages/control/src/engine/bootstrap.ts:148-265` (`ProposedRaw`, `renderBootstrappedCampaignYaml`) cannot propose `runtime:` even when the inspected repository already contains a `Dockerfile`, `.zig-version`, `Cargo.toml`, `pyproject.toml`, or `platformio.ini`.
   - `packages/control/src/bus/control-bus.ts:25-40` and `packages/runner/src/nats.ts:11-24` (`JobDispatchPayload` / `RunnerJobDispatch`) carry no `runtime` spec or multi-step goal descriptor.

4. **Multi-goal mode rebuilds N times, skips `manifest.check`, and destroys cross-goal workspaces (P1 flaw):**
   - `packages/control/src/runtime.ts:581-590` (`buildJobCommand`): whenever `ctx.command` is set (every goal job), it runs `set -e; ${buildCmd} && ${ctx.command}` — **rebuilding the entire native project N times per attempt** and **never executing `manifest.check`** (which runs only in the hill-climb branch at `:620`).
   - `packages/control/src/engine/scheduler.ts:1155-1189` (`runGoalAttempt`) dispatches `N` separate `execJob` calls in a `for (const g of req.goals)` loop.
   - `packages/runner/src/worker.ts:226,300` creates a fresh random `jobDir` for every job and `rm -rf`s it in `finally`. Consequently, a multi-goal campaign where goals `1..4` emit JSON benchmark receipts and goal `5` verifies those receipts can **never** see outputs written by earlier goals.
   - *(Boundary note: the parallel `Fix` track handles immediate P0 defects — `git` installation/probe in `join.sh` & `selfTest()`, `machines.reverify` clearing `degraded`, `execJob` phantom-dispatch guard, `runGoalAttempt` `crash_infra` short-circuit, and surfacing redacted `r.error`. This phase builds cleanly on top of those P0 fixes without duplicating them.)*

5. **Hardcoded `mode === "research"` branches instead of Plugin SDK mode requirements:**
   - `packages/core/src/plugin/types.ts:73-75` defines `CampaignPlugin` with `mode`, `label`, `hasRepository?`, and `summarizeRun()`, but no `runtimeRequirements` contract declaring whether a mode needs devices, walls, or runtime configuration.
   - As a result, Control (`packages/control/src/door/handlers.ts:1043,1203,1407,3123`, `resources.ts:427`, `runtime.ts:1712`) and UI (`packages/ui/src/app/CampaignsView.tsx:216,222,331,346,376,662,943`, `campaign-draft.ts:540,668`) scatter hardcoded `mode === "research"` / `mode !== "research"` checks that break down for future campaign mode plugins (e.g. a device-free literature/benchmark-analysis mode or a mandatory-GPU hardware mode).

6. **UI & Bootstrap blind spots across Compute, Campaigns, Bootstrap Confirmation, and Run Config Sheet:**
   - `packages/ui/src/app/ComputeView.tsx` displays `wallPlugin` and `wallPassed`, but cannot display per-device-plugin readiness probes (e.g. `CDI ready · driver 580.178`, `/dev/kfd`), registered runner artifacts, or runtime image-cache usage/pruning.
   - `packages/ui/src/app/CampaignsView.tsx` (`:43-66`), `CampaignFields.tsx`, `BootstrapView.tsx`, and `RunConfigSheet.tsx` have no **Runtime Environment** editor inside `Advanced` (default-on `Let bootstrap choose runtime` + optional guidance, or manual override with empty `Inline Dockerfile`), no mode-switchable editable proposed Dockerfile on `BootstrapView` before `Confirm & start run`, no named artifact mount picker populated from matched machines, and no Tier 3 diff summary for `runtime.*`.
   - `runs.confirm_bootstrap` (`packages/core/src/api/actions.ts:526-531`, `packages/control/src/door/handlers.ts:2318-2370`) only accepts raw `yaml` or a narrow `patch.models` override, with no structured `runtime` confirmation/override contract for MCP agents and CLI scripts.

### 1.2 Prior art surveyed (public docs & specs only; zero code copied)

| Work | By | Licence | Pattern studied & how Thermite adapts it |
| --- | --- | --- | --- |
| [Container Device Interface (CDI)](https://github.com/cncf-tags/container-device-interface) & [NVIDIA Container Toolkit](https://github.com/NVIDIA/nvidia-container-toolkit) | CNCF TAG Runtime; NVIDIA | Apache-2.0 each | Vendor-neutral `vendor.com/class=device` injection (`nvidia.com/gpu=0`) decoupling container engines from driver libraries; informs `DeviceAllocation.containerDevices` and `device-cuda`'s CDI spec probe (`/etc/cdi/nvidia.yaml` / `/var/run/cdi/nvidia.yaml`). |
| [Kubernetes Device Plugins & Dynamic Resource Allocation (DRA)](https://github.com/kubernetes/kubernetes) | Kubernetes authors (CNCF) | Apache-2.0 | Device plugin `AllocateResponse` returning `{ envs, devices, mounts }` to the container runtime; directly shapes Thermite's `DeviceAllocation` returning `{ deviceIds, env, containerDevices, containerGroups, release }` to `WallPlugin`. |
| [Podman](https://github.com/containers/podman) (CDI & rootless isolation) | Podman / Containers contributors | Apache-2.0 | `--device nvidia.com/gpu=<idx>`, `--group-add`, `--network=none`, `--read-only`, `--tmpfs`, `podman build` layer caching, and `podman image prune` GC without a privileged root daemon. |
| [GitLab Runner Docker Executor](https://gitlab.com/gitlab-org/gitlab-runner) & [Buildkite Docker Plugin](https://github.com/buildkite-plugins/docker-buildkite-plugin) | GitLab; Buildkite | MIT each | Declarative per-job `image:` + read-only mounts + runner-local `allowedImages` policy + explicit pull/prepare phase separated from offline/isolated job execution. |
| [Development Containers Specification](https://github.com/devcontainers/spec), [Modal Images](https://github.com/modal-labs/modal-client), & [Nix](https://github.com/NixOS/nix) | Dev Containers / Microsoft; Modal Labs; NixOS Foundation | CC BY 4.0 (`devcontainers/spec`); Apache-2.0 (`modal-client`, already in `CREDITS.md`); LGPL-2.1 (`Nix`) | Content-addressed digest-cached runtime assembly (`image` or repo `Dockerfile` keyed by `sha256(dockerfile + contextDigest + buildArgs)`) separating environment build from reproducible offline execution. |
| [Espressif ESP-IDF](https://github.com/espressif/esp-idf) & [PlatformIO Core](https://github.com/platformio/platformio-core) | Espressif Systems; PlatformIO Labs | Apache-2.0 each | Containerized embedded firmware toolchains + USB-UART serial passthrough (`--device /dev/ttyUSB0 --group-add dialout`), validating that `DevicePlugin` → `WallPlugin` generalizes beyond GPUs to hardware-in-the-loop benches. |

- **`CREDITS.md` update plan (Gate 6, same commit):** Add a concise `### Thermite v1 Campaign Runtime Environments & Device-Plugin Walls (Prior Art Studied)` table in [`CREDITS.md`](../../../../../CREDITS.md) crediting CDI, NVIDIA Container Toolkit, Kubernetes Device Plugins/DRA, Podman, GitLab Runner, Buildkite Docker Plugin, Dev Containers Spec, Nix, ESP-IDF, and PlatformIO Core (reusing the existing `Modal` entry). **Zero new runtime npm dependencies** are added (`node:crypto`, `node:fs/promises`, `zod`, and host `podman`/`docker` CLIs via `spawnInProcessGroup` suffice).

### 1.3 Observed measurements & what has NOT been tested yet

- **Observed facts from existing codebase and field runs:**
  - `wall-container` default `docker.io/library/alpine:3.20` is `8.1 MB` and passes existing `secret_read`/`state_write`/`sibling_read`/`network_egress`/`orphan_kill` probes in `< 1s` once cached, but cannot compile or run native/GPU workloads.
  - `worker.ts:263` defaults `--pids-limit` to `64` and `container.ts:60` hardcodes `--tmpfs=/tmp:rw,noexec,nosuid,size=64m` — both fail immediately on multi-threaded native compilers (`cargo`, `zig build`, `nvcc`, `ninja`) and ML frameworks.
  - Sequential multi-goal runs (`N = 5` or `6` goals) currently trigger `N` redundant `git fetch` + `manifest.build` invocations and `0` `manifest.check` invocations per attempt.
- **Explicitly NOT tested yet (Gate 6 pre-build empirical verification required on real Linux GPU hardware):**
  - Cold pull vs. warm digest-hit latency of multi-GB CUDA/Zig and ROCm/PyTorch OCI images under Podman rootless and rootful modes.
  - Rootless Podman `--group-add` UID/GID mapping behavior for `/dev/kfd`, `/dev/dri/renderD*`, and `/dev/ttyUSB0` (`video`, `render`, `dialout`).
  - `podman build --network=host` vs. default bridge network during `prepare_runtime` inside firewalled/rootless environments, and concurrent-job locking during `podman image prune` GC.
  - Real `nvidia-ctk cdi generate` + `podman run --device nvidia.com/gpu=0 --network=none` proof on a multi-GPU host verifying that device `cuda-0` is visible while `cuda-1` is invisible inside the container.

---

## 2. Key takeaways

1. **Strict Two-Phase Prepare vs. Offline Execute (Non-Negotiable Security Boundary):**
   Every job splits into two physically separate phases on the runner:
   - **Phase 1 (`prepare_runtime`, online, zero secrets, zero devices):** Resolves `runtime.image` (`podman pull` / digest inspect) OR builds `runtime.dockerfile` / `runtime.dockerfile_inline` from the **epoch's immutable Judge-snapshotted Dockerfile** (never an agent-edited copy) using a content-addressed cache key `sha256(dockerfileBytes + buildContextDigest + sortedBuildArgs + targetArch)`. It has **zero** access to Control secrets, `runner.nk`, Judge hidden cases, or allocated hardware devices. It outputs an immutable `sha256` OCI image digest (`resolvedImageDigest`).
   - **Phase 2 (`execute`, strictly offline, device-scoped):** Runs `wall-container` against `@sha256:<resolvedImageDigest>` with `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`, allocated `containerDevices`/`containerGroups`, `tmpfsMb`/`maxProcs`, and runner-registered `:ro` artifact mounts. Neither candidate workers nor measurements ever gain network egress.
2. **Device Plugins Own Hardware Passthrough & Readiness — Core Stays Vendor-Agnostic:**
   `wall-container` never hardcodes `nvidia`, `kfd`, `dri`, or `ttyUSB`. It consumes generic `ZoneSpec.{devices, groups}` supplied by `DevicePlugin.allocate()`, and `runActiveWallSelfTest` aggregates optional `DevicePlugin.selfTest(ctx)` results alongside wall isolation probes. Adding `device-esp32` or a future NPU plugin requires `0` edits to `wall-container` or Control.
3. **Named Runner Artifact Registry Eliminates Arbitrary Host Path Mounts:**
   Campaign YAML never contains raw host filesystem paths (preventing path traversal or mounting `/etc` or `/var/lib/thermite/runner`). Runners register logical read-only artifact aliases locally (`runner.json` `artifacts: { "models/llama-3": "/srv/artifacts/llama-3" }`), advertise only logical metadata (`name`, `kind`, `sizeBytes`, `available`) to Control, and enforce `realpath` + `:ro` bind-mount confinement under validated container prefixes (`/artifacts/`, `/models/`, `/data/`).
4. **Judge-Wall Protection for Repo & Inline `Dockerfile`s:**
   Because `prepare_runtime` runs `podman build` with network access, allowing a worker agent to edit `runtime.dockerfile` or mutate `runtime.dockerfile_inline` would create a network-exfiltration bypass. `campaigns.validate` and `matchesEditablePaths` automatically block `runtime.dockerfile` from worker edits; `runtime.dockerfile_inline` (proposed by Bootstrap Teacher for combo-toolchain repos lacking a `Dockerfile`, reviewed & confirmed by the owner on `BootstrapView` before any build runs) lives strictly inside the run's campaign YAML and `createJudgeSnapshot` (`0444`, outside worker worktrees). Changing either requires an explicit Tier 3 (`runs:edit_judge`) edit.
5. **Single-Build, Shared-Attempt Workspace for Multi-Goal Mode:**
   Dispatching a multi-goal attempt as one attempt-scoped multi-step job (`steps: [build?, check?, goal_1, ..., goal_N]`) inside a single workspace (`/workspace` + `$THERMITE_ATTEMPT_ARTIFACTS=/workspace/.thermite-artifacts`) and single device lease eliminates N× native rebuilds, restores `manifest.check`, enables downstream receipt verification goals, streams live per-step output, and cleans up atomically in one `finally` block.
6. **`runtime.*` Is Tier 3 (`runs:edit_judge`) & Digest-Stamped in Provenance:**
   Changing the execution image, `Dockerfile`, mounts, limits, or campaign `env` alters the experimental environment. All `runtime.*` fields therefore enter `canonicalizeJudgeContract`, classify as Tier 3 (`judge`) in `classifyCampaignDiff`, require `runs:edit_judge` + `confirmComparabilityBreak` when attempts exist, bump `judgeEpoch`, and stamp `runtimeImageDigest` on job/attempt records with `0` new SQL migrations.
7. **Plugin SDK Mode Contracts & API/MCP-First Build Order:**
   - **Zero hardcoded `mode === "research"` branches:** Built-in modes and future `CampaignPlugin`s declare `ModeRuntimeRequirements` (`devicePolicy`, `wallPolicy`, `supportsRuntimeConfig`, `supportsBootstrapRuntime`), which Control returns from `campaigns.validate` / `campaigns.dry_run` and UI/CLI consume dynamically.
   - **Real Bootstrap ↔ Inline Dockerfile UX (Simple Default, Zero Top-Level Clutter):** On **Campaigns › New**, **Runtime Environment** lives inside the collapsed **`Advanced (build, metrics, runtime & guards)`** fold (never adding a top-level section to simple mode), with **`Let bootstrap choose runtime`** (`runtime.bootstrap: true`, allowing Teacher to pick freely among Default, OCI image, Repo Dockerfile, or Inline Dockerfile + limits/mounts, with optional `runtime.guidance`) **ON by default** (`Runtime: Auto (Bootstrap)` summary). Unchecking it switches to manual override (where `Inline Dockerfile` starts **empty** for manual authoring, never fake pre-filled code). **Bootstrap Confirmation (`BootstrapView` / `runs.confirm_bootstrap`)** shows Teacher's chosen mode and full editable Dockerfile — with the ability to switch between `Default | OCI image | Repo Dockerfile | Inline Dockerfile` or edit before launch into `Preparing runtime`.
   - **API / MCP first, UI strictly on top:** Every contract ships and is verified across `CORE_ACTIONS` (REST, MCP, `ThermiteClient`, CLI) in **M1** before Runner/Control runtime execution (**M2**) and thin UI views (**M3**).

---

## 3. Contract, UX & implementation

### 3.1 Declarative `campaign.yaml` `runtime:` Schema (Sans-I/O `@thermite/core/campaign`)

`runtime:` is **optional** so minimal 7–12 line manifests (`REQ-003`) stay unchanged. All validation lives purely in `packages/core/src/campaign/yaml.ts` (`zod`-only, zero I/O):

```yaml
name: kernel-bench-v1
mode: goal
repo: https://github.com/acme/kernel-bench
device: cuda
runtime:
  image: ghcr.io/acme/cuda12.9-zig0.17@sha256:4f8a...   # OR dockerfile: .thermite/Dockerfile OR dockerfile_inline: |
  tmpfs_mb: 1024          # default 512 (range 64..16384)
  tmpfs_exec: false       # default false; opt-in for compilers/JITs executing from /tmp
  max_procs: 1024         # default 1024 (range 64..8192)
  mounts:
    - artifact: models/llama-3
      target: /models/llama-3
      env: MODEL_PATH
    - artifact: datasets/bench-manifest
      target: /data/manifest.json
      env: BENCH_MANIFEST
  env:
    OPTIMIZE_ARCH: sm_70
build: zig build -Doptimize=fast
check: zig build test
goals:
  - { id: smoke, run: "python3 bench.py smoke --out $THERMITE_ATTEMPT_ARTIFACTS/smoke.json" }
  - { id: verify, run: "python3 bench.py verify --dir $THERMITE_ATTEMPT_ARTIFACTS", review: true }
```

**Schema & validation invariants (`CampaignRuntimeSchema` in `packages/core/src/campaign/yaml.ts`):**
- `image`, `dockerfile`, and `dockerfile_inline` (`dockerfileInline`) are **mutually exclusive** (at most one may be set; Zod `.refine` rejects setting more than one).
- `bootstrap` (`boolean`, default `true` when bootstrapping a campaign without an explicit `image`/`dockerfile`/`dockerfile_inline`, `false` once resolved): when `runtime.bootstrap: true` is active, Teacher bootstrap inspects the repository and matched machine device/artifact capabilities (guided by optional `runtime.guidance`, e.g. `"CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11"`) and chooses freely among **any** runtime mode (`default` runner container, `image`, `dockerfile`, or `dockerfile_inline`, plus `tmpfs_mb`/`max_procs`/`mounts`), presenting its selection in `BootstrapView` / `runs.confirm_bootstrap` where the owner (or MCP agent) can inspect, edit, or switch runtime modes before any container build runs. `runtime.guidance` (`string`, optional, max `2_000` chars) requires `runtime.bootstrap: true`; confirmed executable manifests carry the concrete resolved runtime (never an unresolved `bootstrap: true` stub).
- `image`: validated OCI reference regex (`^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9_.-]+)?(?:@sha256:[a-f0-9]{64})?$`, max `256` chars; rejects whitespace, shell metacharacters, or leading `-`). `campaigns.dry_run` emits a non-blocking warning when an image tag omits `@sha256:...` (unpinned tag may drift across machines).
- `dockerfile` & `context`: repo-relative paths only (no leading `/`, no `..`, no `.git`/`.thermite` traversal); `context` defaults to `"."` and is allowed only when `dockerfile` or `dockerfile_inline` is set.
- `dockerfile_inline` (`dockerfileInline`): multiline Dockerfile string bounded `<= 16 KiB` (`16_384` UTF-8 bytes), non-empty and containing at least one `FROM ` instruction; authored manually (starting **empty** when manual `Inline Dockerfile` is selected inside `Advanced`) OR proposed by Teacher bootstrap when `runtime.bootstrap: true` and edited/confirmed (or switched to another mode) on `BootstrapView` / `runs.confirm_bootstrap` before any build runs; stored immutably in the run's campaign YAML and materialized read-only in `createJudgeSnapshot` (`0444`, never inside worker worktrees), governed by `allowDockerfileBuild` in `runner.json`, and editable later strictly as Tier 3 (`runs:edit_judge`).
- `buildArgs` (`build_args`): `Record<string, string>`, max `32` entries, max `256` chars/value; rejects secret-shaped keys (`/(?:SECRET|TOKEN|PASSWORD|PRIVATE_KEY|API_KEY)/i`).
- `tmpfsMb` (`tmpfs_mb`): integer `64..16384` (default `512`); `tmpfsExec` (`tmpfs_exec`): boolean (default `false`); `maxProcs` (`max_procs`): integer `64..8192` (default `1024`); `prepareTimeoutMs` (`prepare_timeout_ms`): integer `10_000..1_800_000` (default `600_000`).
- `mounts`: array max `16` of `{ artifact: /^[a-z0-9][a-z0-9._/-]{0,127}$/, target: string, env?: /^[A-Z][A-Z0-9_]{0,63}$/, optional?: boolean }`. `target` must start with `/artifacts/`, `/models/`, or `/data/`, contain no `..` or `\0`, and never collide with `/workspace`, `/tmp`, `/etc`, `/proc`, `/sys`, or `/dev`.
- `env`: `Record<string, string>`, max `32` keys (`^[A-Z][A-Z0-9_]{0,63}$`), rejecting loader/runtime injection keys (`LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_*`, `NODE_OPTIONS`, `PYTHONPATH` override warnings) and secret-shaped keys.
- `hostEnvAllowlist` (`host_env_allowlist`): optional `string[]` (max `16`, uppercase env var names) honored **only** under `--wall host` and intersected with runner-local `allowedHostEnv` (always excluding secret-shaped names).
- **Tier 3 classification (`packages/core/src/campaign/diff.ts`):** Add `runtime` to `canonicalizeJudgeContract` and `RULES` (`["runtime", "judge", (m) => m.runtime ?? null, "Changes execution runtime image, mounts, or limits."]`), plus `runtime` in `CampaignManifestPatchSchema` (`packages/core/src/api/actions.ts`) and `patchCampaignYamlTopLevel` (`packages/core/src/campaign/patch.ts`).

### 3.2 `PluginApi`, Device Plugins, Wall & Wire Protocol Contracts

#### Additive `packages/core/src/plugin/{types,wall,host}.ts` SDK contracts

All existing `PluginApi` hooks (`registerActions`, `route`, `socket`, `registerJudge`, `registerHarness`, `registerDevice`, `registerCompute`, `registerWall`, `registerCampaign`) remain 100% backwards-compatible. Additive contracts eliminate hardcoded mode/vendor branches across Control, Runner, CLI, and UI:

```ts
// packages/core/src/plugin/types.ts (additive — zero breaking changes)
export type ModeRuntimePolicy = "none" | "optional" | "required";

export type ModeRuntimeRequirements = Readonly<{
  devicePolicy: ModeRuntimePolicy;
  wallPolicy: ModeRuntimePolicy;
  supportsRuntimeConfig: boolean;
  supportsBootstrapRuntime?: boolean;
  description?: string;
}>;
// CampaignPlugin (registered via PluginApi.registerCampaign) gains:
//   runtimeRequirements?: ModeRuntimeRequirements;
// Built-in core defaults (resolveModeRuntimeRequirements(mode, plugin)):
//   research   -> { devicePolicy: "none",     wallPolicy: "none",     supportsRuntimeConfig: false, supportsBootstrapRuntime: false }
//   hill_climb -> { devicePolicy: "optional", wallPolicy: "required", supportsRuntimeConfig: true,  supportsBootstrapRuntime: true  }
//   goal       -> { devicePolicy: "optional", wallPolicy: "required", supportsRuntimeConfig: true,  supportsBootstrapRuntime: true  }
//   <custom>   -> plugin.runtimeRequirements ?? { devicePolicy: "optional", wallPolicy: "required", supportsRuntimeConfig: true }

export type DeviceRuntimeHints = Readonly<{
  baseImages?: readonly string[];
  defaultTmpfsMb?: number;
  defaultMaxProcs?: number;
  notes?: string;
}>;

export type DeviceAllocation = Readonly<{
  deviceIds: readonly string[];
  env: Readonly<Record<string, string>>;
  containerDevices?: readonly string[];
  containerGroups?: readonly string[];
  readOnlyMounts?: readonly ReadOnlyMount[];
  release(): Promise<void>;
}>;

export type DeviceSelfTestContext = Readonly<{
  wallId: string;
  wallBoundary: WallBoundary;
  containerEngine?: "podman" | "docker";
}>;

export type DeviceSelfTestReport = Readonly<{
  ok: boolean;
  devicePluginId: string;
  probes: Readonly<Record<string, string>>;
  detail?: string;
}>;
// DevicePlugin (registered via PluginApi.registerDevice) gains:
//   selfTest?(ctx: DeviceSelfTestContext): Promise<DeviceSelfTestReport>;
//   runtimeHints?: DeviceRuntimeHints;

export type RuntimeArtifactInfo = Readonly<{
  name: string;
  kind: "file" | "dir";
  sizeBytes?: number;
  available: boolean;
}>;

export type RuntimeArtifactProvider = Readonly<{
  id: string;
  version: string;
  listArtifacts(): Promise<readonly RuntimeArtifactInfo[]>;
  resolveArtifact(name: string): Promise<Readonly<{ hostPath: string; kind: "file" | "dir" }> | null>;
}>;
// PluginApi gains optional additive hook alongside registerDevice / registerWall / registerCampaign:
//   registerRuntimeArtifactProvider(p: RuntimeArtifactProvider): void;
```

- **Zero hardcoded `if (mode === "research")` branches:** `resolveModeRuntimeRequirements(mode, pluginHost.campaigns.get(mode))` is the single Sans-I/O source of truth consumed by:
  - Control (`assertComputePool`, `handlers.ts`, `resources.ts`, `runtime.ts`) — skipping device/machine pool validation when `devicePolicy === "none"`, requiring attached wall-verified runners when `wallPolicy === "required"`, and rejecting `runtime:` blocks when `supportsRuntimeConfig === false`;
  - `campaigns.validate` & `campaigns.dry_run` — returning `modeRequirements` in their response payload so CLI, MCP agents, and UI discover mode capabilities dynamically;
  - `packages/ui` (`CampaignsView`, `BootstrapView`, `RunConfigSheet`, `campaign-draft.ts`) — dynamically hiding or showing Target device pool, Compute allocation, and Runtime Environment controls from `modeRequirements` (zero `mode === "research"` checks in UI!).
- **Future plugins work out of the box:** A future device-free campaign mode plugin registers `t.registerCampaign({ mode: "lit_review", ..., runtimeRequirements: { devicePolicy: "none", wallPolicy: "none", supportsRuntimeConfig: false } })`; a future hardware-mandatory mode registers `{ devicePolicy: "required", wallPolicy: "required", supportsRuntimeConfig: true }`; a future hardware plugin registers `t.registerDevice(...)` with `containerDevices`, `containerGroups`, `readOnlyMounts?`, `selfTest?`, and `runtimeHints?`; and a future artifact storage plugin registers `t.registerRuntimeArtifactProvider(...)` — all with **`0` core edits** and **`0` idle cost** when unloaded.

```ts
// packages/core/src/plugin/wall.ts (additive — backwards compatible)
export type ReadOnlyMount = string | Readonly<{ source: string; target: string }>;

export type ZoneSpec = Readonly<{
  runId: string;
  laneId: string;
  workspaceDir: string;
  scratchDir: string;
  image?: string;
  devices?: readonly string[];
  groups?: readonly string[];
  tmpfsMb?: number;
  tmpfsExec?: boolean;
  envAllowlist?: readonly string[];
  readOnlyMounts?: readonly ReadOnlyMount[];
  proxySocketOrUrl?: string;
  limits: ZoneLimits;
}>;
```

#### Device plugin container passthrough & readiness matrix

| Device Plugin | `containerDevices` (from `allocate()`) | `containerGroups` | `selfTest(ctx)` probes when `wallBoundary === "container"` |
| --- | --- | --- | --- |
| `device-cpu` (built-in) | `[]` | `[]` | `cpu=ok` (always ready) |
| `device-cuda` (built-in) | `["nvidia.com/gpu=<idx>", ...]` per allocated GPU | `[]` *(CDI injects device nodes & libs)* | Verifies CDI spec exists (`/etc/cdi/nvidia.yaml` or `/var/run/cdi/nvidia.yaml`), `nvidia-ctk cdi list` contains `nvidia.com/gpu=`, and `nvidia-smi` responds; fails with actionable remediation (`sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml`) if missing. |
| `device-metal` (built-in, macOS) | `[]` | `[]` | Passes on `wall-host`/`wall-os` (macOS native MLX); returns `ok: false` with clear explanation if paired with Linux `wall-container` (`DROP-10`). |
| `plugins/device-rocm` (optional) | `["/dev/kfd", "/dev/dri"]` *(or specific render node)* | `["video", "render"]` | Verifies `/dev/kfd` and `/dev/dri` exist and are accessible to the runner user/groups. |
| `plugins/device-vulkan` (optional) | `["/dev/dri/renderD<N>"]` *(fallback `/dev/dri`)* | `["video", "render"]` | Verifies DRI render node + Vulkan ICD JSON readability. |
| Future `plugins/device-esp32` *(out of phase — validated by design)* | `["/dev/ttyUSB0"]` *(or `/dev/serial/by-id/...`)* | `["dialout"]` | Verifies USB-UART serial node exists and `dialout` group membership / udev rule is active — requiring **`0` core or `wall-container` edits**. |

#### `wall-container` (`packages/runner/src/wall/container.ts`) & `prepare_runtime`

- `buildContainerArgs` consumes `ZoneSpec`:
  - Uses `s.image ?? defaultImage` (pinned to `@sha256:...` after `prepare_runtime`).
  - Passes `--device <dev>` for each entry in `s.devices ?? []` (validated against safe CDI/devnode pattern `^(?:[a-z0-9.-]+\/[a-z0-9._-]+=[a-zA-Z0-9._:-]+|\/dev\/[a-zA-Z0-9._/-]+)$` — rejects `..` and flags).
  - Passes `--group-add <grp>` for each entry in `s.groups ?? []` (validated `^[a-zA-Z0-9_-]{1,32}$`).
  - Emits `--tmpfs=/tmp:rw,${s.tmpfsExec ? "exec" : "noexec"},nosuid,size=${s.tmpfsMb ?? 512}m` and `--pids-limit ${s.limits.maxProcs ?? 1024}`.
  - Emits `-v ${src}:${tgt}:ro` for `{ source, target }` entries in `s.readOnlyMounts` (retaining `${ro}:${ro}:ro` for string entries).
  - Retains **unconditionally**: `--rm`, `--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`.
- **Two-phase `RuntimeProvisioner` (`packages/runner/src/runtime-provisioner.ts`, new single-job module):**
  1. Checks `runner.json` `runtimePolicy` (`allowedImages`, `allowDockerfileBuild`, `requireDigestPin`, `maxCacheGb`, `artifacts`). Fails fast with `crash_infra` + actionable message if policy rejects the image/Dockerfile or a non-optional named artifact is missing on this runner.
  2. For `image`: inspects local cache (`podman image inspect`); if absent or unpinned tag stale beyond cache policy, executes `podman pull <image>` (with `prepareTimeoutMs`, abortable via job `AbortSignal`, streaming pull progress over `LIVE`), then resolves immutable RepoDigest `sha256:...`.
  3. For `dockerfile` or `dockerfile_inline`: computes cache key `sha256(dockerfileBytes + contextTreeHash + sortedBuildArgs + hostArch)` -> local tag `localhost/thermite-rt:<hash16>`. If present, reuses cached digest (`runtimeCacheHit: true`); otherwise executes `podman build --pull=missing -f <judgeSnapshottedDockerfile> --build-arg ... -t localhost/thermite-rt:<hash16> <contextDir>` in an isolated temp context with **zero Control secrets, zero `runner.nk`, zero devices, and zero host artifact mounts**.
  4. Records LRU access timestamp in `${workRoot}/runtime-cache.json` and enforces `maxCacheGb` GC (skipping any digest currently referenced by `active` jobs) both automatically after prepare and on demand via `machines.prune_runtime_cache`.
- **Dynamic runner device plugin loading (`packages/runner/src/runtime.ts`):**
  Extend `loadRunnerPluginModule` so `runner.json` `devicePlugins?: string[]` (or auto-discovered `device-*` plugins in `plugins/`) register alongside built-ins (`cpu`, `cuda`, `metal`), closing the gap where `plugins/device-rocm` and `plugins/device-vulkan` existed on Control only.
- **`join.sh` baseline update:**
  Keep `join.sh` strictly generic (zero campaign toolchains): ensure `git` + `podman` (Linux container wall), run `nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml` when NVIDIA drivers are detected, add runner user to `video`/`render` (and `dialout` if present) when non-root, and emit an honest preflight summary of detected device plugins + CDI readiness before enrollment.

#### Single-Build & Shared-Attempt Workspace for Multi-Goal Mode

- **Wire protocol extension (`JobDispatchPayload` / `RunnerJobDispatch` & `RunnerJobResult`):**
  - Add optional `runtime?: ResolvedJobRuntimeSpec` (including verified `dockerfileBytes?: string` from the epoch's Judge Snapshot when `dockerfile` is used, bounded `< 64 KiB` well inside NATS `1 MiB` `MAX_JOB_PAYLOAD_BYTES`).
  - Add optional `steps?: readonly JobStepSpec[]` (`{ id: string; kind: "build" | "check" | "goal"; command: readonly string[]; timeoutMs?: number; metric?: string }`).
  - Add optional `runtimeImageDigest?: string`, `runtimeCacheHit?: boolean`, and `stepResults?: readonly JobStepResult[]` (`{ id, kind, outcome, exitCode, durationMs, metrics?, errorHash?, error? }`) on `RunnerJobResult` / `JobResultMessage`.
- **Execution flow inside `packages/runner/src/worker.ts` & `packages/control/src/engine/scheduler.ts`:**
  1. `runGoalAttempt` (`scheduler.ts:1153-1189`) builds one ordered step list:
     - Optional `build` step (if `manifest.build`) — runs **once**.
     - Optional `check` step (if `manifest.check`) — runs **once** after `build`.
     - Goal steps `g_1 .. g_N` (from `req.goals`).
  2. Dispatches **one** attempt-scoped `experiment` job to the runner carrying `steps[]` + `runtime`.
  3. Runner prepares runtime image (Phase 1), allocates devices once, fetches commit once into `/workspace`, creates `${workspaceDir}/.thermite-artifacts`, and injects `THERMITE_ATTEMPT_ARTIFACTS=/workspace/.thermite-artifacts`.
  4. Inside the offline container zone (`wall-container` or `wall-host`), executes steps sequentially via a tiny deterministic step driver script (or sequential `zone.exec` calls against the **same** `workspaceDir` + `scratchDir` while holding the device lease — **Note:** sequential `zone.exec` calls on the same `workspaceDir` inside `worker.ts` keep per-step timeouts, per-step `exitCode`, per-step `parseLastLineMetrics`, per-step live log prefixes, and zero sub-shell quoting bugs while preserving `/workspace` and `$THERMITE_ATTEMPT_ARTIFACTS` across every step, and cleaning up `jobDir` once in `finally`!).
  5. If `build` or `check` fails (`invalid`), remaining goal steps record `{ outcome: "skipped", detail: "Skipped: build/check failed" }`; if any step hits `crash_infra`/`timeout`/`cancelled`, remaining steps abort immediately and `runGoalAttempt` honors the P0 `crash_infra` short-circuit (zero spurious `reviewer` or `audit_hold`).
  6. Control maps `stepResults` directly into `goalChecks[]` (`REQ-062`), preserving full compatibility with Run Home Goal checklists and `AttemptDiffPanel`.

#### Teacher Bootstrap Integration (`packages/control/src/engine/bootstrap.ts`)

- Trigger Teacher bootstrap whenever commands/goals are incomplete **OR** `manifest.runtime?.bootstrap === true` (and `modeRequirements.supportsBootstrapRuntime === true`). When bootstrapping with no explicit manual runtime override, `runtime.bootstrap: true` is the default so Teacher can pick freely across all runtime options (`default`, `image`, `dockerfile`, or `dockerfile_inline`, plus `tmpfs_mb`/`max_procs`/`mounts`).
- Extend Teacher's repo inspection prompt and `propose_campaign_config` tool schema with optional `runtime?: CampaignRuntimeSpec` (supporting `default` / omitted, `image`, `dockerfile`, or `dockerfile_inline`) and `device?: string`, passing any user-provided `runtime.guidance` (e.g. `"CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11"`), matched machine capabilities, `DevicePlugin.runtimeHints`, and logical registered artifact names (never host paths).
- Teacher inspects repository signals (`Dockerfile`, `.thermite/Dockerfile`, `Containerfile`, `build.zig` + `.zig-version`, `Cargo.toml`, `pyproject.toml`, `CMakeLists.txt`, `sdkconfig` / `platformio.ini`, CUDA/ROCm/Vulkan references): it picks the runner default when standard tools suffice, a repo `Dockerfile` when present, a matching OCI image when appropriate, or proposes a concrete `runtime.dockerfile_inline` (`<= 16 KiB`) for combo-toolchain repos lacking a `Dockerfile` — **never executed until confirmed**.
- `renderBootstrappedCampaignYaml` renders the resolved `runtime:` block (including multiline `dockerfile_inline: |`, dropping the temporary `bootstrap: true` flag), and `BootstrapProposal` exposes structured `runtime` so both `BootstrapView.tsx` and MCP/CLI callers (`runs.get` → `runs.confirm_bootstrap`) can inspect, switch between `Default | OCI image | Repo Dockerfile | Inline Dockerfile`, or edit the proposed Dockerfile alongside `editable_paths`, `build`, `check`, and `goals` **before** launching the run into `Preparing runtime`.

### 3.3 `core/api` Actions & `PolicyGrant` (Gate 3 — API / MCP First, Surface Parity)

**Build-order invariant:** Every contract below ships and passes parity tests in **`CORE_ACTIONS` first (M1)** — across REST (`/v1/*`), policy-filtered MCP (`POST /mcp`), `ThermiteClient`, auto-generated CLI, OpenAPI, `/v1/catalog.json`, `thermite_audit`, and [`docs/reference/api-mcp-cli.md`](../../../../reference/api-mcp-cli.md) — **before** UI views layer on top strictly through `ThermiteClient` (M3). Agents, CLI scripts, and UI therefore share one identical, verified operational surface. **Zero new `CoreCapability` strings are required.**

| `ActionDef` name | HTTP / MCP / CLI | `PolicyGrant` capability | Idempotent? | Delta in this phase (M1 First) |
| --- | --- | --- | --- | --- |
| `campaigns.validate` / `campaigns.dry_run` | `POST /v1/campaigns/{validate,dry-run}` · `campaigns_validate`/`dry_run` · `thermite campaigns validate/dry-run` | `runs:read` | Yes (RO) | Returns resolved `modeRequirements` (`ModeRuntimeRequirements`), validates `runtime:` schema (`image`/`dockerfile`/`dockerfile_inline`/`bootstrap`/`guidance`), enforces `runtime.dockerfile` exclusion from `editable_paths`, skips device/wall checks when `devicePolicy === "none"`, checks matched machines for `device` + CDI/device readiness + registered `artifacts[]`, warns on unpinned `:latest` tags. |
| `runs.confirm_bootstrap` | `POST /v1/runs/:runId/bootstrap/confirm` · `runs_confirm_bootstrap` · `thermite runs confirm-bootstrap` | `runs:write` | Yes (`idempotencyKey`) | Accepts optional owner/agent-edited `runtime` (including `dockerfile_inline`, `image`, `dockerfile`, `mounts`, `tmpfsMb`, `maxProcs`) alongside `yaml` and `patch`, validates against `CampaignRuntimeSchema` + `modeRequirements`, persists the confirmed runtime immutably into per-run YAML + Judge Snapshot (rejecting unresolved `bootstrap: true`), and transitions the run cleanly into `preparing_runtime` → active. |
| `runs.get` / `runs.get_campaign` | `GET /v1/runs/:runId[/campaign]` · `runs_get`/`get_campaign` · `thermite runs get` | `runs:read` | Yes (RO) | Exposes `modeRequirements`, active `runtime` summary, `bootstrap.proposal.runtime` (so MCP/CLI agents can inspect proposed `dockerfile_inline` identically to `BootstrapView`), latest `runtimeImageDigest`, and `runtime` in `judgeFields` (`mutability`). |
| `runs.update_campaign` | `PATCH /v1/runs/:runId/campaign` · `runs_update_campaign` · `thermite edit <runId>` | `runs:edit_judge` *(when `runtime.*` changes)* | Yes (`expectedRevision` + `idempotencyKey`) | Accepts `patch.runtime` (including `dockerfile_inline`); classifies any `runtime.*` edit as Tier 3 (`judge`), requires `confirmComparabilityBreak` when attempts exist, re-snapshots `Dockerfile`, bumps `judgeEpoch`, re-baselines. |
| `machines.list` / `machines.get` | `GET /v1/machines[/:id]` · `machines_list`/`get` · `thermite machines list/get` | `compute:read` | Yes (RO) | Extended output: `deviceProbes`, `runtimeCapabilities` (`containerEngine`, `cdiReady`, `allowDockerfileBuild`, `imagePolicyMode`, `cacheUsedBytes`, `cacheLimitBytes`), `artifacts[]` (logical `name`, `kind`, `sizeBytes`, `available` — never host paths). |
| `machines.prune_runtime_cache` *(new)* | `POST /v1/machines/:machineId/runtime-cache/prune` · `machines_prune_runtime_cache` · `thermite machines prune-cache <id>` | `compute:manage` | Yes (`idempotencyKey`, `202`) | Dispatches a `prune_cache` maintenance job to runner (skips active images, reports reclaimed bytes on next heartbeat). |

- **Composable `PolicyGrant` check:** `autonomous_delegate` already includes `"runs:*"` (matching `runs:edit_judge`) and `"compute:*"` (matching `compute:manage`), so delegated agents retain 100% end-to-end autonomy (`DROP-02`, `REQ-032`). Default `operator` can prune caches (`compute:manage`) and edit Tier 1/2 fields (`runs:write`), while Tier 3 `runtime.*` edits stay gated on `runs:edit_judge`.
- **Agent wall check:** Internal `run_worker` and `run_advisor` principals remain unconditionally denied (`403 FORBIDDEN`) across Door, REST, MCP, and plugin endpoints. Worker worktrees cannot edit `runtime.dockerfile` (enforced by `matchesEditablePaths` + Judge Snapshot), and candidate jobs never see Control secrets or network access.

### 3.4 UX & IA Check (Gate 4)

- **1. Placement (5 Core Nav Slots + 8 Plugin Slots — zero new slots):**
  - **Compute (`ComputeView.tsx`):** Machine cards and detail drawers gain inline per-device-plugin readiness status (`CDI ready · driver 580.178`, `/dev/kfd + video/render`, `/dev/ttyUSB0`), a compact `Artifacts (N)` / `Cache (X.Y GiB)` fact line with a `Prune cache` menu action, and — when a machine is degraded or fails a device/prerequisite probe — a **single inline alert inside the degraded machine card** (uniform `1px` `border-wrong-edge`, zero redundant top-level degraded banner, and a single deduplicated `Reverify & recover` action inside the inline band).
  - **Campaigns › New (`CampaignsView.tsx` + shared `CampaignFields.tsx`):** Reads `modeRequirements` dynamically (zero hardcoded `mode === "research"` UI checks!) and keeps the simple creation form **completely clutter-free**:
    - When a mode declares `devicePolicy: "none", wallPolicy: "none", supportsRuntimeConfig: false` (such as `Research` or a future device-free mode plugin), Target device pool, Compute allocation, and Runtime Environment chrome stay hidden behind one calm neutral 1-line contract note (`Research mode declares devicePolicy: "none", wallPolicy: "none" — runs on Control with no attached devices or container runtime.`).
    - For modes where `supportsRuntimeConfig: true` (`Goal`, `Hill climb`, or custom hardware modes), **Runtime Environment** lives **inside** the existing collapsed **`Advanced (build, metrics, runtime & guards)`** fold (zero standalone top-level runtime section on the simple form!), showing a quiet summary pill/caption (`Runtime: Auto (Bootstrap)` by default).
    - Expanding `Advanced` reveals **`Let bootstrap choose runtime`** (`runtime.bootstrap: true`) **ON by default** (allowing Teacher to pick freely among `Default`, `OCI image`, `Repo Dockerfile`, or `Inline Dockerfile` + limits/mounts) alongside a quiet optional **`Runtime guidance (optional)`** input (`runtime.guidance`, e.g. `"CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11"`). Unchecking `Let bootstrap choose runtime` switches cleanly to manual override (`Default | OCI image | Repo Dockerfile | Inline Dockerfile`, where `Inline Dockerfile` starts **EMPTY** with a clean placeholder — never pre-filled with fake generated code — plus `tmpfs_mb`, `max_procs`, and named read-only `Artifact mounts` from `runner.json`), synced live to `thermite.yaml` and `Preflight Dry Run`.
  - **Bootstrap Confirmation (`BootstrapView.tsx` — BEFORE launching the run):** Mirrors the real `BootstrapView` (`awaiting_confirmation`) two-column layout. Displays Teacher's chosen **`runtime`** mode cleanly (e.g. `Inline Dockerfile` tagged `Chosen by bootstrap`, with a `Default | OCI image | Repo Dockerfile | Inline Dockerfile` switcher so the owner can freely switch modes or edit the full proposed `runtime.dockerfile_inline` with byte counter `N / 16384 B`, Judge-snapshotted notice, limits, and read-only mounts) right alongside `editable_paths`, `build`, `check`, and `goals` in the structured confirmation form and right-side live `thermite.yaml` preview **before** any container build runs. Clicking **`Confirm & start run`** calls `runs.confirm_bootstrap` (passing the owner-edited `runtime` / `yaml`) and transitions directly into the focused blocking **`Preparing runtime`** screen.
  - **Campaigns › Run Workspace (`RunView.tsx`):** Zero new run tabs. When a run needs initial runtime preparation before Attempt 1 (immediately after `Confirm & start run`, or after a Tier 3 runtime edit whose digest is not yet cached), `RunView` renders a **focused blocking Provisioning setup screen** matching `BootstrapView`'s exact pattern — slim `WorkbenchBar` (`Preparing runtime` + `Pause`/`Cancel` only, **zero** empty KPI strip, empty chart, or empty champion chrome up top), 3-step stage progress strip (`1. Prepare image (online, zero secrets)` → `2. Allocate device (CDI)` → `3. Verify offline wall (--network=none)`), compact runtime contract summary, and live streaming `prepare_runtime` log tail. Once the digest is cached and verified, the screen transitions seamlessly into the **real `RunView`** (warm cache hit, non-blocking), showing a compact 1-line runtime provenance strip (`sha256:… (cached) · machine › device · --network=none`) and the single-build shared-workspace step checklist (`build (1×)` → `check (1×)` → `goals 1..N` with `$THERMITE_ATTEMPT_ARTIFACTS` signed receipts).
  - **Run Workspace › `⋯` › `Config` (`RunConfigSheet.tsx`):** Reuses shared `RuntimeFields` from `CampaignFields.tsx`; editing `runtime.*` (including `dockerfile_inline`) feeds the existing Tier 3 `Judge epoch` consequence callout (`M.Callout tone="info"`: calm blue `border-working-edge bg-working-tint` + circular `6px` `Dot`, zero left stripe — reserving amber `needs` strictly for genuine caution/human-decision holds and red `wrong` strictly for errors) + `M.DiffView` + `Apply & re-baseline` flow (`REQ-059`, `REQ-061`), re-entering the focused `Preparing runtime` screen if the updated runtime digest is not yet cached.
- **2. Clutter & subtraction:**
  - On **Campaigns › New**, **Runtime Environment** lives inside the existing collapsed **`Advanced (build, metrics, runtime & guards)`** fold (`Runtime: Auto (Bootstrap)` summary) — **zero** new top-level sections or height added to simple campaign creation!
  - On **Compute**, degraded nodes show only the single inline alert inside the degraded machine card (no redundant top-level degraded alert banner and no duplicate `Reverify & recover` buttons).
  - During blocking initial runtime preparation (`preparing_runtime`), empty KPI/chart/champion chrome is omitted completely (matching `BootstrapView`).
  - Follows the updated Magnesium craft rules (`REQ-065`, `REQ-066`): **Left-border = selected only** (zero colored/thick left borders on static cards, alerts, callouts, notices, or degraded nodes), semantic **`M.Callout`** (`neutral` / `info` / `good` / `needs` / `wrong` with `--working-edge` / `--good-edge` shipped in `@iammrduncan/magnesium`; `0` extra phase-local DS primitives required), restrained transparent `1px` hairline `Chip` readouts (zero pastel pill soup), and zero sidebar footer theme toggle.
- **3. One home, one word:**
  - Uses [`design-plan.md`](../../design-plan.md) vocabulary: `machine › device`, `Runtime`, `Artifact mount`, `CDI ready`, `Epoch`, `Attempt`, `Verdict`.
  - Machine readiness, registered artifacts, and cache live in **Compute**; campaign runtime selection lives in **Campaigns › New** and **Run › Config**; execution trace & image digest provenance live in **Run Workspace**.
- **4. Empty, dense, and error states:**
  - *Empty / first-time:* `Runtime Environment` stays collapsed at defaults; if no machines advertise registered artifacts, the `Artifact mounts` section displays one quiet helper line (`No named artifacts registered on matched machines — configure in runner.json`).
  - *Dense:* Multi-GPU machines (`cuda-0`, `cuda-1`), 6+ goals, and 4+ artifact mounts scroll cleanly inside compact `1px`-hairline tables with truncated monospace digests (`sha256:4f8a…`) and hover titles.
  - *Actionable errors (exact user-facing sentences):*
    - Missing CDI: `"CUDA container passthrough unavailable: /etc/cdi/nvidia.yaml not found. Run 'sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml' on gpu-node-01, then click Reverify & recover."`
    - Missing artifact: `"Machine gpu-node-01 is missing required read-only artifact 'models/llama-3'. Register it in runner.json or select another machine."`
    - Policy-blocked image: `"Runtime image 'docker.io/custom/foo:latest' is blocked by gpu-node-01 allowedImages policy."`
    - Dockerfile build failure: `"Runtime prepare failed building .thermite/Dockerfile (exit 1): <redacted last error line>."`
- **Mockup verification:** Interactive offline mockup at [`docs/plan/v1/mockups/_completed/campaign-runtime-and-device-walls.html`](../../mockups/_completed/campaign-runtime-and-device-walls.html) covers all 5 scenarios (`1. Compute & Devices` with single inline degraded alert on `gpu-node-02`, `2. Campaigns › New` with mode-contract `Research` hiding + `Runtime Environment` cleanly tucked inside collapsed `Advanced (build, metrics, runtime & guards)` with `Let bootstrap choose runtime` ON by default & empty manual `Inline Dockerfile` on override, `3. Bootstrap Confirmation` mirroring `BootstrapView.tsx` showing Teacher's chosen mode with `Default | OCI image | Repo Dockerfile | Inline Dockerfile` switching & editable proposed `dockerfile_inline` before `Confirm & start run`, `4. Run Provisioning` 2-state toggle between focused blocking setup and active warm-cache `RunView`, and `5. Tier 3 Config Edit`) aligned to updated Magnesium (`REQ-065` left-border = selected only, `REQ-066` zero sidebar theme toggle, zero pastel pill soup) in Light & Dark modes at `1440×900` and `390×844` with `0` external assets, `0` console errors, and `0px` horizontal overflow.

### 3.5 Files, schema & cut line

| Package / path | Single-job responsibility | Est. LOC |
| --- | --- | ---: |
| `packages/core/src/plugin/{types,wall,host}.ts` | Additive `ModeRuntimeRequirements` (`CampaignPlugin`), `resolveModeRuntimeRequirements`, `DeviceAllocation.{containerDevices,containerGroups,readOnlyMounts}`, `DevicePlugin.{selfTest?,runtimeHints?}`, `RuntimeArtifactProvider` (`PluginApi.registerRuntimeArtifactProvider`), `ZoneSpec` runtime/device/mount/tmpfs/envAllowlist fields | `~95` |
| `packages/core/src/campaign/{yaml,diff,patch}.ts` | `CampaignRuntimeSchema` (`image`/`dockerfile`/`dockerfile_inline`/`bootstrap`/`guidance`), validation/warnings, Tier 3 `runtime` classification & `canonicalizeJudgeContract`, top-level YAML patcher | `~165` |
| `packages/core/src/machine/{types,state}.ts` & `packages/core/src/api/actions.ts` | Machine `deviceProbes`, `runtimeCapabilities`, `artifacts[]`, `machines.prune_runtime_cache`, `campaigns.{validate,dry_run}` `modeRequirements`, `runs.confirm_bootstrap` structured `runtime` support, extended `CampaignManifestPatchSchema` & `runs.get` | `~80` |
| `packages/runner/src/runtime-provisioner.ts` *(new)* | Two-phase `prepare_runtime` (OCI pull + digest pin, Judge-snapshotted `Dockerfile` / `dockerfile_inline` build + content-addressed cache), `runtimePolicy` enforcement, named artifact resolution (local `runner.json` + registered `RuntimeArtifactProvider`s), LRU cache GC | `~260` |
| `packages/runner/src/wall/container.ts` | `buildContainerArgs` (`image`, `--device`, `--group-add`, configurable `tmpfsMb`/`tmpfsExec`, `src:tgt:ro` mounts, `1024` default pids) + `wall-host` intersected `hostEnvAllowlist` | `~95` |
| `packages/runner/src/devices/{device-cuda,device-metal,index}.ts` | `device-cuda` CDI `containerDevices` + `selfTest()` CDI probe + `runtimeHints`; `device-metal` container-wall incompatibility probe; runner plugin aggregation | `~75` |
| `packages/runner/src/{worker,runtime,join,nats}.ts` | Multi-step shared-workspace job execution (`steps[]`), `allocDevices` collecting `containerDevices`/`containerGroups`/`readOnlyMounts`, dynamic runner `device-*` plugin loading, `artifacts`/`runtimeCapabilities` heartbeats, `prune_cache` job | `~110` |
| `plugins/device-{rocm,vulkan}/src/index.ts` | Emit `containerDevices` (`/dev/kfd`, `/dev/dri`), `containerGroups` (`video`, `render`), `runtimeHints`, and `selfTest()` probes | `~80` |
| `packages/control/src/{runtime,resources,bus/control-bus}.ts` | Replace hardcoded `mode === "research"` checks with `resolveModeRuntimeRequirements`; dispatch `runtime` (with Judge-snapshotted Dockerfile bytes) + single-build multi-step `steps[]` payload; record `runtimeImageDigest` | `~160` |
| `packages/control/src/engine/{scheduler,bootstrap}.ts` & `walls/worktree.ts` | Single-build shared-workspace `runGoalAttempt`, auto-exclude `runtime.dockerfile` from `editable_paths` & snapshot `dockerfile`/`dockerfile_inline`, Teacher `runtime` proposal honoring `runtime.bootstrap` + `runtime.guidance` + `DevicePlugin.runtimeHints` | `~165` |
| `packages/control/src/door/handlers.ts` | Replace hardcoded `mode === "research"` branches with `resolveModeRuntimeRequirements`; `runs.confirm_bootstrap` accepting & validating edited `runtime`/`dockerfile_inline`; `machines.prune_runtime_cache`; `campaigns.{validate,dry_run}` returning `modeRequirements` + runtime/artifact/CDI preflight; `machines.list`/`get` + `runs.get` readouts | `~95` |
| `packages/cli/src/ergonomic.ts` | `thermite machines prune-cache`, `thermite runs confirm-bootstrap` runtime flags, & `thermite edit` / `thermite run` `--image` flag wiring | `~40` |
| `packages/ui/src/app/{ComputeView,CampaignFields,CampaignsView,campaign-draft,BootstrapView,bootstrap-helpers,RunConfigSheet,RunView}.tsx` | UI strictly on top via `ThermiteClient`: mode-contract-driven form (zero `mode === "research"` checks), `Runtime Environment` inside collapsed `Advanced` with default-on `Let bootstrap choose runtime` + guidance and empty manual `Inline Dockerfile` override, `BootstrapView` runtime switcher + editable proposed Dockerfile before confirmation, focused `Preparing runtime` screen → active `RunView`, Tier 3 `RunConfigSheet`, Compute readiness/cache (`0 LOC` in `packages/design-system`) | `~320` |
| `join.sh` | Generic non-root `video`/`render`/`dialout` group check + honest CDI/device readiness summary | `~35` |
| **Total estimated production LOC** | *(Bound: `<= 1,850` prod LOC + `<= 1,250` test LOC; `0` SQL migrations)* | **`~1,775`** |

- **Schema / migrations:** **`0` new core SQL migrations.** Machine `deviceProbes`, `runtimeCapabilities`, and logical `artifacts[]` persist inside existing JSONB `thermite_machines.devices` / `thermite_projections` (`machines`) and `machine.wall_checked` / `machine.heartbeat` events; per-run `runtime` lives in existing event-sourced `RunState.campaignYaml` (`REQ-058`), and `runtimeImageDigest` lives in existing `job.finished` / `attempt.judged` JSONB payloads.
- **Not in this phase:**
  - Shipping `plugins/device-esp32` itself (the `DevicePlugin` → `WallPlugin` contract is designed to support it with `0` core edits, but the ESP32 plugin ships separately).
  - Private OCI registry credential vault / Docker credential helpers in Control (public registries and runner-host pre-authenticated `podman login` work out of the box; Control-managed registry secrets defer to a follow-up phase).
  - Remote artifact downloading/distribution from S3/Hugging Face by Control (runners register pre-staged local artifacts in `runner.json`; automated artifact pullers defer to a follow-up phase).
  - Concurrent multi-goal parallel execution across multiple GPUs within a single attempt (sequential shared-workspace steps within one attempt lease solve the immediate build/receipt/check architecture cleanly).
  - Cross-compilation / multi-arch QEMU `binfmt_misc` emulation.
- **Cut order if LOC bound (`<= 1,850`) is pressured:**
  1. Drop `machines.prune_runtime_cache` UI button first (keep automatic LRU GC + CLI/REST/MCP action).
  2. Drop `DevicePlugin.runtimeHints` UI autocomplete pills second (keep `runtimeHints` in the Plugin SDK & Teacher bootstrap context).
  3. **Never cut:** `ModeRuntimeRequirements` (eliminating hardcoded `mode === "research"`), `DeviceAllocation` → `ZoneSpec` passthrough, `device-cuda` CDI probe, two-phase `prepare_runtime` + offline `--network=none` execution, Judge-snapshotted `Dockerfile` / `dockerfile_inline` protection, empty manual `Inline Dockerfile` + `runtime.bootstrap`/`runtime.guidance` + `BootstrapView` / `runs.confirm_bootstrap` confirmation parity, named `:ro` artifact registry, Tier 3 `runtime.*` classification, or single-build shared-workspace `runGoalAttempt`.

### 3.6 Draft `REQ-NNN` Entries (Ready for `docs/plan/v1/requirements.md` at Gate 6)

| ID | Wave · Goal · Status | User Story | Verifiable Acceptance Criteria (Surface Parity) | Provenance |
| --- | --- | --- | --- | --- |
| `REQ-067` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Multi-Machine Lab Operator** or **Plugin Author**, I want clean additive Plugin SDK contracts (`ModeRuntimeRequirements` on `CampaignPlugin`, `DevicePlugin` passthrough/`selfTest`/`runtimeHints`, and `RuntimeArtifactProvider` on `PluginApi`), so that campaign modes and hardware devices declare their own wall/device/runtime needs with zero hardcoded `mode === "research"` or vendor branches in Core. | **Accept:** `CampaignPlugin` adds optional `runtimeRequirements: ModeRuntimeRequirements` (`devicePolicy`, `wallPolicy`, `supportsRuntimeConfig`, `supportsBootstrapRuntime`) with Sans-I/O `resolveModeRuntimeRequirements` replacing hardcoded `mode === "research"` checks across Control, `campaigns.{validate,dry_run}`, and UI; `DeviceAllocation` adds optional `containerDevices`, `containerGroups`, and `readOnlyMounts`; `DevicePlugin` adds optional `selfTest(ctx)` (aggregated into `machine.wall_checked`) and `runtimeHints`; `PluginApi` adds `registerRuntimeArtifactProvider`; `ZoneSpec` adds `image`, `devices`, `groups`, `tmpfsMb`, `tmpfsExec`, `envAllowlist`, and `{ source, target }` `readOnlyMounts`; `device-cuda` emits `nvidia.com/gpu=<idx>` and verifies `/etc/cdi/nvidia.yaml` under `wall-container`; `plugins/device-rocm` and `plugins/device-vulkan` emit `/dev/kfd` & `/dev/dri` + `video`/`render` groups and load dynamically on runners; `wall-container` enforces `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges` with `512m` `/tmp` and `1024` pids defaults. **Parity:** `campaigns.validate`, `campaigns.dry_run`, `machines.list`, `machines.get`, `machines.reverify`, **Compute** & **Campaigns › New** UI, CLI & MCP. | Field GPU runs (`2026-12-04`), [`phases/campaign-runtime-and-device-walls.md`](campaign-runtime-and-device-walls.md), `REQ-023`, `REQ-024`, `REQ-026` |
| `REQ-068` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Solo Builder**, **Multi-Machine Lab Operator**, or **MCP Agent**, I want simple campaign creation to let Teacher bootstrap choose freely among Default, OCI image, Repo Dockerfile, or Inline Dockerfile by default (tucked cleanly under `Advanced` with optional guidance and manual override where `Inline Dockerfile` starts empty), and confirm or switch/edit the proposed runtime before any build runs, with API/MCP parity built first. | **Accept:** `CampaignManifestSchema` supports optional `runtime:` (mutually exclusive `image` / `dockerfile` / `dockerfile_inline` `<= 16 KiB`, plus `bootstrap: boolean`, `guidance <= 2000 chars`, `context`, `buildArgs`, `tmpfsMb`, `tmpfsExec`, `maxProcs`, `env`, `hostEnvAllowlist`, `prepareTimeoutMs`); in **Campaigns › New**, `Runtime Environment` lives inside the collapsed `Advanced (build, metrics, runtime & guards)` fold with `Let bootstrap choose runtime` (`runtime.bootstrap: true`, `Runtime: Auto (Bootstrap)` summary) **ON by default** and optional `runtime.guidance`; unchecking it reveals manual override where `Inline Dockerfile` starts **empty** with a placeholder (never fake pre-filled code); Teacher bootstrap picks freely across `default` / `image` / `dockerfile` / `dockerfile_inline`, exposed on `runs.get` / `runs.get_campaign` and `BootstrapView` where the owner can switch modes or edit the proposed Dockerfile **before** launch; `runs.confirm_bootstrap` validates and persists edited `runtime`/`dockerfile_inline` before transitioning into online zero-secret `prepare_runtime` (digest-pinned, cached by content key, governed by `runner.json` `runtimePolicy` and `machines.prune_runtime_cache`) and offline `--network=none` execution; `runtime.dockerfile` is auto-excluded from worker `editable_paths` and both `dockerfile` and `dockerfile_inline` are materialized read-only in `createJudgeSnapshot`. **Parity:** `campaigns.validate`, `campaigns.dry_run`, `campaigns.create`, `runs.confirm_bootstrap`, `runs.get`, `runs.get_campaign`, `machines.prune_runtime_cache`, **Campaigns › New**, **Bootstrap**, CLI & MCP. | Field GPU runs (`2026-12-04`), [`phases/campaign-runtime-and-device-walls.md`](campaign-runtime-and-device-walls.md), `REQ-003`, `REQ-017`, `REQ-018` |
| `REQ-069` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Multi-Machine Lab Operator**, I want runners to expose named read-only host artifact mounts (models, datasets, pinned manifests) with env-var binding in `campaign.yaml`, so that large read-only checkpoints mount safely into offline containers without exposing raw host paths or credentials. | **Accept:** Runners declare logical `artifacts: { name: hostPath }` in local `runner.json` (and optional `RuntimeArtifactProvider` plugins) and advertise only `{ name, kind, sizeBytes, available }` (never raw host paths) to Control; `runtime.mounts` binds logical names to validated container targets (`/artifacts/`, `/models/`, `/data/`) with optional `env` var injection; runner resolves paths via `realpath` confinement and mounts `:ro`; `campaigns.dry_run` checks matched machines for required artifacts before launch; `--wall host` forwards `runtime.hostEnvAllowlist` only when intersected with runner-local `allowedHostEnv` and cleared of secret-shaped prefixes. **Parity:** `machines.list`, `machines.get`, `campaigns.dry_run`, **Compute**, **Campaigns › New**, CLI & MCP. | Field GPU runs (`2026-12-04`), [`phases/campaign-runtime-and-device-walls.md`](campaign-runtime-and-device-walls.md), `REQ-017`, `REQ-022` |
| `REQ-070` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Solo Builder**, I want multi-goal attempts to execute `manifest.build` and `manifest.check` once into a shared attempt workspace before running goals `1..N` sequentially, so that native GPU/compiled campaigns stop rebuilding N times and verification goals can inspect receipts written by earlier goals. | **Accept:** `runGoalAttempt` dispatches one attempt-scoped multi-step job (`steps: [build?, check?, goal_1..N]`) sharing `/workspace` and `THERMITE_ATTEMPT_ARTIFACTS=/workspace/.thermite-artifacts` within a single device lease and container image digest; `build` and `check` run once per attempt; per-step stdout/stderr/exitCode/metrics stream live and return structured `stepResults[]` populating `goalChecks[]` (`REQ-062`); build/check failure marks downstream goals `skipped` cleanly; `crash_infra`/`timeout`/`cancelled` aborts immediately without invoking `reviewer` or opening `audit_hold`; atomic cleanup removes the attempt workspace in `finally`. **Parity:** `runs.get`, `attempts.list`, **Run Workspace**, CLI & MCP. | Field GPU runs (`2026-12-04`), [`phases/campaign-runtime-and-device-walls.md`](campaign-runtime-and-device-walls.md), `REQ-013`, `REQ-062` |
| `REQ-071` | `v1.0` · `Post-MVP Core` · `Proposed` | As a **Multi-Machine Lab Operator** or **Delegated Operator Agent**, I want `runtime.*` edits on an active or paused run to enforce Tier 3 Judge-epoch comparability boundaries (`runs:edit_judge`) and stamp `runtimeImageDigest` provenance on every judged attempt, so that changing container images or mounts never corrupts scientific comparisons. | **Accept:** `classifyCampaignDiff` and `canonicalizeJudgeContract` classify all `runtime.*` changes as Tier 3 (`judge`), requiring `runs:edit_judge` and `confirmComparabilityBreak: true` when current-epoch attempts exist, re-snapshotting `runtime.dockerfile` / `runtime.dockerfile_inline`, bumping `judgeEpoch`, and running Judge-only Epoch Baseline; `RunConfigSheet` exposes shared `RuntimeFields` with Tier 3 `M.DiffView` + `Apply & re-baseline`; `JobResult` / `AttemptState` records `runtimeImageDigest` with `0` SQL migrations; internal `run_worker`/`run_advisor` remain `403 FORBIDDEN`. **Parity:** `runs.update_campaign`, `runs.get_campaign`, `runs.get`, `attempts.list`, `RunConfigSheet`, CLI & MCP. | Field GPU runs (`2026-12-04`), [`phases/campaign-runtime-and-device-walls.md`](campaign-runtime-and-device-walls.md), `REQ-058`, `REQ-059`, `REQ-061` |

---

## 4. Checklist (Gate 6 — API / MCP First → Runner/Control → UI Strictly on Top)

**M1. Core Sans-I/O + Plugin SDK + API/MCP/CLI Contracts First (land & verify before UI)**
- [x] Additive Plugin SDK in `@thermite/core/plugin` (`types.ts`, `wall.ts`, `host.ts`): `ModeRuntimeRequirements` on `CampaignPlugin` + Sans-I/O `resolveModeRuntimeRequirements`, `DeviceAllocation.{containerDevices,containerGroups,readOnlyMounts}`, `DevicePlugin.{selfTest?,runtimeHints?}`, `RuntimeArtifactProvider` + `PluginApi.registerRuntimeArtifactProvider`, and extended `ZoneSpec`. Pure tests prove custom mode/device/artifact plugins register, unload cleanly, and require zero core edits.
- [x] Pure Sans-I/O campaign tests (`packages/core/tests/`) prove `CampaignRuntimeSchema` validation (mutually exclusive `image`/`dockerfile`/`dockerfile_inline`, `bootstrap`/`guidance` rules, `<= 16 KiB` inline limit, path traversal rejection, mount prefix confinement, secret env key rejection, unpinned-tag warnings), Tier 3 `classifyCampaignDiff` + `canonicalizeJudgeContract`, and lossless `patchCampaignYamlTopLevel` round-trip in `< 1s`.
- [x] Wire ALL `CORE_ACTIONS` + Door handlers + `ThermiteClient` + CLI FIRST (zero UI yet): `campaigns.validate` & `campaigns.dry_run` returning `modeRequirements` + machine/device/CDI/artifact readiness, `runs.confirm_bootstrap` accepting & persisting owner/agent-edited `runtime` (including `dockerfile_inline`), `runs.get` / `runs.get_campaign` exposing `runtime`, `bootstrap.proposal.runtime`, and `modeRequirements`, `runs.update_campaign` Tier 3 `runtime.*`, `machines.list`/`get`, and `machines.prune_runtime_cache`.
- [x] Replace hardcoded `mode === "research"` branches in Control (`handlers.ts`, `resources.ts`, `runtime.ts`) with `resolveModeRuntimeRequirements`.
- [x] Unified `core/api` parity & `PolicyGrant` tests (`packages/control/tests/api-parity-security.test.ts` & `packages/control/tests/campaign-runtime-walls.test.ts`) verify every action above across REST, policy-filtered MCP, `ThermiteClient`, and CLI (`npm run docs:generate` updates `docs/reference/api-mcp-cli.md`), confirming `run_worker`/`run_advisor` receive `403 FORBIDDEN`, MCP agents can inspect & confirm/edit a proposed `dockerfile_inline` via `runs.confirm_bootstrap`, and worker worktrees cannot edit `runtime.dockerfile`.
- [x] `npm run check:boundaries` proves zero I/O imports in `packages/core/src/`, zero vendor coupling in Core, and valid `package.json` deps across all workspaces and plugins.

**M2. Runner Provisioner + Device Plugins + Control Runtime + Single-Build `steps[]`**
- [x] Runner unit & contract tests prove: `buildContainerArgs` emits `--device`, `--group-add`, `--tmpfs`, `--pids-limit`, and `src:tgt:ro` while preserving `--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`; `device-cuda` CDI probe passes/fails honestly; `plugins/device-rocm` & `plugins/device-vulkan` emit container devices/groups/`runtimeHints` and load dynamically; `RuntimeProvisioner` separates online `prepare_runtime` (zero secrets, digest pinning, `runtimePolicy`, `RuntimeArtifactProvider` + `runner.json` artifacts, LRU GC) from offline execution; `wall-host` intersects `hostEnvAllowlist` with `allowedHostEnv` and blocks secret prefixes.
- [x] Scheduler & worker integration tests prove single-build shared-workspace `runGoalAttempt` runs `build` 1×, `check` 1×, shares `$THERMITE_ATTEMPT_ARTIFACTS` across goals `1..N`, skips goals on build failure, short-circuits on `crash_infra` (zero bogus `reviewer`/`audit_hold`), and cleans up `jobDir` atomically.
- [x] Teacher bootstrap tests verify `runtime.bootstrap: true` + optional `runtime.guidance` triggers repo inspection (`Dockerfile`, `build.zig`, `pyproject.toml`) + `DevicePlugin.runtimeHints`, proposes valid `runtime:` (including `dockerfile_inline`) + `device` YAML without building prematurely, and `runs.confirm_bootstrap` materializes the owner/agent-confirmed Dockerfile read-only in `createJudgeSnapshot`.
- [x] `join.sh` generic baseline updates (`video`/`render`/`dialout` group check + honest CDI/device readiness summary) pass `sh -n join.sh`.

**M3. UI Strictly on Top via `ThermiteClient` + Playwright + Docs**
- [x] Thin UI views talk strictly through `@thermite/core/client` (`ThermiteClient`) with zero raw `fetch` and zero hardcoded `mode === "research"` branches:
  - **Compute (`ComputeView.tsx`):** Per-device-plugin readiness, artifacts/cache summary, single inline alert on degraded machines.
  - **Campaigns › New (`CampaignsView.tsx` + `CampaignFields.tsx`):** Driven by `modeRequirements` (hides device/runtime chrome cleanly for `devicePolicy: "none"` modes like `Research`); `Runtime Environment` tucked cleanly inside collapsed `Advanced (build, metrics, runtime & guards)` (`Runtime: Auto (Bootstrap)` summary) with **`Let bootstrap choose runtime`** (`runtime.bootstrap: true`, choosing freely among Default / OCI / Repo Dockerfile / Inline Dockerfile) ON by default + optional `Runtime guidance`; manual override starts `Inline Dockerfile` **empty** with placeholder, live-synced to `thermite.yaml`.
  - **Bootstrap Confirmation (`BootstrapView.tsx`):** Displays Teacher's chosen `runtime` mode with `Default | OCI image | Repo Dockerfile | Inline Dockerfile` switcher and full editable proposed `dockerfile_inline` alongside `editable_paths`, `build`, `check`, and `goals` BEFORE `Confirm & start run`, transitioning directly into `Preparing runtime`.
  - **Run Workspace (`RunView.tsx`):** Focused blocking `Preparing runtime` screen (zero empty KPI/chart chrome) → active warm-cache `RunView` with compact provenance strip & single-build `steps[]` goal checklist.
  - **Run Config Sheet (`RunConfigSheet.tsx`):** Shared `RuntimeFields` + Tier 3 `M.Callout tone="info"` + `M.DiffView` + `Apply & re-baseline`.
- [x] Real browser check (Playwright Chromium via `scripts/checks/campaign-runtime-walls.playwright.mjs`) at `1440×900` & `390×844` in Light, Dark, and installed theme plugin (`theme-dracula`): zero console errors, zero failed requests, zero horizontal overflow, and zero static colored left borders across **Compute**, **Campaigns › New** (both `Goal` and `Research` modes, empty `Inline Dockerfile`, and bootstrap runtime checkbox), **Bootstrap Confirmation**, **Run Workspace**, and **Run Config Sheet**.
- [x] Full repo checks pass: `npm run check -- --all`, `bash -n setup.sh deploy/thermite && sh -n join.sh`, and `node scripts/checks/public.mjs --untracked` (`0` hits).
- [x] Regenerate `docs/reference/api-mcp-cli.md` (`npm run docs:generate`), update `docs/v1-quickstart.md`, add prior-art entries to `CREDITS.md`, and mark `REQ-067`–`REQ-071` in [`requirements.md`](../../requirements.md) in the same commit.

**Human checks (owner runs before moving to `phases/_completed/`)**
- [ ] Fresh Linux GPU host runs one-command `join.sh` (no manual CUDA/Zig/Python install on host) and passes `device-cuda` CDI + `git` + `podman` `selfTest()` into `Online` state in **Compute**.
- [ ] On **Campaigns › New**, keep default `Let bootstrap choose runtime` ON inside `Advanced` with optional guidance (`"CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11"`), inspect & edit Teacher's proposed `dockerfile_inline` (or switch runtime mode) in **Bootstrap Confirmation** before clicking `Confirm & start run`, watch focused `Preparing runtime` build & cache the digest, then verify 1× build + `check` + cross-goal receipt verification and strictly offline `--network=none` execution (plus a second campaign with a different `runtime.image` on the same machine, and `Research` mode hiding device/runtime chrome cleanly).
- [ ] Edit `runtime.image` or `runtime.dockerfile_inline` mid-run inside `RunConfigSheet` (and via MCP/CLI `runs.update_campaign`), verify the Tier 3 `Judge epoch` warning + `M.DiffView` + `Apply & re-baseline` flow, and verify `machines.prune_runtime_cache` reclaims unused images without disturbing active jobs.

---

## 5. Locked Decisions & Owner Sign-Off (Gate 5 — Approved)

All 7 architectural decisions were reviewed and locked with the owner (`2026-12-04` + refinements `2026-12-05`, alongside [`docs/plan/v1/mockups/_completed/campaign-runtime-and-device-walls.html`](../../mockups/_completed/campaign-runtime-and-device-walls.html)):

1. **Runner OCI image trust policy — LOCKED: `imagePolicyMode: "any"` default + optional runner allowlist.**  
   Allow any public/registry OCI image by default on solo-enrolled runners (`imagePolicyMode: "any"`), with optional `allowedImages` glob allowlist and `requireDigestPin: true` in `runner.json` for shared lab fleets (plus a non-blocking `campaigns.dry_run` warning on unpinned tags).
2. **Repo & Inline `Dockerfile` build trust boundary — LOCKED: Enabled by default (`allowDockerfileBuild: true`), strictly Judge-snapshotted.**  
   Enabled by default on solo runners (opt-out `allowDockerfileBuild: false` in `runner.json`), ALWAYS executed in the zero-secret online `prepare_runtime` phase using the epoch's immutable Judge-snapshotted `Dockerfile` (repo `runtime.dockerfile` auto-excluded from worker `editable_paths`, or manually authored / Teacher-proposed & owner-confirmed `runtime.dockerfile_inline <= 16 KiB` stored strictly in campaign YAML / Judge Snapshot and editable later only as Tier 3 `runs:edit_judge`).
3. **Host model/dataset mounts — LOCKED: Strictly runner-registered named artifacts (`runner.json` + optional `RuntimeArtifactProvider` plugins).**  
   Runners register logical read-only aliases (`runner.json` `artifacts: { name: hostPath }` or loaded `RuntimeArtifactProvider` plugins), advertised by logical name only and mounted `:ro` under `/artifacts/`, `/models/`, or `/data/`.
4. **Attempt execution contract & shared workspace — LOCKED: Single attempt-scoped multi-step job (`steps[]`).**  
   One attempt submission dispatches one runner request carrying the full ordered execution contract (`steps[]`) — whether that is `[build?, check?, goal_1..N]`, a targeted subset of specific goals, or a single/tangential smoke check — running sequentially inside one shared `/workspace` + `$THERMITE_ATTEMPT_ARTIFACTS` and one device lease with atomic `finally` cleanup.
5. **`--wall host` campaign env passthrough — LOCKED: Strict dual intersection (`hostEnvAllowlist` ∩ `allowedHostEnv`).**  
   Keep `scrubHostEnv` strict (`PATH`, `LANG`, `LC_ALL`, `TERM`) by default and forward additional host env vars on `--wall host` ONLY when declared in BOTH `campaign.yaml` `runtime.host_env_allowlist` AND runner-local `runner.json` `allowedHostEnv` (always blocking secret-shaped prefixes like `*_SECRET*`, `*_TOKEN*`, `*_KEY*`, `AWS_*`).
6. **Default `wall-container` `/tmp` & `--pids-limit` — LOCKED: `512m noexec` / `1024 pids` defaults.**  
   Raise defaults from `64m noexec` / `64 pids` to `512m noexec` / `1024 pids`, configurable per campaign via `runtime.tmpfs_mb` (`64..16384`), `runtime.max_procs` (`64..8192`), and opt-in `runtime.tmpfs_exec: true`.
7. **Bootstrap ↔ Inline Dockerfile UX, Plugin SDK Mode Contracts & API/MCP-First Build Order — LOCKED (`2026-12-05`):**  
   - **Real Bootstrap ↔ Inline Dockerfile UX (Simple Default under `Advanced`):** On `Campaigns › New`, **Runtime Environment** lives inside the collapsed **`Advanced (build, metrics, runtime & guards)`** fold (`Runtime: Auto (Bootstrap)` summary, zero top-level clutter), with **`Let bootstrap choose runtime`** (`runtime.bootstrap: true` — letting Teacher freely choose among `Default`, `OCI image`, `Repo Dockerfile`, or `Inline Dockerfile` + limits/mounts) **ON by default** alongside optional `runtime.guidance`; unchecking it switches to manual override where `Inline Dockerfile` starts **empty** for manual authoring. `BootstrapView` (and `runs.get` / `runs.confirm_bootstrap`) shows Teacher's chosen runtime mode with full mode switching (`Default | OCI image | Repo Dockerfile | Inline Dockerfile`) and editable Dockerfile **before** clicking `Confirm & start run` into `Preparing runtime`.
   - **Plugin SDK Mode & Device Contracts:** Built-in modes and future `CampaignPlugin`s declare `ModeRuntimeRequirements` (`devicePolicy`, `wallPolicy`, `supportsRuntimeConfig`, `supportsBootstrapRuntime`), eliminating hardcoded `mode === "research"` branches across Control, API, and UI; `DevicePlugin` adds `containerDevices`/`containerGroups`/`readOnlyMounts?`, `selfTest?`, and `runtimeHints?`; `PluginApi` adds `registerRuntimeArtifactProvider`.
   - **API / MCP First (M1 → M2 → M3):** All `CORE_ACTIONS` (including `runs.confirm_bootstrap` accepting edited `runtime`/`dockerfile_inline`, `campaigns.{validate,dry_run}` returning `modeRequirements`, `machines.prune_runtime_cache`, and Tier 3 `runs.update_campaign`) land with full REST + MCP + `ThermiteClient` + CLI parity in M1 before Runner/Control execution (M2) and thin UI views (M3).

- **Owner Sign-Off:** `[x] Approved to build` — Owner: signed off via `/grill-me` (`2026-12-04`) + 3 authoritative refinements locked (`2026-12-05`) · Decisions locked: `Q1–Q7 locked above (ready for Gate 6 build on owner go)`.

---

## What the build changed

*Built `2026-12-05`; pending owner Human Checks before `git mv` to `docs/plan/v1/phases/_completed/campaign-runtime-and-device-walls.md` and `docs/plan/v1/mockups/_completed/campaign-runtime-and-device-walls.html`.*

- **Plan vs. built deltas:**
  - All 7 Gate 5 locked decisions and `REQ-067`–`REQ-071` shipped with `0` new core SQL migrations, `0` new runtime npm dependencies, and `0 LOC` added to `packages/design-system` during Waves 1–3 (`M.Callout` was already present in the working tree prior to Gate 6).
  - `CORE_ACTIONS` grew from `57` to `58` (`machines.prune_runtime_cache` at `POST /v1/machines/:machineId/runtime-cache/prune`, `202`, `compute:manage`, CLI `thermite machines prune-cache`), and `DOMAIN_EVENT_TYPES` grew to `29` (`run.runtime_prepare_updated` with `status: "preparing" | "ready" | "failed"` and `stage: "prepare_image" | "allocate_device" | "verify_wall" | "ready"`).
  - Added `packages/core/src/campaign/yaml.ts` block-scalar (`|`/`|-`/`|+`/`>`/`>-`/`>+`) support inside `parseSimpleYaml` so multiline `dockerfile_inline: |` round-trips losslessly without adding an external YAML dependency.
  - Added nullable JSON-Schema `anyOf` coercion in `packages/cli/src/generated.ts` so `thermite runs confirm-bootstrap --runtime null` and `--runtime '{"dockerfile_inline":"..."}'` work cleanly alongside `--image` on `thermite edit`.
  - Real Playwright E2E + `tsc` caught a genuine production UI mismatch where `extractAttemptStepResults` initially checked `job.finished.payload.attemptId` (which only exists on `job.dispatched`); fixed in `packages/ui/src/app/bootstrap-helpers.ts` to correlate `job.dispatched` (`jobId -> attemptId`) with `job.finished` (`stepResults`) and locked with a unit test + Playwright assertion.
  - Verification Playwright suite lives at `scripts/checks/campaign-runtime-walls.playwright.mjs` (outside `packages/*/tests/` so `npm test` stays fast and Node-only).
- **Actual LOC vs. bound:**
  - **Honest overrun vs. Gate 5 estimate (`<= 1,850` prod LOC / `<= 1,250` test LOC):** Measured against `HEAD` via `git diff --numstat` plus new untracked files (note: the uncommitted working tree against `HEAD` also includes earlier sibling P0 infra-recovery / `git`-preflight diffs across `core`, `runner`, `control`, `join.sh`, and `ui`, plus the pre-Gate-6 `M.Callout` addition of `+119 / -0` in `packages/design-system/src/`):
    - `packages/core/src/**`: `+1,218 / -62` (`+1,156` net)
    - `packages/runner/src/**` (incl. new `runtime-provisioner.ts` at `622` LOC): `+1,554 / -87` (`+1,467` net)
    - `packages/control/src/**`: `+1,692 / -162` (`+1,530` net)
    - `plugins/device-{rocm,vulkan}/src/**`: `+170 / -8` (`+162` net)
    - `packages/cli/src/**`: `+44 / -12` (`+32` net)
    - `packages/ui/src/app/**` (owned phase files): `+2,361 / -302` (`+2,059` net)
    - `join.sh`: `+152 / -7` (`+145` net; includes earlier `git`-preflight P0 fix)
    - `packages/design-system/src/**`: `0` LOC added during this phase's build (`+119 / -0` in working tree is from the pre-phase `M.Callout` addition)
    - **Combined prod delta (working tree vs. `HEAD`, excl. pre-phase `design-system`):** `+7,191 / -640` gross (`+6,551` net) vs. `<= 1,850` estimate — larger due to overlapping uncommitted P0 fixes, full Biome-formatted Zod/API contracts (`+446` in `actions.ts`), complete zero-secret `RuntimeProvisioner` + LRU cache + artifact registry (`622` LOC), single-build `steps[]` + Teacher runtime proposal/rendering, and shared `RuntimeFields` + `Preparing runtime` + `ComputeView` probe/degraded/cache UX.
    - **Unit & integration tests:** `+3,850 / -17` (`core` `+964/-3`, `runner` `+1,142/-1`, `control` `+1,156/-12`, `plugins` `+81/-0`, `cli` `+149/-1`, `ui` `+358/-0`) plus standalone `scripts/checks/campaign-runtime-walls.playwright.mjs` (`989` LOC).
- **Not tested / follow-ups:**
  - Live hardware verification on a fresh Linux multi-GPU host (`join.sh` + `nvidia-ctk cdi generate` + real `podman pull`/`podman build` cold-vs-warm latency + rootless Podman `--group-add` UID/GID mapping for `/dev/kfd`/`/dev/dri`/`/dev/ttyUSB0` + real `podman run --device nvidia.com/gpu=0 --network=none` GPU isolation proof) remains for the owner's **Human checks** above.
  - Deferred out-of-phase items remain unchanged: `plugins/device-esp32`, Control-managed private OCI registry credential vault, remote S3/HF artifact pullers, concurrent multi-GPU intra-attempt step execution, and QEMU cross-arch emulation.
