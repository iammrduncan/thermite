---
title: Allocate compute, pin GPUs, and tune multi-lane pools
description: Configure ResourceAllocationPicker, multi-machine scheduling, fractional GPU shares, exclusive GPU and physical testbench pinning, YAML-to-API field mappings, role-scoped pools, noise-free benchmarking, container wall limits, and the local host runner.
diataxis: how-to
---

Assign CPU cores, RAM, and whole or fractional GPU slices across one or more enrolled machines, isolate Judge measurements from concurrent worker experiments, pin campaigns to specific physical hardware or testbenches, and configure the local host runner.

**Prerequisites:** At least one online, wall-verified runner ([add a runner](add-a-runner.md)) and a browser session or `PolicyGrant` token with `runs:write` (plus `compute:manage` to configure the local host runner).

## 1. Allocate compute in the Web UI (`ResourceAllocationPicker`)

In **Campaigns › New campaign** (under **Compute allocation**) or on an active run (**`⋯ → Config`**, Tier 1 edit — preserves Judge epoch):

1. Click **`+ Add machine`** to attach one or more online runners matching your campaign's `device` pool (`cpu`, `cuda`, `metal`, `rocm`, or `vulkan-gpu`).
2. Choose share presets (**`25%`**, **`50%`**, **`75%`**, or **`All`**) or enter explicit CPU cores, RAM (`memoryMb`), GPU count, and VRAM (`gpuMemoryMb`).
3. Choose a pool layout mode:
   - **Auto-balanced** *(default)*: When two or more matching GPUs are attached, Thermite assigns one GPU (preferring a MIG-capable GPU, otherwise the last GPU) exclusively to **`judge`** and the remaining GPUs to **`worker`**. On a single GPU or CPU-only machine, Thermite creates a **`shared`** pool where Judge retains non-preemptive priority over worker previews.
   - **Custom pools**: Assign each individual device (`cuda-0`, `cuda-1`, `cuda-0:mig-0`, `cpu-0`) to **`worker`**, **`judge`**, **`shared`**, a specific lane (**`lane:<laneId>`**), or **`unassigned`**, and choose a per-device GPU share (**`1.0 whole`**, **`0.5 half`**, or **`0.25 quarter`**).

Control blocks launch if any attached machine is offline, lacks the target device pool, allocates `0` GPUs for a GPU campaign, or lacks remaining headroom across concurrent runs.

### Read honest probed GPU isolation badges

Thermite never lets a UI dropdown pretend a fractional GPU share is hardware-isolated. Each device displays a read-only badge probed directly by the runner (`device-cuda.ts`):

| Badge | Probed mode | What the runner enforces |
| --- | --- | --- |
| **`Exclusive`** | `exclusive` | Whole GPU (`1.0×`). Sets `CUDA_VISIBLE_DEVICES` to the allocated GPU index on host walls; under Linux NVIDIA CDI container walls (`--device nvidia.com/gpu=<idx>`), the runner mounts only the allocated GPU(s) and automatically remaps numeric `CUDA_VISIBLE_DEVICES` inside the container to `0..N-1` (`remapContainerCudaEnv`) so CUDA never fails with `CUDA_ERROR_NO_DEVICE`. |
| **`MIG`** | `mig` | Hardware NVIDIA MIG partitions (`cuda-<gpu>:mig-<slice>` on A100/H100/H200/B200). Dedicated SMs, L2 cache, and VRAM; sets `CUDA_VISIBLE_DEVICES` to the MIG UUID and mounts `nvidia.com/gpu=<gpu>:<mig>` via CDI. |
| **`MPS`** | `mps_soft` | Detected live NVIDIA MPS daemon FIFO (`/tmp/nvidia-mps` or `CUDA_MPS_PIPE_DIRECTORY`). Mounts the pipe into containers and sets `CUDA_MPS_ACTIVE_THREAD_PERCENTAGE` and `CUDA_MPS_PINNED_DEVICE_MEM_LIMIT`. Shares GPU fault domain and L2/PCIe bandwidth. |
| **`UNISOLATED_GPU_SHARE`** | `unisolated_time_slice` | Cooperative CUDA time-slicing only — **zero hardware VRAM or SM enforcement**. Emits advisory `THERMITE_GPU_MEMORY_LIMIT_MB` and `THERMITE_GPU_SHARE` env vars only. |

## 2. Pin exclusive GPUs or a physical runner / testbench

To pin a campaign to one specific physical machine — such as a dedicated H100 node, an ARM cross-compile box, or a hardware-in-the-loop (HIL) testbench — specify `machine_id` (and optional `device_ids`) in `thermite.yaml` or `runs.start`.

