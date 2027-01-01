---
title: Allocate compute, pin CPUs and GPUs, and tune multi-lane pools
description: Configure ResourceAllocationPicker, physical CPU core pinning (--cpuset-cpus) on hybrid P/E hosts, multi-machine scheduling, fractional GPU shares, role-scoped pools, noise-free benchmarking, container wall limits, and the local host runner.
diataxis: how-to
---

Assign CPU cores, RAM, and whole or fractional GPU slices across one or more enrolled machines, isolate Judge measurements from concurrent worker experiments, pin campaigns to specific physical hardware or testbenches, and configure the local host runner.

**Prerequisites:** At least one online, wall-verified runner ([add a runner](add-a-runner.md)) and a browser session or `PolicyGrant` token with `runs:write` (plus `compute:manage` to configure the local host runner).

## 1. Allocate compute in the Web UI (`ResourceAllocationPicker`)

In **Campaigns › New campaign** (under **Compute allocation**) or on an active run (**`⋯ → Config`**, Tier 1 edit — preserves Judge epoch):

1. Click **`+ Add machine`** to attach one or more online runners matching your campaign's `device` pool (`cpu`, `cuda`, `metal`, `rocm`, or `vulkan-gpu`).
2. Choose share presets (**`25%`**, **`50%`**, **`75%`**, or **`All`**) or enter explicit CPU cores, RAM (`memoryMb`), GPU count, and VRAM (`gpuMemoryMb`).
3. Choose a pool layout mode:
   - **Auto-balanced** *(default)*: When two or more matching GPUs are attached, Thermite assigns one GPU (preferring a MIG-capable GPU, otherwise the last GPU) exclusively to **`judge`** and the remaining GPUs to **`worker`**. On a single GPU or CPU-only machine, Thermite creates a **`shared`** pool where Judge retains non-preemptive priority and bounded device-drain grace over queued worker previews; combining a 1-GPU exclusive `shared` pool with `worker_lanes > 1` and `lane_submit_policy: async_continue` also surfaces a non-fatal contention warning on `campaigns.dry_run`, `runs.start`, `runs.update_config`, and `runs.update_campaign`.
   - **Custom pools**: Assign each individual GPU (`cuda-0`, `cuda-1`, `cuda-0:mig-0`) to **`worker`**, **`judge`**, **`shared`**, a specific lane (**`lane:<laneId>`**), or **`unassigned`** with a per-device GPU share (**`1.0 whole`**, **`0.5 half`**, or **`0.25 quarter`**). On CPU-only hosts, click **`Add CPU pool`** to slice the same machine into disjoint `worker`, `judge`, `shared`, or `lane:<laneId>` CPU pools with core-class (`P-cores` / `E-cores` / `Any`), SMT isolation (**`1 thr/core`** default), and optional explicit `--cpuset-cpus` lists.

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
- **Dynamic multi-pool Judge & Clean-Room dispatch:** When you attach multiple `role: judge` pools (across two GPU nodes or across multiple GPUs on one node) with `judge_concurrency >= 2`, worker lanes stay decoupled from Judge GPUs while editing and Control binds whichever eligible Judge pool is idle at evaluation time (preferring a warm build-cache machine only when immediately free for incremental Goal judging, taking any idle pool for uncached Clean-Room sweeps, and holding one Judge machine constant across every paired A/B + B/A block in a Hill-Climb evaluation). Rejudge jobs follow `role: judge` pool precedence without spilling onto worker-only GPUs, unpinned multi-node runs prepare runtimes across all eligible machines, and queued Judge jobs wait patiently behind healthy active Judge work — `limits.timeout_ms` starts only once a job acquires its slot and dispatches.
- **Mixed-cluster isolation preference (no spillover onto `wall-host`):** When a cluster has both isolated runners (`wall-container`, `wall-os`, or `wall-microsandbox`) and `wall-host` runners matching a campaign's device pool, Control ranks isolated runners first and excludes `wall-host` **before** checking free capacity headroom — so unpinned campaigns and default notebook kernels wait for isolated capacity instead of spilling onto `wall-host` while isolated nodes are busy. Solo or macOS `wall-host`-only setups schedule normally, and pinning a specific `wall-host` machine via `resources.machine_id`, `resources.machines[].machine_id`, or `resources.pools[].machine_id` explicitly overrides non-spillover for that pin (though `wall-host` still refuses hidden judge inputs by default unless `runtimePolicy.allowHostHiddenInputs: true` is set in `runner.json`).

