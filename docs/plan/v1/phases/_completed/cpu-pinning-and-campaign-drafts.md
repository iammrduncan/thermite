# Physical CPU Core Pinning (`--cpuset-cpus`) & Resumable Campaign Studio Drafts

**Track:** `Feature / Plugin` *(Core CPU topology probing, exact `--cpuset-cpus` pinning & multi-pool CPU allocator + Core persisted Campaign Studio drafts & `campaign.guided` session resume)*  
**Status:** `Completed (Archived — Gate 6 Closed)` *(Gate 5 approved `2026-12-27`, Decisions `1A`–`4A`; archived to `phases/_completed/` and `mockups/_completed/` on `2026-12-29`)*  
**Intake (Gate 1):** Owner workflow feedback (`2026-12-27`) · Refines `REQ-024`, `REQ-097`, `REQ-151`, `REQ-152`, `REQ-153` and proposes **`REQ-164`–`REQ-167`** in [`requirements.md`](../../requirements.md) · Wave / Goal **`v1.0.0-alpha.3` Deterministic CPU Compute & Authoring Continuity**  
**UX Mockup (Gate 4):** [`docs/plan/v1/mockups/_completed/cpu-pinning-and-campaign-drafts/`](../../mockups/_completed/cpu-pinning-and-campaign-drafts/) *(`mockup.json` + commit-pinned inline `ui.patch` + `mock.tsx` pinned to `baseCommit = 3ce4cddf`, previewed via `npm run ui:mockup` at `1440px` & `390px`, Light & Dark, Cozy/Glass/Crisp)*  
**Verified `v1/alpha.3` Baseline (`HEAD` `074efccd`):** `CORE_ACTIONS = 90` · `CONTROL_TABLES = 30` (`017_unwrap_double_encoded_jsonb`) · `PLUGIN_UI_SLOTS = 14` · `BUNDLED_PLUGINS = 6` (`dashboards`, `notebooks`, `thermy`, `git-sync`, `nats`, `web`) · **LOC bound:** `<= 2,400` prod LOC (`Core Sans-I/O CPU topology/cpuset parser & slot allocator <= 480`, `Core API/YAML/schemas & draft actions <= 340`, `Runner device-cpu sysfs probe + wall-container/wall-host cpuset enforcement <= 460`, `Control draft storage/handlers + runtime cpuset dispatch <= 420`, `Core UI multi-pool CPU picker + Step 1/2 draft resume <= 540`, `Bundled thermy guided-session rehydration & Workbench resume CTA <= 160`) + `<= 1,100` test LOC · **Deployment impact:** **Control + Runner update** (`+1` Core SQL migration `018_campaign_drafts` [`CONTROL_TABLES` `30 → 31`], `+4` `CORE_ACTIONS` [`90 → 94`], `0` new `PLUGIN_UI_SLOTS`, `0` new containers, `0` new runtime npm deps, `plugin-breaks.json: []`). Existing runners stay compatible (falling back cleanly to flat core counts until upgraded).

- **Honest CPU topology probing & exact `--cpuset-cpus` pinning (Part A):** `device-cpu` probes real physical core layout (physical cores, logical CPUs, SMT sibling pairs, hybrid P-core / E-core groups via Linux sysfs, NUMA nodes, and enforceable cpuset method). Campaigns and live `ResourceAllocationPicker` pools can slice a single CPU host into disjoint Worker, Judge, Shared, and Lane-pinned CPU pools with P-core / E-core class selection, 1-thread-per-core SMT isolation, and explicit `--cpuset-cpus` enforcement on container walls (plus Linux `taskset` on `wall-host`, honestly reported in `selfTest()`).
- **Disjoint per-slot core admission with zero silent fallback:** Core's Sans-I/O scheduler assigns disjoint physical cores per active job lease (`ResourceLease.cpusetCpus`) and refuses overlapping core/SMT-sibling admission when isolation is requested. Requests for hard core pinning on a host without cpuset support fail closed with an explicit diagnostic rather than silently running unpinned.
- **Persisted, resumable Campaign Studio drafts across all 3 setup paths (Part B):** Leaving `#/campaigns/new` no longer discards an in-progress `thermite.yaml`, compute allocation, or Guided Campaign Studio conversation. Control persists drafts in `thermite_campaign_drafts` (`campaigns.drafts_{list,get,save,delete}`), surfaces a compact **"Continue a draft"** list on Step 1 (hidden when `0` drafts exist), deep-links via `#/campaigns/new?draft=<draftId>`, rehydrates the linked `campaign_setup` Thermy thread seamlessly, and adds a 1-click **"Resume in Campaign Studio"** header action on `campaign_setup:*` threads in Thermy Workbench.

**What prompted this:**
> Owner feedback (`2026-12-27`) during live hybrid-CPU Hill-Climb campaign setup:
> 1. On a hybrid CPU host (e.g., 8 P-cores / 16 SMT threads + 12 E-cores = 28 logical CPUs), Thermite currently probes only a flat core count, applies cgroup `--cpus` time quota without `--cpuset-cpus` affinity, and collapses CPU hosts to one single `CPU pool` dropdown in `ResourceAllocationPicker` — making it impossible to dedicate disjoint P-cores to Judge vs. Worker pools or prevent OS scheduling onto E-cores / shared SMT siblings.
> 2. Leaving Guided Campaign Studio drops the live YAML/form draft and resets the guided Thermy session on unmount, forcing users to manually save Markdown pages just to resume designing a campaign later.

---

## 0. Core or plugin (Gate 3)

**Placement:** **Core (`packages/core`, `packages/runner`, `packages/control`, `packages/ui`) + tiny additive handoff in bundled `thermy` plugin (`packages/control/src/plugins/thermy/`)** — following [`README.md`](../../README.md) §1, [`decisions.md`](../../decisions.md) §1, and `AGENTS.md` Tenets #1–#5.

### 0.1 Core vs. Plugin Split Matrix