First list your enrolled machine and device IDs:

```sh
thermite machines list --status online --json
thermite machines get <machineId> --json
```

### Role-scoped GPU pools and multi-lane parallelism in `thermite.yaml`

The validated manifest below dedicates `cuda-1` exclusively to the Judge on `h100-node-1` so interleaved benchmark timings never share a GPU with active worker lanes, while running two concurrent worker lanes on `cuda-0` (or separate GPUs):

```yaml thermite-validate
name: fused-attn-multi-gpu
mode: hill_climb
device: cuda
editable_paths:
  - kernels/attention.cu
build: nvcc -O3 -arch=sm_90 kernels/attention.cu bench.cu -o build/bench
check: ./build/bench --verify --out {out}/res.json
run: ./build/bench --bench --size {size} --out {out}/res.json
cases:
  seq2k: { size: 2048 }
  seq8k: { size: 8192 }
  held4k: { size: 4096, hidden: true }
score:
  metric: time_ms
  direction: min
  min_effect: 0.02
guards:
  - metric: max_rel_err
    op: "<="
    value: 1e-3
resources:
  pools:
    - pool_id: judge-exclusive
      role: judge
      machine_id: m_h100_node_1
      device_ids:
        - cuda-1
      cpu_cores: 8
      memory_mb: 32768
      isolation_preference: exclusive
    - pool_id: worker-pool
      role: worker
      machine_id: m_h100_node_1
      device_ids:
        - cuda-0
      cpu_cores: 8
      memory_mb: 32768
      gpu_share: 0.5
      gpu_memory_mb: 32768
      isolation_preference: mps
parallelism:
  worker_lanes: 2
  judge_concurrency: 1
  lane_submit_policy: async_continue
  allow_shared_judge_timing: false
limits:
  timeout_ms: 300000
  memory_mb: 32768
  max_spend_usd: 25
```

- **Pin one lane to one physical device or board:** Use `role: { lane_id: lane-1 }` with `machine_id: m_arm_hil_bench` and `device_ids: ["cpu-0"]` (or a specific GPU ID) so only that lane dispatches to that testbench.
- **Simple single-machine pin:** When you do not need separate role pools, set `resources: { machine_id: m_arm_hil_bench, cpu_cores: 4, memory_mb: 8192 }` or `resources.machines: [{ machine_id: m_gpu_1, device_ids: ["cuda-0"] }]`.

## 3. Map YAML `snake_case` fields to API `camelCase` fields

`thermite.yaml` accepts `snake_case` (recommended) and `camelCase`, while REST, MCP, and CLI (`runs.start`, `runs.update_config`) use `camelCase`. Use this mapping when translating between manifests and API calls:

| `thermite.yaml` (`snake_case`) | REST / MCP / CLI (`camelCase`) | Scope |
| --- | --- | --- |
| `resources.machine_id` | `resources.machineId` | Pin single machine |
| `resources.machines[].machine_id` | `resources.machines[].machineId` | Multi-machine slice |
| `resources.machines[].device_ids` | `resources.machines[].deviceIds` | Pin explicit devices (`cuda-0`, `cuda-0:mig-0`, `cpu-0`) |
| `resources.cpu_cores` / `memory_mb` | `resources.cpuCores` / `memoryMb` | CPU and RAM slice |
| `resources.gpu_count` / `gpu_memory_mb` | `resources.gpuCount` / `gpuMemoryMb` | GPU count and VRAM cap (MiB) |
| `resources.pools[].pool_id` | `resources.pools[].poolId` | Unique pool identifier |
| `resources.pools[].role.lane_id` | `resources.pools[].role.laneId` | Pin pool to a single worker lane |
| `resources.pools[].gpu_share` | `resources.pools[].gpuShare` | Fractional GPU share (`0 < share <= 1`) |
| `resources.pools[].isolation_preference` | `resources.pools[].isolationPreference` | `auto`, `exclusive`, `mig`, `mps`, or `time_slice` |
| `parallelism.worker_lanes` | `parallelism.workerLanes` | Concurrent worker lanes (`1..64`) |
| `parallelism.judge_concurrency` | `parallelism.judgeConcurrency` | Concurrent Judge jobs (`1..32`) |
| `parallelism.lane_submit_policy` | `parallelism.laneSubmitPolicy` | `await_verdict` or `async_continue` |
| `parallelism.allow_shared_judge_timing` | `parallelism.allowSharedJudgeTiming` | Opt in to shared-GPU Judge timing (Tier 3 contract field) |

Override allocation at launch from the CLI:

```sh
thermite runs start <campaignId> \
  --resources '{"machines":[{"machineId":"m_h100_node_1","deviceIds":["cuda-0","cuda-1"],"cpuCores":16,"memoryMb":65536}]}' \
  --parallelism '{"workerLanes":2,"judgeConcurrency":1}' \
  --json
```

## 4. Keep benchmark timings noise-free

Shared cloud VMs, cold caches, and co-resident jobs easily create 3–10% wall-clock jitter. Combine runner isolation with Thermite's statistical Judge:

1. **Keep Judge devices exclusive (`isolation_preference: exclusive` or `mig`):** Leave `parallelism.allow_shared_judge_timing: false` (default). Enabling shared-GPU timing is a **Tier 3** Judge-contract edit because it changes measurement noise characteristics.
2. **Rely on runner drain checks:** Before starting an exclusive CUDA job, `device-cuda` verifies `0` active compute processes (`nvidia-smi --query-compute-apps`) and GPU utilization `<= 15%` (`drainMaxUtilPct`); `device-cpu` checks host 1-minute load average per core before exclusive CPU timing.
3. **Use A/A noise calibration and interleaved A/B + B/A blocks:** Thermite calibrates baseline variance across `>= 3` A/A blocks and interleaves baseline and candidate runs within each block to cancel linear thermal and cloud-host drift. See [Judging and statistics](../explanation/judging-and-statistics.md) for how `score.min_effect`, `score.max_blocks`, and `score.deterministic` control false positives.
4. **Prevent thread oversubscription:** For every allocated CPU slice, the runner automatically exports `THERMITE_CPU_CORES`, `OMP_NUM_THREADS`, `OPENBLAS_NUM_THREADS`, `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS`, and `RAYON_NUM_THREADS` matching your slice so BLAS/OpenMP/Rayon libraries do not fight across lanes.

## 5. Bound hung kernels and OOMs with wall limits

Configure explicit per-job resource ceilings so a runaway kernel or memory leak fails cleanly instead of wedging a runner:

- **`limits.timeout_ms`** (Tier 2): Hard wall-clock timeout per job (`600000` ms default). When expired, the runner terminates the entire process group (`-pgid` `orphan_kill`) so grandchild GPU or compiler processes never linger holding VRAM.
- **`limits.memory_mb`** (Tier 2): Container memory limit (`--memory`) and `THERMITE_MEMORY_LIMIT_MB` / `THERMITE_MEMORY_LIMIT_BYTES`.
- **`runtime.tmpfs_mb`** (default `512`, range `64..16384`) and **`runtime.max_procs`** (default `1024`, range `64..8192`): Bound scratch disk and fork-bomb PID counts inside `wall-container`. See [Configure runtimes and artifacts](configure-runtimes-and-artifacts.md).

## 6. Configure the local host runner (**This machine**)

When Control runs on a Linux workstation installed with `setup.sh`, you can attach or restrict the Control host's own devices directly in **Compute** (`#/compute`) via the **This machine** card (`LocalRunnerCard`):

1. Open **Compute** (`#/compute`) and locate **This machine**.
2. By default, all detected devices are available. Uncheck any GPU or CPU device you want to keep off-limits (for example reserving your display GPU while letting Thermite use a second compute GPU; at least one device must stay checked).
3. Click **Attach this machine** (if not yet enrolled), **Apply device limits**, or **Allow all detected devices**.

You can inspect or update the same local host allowlist from the CLI:

```sh
thermite machines local-host-get --json

# Restrict the local host runner to cpu-0 and cuda-1 only
thermite machines local-host-configure --devices cpu-0,cuda-1 --json

# Re-allow all detected local devices
thermite machines local-host-configure --devices null --json
```

## Verify it worked

- Run `thermite run thermite.yaml --dry-run` and confirm matched machines, pools, and headroom pass with zero blocking errors.
- Open **Compute › `<machine>`** while a run is active and verify active leases show the expected `deviceIds`, isolation mode (`Exclusive`, `MIG`, or `MPS`), and allocated CPU/RAM/GPU share.

## Next steps

- [Add a runner](add-a-runner.md) — enroll additional Linux GPU or macOS Apple Silicon machines into your pool.
- [Configure runtimes and artifacts](configure-runtimes-and-artifacts.md) — configure NVIDIA CDI, custom Dockerfiles, and read-only mounts.
- [Judging and statistics](../explanation/judging-and-statistics.md) — A/A noise calibration and interleaved A/B + B/A timing details.
- [Campaign YAML reference](../reference/campaign-yaml.md#resources-parallelism-and-limits) — full `resources`, `parallelism`, and `limits` schema.