## 3. Pin physical CPU cores (`--cpuset-cpus`) and split hybrid P/E hosts

On multi-core SMT boxes and hybrid Intel/ARM CPUs (P-cores + E-cores), CFS `--cpus` quota alone lets the OS scheduler migrate a Hill-Climb Judge onto slower E-cores or onto an SMT sibling busy with a concurrent worker lane. Pin CPU pools to physical cores so worker and judge jobs stay disjoint.

### Inspect probed CPU topology and cpuset readiness

On Linux, `device-cpu` reads sysfs directly (`/sys/devices/system/cpu/cpu*/topology/*`, `/sys/devices/cpu_core/cpus`, `/sys/devices/cpu_atom/cpus`, NUMA node layout, and ARM `cpu_capacity` fallback) with zero shell-outs, while `wall.selfTest()` probes whether hard core affinity is actually enforceable (`cgroup_cpuset` on `wall-container`, `taskset` on Linux `wall-host`, or `none`). Non-hybrid hosts, VMs without sysfs topology, and macOS fall back cleanly to uniform core counts.

Inspect probed topology in **Compute** (`#/compute`, read-only summary such as `8P + 12E · 28 threads`) or from the CLI:

```sh
thermite machines list --status online --json
```

Look for `devices[].cpuTopology` (`physicalCores`, `logicalCpus`, `smtEnabled`, `hybrid`, `numaNodes`, `groups`, `cpusetEnforceable`, `cpusetMethod`, and `cpusetDetail`).

### Split one hybrid CPU host into disjoint Worker and Judge pools