| Concern | Placement | Rationale (Gate 3) |
| --- | --- | --- |
| `CpuTopology` schema on `DeviceInfo`, `parseCpuSet`/`formatCpuSet`/`resolvePoolCpuSet`/`allocateCpuSetForJob`, additive `cpuSet`/`cpuCoreClass`/`cpuSmtPolicy` on `ResourcePoolEntry`, `cpusetCpus` on `ResourceLease` & `ZoneLimits`, YAML/patch/diff support, CPU Hill-Climb overlap & hybrid-core timing checks | **Core (`packages/core/src/{machine,plugin,campaign,api}/`)** | Every CPU campaign and runner needs honest core topology, disjoint core-slot admission, and declarative/exact CPU pinning in `thermite.yaml`. Pure Sans-I/O with zero `node:*` imports (`AGENTS.md` Tenet #4). |
| Linux sysfs CPU topology probe (`/sys/devices/system/cpu/` + `/sys/devices/cpu_{core,atom}/cpus`) in `device-cpu`, Podman/Docker `--cpuset-cpus` enforcement & cgroup v2 `cpuset` probe in `wall-container`, optional Linux `taskset -c` & honest `selfTest()` in `wall-host`, `THERMITE_CPUSET_CPUS` + pinned thread-count env in `worker.ts` | **Core Runner (`packages/runner/src/{devices/device-cpu.ts,wall/container.ts,worker.ts}`)** | `device-cpu` and execution walls are built-in Core Runner primitives; pinning must live inside the execution wall and be verified honestly by `selfTest()`. |
| Control scheduler & runtime cpuset slot assignment (`buildJobResourceLease`, `canAdmitJobOnMachine`, `campaigns.dry_run` CPU topology/overlap validation) | **Core Control (`packages/control/src/{runtime.ts,engine/scheduler.ts,door/handlers.ts}`)** | Single-writer admission control must track active `cpusetCpus` leases across jobs and external leases (notebooks) to prevent two concurrent jobs from colliding on the same physical cores. |
| Persisted campaign drafts: SQL migration `018_campaign_drafts` (`thermite_campaign_drafts`), 4 `CORE_ACTIONS` (`campaigns.drafts_{list,get,save,delete}`), optional `draftId` cleanup on `campaigns.create` | **Core (`packages/core/src/api/actions.ts`, `packages/control/src/{record/migrations.ts,record/drafts.ts,door/handlers.ts}`)** | Resumable drafts serve **all 3 setup paths** (Guided, Template + Assistant, and Full Manual, including `--no-thermy` deployments), belong on the Single Action Surface (REST/MCP/CLI/`ThermiteClient`), and avoid cross-schema reads between Core and `plugin_thermy`. |
| Multi-pool CPU allocation & core-pinning UI in `ResourceAllocationPicker.tsx` + Step 1 `"Continue a draft"` & Step 2 auto-save/resume in `CampaignsView.tsx` + additive draft/session props on `PluginGuidedCampaignContext` | **Core UI (`packages/ui/src/app/{ResourceAllocationPicker.tsx,CampaignsView.tsx,plugin-bridge.ts,api.ts}`)** | Zero `"thermy"` identifiers in `packages/ui/src/`. Works identically in Manual (`--no-thermy`), Guided, and `RunConfigSheet`. |
| Rehydrating linked `guidedSessionId`/`guidedScopeId` inside `campaign.guided` (`ThermyCampaignGuidedPane`) instead of unconditionally resetting on mount, plus 1-click `"Resume in Campaign Studio"` header button on `campaign_setup:*` threads in Thermy Workbench | **Bundled Core Plugin (`packages/control/src/plugins/thermy/ui/client.mjs`)** | Conversational session binding and Workbench header navigation stay strictly inside `thermy` while consuming Core's `campaigns.drafts_list` action through `ThermiteClient`. |

- **Smallest `PluginApi` hook needed:** Zero new `PLUGIN_UI_SLOTS` (`14 → 14`) and zero breaking changes (`packages/core/src/plugin/plugin-breaks.json` stays `[]`). `PluginGuidedCampaignContext` gains strictly optional additive properties (`draftId?`, `guidedSessionId?`, `guidedScopeId?`, `draftSaveState?`, `onBindGuidedSession?`); `ZoneLimits` gains optional `cpusetCpus?: string`; `DeviceInfo` gains optional `cpuTopology?: CpuTopology`.
- **Idle cost when disabled / `--no-thermy` (`THERMITE_DISABLE_THERMY=1`):** `0` processes, `0` background timers, `0` plugin DB tables, `0` LLM calls, `0` `thermy` UI bytes. Core manual drafts and CPU pinning still work 100% standalone.

### 0.2 Single Action Surface (`CORE_ACTIONS` `90 → 94`, `AGENTS.md` Tenet #1)

| Action Name | HTTP Route | Capability | MCP Metadata | Input / Output Summary |
| --- | --- | --- | --- | --- |
| `campaigns.drafts_list` | `GET /v1/campaigns/drafts` | `runs:read` | `readOnly: true` | **In:** `{ limit?: 1..50, includeLaunched?: boolean }` · **Out:** `{ drafts: CampaignDraftSummary[] }` (newest-first, caller-principal scoped: `draftId`, `name`, `mode`, `entry`, `templateId?`, `repoUrl?`, `guidedSessionId?`, `guidedScopeId?`, `dryRunValid?`, `status`, `updatedAt`, `createdAt`) |
| `campaigns.drafts_get` | `GET /v1/campaigns/drafts/:draftId` | `runs:read` | `readOnly: true` | **In:** `{ draftId }` · **Out:** `{ draft: CampaignDraftDetail }` (full `yaml`, `structuredState?`, `gitCredentialId?`, `guidedSessionId?`, `guidedScopeId?`, `lastDryRun?`, `launchedRunId?`) |
| `campaigns.drafts_save` | `POST /v1/campaigns/drafts` | `runs:write` | `idempotent: true` | **In:** `{ draftId?, name?, mode, entry, templateId?, blankMode?, repoUrl?, gitCredentialId?, yaml, structuredState?, guidedSessionId?, guidedScopeId?, lastDryRun?, expectedUpdatedAt? }` · **Out:** `{ draft: CampaignDraftDetail }` (upsert by `draftId` or mint `draft_<ulid>`; enforces `<= 50` active drafts/principal and `<= 256 KiB` YAML) |
| `campaigns.drafts_delete` | `DELETE /v1/campaigns/drafts/:draftId` | `runs:write` | `destructive: true` | **In:** `{ draftId }` · **Out:** `{ deleted: true, draftId }` (deletes only caller-owned draft; never deletes linked Thermy chat history) |

**Additive existing-action extensions (backwards compatible):**
- `campaigns.create`: optional `draftId?: string` — when provided and caller-owned, marks/cleans up the draft atomically once the campaign is created so Step 1 never shows stale already-launched drafts.
- `campaigns.dry_run`, `campaigns.validate`, `runs.update_config`, `runs.update_campaign`, `machines.list`, `machines.get`: inherit additive `CpuTopology` on `DeviceInfoSchema` and `cpuSet` / `cpuCoreClass` / `cpuSmtPolicy` on `ResourcePoolEntrySchema` automatically via shared Zod schemas (every new field carries a concise `.describe(...)` for `check:docs` Check #8).

### 0.3 Agent Wall, PolicyGrant & Security Check (`AGENTS.md` Tenet #5)

- **Structural agent isolation:** `run_worker` and `run_advisor` principals receive unconditional `403 FORBIDDEN` on all `campaigns.drafts_*` routes across REST, MCP, and Door. Workers and advisors can never inspect, tamper with, or forge campaign drafts or CPU pin specs.
- **Principal scoping & audit:** `thermite_campaign_drafts` scopes every row by `owner_principal_id` (`owner` for interactive owner sessions; `grant:<id>` / `principalId` for API tokens). `viewer` (`runs:read`) can list/read only drafts within its principal; `operator`/`autonomous_delegate`/`owner` (`runs:write`) can create/save/delete their own drafts. Every `campaigns.drafts_save` and `campaigns.drafts_delete` emits a `thermite_audit` row.
- **Zero secret persistence in drafts:** Drafts store only `gitCredentialId` references (never tokens, keys, passwords, or embedded repo credentials). `campaigns.drafts_save` runs `validateSafeRepoUrl` to reject embedded URL credentials (`https://user:pass@...`).
- **Runner command-injection & honest-wall safety:** `cpusetCpus` is strictly validated against `/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/` with bounded CPU IDs (`0..4095`, `<= 256` chars) in Core, Control, AND Runner before ever passing to `--cpuset-cpus` or `taskset -c`. `wall-host` continues reporting `boundary: "app"` (never claims OS container isolation) and honestly distinguishes `probes.cpuset = "taskset"` vs `"unavailable"`.

---

## 1. Research & prior art (Gate 2)

### 1.1 Thermite Today — Exact Codebase Audit (`HEAD 074efccd`)

Inspected directly across `packages/core`, `packages/runner`, `packages/control`, and `packages/ui`:

1. **Flat CPU probing (`packages/runner/src/devices/device-cpu.ts:190-211`):**
   - `createCpuDevicePlugin().probe()` reads only `os.cpus().length` and `os.totalmem()`, returning a single `{ id: "cpu-0", kind: "cpu", name: "<model> (<N> cores)", cpuCores: N }`.
   - It does not distinguish physical cores vs. SMT threads, hybrid P-cores vs. E-cores, NUMA nodes, or whether the runner's cgroup v2 hierarchy delegates `cpuset`.
2. **Quota-only container flags, zero core affinity (`packages/runner/src/wall/container.ts:873-880`, `worker.ts:445-460`):**
   - `buildCommonContainerFlags` passes `--cpus <N>` (CFS CPU bandwidth quota), never `--cpuset-cpus`. Under CFS quota alone on hybrid Intel architectures (e.g. 8 P-cores + 12 E-cores) or loaded multi-lane boxes, the Linux scheduler freely migrates a 1-core Hill-Climb Judge process across P-cores, E-cores, and SMT siblings shared with active Worker lanes — producing huge timing jitter.
   - `worker.ts` sets `THERMITE_CPU_CORES` and thread-count env vars (`OMP_NUM_THREADS`, etc.) from `limits.cpuCores`, with no `THERMITE_CPUSET_CPUS` export or affinity verification.
3. **Single-dropdown CPU pool bottleneck in UI (`packages/ui/src/app/ResourceAllocationPicker.tsx:1056-1118, 1344-1416`):**
   - When `gpus.length === 0` (or `!gpuPool`), `MachineHardwareSection` renders a single `CPU pool` row with one `M.Select` (`Worker` / `Judge` / `Shared` / `Lane #N` / `Unassigned`), and `rebuildPoolsFromRoleAssignment` creates at most one `ResourcePoolEntry` per CPU machine.
   - Even if `thermite.yaml` declares separate `worker` and `judge` CPU pools on the same machine, the UI collapses them to the first matching role (`lookupDeviceRole`) and has no controls for per-pool core counts, P-core/E-core class, SMT-sibling isolation, or explicit core sets.
   - Furthermore, the bottom `CPU limit` / `RAM limit` inputs mutate `resources.machines[i]` (total host slice), not per-pool CPU budgets when partitioning one host between Worker and Judge.
4. **Ephemeral Campaign Studio state (`packages/ui/src/app/CampaignsView.tsx:1480-1650`, `packages/control/src/plugins/thermy/ui/client.mjs:8613-8646`):**
   - All `NewCampaignView` state (`draft`, `rawYaml`, `allocation`, `parallelism`, `modelConfig`, `extensions`, `knowledge`, `gitAuthChoice`) lives strictly in component `useState` — navigating to Compute, Knowledge, or Thermy Workbench immediately discards it.
   - `ThermyCampaignGuidedPane` calls `store.resetGuidedSession()` on unmount (`client.mjs:8621`), so returning to `#/campaigns/new?path=guided` always opens a brand-new blank thread even though the previous `campaign_setup:<uid>` thread is already durably stored in `plugin_thermy.session_owners` (`scope_kind = 'page'`).

### 1.2 Prior Art & Platform Mechanics

| System / Spec | Mechanism | What We Adopt | What We Reject / Avoid |
| --- | --- | --- | --- |
| **Linux sysfs CPU topology & Intel hybrid PMU** (`Documentation/ABI/testing/sysfs-devices-system-cpu`, `Documentation/admin-guide/hw-vuln/core-scheduling.rst`) | `/sys/devices/system/cpu/cpu*/topology/{core_id,physical_package_id,thread_siblings_list}` gives exact physical cores & SMT sibling pairs; `/sys/devices/cpu_core/cpus` & `/sys/devices/cpu_atom/cpus` give kernel-authoritative P-core and E-core logical CPU masks on hybrid x86 (with `cpu_capacity` fallback on ARM big.LITTLE). | Pure read-only sysfs file reads (`0` shell-outs, `0` root privileges, `< 5 ms`), deterministic sorting of physical cores & sibling pairs, graceful uniform fallback on VMs/non-hybrid CPUs/macOS. | Fragile `lscpu` text parsing or brittle CPU model-name regex tables. |
| **OCI / Podman / Docker `--cpuset-cpus` + cgroup v2 delegation** (`podman-run(1)`, Linux `cgroup-v2` `cpuset` controller) | `--cpuset-cpus=0,2,4` binds container threads strictly to those logical CPUs via cgroup v2 `cpuset.cpus`; rootless Podman requires systemd cgroup v2 `Delegate=yes` (already present in many systemd user units, otherwise detectable at `selfTest()`). | Enforce `--cpuset-cpus` on `wall-container` alongside `--cpus`; actively probe `cpuset` availability in `selfTest()` and surface exact systemd delegation remediation hint if unavailable. | Silently ignoring `cpusetCpus` when rootless Podman lacks `cpuset` delegation (violates Thermite's honest-walls invariant). |
| **Slurm `cpu_bind=cores` & Kubernetes Topology Manager (`single-numa-node` / `Static` CPU Manager)** | Assigns disjoint physical cores per container/job from an exclusive pool so concurrent workloads cannot contend on the same core or SMT sibling. | Disjoint per-slot `cpusetCpus` allocation in Core's Sans-I/O admission engine (`canAdmitJobOnMachine` + `allocateCpuSetForJob`), honoring `one_thread_per_core` so a sibling thread stays idle during benchmarks. | Complex host-wide daemon reservers or mutating host `isolcpus` boot params automatically. |
| **Linear / GitHub / Notion Resumable Drafts** | Quiet auto-save of in-progress authoring forms into server-backed drafts with a compact resume strip at entry (hidden when empty) and deep-linkable URLs (`?draft=<id>`). | Server-persisted `thermite_campaign_drafts` (works across browsers/devices + CLI/MCP), lazy first-write (zero empty trash drafts on browse), debounced auto-save (`~800 ms`) + instant save on assistant draft patches, compact Step 1 `"Continue a draft"` section hidden at `0` drafts. | `localStorage`-only drafts (lost across devices/browsers and invisible to Thermy/CLI) or auto-creating ghost `campaigns` rows in PostgreSQL before Launch. |

### 1.3 Spikes / Measurements & What Was Not Tested Yet
- **Verified locally (`HEAD 074efccd`):** Audited `device-cpu.ts`, `wall/container.ts`, `worker.ts`, `core/src/machine/{types,resources}.ts`, `core/src/campaign/{yaml,patch,diff}.ts`, `control/src/runtime.ts`, `control/src/record/migrations.ts`, `ui/src/app/{ResourceAllocationPicker,CampaignsView,plugin-bridge}.tsx`, and `thermy/ui/client.mjs`.
- **Verified in Gate 4 interactive mockup:** Real Chromium `1440×900` & `390×844` Light/Dark layout for Step 1 `"Continue a draft"`, Step 2 Guided Studio resume + saved indicator, and multi-pool hybrid CPU pinning inside `ResourceAllocationPicker` (both New Campaign and Run Config).
- **Deferred to Gate 6 (real hardware verification):**
  - Rootless Podman `--cpuset-cpus` probe behavior under systemd user units (both with and without `Delegate=yes`).
  - Linux sysfs P-core / E-core mask parsing on real hybrid x86 hardware vs. uniform EPYC/Xeon VMs vs. ARM big.LITTLE vs. macOS fallback.

---

## 2. Architecture & Design Contracts

### 2.1 Part A — CPU Topology, Pinning Schema & Disjoint Core Allocation

```mermaid
flowchart LR
  Sysfs["Runner device-cpu.probe()<br/>Linux sysfs topology + hybrid P/E masks"] --> Machine["MachineState.devices[cpu-0]<br/>cpuTopology (read-only)"]
  Machine --> Picker["ResourceAllocationPicker<br/>Worker / Judge / Lane CPU pools<br/>coreClass · SMT policy · explicit cpuSet"]
  Picker --> YAML["thermite.yaml<br/>resources.pools[]"]
  YAML --> DryRun["campaigns.dry_run<br/>overlap · bounds · hybrid timing check"]
  YAML --> Alloc["Core Sans-I/O allocateCpuSetForJob()<br/>disjoint physical cores per active job"]
  Alloc --> Lease["ResourceLease.cpusetCpus<br/>e.g. '0,2,4,6' (P-cores, 1 thr/core)"]
  Lease --> Wall["wall-container: --cpuset-cpus 0,2,4,6<br/>wall-host (Linux): taskset -c 0,2,4,6<br/>env: THERMITE_CPUSET_CPUS=0,2,4,6"]
```

1. **Additive `CpuTopology` on `DeviceInfo` (`packages/core/src/machine/types.ts`):**
   - `physicalCores: number`, `logicalCpus: number`, `smtEnabled: boolean`, `hybrid: boolean`, `numaNodes: number`.
   - `groups: readonly CpuCoreGroup[]` where each group carries `{ kind: "p_core" | "e_core" | "standard", label: string, physicalCores: number, logicalCpus: readonly number[], primaryLogicalCpus: readonly number[], smtSiblings?: readonly (readonly number[])[] }`.
   - `cpusetEnforceable: boolean` and `cpusetMethod: "cgroup_cpuset" | "taskset" | "none"` (plus optional `cpusetDetail?: string` when unenforceable, e.g. rootless Podman missing systemd `Delegate=yes`).
   - Backwards compatibility: runners that do not report `cpuTopology` remain valid; Control treats them as uniform unprobed hosts (`cpusetEnforceable: false` for topology-dependent features, while still accepting explicit `cpuCores` quota).

2. **Additive CPU Pinning Fields on `ResourcePoolEntry` (`packages/core/src/machine/resources.ts` & `thermite.yaml`):**
   - `cpuSet?: string` (`cpu_set` YAML alias): explicit Linux cpuset list/range (e.g. `"0,2,4,6"` or `"16-23"`). Parsed and canonicalized by pure `parseCpuSet()` / `formatCpuSet()`.
   - `cpuCoreClass?: "any" | "p_core" | "e_core"` (`cpu_core_class` alias): declarative core-class filter resolved against probed `cpuTopology.groups`. Ignored only if `cpuSet` explicitly overrides it (dry-run warns if both are specified and disagree).
   - `cpuSmtPolicy?: "allow_smt" | "one_thread_per_core"` (`cpu_smt_policy` alias): when `"one_thread_per_core"`, slots allocate strictly from `primaryLogicalCpus` (1 logical CPU per physical core) and mark the sibling logical CPU reserved for the duration of the lease so no other job can share that physical core's pipeline!
   - **Canonical YAML example (1 hybrid host split cleanly into Worker + Judge P-core pools):**
     ```yaml
     device: cpu
     resources:
       pools:
         - poolId: worker-cpu-bench-01
           role: worker
           machineId: mach_cpu_bench_01
           gpuShare: 0
           cpuCores: 4
           cpuCoreClass: p_core
           cpuSmtPolicy: one_thread_per_core
           cpuSet: "0,2,4,6"
           memoryMb: 12288
         - poolId: judge-cpu-bench-01
           role: judge
           machineId: mach_cpu_bench_01
           gpuShare: 0
           cpuCores: 2
           cpuCoreClass: p_core
           cpuSmtPolicy: one_thread_per_core
           cpuSet: "8,10"
           memoryMb: 8192
     parallelism:
       workerLanes: 2
       judgeConcurrency: 1
       experimentDemand:
         cpuCores: 2
         memoryMb: 4096
     ```

3. **Disjoint Per-Slot Allocation & Validation (`packages/core/src/machine/resources.ts`):**
   - `computePoolSlots` derives effective CPU capacity from `parseCpuSet(pool.cpuSet).length` when `cpuSet` is set (or filtered `cpuCoreClass` + `cpuSmtPolicy` group capacity when declarative), capped by `pool.cpuCores` if also provided.
   - `validateMachineCpuPools(pools, machine)` checks across all pools pinned to the same machine:
     - **Hard error** if any CPU ID in `cpuSet` does not exist on the probed machine.
     - **Hard error** if `judge` and `worker` (or `{ laneId }`) pools on the same machine have **overlapping physical cores** (same logical CPU OR same physical core's SMT sibling when `one_thread_per_core` is set).
     - **Hard error** if `cpuCoreClass: "p_core"` or `"e_core"` is requested on a machine whose probed topology has `0` matching cores (or is non-hybrid).
     - **Hard error** (fail closed) if a pool sets `cpuSet` or `cpuCoreClass !== "any"` on a machine whose runner reports `cpusetEnforceable === false`, with an exact remediation message (e.g. upgrade runner / enable systemd cgroup v2 `Delegate=yes` / install `util-linux` `taskset` on `wall-host`).
     - **Warning** in `hill_climb` mode when a CPU Judge runs on a hybrid machine with no `cpuSet` / `cpuCoreClass` pinning (risk of P-core ↔ E-core migration jitter) or shares an unpinned CPU pool with concurrent workers (`REQ-097` timing honesty extended to CPU without retroactively breaking existing unpinned runs).
   - At dispatch time (`buildJobResourceLease` + `canAdmitJobOnMachine`), Control computes currently busy logical CPUs (and reserved SMT siblings) across active `state.jobs` + `externalLeases` on `machineId`, picks the next disjoint `ceil(perSlotCpuCores)` CPUs from the pool's resolved CPU list, and stamps `cpusetCpus` + `cpuSmtExclusive` onto `ResourceLease`.

4. **Runner Enforcement (`packages/runner/src/`):**
   - `wall-container`: adds `--cpuset-cpus <limits.cpusetCpus>` in `buildCommonContainerFlags`; in `selfTest()`, probes a tiny container invocation with `--cpuset-cpus 0` (or first online CPU) to verify actual cgroup v2 `cpuset` delegation and reports `probes.cpuset = "enforced"` or `"unavailable: <reason>"`.
   - `wall-host`: on Linux, probes `taskset --version` in `selfTest()` (`probes.cpuset = "taskset"` or `"unavailable"`); when `limits.cpusetCpus` is set on Linux with `taskset`, prefixes `spawnInProcessGroup` with `["taskset", "-c", limits.cpusetCpus, ...argv]`; on macOS or missing `taskset`, fails closed if `limits.cpusetCpus` was explicitly required.
   - `worker.ts`: propagates `job.resourceLease?.cpusetCpus` into `zone.limits.cpusetCpus`, exports `THERMITE_CPUSET_CPUS` and `THERMITE_CPU_PINNED=1`, and sets `OMP_NUM_THREADS`/`OPENBLAS_NUM_THREADS`/`MKL_NUM_THREADS`/`NUMEXPR_NUM_THREADS` to the exact count of pinned CPUs.

### 2.2 Part B — Persisted, Resumable Campaign Studio Drafts

```mermaid
flowchart TD
  Step1["#/campaigns/new (Step 1)<br/>Continue a draft (hidden when 0)<br/>+ 3 Path Cards"]
  ResumeCard["Click Resume on saved draft"]
  NewPath["Click Path 1 / 2 / 3 (fresh)"]
  Workbench["Thermy Workbench (#/plugins/thermy)<br/>campaign_setup:* thread header:<br/>'Resume in Campaign Studio →'"]

  Step1 --> ResumeCard
  Step1 --> NewPath
  ResumeCard --> Studio["#/campaigns/new?draft=draft_xxx<br/>Hydrates YAML, pools, models, repo<br/>+ linked guidedSessionId/guidedScopeId"]
  Workbench --> Studio
  NewPath --> FreshStudio["#/campaigns/new?path=...<br/>0 DB rows until first edit or chat message"]
  FreshStudio -- "First edit / apply_draft / chat turn" --> AutoSave["campaigns.drafts_save (debounced 800ms)<br/>Replaces URL hash -> ?draft=draft_xxx<br/>Header pill: 'Saved · just now'"]
  Studio -- "Edit / apply_draft / switch Manual↔Guided" --> AutoSave
  AutoSave -- "Launch campaign (campaigns.create { draftId })" --> Run["Active Run<br/>Draft marked launched / removed from Step 1"]
```

1. **Core SQL Migration `018_campaign_drafts` (`packages/control/src/record/migrations.ts`):**
   ```sql
   CREATE TABLE IF NOT EXISTS thermite_campaign_drafts (
     draft_id TEXT PRIMARY KEY,
     owner_principal_id TEXT NOT NULL DEFAULT 'owner',
     name TEXT NOT NULL DEFAULT '',
     mode TEXT NOT NULL DEFAULT 'hill_climb',
     entry TEXT NOT NULL DEFAULT 'manual',
     template_id TEXT,
     blank_mode TEXT,
     repo_url TEXT,
     git_credential_id TEXT REFERENCES thermite_git_credentials(id) ON DELETE SET NULL,
     yaml TEXT NOT NULL DEFAULT '',
     structured_state JSONB NOT NULL DEFAULT '{}'::jsonb,
     guided_session_id TEXT,
     guided_scope_id TEXT,
     last_dry_run JSONB,
     status TEXT NOT NULL DEFAULT 'draft',
     launched_run_id TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   );
   CREATE INDEX IF NOT EXISTS idx_campaign_drafts_owner_updated
     ON thermite_campaign_drafts (owner_principal_id, status, updated_at DESC);
   CREATE INDEX IF NOT EXISTS idx_campaign_drafts_guided_scope
     ON thermite_campaign_drafts (owner_principal_id, guided_scope_id)
     WHERE guided_scope_id IS NOT NULL;
   ```
   - `structured_state` stores lightweight non-secret UI authoring state not fully represented in partial/unsaved YAML (`rawYamlMode`, `allocation`, `parallelism`, `modelConfig`, `knowledge`, `extensions`, `gitAuthChoice`, `step`) so resuming mid-sentence or mid-YAML never loses form selections.
   - `guided_session_id` and `guided_scope_id` are opaque strings (`0` foreign keys into `plugin_thermy` or `thermy_fxbot`). If `thermy` is disabled (`--no-thermy`), the draft still opens cleanly in Step 2C Manual with all YAML, compute pools, and settings intact!

2. **Lifecycle & Cleanliness Guarantees:**
   - **Zero ghost rows on browse:** Opening Step 1, peeking at a template modal, or entering Step 2A and immediately clicking Back creates **`0` DB rows**. Persistence begins on the first user edit, first `campaign_setup.apply_draft` patch, first Guided chat send, or explicit `"Save draft"` action.
   - **Zero-loss navigation:** Once persisted, `CampaignsView` replaces the hash smoothly to `#/campaigns/new?draft=<draftId>` (preserving `&path=manual` when switched to Manual). Refreshing the browser, opening Compute to inspect a machine, checking a KB note, or returning tomorrow resumes the exact YAML, compute pools, preflight state, and Guided chat thread.
   - **Optimistic freshness:** `campaigns.drafts_save` accepts optional `expectedUpdatedAt` (if two tabs edit the same draft, newer saves win explicitly or warn without silent corruption; single-tab auto-save stays invisible).
   - **Clean Step 2A/2B unmount:** `ThermyCampaignGuidedPane` no longer calls `store.resetGuidedSession()` destructively when an active `draftId` is bound — instead, fresh visits (`!draftId`) reset to a clean `campaign_setup:<uid>`, while resumed visits (`draftId` with `guidedSessionId` / `guidedScopeId`) hydrate that exact session via `store.hydrateGuidedSession(guidedSessionId, guidedScopeId)` and fetch its persisted turns via `thermy.session_get`.

---

## 3. UX & Information Architecture (Gate 4)

### 3.1 Four Mandatory IA Questions
1. **Which existing Core IA surface does this live in?**
   - **Part A (CPU Pinning & Multi-Pool CPU UI):** Lives strictly inside existing `ResourceAllocationPicker.tsx` (embedded in `#/campaigns/new` Step 2A/2B/2C and `RunConfigSheet` › Compute) plus a quiet read-only topology subtitle on existing `ComputeView` machine rows (`8P + 12E · 28 threads`). **Zero new nav items, zero new screens, zero new modals.**
   - **Part B (Resumable Campaign Drafts):** Lives inside existing `#/campaigns/new` (compact **"Continue a draft"** section above the 3 Path Cards on Step 1, hidden when `0` drafts; quiet `"Saved · just now"` status indicator in Step 2 top bar) plus a single contextual **"Resume in Campaign Studio →"** button in the existing Thermy Workbench header strictly when viewing a `campaign_setup:*` thread linked to an active draft. **Zero new top-level nav items or tabs.**
2. **What is the simplest form that solves the problem?**
   - **CPU Picker:** Keep the exact existing Simple-First default (Worker Lanes + `Auto-balanced` / `Custom pools` + `Worker Pool` / `Judge Pool` summary cards). Inside `Advanced pool & hardware allocation`, replace the single collapsed `CPU pool` dropdown with clean **CPU pool rows** (one row per role slice on that host — e.g. `Worker pool` + `Judge pool` + `+ Add CPU pool` button) mirroring the visual rhythm of per-GPU rows. Each row shows Role (`Worker` / `Judge` / `Shared` / `Lane #N`), Core class (`P-cores` / `E-cores` / `Any` — shown only when hybrid topology is probed), SMT isolation toggle (`1 thread/core` vs `SMT`), core count, and collapsible/inline exact `--cpuset-cpus` range (`0,2,4,6`) with live disjointness validation.
   - **Drafts:** On Step 1, show at most 3 most-recent drafts inline (with `Show all (N)` expand only if `> 3`) using clean 1-line horizontal cards (name/untitled, mode badge, path icon, relative age, `Resume →` button, subtle `Trash` delete icon). When `0` drafts exist (`fresh-install`), render **zero** extra DOM so Step 1 stays identical to today.
3. **What should be removed, collapsed, or simplified to make room?**
   - **Removed/replaced:** Remove the broken single-role `CPU pool` fallback row in `MachineHardwareSection` when splitting a CPU host into multiple pools, and remove the misleading host-level `CPU limit` input ambiguity when explicit per-pool CPU slices are configured (showing clear pool total vs. available cores, e.g. `6 / 8 P-cores · 0 / 12 E-cores allocated`).
   - **Subtracted noise:** Zero `"Save draft"` modal popups, zero `"Drafts"` sidebar tab, zero colored/thick left borders (all alerts/warnings use Magnesium flat `1px` hairlines + circular `6px` `Dot`/`Status` per `AGENTS.md` Tenet #6).
4. **How does it behave across `fresh-install`, `active-lab`, `attention-needed`, `1440px` & `390px`, Light & Dark?**
   - **`fresh-install`:** `0` saved drafts → Step 1 renders only the 3 clean Path cards; `0` machines → CPU picker shows existing empty compute link cleanly.
   - **`active-lab`:** Step 1 shows 2 in-progress drafts (1 Guided hybrid-CPU Hill-Climb draft with Thermy thread badge, 1 Manual Goal draft) with 1-click `Resume`; Step 2 shows `"Saved · 2m ago"` + full resumed Guided chat & Draft; CPU picker shows hybrid `cpu-bench-01` (`8 P-cores + 12 E-cores · 28 threads · cgroup cpuset`) split cleanly into `Worker` (`4 P-cores · 1 thr/core · CPUs 0,2,4,6`) + `Judge` (`2 P-cores · 1 thr/core · CPUs 8,10`) with live `2 worker + 1 judge` slot bars.
   - **`attention-needed`:** Shows honest flat-hairline callouts when (a) Judge & Worker CPU sets overlap physical cores/SMT siblings, (b) a host lacks `cpuset` enforcement (e.g. `wall-host` without `taskset` or legacy runner), or (c) a Hill-Climb CPU Judge runs unpinned on a hybrid P/E host.
   - **`390px` mobile:** Draft cards wrap cleanly with full-width tap-friendly `Resume` button (`>= 32px` height), CPU pool rows stack fields vertically with `16px` inputs (no iOS zoom) and `0px` horizontal overflow.

### 3.2 Commit-Pinned Real-App UI Mockup (`docs/plan/v1/mockups/_completed/cpu-pinning-and-campaign-drafts/`)

Preview interactively across `1440px`/`390px` and Light/Dark modes via:
```sh
npm run ui:mockup
```
Then pick **`CPU Core Pinning & Campaign Drafts`** in the top Mockup Bar Phase dropdown. Tabs included:
1. **`1. Step 1 Drafts`** (`#/campaigns/new`) — `"Continue a draft"` section above the 3 Path Cards (toggle `Drafts: Active / Empty` to verify zero-DOM empty state).
2. **`2. Guided Resume`** (`#/campaigns/new?draft=draft_microgpt_cpu`) — Resumed Split Studio showing restored multi-turn Guided chat, live `thermite.yaml` with pinned CPU pools, `"Saved · 2m ago"` pill, and 1-click `Edit manually`.
3. **`3. CPU Pinning`** (`#/campaigns/new?draft=draft_microgpt_cpu&path=manual`) — Full Manual editor scrolled/focused on `ResourceAllocationPicker` with hybrid `cpu-bench-01` (`8 P-cores + 12 E-cores · 28 threads`) split into Worker + Judge P-core pools, `1 thread/core` SMT isolation, exact `--cpuset-cpus` editor, and interactive `+ Add CPU pool` / overlap warning toggle (`Pinning: Clean P-cores / Overlap / Legacy Runner`).
4. **`4. Run Config`** (`#/runs/run_hill_cpu`) — Existing run with `RunConfigSheet` › Compute open showing the exact same multi-pool CPU pinning editor working cleanly inside live run reconfiguration.

---

## 4. Files, Schema, Tests & Cut Order

### 4.1 Planned File Touch List (Gate 6 — after Owner Sign-Off)

| Package | Files | Summary |
| --- | --- | --- |
| `packages/core` | `src/machine/types.ts`, `src/machine/resources.ts`, `src/plugin/wall.ts`, `src/campaign/{yaml,patch,diff}.ts`, `src/api/actions.ts` | `CpuTopology`, `parseCpuSet`/`formatCpuSet`/`validateMachineCpuPools`/`allocateCpuSetForJob`, `ResourcePoolEntry` & `ResourceLease` & `ZoneLimits` pinning fields, `campaigns.drafts_{list,get,save,delete}` (`90 → 94`), optional `draftId` on `campaigns.create` |
| `packages/runner` | `src/devices/device-cpu.ts`, `src/wall/container.ts`, `src/worker.ts` | Linux sysfs P/E/SMT/NUMA probe, `--cpuset-cpus` + cgroup v2 `cpuset` `selfTest()`, Linux `taskset -c` on `wall-host` + honest `selfTest()`, `THERMITE_CPUSET_CPUS` env & pinned thread counts |
| `packages/control` | `src/record/migrations.ts`, `src/record/drafts.ts` *(new)*, `src/door/handlers.ts`, `src/runtime.ts`, `src/engine/scheduler.ts`, `src/plugins/thermy/ui/client.mjs`, `src/plugins/thermy/skills/campaign-setup/SKILL.md` | Migration `018_campaign_drafts` (`30 → 31`), draft CRUD store + audit/owner scoping, cpuset slot allocation at job dispatch & dry-run validation, Thermy guided-session rehydration + Workbench `"Resume in Campaign Studio"` CTA + updated campaign-setup skill guidance on CPU pinning |
| `packages/ui` | `src/app/{api.ts,plugin-bridge.ts,ResourceAllocationPicker.tsx,CampaignsView.tsx,ComputeView.tsx,campaign-draft.ts}` | Apply Gate 4 `ui.patch`, wire real `campaigns.drafts_*` client calls, debounced auto-save, `?draft=<draftId>` URL hydration, multi-pool CPU picker serialization into `thermite.yaml`, and read-only topology badge on `ComputeView` |
| Docs & Registries | `docs/reference/api-mcp-cli.md`, `docs/how-to/allocate-compute-and-gpu-pools.md`, `docs/how-to/create-a-campaign.md`, `docs/plan/v1/requirements.md` | Regenerate API/CLI reference (`npm run docs:generate`), document CPU core pinning & resumable drafts in existing How-to guides, update `REQ-164`–`REQ-167` statuses |

### 4.2 Vertical Cut Order (Gate 6 Milestones)
- **M1 — Core CPU Topology, Pinning & Draft Contracts:** Sans-I/O `CpuTopology`, `parseCpuSet`/`allocateCpuSetForJob`/`validateMachineCpuPools`, YAML/schema updates, `018_campaign_drafts` migration, `campaigns.drafts_{list,get,save,delete}` handlers + unit & Door security tests.
- **M2 — Runner CPU Topology Probe & Wall Enforcement:** `device-cpu.ts` Linux sysfs probe (with injectable sysfs fixture root for deterministic unit tests), `wall-container` `--cpuset-cpus` + `selfTest()` cpuset probe, `wall-host` Linux `taskset` + `selfTest()`, `worker.ts` env propagation + unit tests.
- **M3 — Control Scheduler Disjoint Core Dispatch:** Wire `allocateCpuSetForJob` into `runtime.ts` / `scheduler.ts` (`canAdmitJobOnMachine` + `buildJobResourceLease`) and `campaigns.dry_run` CPU validation + admission/overlap tests.
- **M4 — UI & Thermy Integration:** Apply approved `ui.patch`, wire `campaigns.drafts_*` auto-save/resume + `guidedSessionId`/`guidedScopeId` rehydration + Workbench `"Resume in Campaign Studio"` CTA + UI tests + live Playwright `1440px`/`390px` Light/Dark verification.
- **M5 — Docs & Full Verification:** Regenerate `docs/reference/api-mcp-cli.md`, update How-to guides, run `npm run check -- --all` + `node scripts/checks/public.mjs --untracked`.

---

## 5. Docs, Screenshots & Registries Impact

- **`docs/reference/api-mcp-cli.md`:** Regenerate via `npm run docs:generate` (`CORE_ACTIONS` `90 → 94`, plus new `ResourcePoolEntry` & `DeviceInfo` field descriptions).
- **Diátaxis guides:** Update [`docs/how-to/allocate-compute-and-gpu-pools.md`](../../../../how-to/allocate-compute-and-gpu-pools.md) with CPU topology probing, P-core/E-core/SMT isolation, and `--cpuset-cpus` examples, and [`docs/how-to/create-a-campaign.md`](../../../../how-to/create-a-campaign.md) (or matching campaign creation guide) with resumable drafts.
- **Registries:** `0` changes to `examples/registry.json`, `plugins/registry.json`, or `releases.json`.
- **Screenshots:** Refresh targeted `new-campaign` / `compute` WebP shots in Gate 6 via `npm run docs:screenshots -- --filter ...` if the captured screen layout changes visibly.

---

## 6. Gate 5 — Open Questions & Owner Sign-Off

Please confirm or adjust these **4 decisions** before any production code is written on `v1/alpha.3`:

1. **Unpinned Hill-Climb on a hybrid CPU host (Warning vs. Hard Block):**
   - **Recommended (Default):** Emit a clear **dry-run warning** (*"Hybrid CPU host has P-cores and E-cores; pin the Judge pool to P-cores (`cpuCoreClass: p_core`) for repeatable timing"*) without blocking launch, while keeping **explicit overlapping `cpuSet`s** between Judge and Worker pools a **hard error**.
   - *Alternative:* Hard-block CPU Hill-Climb on hybrid hosts unless pinned or `allowSharedJudgeTiming: true` is set.
2. **Launched draft lifecycle (`campaigns.create` with `draftId`):**
   - **Recommended (Default):** Mark the draft `status = 'launched'` with `launched_run_id` (kept out of Step 1's `"Continue a draft"` list by default, optionally queryable via `includeLaunched: true` and auto-pruned after 30 days) so a user who navigates back in browser history gets a clean *"This draft was launched as Run X — Open run"* banner instead of a 404.
   - *Alternative:* Hard-delete the draft row immediately on `campaigns.create`.
3. **Default SMT policy when a user pins a CPU pool in the UI:**
   - **Recommended (Default):** Default new pinned **Judge** pools to **`one_thread_per_core`** (SMT sibling idle — best for deterministic benchmarks) and **Worker** pools to **`one_thread_per_core`** when the user enables pinning (switchable in 1 click to `Allow SMT` for maximum throughput builds/parallel tasks).
   - *Alternative:* Default both Worker and Judge to `Allow SMT` unless the user opts into `one_thread_per_core`.
4. **Runner `wall-host` pinning behavior on macOS / hosts without `taskset`:**
   - **Recommended (Default):** Fail closed with an actionable error whenever a pool explicitly sets `cpuSet` or `cpuCoreClass` on a host reporting `cpusetEnforceable: false` (never silently run unpinned when the user explicitly asked for core pinning); plain `cpuCores` budgets continue working everywhere.
   - *Alternative:* Soft-warn and run unpinned on `wall-host` / macOS.

### Owner Sign-Off (Gate 5 Hard Stop)
- [x] **Approved to build on `v1/alpha.3`** *(2026-12-27 — Approved decisions `1A`, `2A`, `3A`, `4A`: **1A** unpinned Hill-Climb on hybrid CPU emits dry-run warning while explicit overlapping `cpuSet`s between Judge & Worker pools are a hard error; **2A** `campaigns.create` with optional `draftId` marks the draft `status = 'launched'` + `launched_run_id`, hidden from Step 1 default list and queryable with `includeLaunched: true`; **3A** UI defaults new pinned pools to `one_thread_per_core`; **4A** explicit `cpuSet` or `cpuCoreClass` on a host reporting `cpusetEnforceable: false` fails closed.)*

---

## 7. Gate 6 Build Checklist & What the Build Changed

### What the build changed

- **M1 — Core CPU Topology, Pinning & Drafts Persistence (`packages/core`, `packages/control`):**
  - `packages/core/src/machine/{types,resources}.ts`: Added Sans-I/O `CpuTopology`, `CpuCoreGroup`, `CpuCoreClass`, `CpuSmtPolicy`, additive `DeviceInfo.cpuTopology`, `ResourcePoolEntry.{cpuSet,cpuCoreClass,cpuSmtPolicy}`, `ResourceLease.{cpusetCpus,cpuSmtExclusive}`, and pure helpers `isValidCpuSetSpec`, `tryParseCpuSet`, `parseCpuSet`, `formatCpuSet`, `getMachineCpuTopology`, `buildCpuSiblingMap`, `resolvePoolCpuSet`, `validateMachineCpuPools` (`1A` & `4A`), and `allocateCpuSetForJob`; updated `computePoolSlots` and `canAdmitJobOnMachine` for cpuset/SMT-sibling admission.
  - `packages/core/src/plugin/wall.ts` & `packages/core/src/campaign/{yaml,diff}.ts`: Added `ZoneLimits.cpusetCpus`, YAML `snake_case`/`camelCase` round-trip normalization (including numeric `cpuSet: 0`), and wired Hill-Climb Judge CPU pinning into `hillClimbJudgeTiming` (keeping Worker pool edits Tier 1).
  - `packages/core/src/api/actions.ts`: Added depth-3 documented Zod schemas and 4 new `CORE_ACTIONS` (`90 → 94`: `campaigns.drafts_{list,get,save,delete}`) plus optional `draftId` on `campaigns.create` and `runs.start`.
  - `packages/control/src/record/{migrations,drafts,index}.ts` & `packages/control/src/door/handlers.ts`: Added migration `018_campaign_drafts` (`thermite_campaign_drafts`, `CONTROL_TABLES` `30 → 31`), principal-scoped CRUD store (`<= 50` active drafts, `<= 256 KiB` YAML, `validateSafeRepoUrl`/zero-secret persistence, optimistic `expectedUpdatedAt` `409 CONFLICT`, `2A` `launched` status + `launched_campaign_id`/`launched_run_id`), audit logging, and `403 FORBIDDEN` enforcement for `run_worker`/`run_advisor`.
  - Tests: Added `packages/core/tests/cpu-pinning.test.ts` and `packages/control/tests/campaign-drafts.test.ts`; updated `CORE_ACTIONS` (`90 → 94`) and `CONTROL_TABLES` (`30 → 31`) assertions in existing core/control tests.
- **M2 — Runner CPU Topology Probe & Wall Enforcement (`packages/runner`):**
  - `packages/runner/src/devices/device-cpu.ts`: Added zero-shell Linux sysfs `probeCpuTopology` (injectable `sysfsRoot`, physical cores/SMT sibling pairs, NUMA nodes, Intel `cpu_core`/`cpu_atom` and ARM `cpu_capacity` hybrid groups, VM/macOS uniform fallback) attached to `cpu-0.cpuTopology`.
  - `packages/runner/src/wall/container.ts`: Wired `--cpuset-cpus` validation and active `wall-container.selfTest()` `probes.cpuset` (`cgroup_cpuset` vs `Delegate=yes` remediation); wired Linux `taskset -c` wrapping and honest `taskset` probing on `wall-host` (`boundary: "app"`) with fail-closed `createZone` when unenforceable (`4A`).
  - `packages/runner/src/{worker,join,nats}.ts`: Propagated wall cpuset readiness onto `cpu-0.cpuTopology`, forwarded `ResourceLease.cpusetCpus` to `ZoneLimits.cpusetCpus`, and exported `THERMITE_CPUSET_CPUS`, `THERMITE_CPU_PINNED=1`, and pinned `OMP`/`OPENBLAS`/`MKL`/`NUMEXPR`/`RAYON_NUM_THREADS`.
  - Tests: Added `packages/runner/tests/device-cpu-topology.test.ts` (58/58 runner tests pass across new + existing suites).
- **M3 — Control Scheduler Disjoint Core Dispatch & Dry-Run Validation (`packages/control`, `scripts`):**
  - `packages/control/src/{runtime.ts,engine/scheduler.ts}`: Wired `buildJobResourceLeaseResult`, `validateMachineCpuPools`, and `allocateCpuSetForJob` across `state.jobs` and `externalLeases`, stamping per-slot `cpusetCpus` + `cpuSmtExclusive` onto `ResourceLease`, queueing cleanly on transient cpuset/SMT collisions, failing closed (`crash_infra`) on `4A`/impossible allocations, and bypassing whole-socket `cpu-0` drain waits strictly for disjoint CPU-pinned leases.
  - `packages/control/src/door/handlers.ts` & `scripts/dev-portal.mjs`: Wired `validateCpuPoolsAcrossTargets` into `campaigns.dry_run`, `runs.{start,update_config,update_campaign}` (`1A` & `4A`), cloned `cpuTopology` in `mapM`, and attached realistic hybrid `8P + 12E` / uniform `16P/32T` `cpuTopology` fixtures in `dev:portal`.
  - Tests: Added `packages/control/tests/cpu-pinning-scheduler.test.ts` (89/89 targeted control/scheduler tests pass).
- **M4 — Web UI, Magnesium `Fold`, Mockup Harness & Bundled `thermy` (`packages/design-system`, `packages/ui`, `packages/control/src/plugins/thermy`):**
  - `packages/design-system/src/parts/{field,act}.tsx`: Added optional `defaultOpen` on `Fold` and forwarded `data-testid` onto `M.Act` anchor links (`href`).
  - `packages/ui/src/app/{api,cpu-topology,campaign-drafts,campaign-draft,plugin-bridge,run-config-errors}.ts`, `{ResourceAllocationPicker,ComputeView,CampaignsView}.tsx`, `packages/ui/src/App.tsx`: Built multi-pool CPU pinning (`3A` default `one_thread_per_core`, `1A` warnings/errors, `4A` fail-closed status, `ComputeView` read-only topology subline) and resumable Campaign Studio drafts (Step 1 `"Continue a draft"`, debounced serialized `campaigns.drafts_save`, `?draft=<draftId>` URL hydration, `2A` `LaunchedDraftBanner`, `draftId` passed on `campaigns.create` & `runs.start`, zero raw `fetch`, zero `"thermy"` identifiers in Core UI).
  - `packages/control/src/plugins/thermy/{ui/client.mjs,ui/client.d.mts,skills/campaign-setup/SKILL.md}`: Added non-destructive `hydrateGuidedSession` rehydration, `onBindGuidedSession`, Workbench `"Resume in Campaign Studio"` header CTA (`findMatchingCampaignDraftForSession`), and concise hybrid CPU pinning skill guidance.
  - `packages/ui/src/mockup/{scenarios,mock-control}.ts` & tests: Synced mockup harness (`cpuTopology`, `campaigns.drafts_*`, `draftId`, `validateMachineCpuPools`), added `packages/ui/tests/cpu-pinning-and-drafts.test.ts`, and updated `mockup-harness.test.ts` and `new-campaign-v3.test.ts`.
- **M5 — Docs, Requirements & Verification (`docs/`):**
  - Regenerated `docs/reference/api-mcp-cli.md` (`CORE_ACTIONS` `90 → 94`), updated `docs/how-to/allocate-compute-and-gpu-pools.md` (Section 3 CPU pinning + strict `thermite-validate` hybrid manifest), `docs/reference/campaign-yaml.md` (`resources.pools`), `docs/how-to/create-a-campaign.md` (resumable Campaign Studio drafts + CLI commands), and marked `REQ-164`–`REQ-167` `Implemented` in `docs/plan/v1/requirements.md`.
  - Independent M5 verification caught and verified fixes for stale action-count assertions (`docs-check.test.ts`, `portal.test.ts`), a `?draft=<id>` hydration race causing `409 Conflict` / stale guided session bind (`CampaignsView.tsx`, `thermy/ui/client.mjs`), `ComputeView` Col 2→3 overflow and `ResourceAllocationPicker` `Allow SMT` clipping at `1440px`, and `M.Act` `data-testid` forwarding (`act.tsx`).

### Gate 6 Checklist

- [x] Gate 5 approval recorded above
- [x] M1–M4 implemented cleanly within LOC bounds (`0` ratchet regressions)
- [x] `npm run docs:generate` & How-to guides updated in same commit
- [x] `npm run check -- --all` passed (`1506` pass, `0` fail, `2` skip; `build:ui` + `build:website` green)
- [x] `node scripts/checks/public.mjs --untracked` passed (`1469` files, `40` patterns)
- [x] Live Playwright Chromium check at `1440×900` & `390×844` (Light & Dark, 0 console errors, 0 failed requests, 0px overflow)
- [x] `docs/plan/v1/requirements.md` (`REQ-164`–`REQ-167`) updated to `Implemented`
- [x] Archived to `docs/plan/v1/phases/_completed/cpu-pinning-and-campaign-drafts.md` & `docs/plan/v1/mockups/_completed/cpu-pinning-and-campaign-drafts/` on `2026-12-29`