In **ResourceAllocationPicker** (**Campaigns › New campaign** or **`⋯ → Config`**), switch to **Custom pools** and click **`Add CPU pool`** to create separate `worker`, `judge`, `shared`, or `lane:<laneId>` rows on the same machine. New pinned pools default to **`1 thr/core`** (`one_thread_per_core`, reserving each physical core's SMT sibling idle) and switch in one click to **`Allow SMT`** (`allow_smt`).

The validated manifest below splits an 8 P-core / 12 E-core Linux workstation (`m_cpu_bench_01`) into disjoint P-core pools — `4` physical P-cores (`0,2,4,6`) for two concurrent worker lanes and `2` dedicated physical P-cores (`8,10`) for the Judge:

```yaml thermite-validate
name: microgpt-c23-cpu
mode: hill_climb
device: cpu
editable_paths:
  - src/train.c
  - src/matmul.c
build: gcc -O3 -std=c23 -march=native src/train.c -lm -o build/microgpt
check: ./scripts/verify_parity.sh
run: ./scripts/bench_step.sh --json
score:
  metric: step_ms
  direction: min
  max_blocks: 6
guards:
  - metric: max_abs_loss_diff
    op: "<="
    value: 1e-5
resources:
  pools:
    - pool_id: worker-p-cores
      role: worker
      machine_id: m_cpu_bench_01
      gpu_share: 0
      cpu_cores: 4
      cpu_core_class: p_core
      cpu_smt_policy: one_thread_per_core
      cpu_set: "0,2,4,6"
      memory_mb: 12288
    - pool_id: judge-p-cores
      role: judge
      machine_id: m_cpu_bench_01
      gpu_share: 0
      cpu_cores: 2
      cpu_core_class: p_core
      cpu_smt_policy: one_thread_per_core
      cpu_set: "8,10"
      memory_mb: 8192
parallelism:
  worker_lanes: 2
  judge_concurrency: 1
  experiment_demand:
    cpu_cores: 2
    memory_mb: 4096
limits:
  timeout_ms: 300000
  max_spend_usd: 15
```

- **Declarative vs. explicit pinning:** Omit `cpu_set` and set `cpu_core_class: p_core` (or `e_core`) + `cpu_smt_policy: one_thread_per_core` to let Control's scheduler pick disjoint physical cores per job slot automatically from the probed group. Specify `cpu_set` (comma-separated CPU IDs or ascending ranges `0..4095`, such as `"0,2,4,6"` or `"16-23"`) to lock exact logical CPUs.
- **Overlap hard error vs. hybrid Hill-Climb warning:** Overlapping `cpu_set`s — or pools sharing SMT sibling threads of the same physical core when `one_thread_per_core` is enabled — fail `campaigns.dry_run` and admission with a **hard error**. Running an unpinned Hill-Climb CPU Judge on a hybrid P/E machine emits a **non-blocking warning** recommending P-core pinning without blocking launch.
- **Fail closed when cpuset is unavailable:** Requesting explicit `cpu_set` or `cpu_core_class` (`p_core` / `e_core`) on a runner reporting `cpusetEnforceable: false` (such as macOS, `wall-host` without `util-linux` `taskset`, rootless Podman missing systemd cgroup v2 `Delegate=yes`, or an older runner omitting `cpuTopology`) **fails closed** with an actionable remediation hint instead of silently running unpinned. Plain `cpu_cores` budgets continue working on every host. (`setup.sh`, `sudo thermite upgrade-local-runner`, and `thermite join --wall container` configure `Delegate=yes` automatically in `thermite-runner.service` for container-wall units.)
- **Runner wall enforcement and thread counts:** `wall-container` passes `--cpuset-cpus <list>` alongside `--cpus`; Linux `wall-host` wraps execution with `taskset -c <list>` (still honestly reporting `boundary: "app"`). For every pinned lease, the runner exports `THERMITE_CPUSET_CPUS`, `THERMITE_CPU_PINNED=1`, and sets `OMP_NUM_THREADS`, `OPENBLAS_NUM_THREADS`, `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS`, and `RAYON_NUM_THREADS` to the exact pinned CPU count.

## 4. Map YAML `snake_case` fields to API `camelCase` fields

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
| `resources.pools[].cpu_set` | `resources.pools[].cpuSet` | Explicit Linux `--cpuset-cpus` list/range (for example `"0,2,4,6"`) |
| `resources.pools[].cpu_core_class` | `resources.pools[].cpuCoreClass` | Hybrid core filter: `any`, `p_core`, or `e_core` |
| `resources.pools[].cpu_smt_policy` | `resources.pools[].cpuSmtPolicy` | SMT policy: `one_thread_per_core` or `allow_smt` |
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

## 5. Keep benchmark timings noise-free

Shared cloud VMs, cold caches, hybrid CPU core migration, and co-resident jobs easily create 3–10% wall-clock jitter. Combine runner isolation with Thermite's statistical Judge:

1. **Keep Judge devices exclusive (`isolation_preference: exclusive` or `mig`) and pin hybrid CPU Judges to P-cores (`cpu_core_class: p_core`, `cpu_smt_policy: one_thread_per_core`):** Leave `parallelism.allow_shared_judge_timing: false` (default). Changing Hill-Climb Judge GPU sharing or CPU pinning is a **Tier 3** (`hillClimbJudgeTiming`) Judge-contract edit because it changes measurement noise characteristics, whereas Worker pool adjustments stay Tier 1.
2. **Rely on runner drain checks:** Before starting an exclusive CUDA job, `device-cuda` verifies `0` active compute processes (`nvidia-smi --query-compute-apps`) and GPU utilization `<= 15%` (`drainMaxUtilPct`); `device-cpu` checks host 1-minute load average per core before exclusive CPU timing.
3. **Use A/A noise calibration and interleaved A/B + B/A blocks:** Thermite calibrates baseline variance across `>= 3` A/A blocks and interleaves baseline and candidate runs within each block to cancel linear thermal and cloud-host drift. See [Judging and statistics](../explanation/judging-and-statistics.md) for how `score.min_effect`, `score.max_blocks`, and `score.deterministic` control false positives.
4. **Prevent thread oversubscription:** For every allocated CPU slice (or pinned `cpusetCpus` mask), the runner automatically exports `THERMITE_CPU_CORES`, `OMP_NUM_THREADS`, `OPENBLAS_NUM_THREADS`, `MKL_NUM_THREADS`, `NUMEXPR_NUM_THREADS`, and `RAYON_NUM_THREADS` (plus `THERMITE_CPUSET_CPUS` and `THERMITE_CPU_PINNED=1` when pinned) so BLAS/OpenMP/Rayon libraries do not fight across lanes.

## 6. Bound hung kernels and OOMs with wall limits

Configure explicit per-job resource ceilings so a runaway kernel or memory leak fails cleanly instead of wedging a runner:

- **`limits.timeout_ms`** (Tier 2): Hard wall-clock timeout per job (`600000` ms default). When expired, the runner terminates the entire process group (`-pgid` `orphan_kill`) so grandchild GPU or compiler processes never linger holding VRAM.
- **`limits.memory_mb`** (Tier 2): Container memory limit (`--memory`) and `THERMITE_MEMORY_LIMIT_MB` / `THERMITE_MEMORY_LIMIT_BYTES`.
- **`runtime.tmpfs_mb`** (default `512`, range `64..16384`) and **`runtime.max_procs`** (default `1024`, range `64..8192`): Bound scratch disk and fork-bomb PID counts inside `wall-container`. See [Configure runtimes and artifacts](configure-runtimes-and-artifacts.md).

## 7. Configure the local host runner (**This machine**)

When Control runs on a Linux workstation installed with `setup.sh`, the co-located local runner executes under its dedicated system user `thermite-runner` with state in `/var/lib/thermite-runner` (`0700`, outside the `thermite` and `docker` groups, so it cannot read Control secrets or `/var/lib/thermite/data`). During `setup.sh` or **Attach this machine**, Control probes container engine reachability (`podman info` / `docker info`) **as `thermite-runner`** — defaulting to **Container** (`wall-container`, showing the detected engine such as `podman` or `docker`) when reachable, and falling back honestly to **Host (unisolated)** (`wall-host`, still privilege-separated as `thermite-runner`) when no container engine is reachable.

- **Where 1-click attach lives:** **Onboarding Step 3** and an empty **Compute** view (`0` machines) show the **This machine** attach card prominently. Once at least one machine is enrolled, **Compute** hides the top-of-page attach banner — open **Add machine › This machine** to attach an unattached local host, or click **Local limits** in the Compute subbar once the local host is attached (matched by persisted `machineId` first, then hostname, so custom-named local runners stay recognized).
- **Execution wall & explicit `wall-host` opt-in:** **Container** is selected by default whenever a container engine is available. Switching to **Host (unisolated)** is an explicit opt-in that displays an `UNISOLATED_HOST · boundary: app` notice because jobs execute directly on the host OS without container filesystem or network isolation.
- **Wall preservation on device-limit edits:** Adjusting device allowlists in **Local limits** (or via `thermite machines local-host-configure`) preserves the currently attached machine's wall mode so restricting GPUs never silently downgrades `wall-container` to `wall-host`.

1. Open **Compute** (`#/compute`) and click **Add machine › This machine** (if not yet attached) or **Local limits** (if already attached).
2. Confirm the **Execution wall** selection (**Container** default, or explicit **Host (unisolated)** opt-in).
3. By default, all detected devices are available. Uncheck any GPU or CPU device you want to keep off-limits (for example reserving your display GPU while letting Thermite use a second compute GPU; at least one device must stay checked).
4. Click **Attach this machine**, **Apply device limits**, **Apply wall mode**, **Apply configuration**, or **Allow all detected devices**.

You can inspect or update the same local host configuration from the CLI:

```sh
thermite machines local-host-get --json

# Restrict the local host runner to cpu-0 and cuda-1 (preserves the attached wall mode)
thermite machines local-host-configure --devices cpu-0,cuda-1 --json

# Explicitly switch wall mode or re-allow all detected local devices
thermite machines local-host-configure --devices null --wall container --json
```

## Verify it worked

- Run `thermite run thermite.yaml --dry-run` and confirm matched machines, pools, and headroom pass with zero blocking errors.
- Open **Compute › `<machine>`** while a run is active and verify active leases show the expected `deviceIds`, isolation mode (`Exclusive`, `MIG`, or `MPS`), probed CPU topology (`8P + 12E · 28 threads`), and allocated CPU/RAM/GPU share.

## Next steps

- [Add a runner](add-a-runner.md) — enroll additional Linux GPU or macOS Apple Silicon machines into your pool.
- [Configure runtimes and artifacts](configure-runtimes-and-artifacts.md) — configure NVIDIA CDI, custom Dockerfiles, and read-only mounts.
- [Judging and statistics](../explanation/judging-and-statistics.md) — A/A noise calibration and interleaved A/B + B/A timing details.
- [Campaign YAML reference](../reference/campaign-yaml.md#resources-parallelism-and-limits) — full `resources`, `parallelism`, and `limits` schema.
