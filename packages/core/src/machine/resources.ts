import {
  type ControlState,
  canonicalDevicePool,
  deviceMatchesPool,
  filterMachinesByIsolationPreference,
  getAllocationForMachine,
  isContainerIsolatedMachine,
  isGpuDevicePool,
  isMachineEligible,
  type MachineState,
  machineMatchesDevicePool,
  type RunState,
  selectEligibleMachine,
} from "./state.ts";
import type { CpuTopology, DeviceInfo, RunMode, SubmissionGateMode } from "./types.ts";

type R<X> = Readonly<X>;
type Strs = readonly string[];

export const RUNNER_CONSUMER_MAX_ACK_PENDING = 16 as const;
export const MIN_GPU_MILLI_SHARE = 100 as const;
export const WHOLE_GPU_MILLI_SHARE = 1000 as const;
export const MAX_CPU_ID = 4095 as const;
export const MAX_CPUSET_SPEC_LENGTH = 256 as const;
export const CPUSET_PATTERN = /^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/;

export type GpuIsolationMode = "exclusive" | "mig" | "mps_soft" | "unisolated_time_slice";
export type CpuCoreClass = "any" | "p_core" | "e_core";
export type CpuSmtPolicy = "allow_smt" | "one_thread_per_core";

export type FractionalCapabilities = R<{
  supported: boolean;
  modes: readonly GpuIsolationMode[];
  minMilliShare?: number;
  migInstance?: boolean;
  parentDeviceId?: string;
  mpsPipeDir?: string;
  notice?: string;
}>;

export type PoolIsolationPreference = "auto" | "exclusive" | "mig" | "mps" | "time_slice";

export type ResourcePoolRole = "judge" | "worker" | "shared" | R<{ laneId: string }>;

export type DeviceFractionSpec = R<{
  deviceId: string;
  gpuShare?: number;
  gpuMilliShare?: number;
  gpuMemoryMb?: number;
  isolationPreference?: PoolIsolationPreference;
}>;

export type ResourcePoolEntry = R<{
  poolId: string;
  role: ResourcePoolRole;
  machineId?: string;
  cpuCores?: number;
  cpuSet?: string;
  cpuCoreClass?: CpuCoreClass;
  cpuSmtPolicy?: CpuSmtPolicy;
  memoryMb?: number;
  diskMb?: number;
  gpuShare?: number;
  gpuMemoryMb?: number;
  deviceIds?: Strs;
  devices?: readonly DeviceFractionSpec[];
  attachedDevices?: Strs;
  isolationPreference?: PoolIsolationPreference;
}>;

export type ExperimentDemand = R<{
  cpuCores?: number;
  memoryMb?: number;
  diskMb?: number;
  gpuShare?: number;
  gpuMemoryMb?: number;
  attachedDevices?: Strs;
  exclusiveDevice?: boolean;
}>;

export type LaneSubmitPolicy = "await_verdict" | "async_continue";

export type RunParallelismConfig = R<{
  workerLanes?: number;
  judgeConcurrency?: number;
  experimentDemand?: ExperimentDemand;
  workerDemand?: ExperimentDemand;
  judgeDemand?: ExperimentDemand;
  laneSubmitPolicy?: LaneSubmitPolicy;
  allowSharedJudgeTiming?: boolean;
  submissionGate?: SubmissionGateMode;
  workerMaxRegressionPct?: number;
  workerProbe?: boolean;
}>;

export type ResourceLease = R<{
  gpuMilliShare: number;
  cpuCores?: number;
  cpusetCpus?: string;
  cpuSmtExclusive?: boolean;
  memoryMb?: number;
  diskMb?: number;
  poolId?: string;
  deviceIds?: Strs;
  isolationMode?: GpuIsolationMode;
  exclusive?: boolean;
}>;

export type CpuSetParseResult = R<{ ok: true; cpus: number[] }> | R<{ ok: false; error: string }>;

export type ResolvedPoolCpuSet = R<{
  cpus: number[];
  physicalCores: number;
  source: "explicit" | "core_class" | "all";
  smtExclusive: boolean;
}>;

export type CpuPoolValidationResult = R<{
  errors: string[];
  warnings: string[];
}>;

export type AllocateCpuSetForJobInput = R<{
  pool: Pick<
    ResourcePoolEntry,
    "poolId" | "cpuSet" | "cpuCoreClass" | "cpuSmtPolicy" | "cpuCores"
  > &
    Partial<Pick<ResourcePoolEntry, "role" | "machineId">>;
  machine: Pick<MachineState, "machineId" | "devices">;
  cpuCores: number;
  state?: Pick<ControlState, "jobs">;
  activeLeases?: readonly ResourceLease[];
  externalLeases?: readonly ExternalMachineLease[];
}>;

export type AllocateCpuSetForJobResult =
  | R<{
      ok: true;
      cpusetCpus: string;
      cpus: number[];
      reservedSiblings: number[];
      cpuSmtExclusive: boolean;
    }>
  | R<{ ok: false; reason: string; transient?: boolean; detail?: string }>;

export type ExternalMachineLease = R<{
  leaseId: string;
  machineId: string;
  resourceLease: ResourceLease;
}>;

export type GpuMilliShareValidation = R<{
  ok: boolean;
  milli: number;
  error?: string;
}>;

export type PoolRequester = R<{ role: "judge" }> | R<{ role: "worker"; laneId?: string }>;

export type PoolSlotDeviceCapacity = R<{
  deviceId: string;
  milliShare: number;
  memoryMb?: number;
  supportsFractional: boolean;
  isolationMode: GpuIsolationMode;
}>;

export type PoolSlotBottleneck =
  "gpu" | "cpu" | "memory" | "disk" | "vram" | "runner_cap" | "attached_devices";

export type PoolSlotComputationInput = R<{
  pool: ResourcePoolEntry;
  machine?: Pick<MachineState, "machineId" | "devices"> &
    Partial<Pick<MachineState, "status" | "wallPassed" | "degraded">>;
  demand?: ExperimentDemand;
  devicePool?: string;
  maxSlotsPerRunner?: number;
}>;

export type PoolSlotComputationResult = R<{
  ok: boolean;
  poolId: string;
  machineId?: string;
  effectiveSlots: number;
  uncappedSlots: number;
  gpuSlots: number | null;
  cpuSlots: number | null;
  memorySlots: number | null;
  diskSlots: number | null;
  vramSlots: number | null;
  gpuMilliDemand: number;
  cappedByRunnerLimit: boolean;
  bottleneck?: PoolSlotBottleneck;
  errors: Strs;
  warnings: Strs;
  devices: readonly PoolSlotDeviceCapacity[];
}>;

export type DeviceLeaseSummary = R<{
  allocatedMilli: number;
  activeJobIds: Strs;
  hasExclusive: boolean;
}>;

export type JobAdmissionResult = R<{
  ok: boolean;
  reason?: string;
  transient?: boolean;
  detail?: string;
  effectiveIsolationMode?: GpuIsolationMode;
}>;

export type HillClimbJudgeTimingGuardInput = R<{
  mode: RunMode;
  pools?: readonly ResourcePoolEntry[];
  parallelism?: RunParallelismConfig;
  machines?: readonly Pick<MachineState, "machineId" | "devices">[];
}>;

export type HillClimbJudgeTimingGuardResult = R<{
  ok: boolean;
  requiresOptIn: boolean;
  warnings: Strs;
  errors: Strs;
}>;

const MIB = 1024 * 1024;
const CPU_CORES_RE = /\((\d+)\s+cores?\)/i;

export function tryParseCpuSet(spec: string): CpuSetParseResult {
  if (typeof spec !== "string" || spec.length === 0) {
    return { ok: false, error: "CPU set specification cannot be empty." };
  }
  if (spec.length > MAX_CPUSET_SPEC_LENGTH) {
    return {
      ok: false,
      error: `CPU set specification exceeds maximum length of ${MAX_CPUSET_SPEC_LENGTH} characters.`,
    };
  }
  if (!CPUSET_PATTERN.test(spec)) {
    return {
      ok: false,
      error: `Invalid CPU set syntax "${spec}". Expected comma-separated CPU IDs or ranges (for example "0,2,4-7").`,
    };
  }
  const cpus = new Set<number>();
  for (const token of spec.split(",")) {
    const dashIdx = token.indexOf("-");
    if (dashIdx === -1) {
      const id = Number(token);
      if (!Number.isSafeInteger(id) || id < 0 || id > MAX_CPU_ID) {
        return {
          ok: false,
          error: `CPU ID "${token}" is out of allowed bounds (0–${MAX_CPU_ID}).`,
        };
      }
      cpus.add(id);
    } else {
      const startStr = token.slice(0, dashIdx);
      const endStr = token.slice(dashIdx + 1);
      const start = Number(startStr);
      const end = Number(endStr);
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < 0 ||
        start > MAX_CPU_ID ||
        end > MAX_CPU_ID
      ) {
        return {
          ok: false,
          error: `CPU range "${token}" is out of allowed bounds (0–${MAX_CPU_ID}).`,
        };
      }
      if (end < start) {
        return {
          ok: false,
          error: `Invalid descending CPU range "${token}" (${start} > ${end}).`,
        };
      }
      for (let id = start; id <= end; id += 1) {
        cpus.add(id);
      }
    }
  }
  return { ok: true, cpus: [...cpus].sort((a, b) => a - b) };
}

export function isValidCpuSetSpec(spec: string): boolean {
  return tryParseCpuSet(spec).ok;
}

export function parseCpuSet(spec: string): number[] {
  const res = tryParseCpuSet(spec);
  if (!res.ok) {
    throw new RangeError(res.error);
  }
  return res.cpus;
}

export function formatCpuSet(cpus: readonly number[]): string {
  const unique = [
    ...new Set(cpus.filter((c) => Number.isInteger(c) && c >= 0 && c <= MAX_CPU_ID)),
  ].sort((a, b) => a - b);
  if (unique.length === 0) return "";
  const parts: string[] = [];
  let start = unique[0] as number;
  let prev = start;
  for (let i = 1; i < unique.length; i += 1) {
    const cur = unique[i] as number;
    if (cur === prev + 1) {
      prev = cur;
    } else {
      parts.push(prev > start ? `${start}-${prev}` : `${start}`);
      start = cur;
      prev = cur;
    }
  }
  parts.push(prev > start ? `${start}-${prev}` : `${start}`);
  return parts.join(",");
}

export function getMachineCpuTopology(
  machine?: Pick<MachineState, "devices"> | null,
): CpuTopology | undefined {
  if (!machine) return undefined;
  for (const d of machine.devices) {
    if (canonicalDevicePool(d.kind) !== "cpu") continue;
    if (d.cpuTopology) return d.cpuTopology;
  }
  return undefined;
}

export function buildCpuSiblingMap(
  topology?: CpuTopology | null,
): ReadonlyMap<number, readonly number[]> {
  const map = new Map<number, readonly number[]>();
  if (!topology) return map;
  for (const group of topology.groups) {
    if (group.smtSiblings?.length) {
      for (const rawPair of group.smtSiblings) {
        const pair = [...new Set(rawPair)].sort((a, b) => a - b);
        for (const id of pair) map.set(id, pair);
      }
    }
    for (const id of group.logicalCpus) {
      if (!map.has(id)) map.set(id, [id]);
    }
  }
  return map;
}

function getAllTopologyLogicalCpus(topology: CpuTopology): number[] {
  const set = new Set<number>();
  for (const g of topology.groups) {
    for (const id of g.logicalCpus) set.add(id);
  }
  if (set.size === 0 && topology.logicalCpus > 0) {
    for (let i = 0; i < topology.logicalCpus; i += 1) set.add(i);
  }
  return [...set].sort((a, b) => a - b);
}

function countPhysicalCores(
  cpus: readonly number[],
  sibMap: ReadonlyMap<number, readonly number[]>,
): number {
  const seen = new Set<string>();
  for (const id of cpus) {
    const pair = sibMap.get(id);
    seen.add(pair && pair.length > 0 ? pair.join(":") : String(id));
  }
  return seen.size;
}

export function resolvePoolCpuSet(
  pool: Pick<ResourcePoolEntry, "cpuSet" | "cpuCoreClass" | "cpuSmtPolicy" | "cpuCores">,
  topology?: CpuTopology | null,
): ResolvedPoolCpuSet {
  const smtExclusive = pool.cpuSmtPolicy === "one_thread_per_core";
  const sibMap = buildCpuSiblingMap(topology);

  if (pool.cpuSet !== undefined && pool.cpuSet.length > 0) {
    const parsed = tryParseCpuSet(pool.cpuSet);
    const cpus = parsed.ok ? parsed.cpus : [];
    return {
      cpus,
      physicalCores: countPhysicalCores(cpus, sibMap),
      source: "explicit",
      smtExclusive,
    };
  }

  if (pool.cpuCoreClass === "p_core" || pool.cpuCoreClass === "e_core") {
    if (!topology) {
      return { cpus: [], physicalCores: 0, source: "core_class", smtExclusive };
    }
    const set = new Set<number>();
    for (const g of topology.groups) {
      if (g.kind !== pool.cpuCoreClass) continue;
      const list = smtExclusive ? g.primaryLogicalCpus : g.logicalCpus;
      for (const id of list) set.add(id);
    }
    const cpus = [...set].sort((a, b) => a - b);
    return {
      cpus,
      physicalCores: countPhysicalCores(cpus, sibMap),
      source: "core_class",
      smtExclusive,
    };
  }

  if (!topology) {
    return { cpus: [], physicalCores: 0, source: "all", smtExclusive };
  }
  const set = new Set<number>();
  for (const g of topology.groups) {
    const list = smtExclusive ? g.primaryLogicalCpus : g.logicalCpus;
    for (const id of list) set.add(id);
  }
  if (set.size === 0 && topology.logicalCpus > 0) {
    const limit = smtExclusive ? topology.physicalCores : topology.logicalCpus;
    for (let i = 0; i < limit; i += 1) set.add(i);
  }
  const cpus = [...set].sort((a, b) => a - b);
  return {
    cpus,
    physicalCores: countPhysicalCores(cpus, sibMap),
    source: "all",
    smtExclusive,
  };
}

function isDeviceIdGpu(deviceId: string, devById: ReadonlyMap<string, DeviceInfo>): boolean {
  const dev = devById.get(deviceId);
  if (dev) return isGpuDevice(dev);
  const lower = deviceId.trim().toLowerCase();
  if (lower === "cpu" || lower.startsWith("cpu-") || lower.startsWith("cpu:")) {
    return false;
  }
  return true;
}

function isPinnedCpuLease(lease: ResourceLease): boolean {
  return (
    lease.gpuMilliShare === 0 &&
    lease.cpusetCpus !== undefined &&
    lease.cpusetCpus.trim().length > 0
  );
}

function isUnpinnedCpuLease(
  lease: ResourceLease,
  devById: ReadonlyMap<string, DeviceInfo>,
): boolean {
  if (lease.gpuMilliShare !== 0) return false;
  if (lease.cpusetCpus !== undefined && lease.cpusetCpus.trim().length > 0) return false;
  if (!lease.deviceIds?.length) return true;
  return !lease.deviceIds.some((id) => isDeviceIdGpu(id, devById));
}

export function isControlPlaceholderJobId(jobId: string): boolean {
  return jobId.startsWith("rejudge:");
}

function collectActiveMachineLeases(
  machineId: string,
  opts: R<{
    state?: Pick<ControlState, "jobs">;
    activeLeases?: readonly ResourceLease[];
    externalLeases?: readonly ExternalMachineLease[];
    devById?: ReadonlyMap<string, DeviceInfo>;
  }>,
): ResourceLease[] {
  const leases: ResourceLease[] = [];
  const devMap = opts.devById ?? new Map<string, DeviceInfo>();
  if (opts.state) {
    for (const job of Object.values(opts.state.jobs)) {
      if (job.machineId !== machineId || job.status === "finished") continue;
      // Control-side `rejudge:*` parent placeholders never execute on a runner; their inner
      // dispatched `job:*` runner jobs carry the real `resourceLease`.
      if (isControlPlaceholderJobId(job.jobId)) continue;
      if (job.resourceLease) {
        leases.push(job.resourceLease);
      } else if (!job.deviceIds.some((id) => isDeviceIdGpu(id, devMap))) {
        leases.push({
          gpuMilliShare: 0,
          ...(job.deviceIds.length > 0 ? { deviceIds: job.deviceIds } : {}),
        });
      }
    }
  }
  if (opts.externalLeases?.length) {
    for (const ext of opts.externalLeases) {
      if (ext.machineId !== machineId) continue;
      leases.push(ext.resourceLease);
    }
  }
  if (opts.activeLeases?.length) {
    for (const lease of opts.activeLeases) leases.push(lease);
  }
  return leases;
}

function buildBusyCpuSets(
  leases: readonly ResourceLease[],
  sibMap: ReadonlyMap<number, readonly number[]>,
  devById: ReadonlyMap<string, DeviceInfo>,
): {
  busyLogical: Set<number>;
  busyForSmtExclusive: Set<number>;
  hasPinnedCpu: boolean;
  hasUnpinnedCpu: boolean;
} {
  const busyLogical = new Set<number>();
  const busyForSmtExclusive = new Set<number>();
  let hasPinnedCpu = false;
  let hasUnpinnedCpu = false;
  for (const lease of leases) {
    if (isPinnedCpuLease(lease)) {
      hasPinnedCpu = true;
    } else if (isUnpinnedCpuLease(lease, devById)) {
      hasUnpinnedCpu = true;
    }
    if (!lease.cpusetCpus) continue;
    const parsed = tryParseCpuSet(lease.cpusetCpus);
    if (!parsed.ok) continue;
    for (const cpu of parsed.cpus) {
      busyLogical.add(cpu);
      const siblings = sibMap.get(cpu) ?? [cpu];
      for (const s of siblings) {
        busyForSmtExclusive.add(s);
        if (lease.cpuSmtExclusive === true) busyLogical.add(s);
      }
    }
  }
  return { busyLogical, busyForSmtExclusive, hasPinnedCpu, hasUnpinnedCpu };
}

export function validateMachineCpuPools(
  pools: readonly ResourcePoolEntry[],
  machine: Pick<MachineState, "machineId" | "devices"> & { readonly name?: string },
  opts?: R<{ mode?: string }>,
): CpuPoolValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const machineLabel = machine.name?.trim() || machine.machineId;
  const topo = getMachineCpuTopology(machine);
  const hostCap = readMachineCpuAndRam(machine.devices);
  const sibMap = buildCpuSiblingMap(topo);
  const allHostCpus = topo ? new Set(getAllTopologyLogicalCpus(topo)) : null;

  const machinePools = pools.filter(
    (p) => p.machineId === undefined || p.machineId === machine.machineId,
  );

  if (pools.length === 0) {
    if (opts?.mode === "hill_climb" && topo?.hybrid) {
      warnings.push(
        `${machineLabel}: hybrid CPU host has P-cores and E-cores and Hill-Climb Judge is unpinned; pin the Judge pool to P-cores (cpuCoreClass: p_core) for repeatable timing.`,
      );
    }
    return { errors, warnings };
  }
  if (machinePools.length === 0) {
    return { errors, warnings };
  }

  type ExplicitClaim = {
    pool: ResourcePoolEntry;
    cpus: number[];
    physicalKeys: Map<string, number[]>;
  };
  const claims: ExplicitClaim[] = [];

  for (const pool of machinePools) {
    const hasExplicitCpuSet = pool.cpuSet !== undefined;
    const hasCoreClass = pool.cpuCoreClass === "p_core" || pool.cpuCoreClass === "e_core";
    const wantsPin = hasExplicitCpuSet || hasCoreClass;

    let parsedCpus: number[] | null = null;
    if (hasExplicitCpuSet) {
      const parsed = tryParseCpuSet(pool.cpuSet as string);
      if (!parsed.ok) {
        errors.push(`${machineLabel} (${pool.poolId}): ${parsed.error}`);
      } else {
        parsedCpus = parsed.cpus;
      }
    }

    if (wantsPin) {
      if (topo && !topo.cpusetEnforceable) {
        const detail = topo.cpusetDetail || topo.cpusetMethod;
        errors.push(
          `${machineLabel} (${pool.poolId}): runner reports cpuset pinning unavailable (${detail}) — cannot enforce hard CPU pinning.`,
        );
      } else if (!topo) {
        errors.push(
          `${machineLabel} (${pool.poolId}): runner did not report CPU topology (cpusetEnforceable unavailable) — upgrade runner to enforce CPU core pinning.`,
        );
      }
    } else if (pool.cpuSmtPolicy === "one_thread_per_core" && !topo?.cpusetEnforceable) {
      const detail = topo ? topo.cpusetDetail || topo.cpusetMethod : "CPU topology unavailable";
      warnings.push(
        `${machineLabel} (${pool.poolId}): cpuSmtPolicy "one_thread_per_core" requires a runner with enforceable cpuset (${detail}); jobs in this pool will run unpinned without SMT isolation.`,
      );
    }

    const requestsPinning =
      wantsPin || (pool.cpuSmtPolicy === "one_thread_per_core" && topo?.cpusetEnforceable === true);
    if (requestsPinning && pool.cpuCores !== undefined && pool.cpuCores < 1) {
      errors.push(
        `${machineLabel} (${pool.poolId}): pinned CPU pools require at least 1 whole CPU core (cpuCores >= 1, got ${pool.cpuCores}).`,
      );
    }

    if (parsedCpus) {
      const oob = allHostCpus
        ? parsedCpus.filter((id) => !allHostCpus.has(id))
        : hostCap.cpuCores > 0
          ? parsedCpus.filter((id) => id >= hostCap.cpuCores)
          : [];
      if (oob.length > 0) {
        errors.push(
          `${machineLabel} (${pool.poolId}): CPU ID(s) ${formatCpuSet(oob)} do not exist on host (${topo?.logicalCpus ?? hostCap.cpuCores} logical CPUs).`,
        );
      } else {
        const physicalKeys = new Map<string, number[]>();
        let siblingCollisionInsidePool = false;
        for (const id of parsedCpus) {
          const pair = sibMap.get(id) ?? [id];
          const key = pair.join(":");
          const existing = physicalKeys.get(key);
          if (existing) {
            existing.push(id);
            siblingCollisionInsidePool = true;
          } else {
            physicalKeys.set(key, [id]);
          }
        }
        if (pool.cpuSmtPolicy === "one_thread_per_core" && siblingCollisionInsidePool) {
          warnings.push(
            `${machineLabel} (${pool.poolId}): cpuSet "${pool.cpuSet}" includes multiple SMT siblings of the same physical core while cpuSmtPolicy is "one_thread_per_core".`,
          );
        }
        claims.push({ pool, cpus: parsedCpus, physicalKeys });
      }
    }

    if (hasCoreClass && topo) {
      const classCpus = new Set<number>();
      for (const g of topo.groups) {
        if (g.kind !== pool.cpuCoreClass) continue;
        for (const id of g.logicalCpus) classCpus.add(id);
      }
      if (classCpus.size === 0) {
        errors.push(
          `${machineLabel} (${pool.poolId}): requested cpuCoreClass "${pool.cpuCoreClass}" matched 0 cores on ${topo.hybrid ? "machine" : "non-hybrid machine"}.`,
        );
      } else if (parsedCpus) {
        const outside = parsedCpus.filter((id) => !classCpus.has(id));
        if (outside.length > 0) {
          warnings.push(
            `${machineLabel} (${pool.poolId}): explicit cpuSet "${pool.cpuSet}" includes CPU(s) ${formatCpuSet(outside)} outside cpuCoreClass "${pool.cpuCoreClass}"; explicit cpuSet takes precedence.`,
          );
        }
      }
    }
  }

  for (let i = 0; i < claims.length; i += 1) {
    for (let j = i + 1; j < claims.length; j += 1) {
      const a = claims[i] as ExplicitClaim;
      const b = claims[j] as ExplicitClaim;
      const bSet = new Set(b.cpus);
      const directOverlap = a.cpus.filter((c) => bSet.has(c));
      if (directOverlap.length > 0) {
        errors.push(
          `CPU core overlap on ${machineLabel}: pools "${a.pool.poolId}" and "${b.pool.poolId}" both claim logical CPU(s) ${formatCpuSet(directOverlap)}.`,
        );
        continue;
      }
      const sharedPhysKeys = [...a.physicalKeys.keys()].filter((k) => b.physicalKeys.has(k));
      if (sharedPhysKeys.length > 0) {
        const strictSmt =
          a.pool.cpuSmtPolicy === "one_thread_per_core" ||
          b.pool.cpuSmtPolicy === "one_thread_per_core";
        if (strictSmt) {
          errors.push(
            `SMT sibling collision on ${machineLabel}: pools "${a.pool.poolId}" and "${b.pool.poolId}" share physical core(s) (${sharedPhysKeys.join(", ")}) while one_thread_per_core isolation is enabled.`,
          );
        } else if (
          opts?.mode === "hill_climb" &&
          (a.pool.role === "judge" || b.pool.role === "judge")
        ) {
          warnings.push(
            `${machineLabel}: Judge pool and "${a.pool.role === "judge" ? b.pool.poolId : a.pool.poolId}" share SMT sibling threads on physical core(s) (${sharedPhysKeys.join(", ")}); enable cpuSmtPolicy: one_thread_per_core for isolated timing.`,
          );
        }
      }
    }
  }

  if (opts?.mode === "hill_climb" && topo?.hybrid) {
    const judgePools = machinePools.filter((p) => p.role === "judge" || p.role === "shared");
    const hasUnpinnedJudge = judgePools.some(
      (p) => !p.cpuSet?.trim() && (!p.cpuCoreClass || p.cpuCoreClass === "any"),
    );
    if (hasUnpinnedJudge) {
      warnings.push(
        `${machineLabel}: hybrid CPU host has P-cores and E-cores and an unpinned Hill-Climb Judge pool; pin Judge to P-cores (cpuCoreClass: p_core) for repeatable timing.`,
      );
    }
  }

  return { errors, warnings };
}

export function allocateCpuSetForJob(opts: AllocateCpuSetForJobInput): AllocateCpuSetForJobResult {
  const { pool, machine, cpuCores } = opts;
  if (typeof cpuCores !== "number" || !Number.isFinite(cpuCores) || cpuCores <= 0) {
    return { ok: false, reason: "invalid_cpu_cores_demand" };
  }
  const needed = Math.max(1, Math.ceil(cpuCores));
  const topo = getMachineCpuTopology(machine);
  const hasExplicitCpuSet = pool.cpuSet !== undefined;
  const hasCoreClass = pool.cpuCoreClass === "p_core" || pool.cpuCoreClass === "e_core";
  const wantsPin = hasExplicitCpuSet || hasCoreClass;

  if (hasExplicitCpuSet) {
    const parsed = tryParseCpuSet(pool.cpuSet as string);
    if (!parsed.ok) {
      return { ok: false, reason: `invalid_cpuset:${parsed.error}` };
    }
  }

  if (!topo?.cpusetEnforceable) {
    return {
      ok: false,
      reason:
        wantsPin && topo?.cpusetDetail
          ? `cpuset_unenforceable:${topo.cpusetDetail}`
          : "cpuset_unenforceable",
    };
  }

  const resolved = resolvePoolCpuSet(pool, topo);
  if (resolved.cpus.length === 0) {
    return { ok: false, reason: "no_matching_cpus_in_pool" };
  }

  const allHostCpus = new Set(getAllTopologyLogicalCpus(topo));
  if (resolved.cpus.some((id) => !allHostCpus.has(id))) {
    return { ok: false, reason: "cpuset_out_of_bounds" };
  }

  const devById = new Map(machine.devices.map((d) => [d.id, d]));
  const activeLeases = collectActiveMachineLeases(machine.machineId, { ...opts, devById });
  if (pool.cpuCores !== undefined && pool.cpuCores > 0) {
    const poolCap = Math.floor(pool.cpuCores);
    if (needed > poolCap) {
      return { ok: false, reason: "insufficient_pool_cpu_cores" };
    }
  }

  const sibMap = buildCpuSiblingMap(topo);
  const { busyLogical, busyForSmtExclusive, hasUnpinnedCpu } = buildBusyCpuSets(
    activeLeases,
    sibMap,
    devById,
  );
  if (hasUnpinnedCpu) {
    return {
      ok: false,
      transient: true,
      reason: "cpuset_unpinned_conflict",
      detail: `Machine "${machine.machineId}" has an active unpinned CPU workload; pinned CPU allocation must wait until it finishes.`,
    };
  }

  if (pool.cpuCores !== undefined && pool.cpuCores > 0) {
    const poolCap = Math.floor(pool.cpuCores);
    let usedInPool = 0;
    for (const lease of activeLeases) {
      if (lease.poolId !== pool.poolId) continue;
      if (lease.cpusetCpus) {
        const parsed = tryParseCpuSet(lease.cpusetCpus);
        usedInPool += parsed.ok ? parsed.cpus.length : (lease.cpuCores ?? 0);
      } else if (lease.cpuCores && lease.cpuCores > 0) {
        usedInPool += Math.ceil(lease.cpuCores);
      }
    }
    if (usedInPool + needed > poolCap) {
      return { ok: false, reason: "pool_cpu_capacity_exhausted" };
    }
  }

  const blocked = new Set<number>(resolved.smtExclusive ? busyForSmtExclusive : busyLogical);

  const picked: number[] = [];
  const reservedSet = new Set<number>();

  for (const cpu of resolved.cpus) {
    if (blocked.has(cpu)) continue;
    if (resolved.smtExclusive) {
      const siblings = sibMap.get(cpu) ?? [cpu];
      if (siblings.some((s) => blocked.has(s))) continue;
      picked.push(cpu);
      for (const s of siblings) {
        blocked.add(s);
        if (s !== cpu) reservedSet.add(s);
      }
    } else {
      picked.push(cpu);
      blocked.add(cpu);
    }
    if (picked.length === needed) break;
  }

  if (picked.length < needed) {
    return {
      ok: false,
      reason: `insufficient_disjoint_cpus:need_${needed}_have_${picked.length}`,
    };
  }

  return {
    ok: true,
    cpusetCpus: formatCpuSet(picked),
    cpus: picked,
    reservedSiblings: [...reservedSet].sort((a, b) => a - b),
    cpuSmtExclusive: resolved.smtExclusive,
  };
}

function isGpuDevice(d: DeviceInfo): boolean {
  const k = canonicalDevicePool(d.kind);
  return k !== "cpu" || (d.capabilities?.some((c) => c.trim().toLowerCase() === "gpu") ?? false);
}

function readMachineCpuAndRam(devices: readonly DeviceInfo[]): { cpuCores: number; ramMb: number } {
  let cpuCores = 0;
  let ramBytes = 0;
  for (const d of devices) {
    if (canonicalDevicePool(d.kind) !== "cpu") continue;
    if (typeof d.cpuCores === "number" && Number.isFinite(d.cpuCores) && d.cpuCores > 0) {
      cpuCores += d.cpuCores;
    } else {
      const m = CPU_CORES_RE.exec(d.name);
      const parsed = m ? Number(m[1]) : 0;
      if (Number.isFinite(parsed) && parsed > 0) cpuCores += parsed;
    }
    if (typeof d.memoryBytes === "number" && Number.isFinite(d.memoryBytes) && d.memoryBytes > 0) {
      ramBytes += d.memoryBytes;
    }
  }
  return { cpuCores, ramMb: ramBytes > 0 ? Math.floor(ramBytes / MIB) : 0 };
}

function resolveDeviceIsolationMode(
  device: DeviceInfo | undefined,
  pref: PoolIsolationPreference | undefined,
  fractionalRequested: boolean,
): { supportsFractional: boolean; mode: GpuIsolationMode } {
  if (!device) {
    if (!fractionalRequested || pref === "exclusive") {
      return { supportsFractional: pref !== "exclusive", mode: "exclusive" };
    }
    if (pref === "mig") return { supportsFractional: true, mode: "mig" };
    if (pref === "mps") return { supportsFractional: true, mode: "mps_soft" };
    if (pref === "time_slice") return { supportsFractional: true, mode: "unisolated_time_slice" };
    return { supportsFractional: true, mode: "unisolated_time_slice" };
  }
  const caps = device.fractionalCapabilities;
  const supportsFractional = caps?.supported === true;
  if (!supportsFractional) {
    return { supportsFractional: false, mode: "exclusive" };
  }
  const modes = caps.modes;
  if (!fractionalRequested || pref === "exclusive") {
    if (caps.migInstance && modes.includes("mig")) {
      return { supportsFractional: true, mode: "mig" };
    }
    return { supportsFractional: pref !== "exclusive", mode: "exclusive" };
  }
  if (pref === "mig" && modes.includes("mig")) return { supportsFractional: true, mode: "mig" };
  if (pref === "mps" && modes.includes("mps_soft")) {
    return { supportsFractional: true, mode: "mps_soft" };
  }
  if (pref === "time_slice" && modes.includes("unisolated_time_slice")) {
    return { supportsFractional: true, mode: "unisolated_time_slice" };
  }
  if (modes.includes("mig")) return { supportsFractional: true, mode: "mig" };
  if (modes.includes("mps_soft")) return { supportsFractional: true, mode: "mps_soft" };
  if (modes.includes("unisolated_time_slice")) {
    return { supportsFractional: true, mode: "unisolated_time_slice" };
  }
  return { supportsFractional: false, mode: "exclusive" };
}

export function isLanePoolRole(role: ResourcePoolRole): role is R<{ laneId: string }> {
  return typeof role === "object" && role !== null && typeof role.laneId === "string";
}

export function toGpuMilliShare(share: number): number {
  if (typeof share !== "number" || !Number.isFinite(share)) return Number.NaN;
  return Math.round(share * WHOLE_GPU_MILLI_SHARE);
}

export function validateGpuMilliShare(
  milli: number,
  opts?: R<{ allowZero?: boolean; minMilliShare?: number }>,
): GpuMilliShareValidation {
  if (typeof milli !== "number" || !Number.isFinite(milli) || !Number.isInteger(milli)) {
    return { ok: false, milli: Number.NaN, error: "GPU milli-share must be a finite integer." };
  }
  if (milli === 0) {
    if (opts?.allowZero) return { ok: true, milli: 0 };
    return { ok: false, milli, error: "GPU milli-share must be greater than 0." };
  }
  if (milli < 0) {
    return { ok: false, milli, error: "GPU milli-share cannot be negative." };
  }
  const minStep = opts?.minMilliShare ?? MIN_GPU_MILLI_SHARE;
  if (milli < minStep) {
    return {
      ok: false,
      milli,
      error: `GPU milli-share ${milli} is below minimum step ${minStep} (${minStep / WHOLE_GPU_MILLI_SHARE} GPU).`,
    };
  }
  if (milli > WHOLE_GPU_MILLI_SHARE && milli % WHOLE_GPU_MILLI_SHARE !== 0) {
    return {
      ok: false,
      milli,
      error: `Multi-GPU demand ${milli / WHOLE_GPU_MILLI_SHARE} (${milli} milli-share) must be a whole integer multiple of 1.0 GPU (1000 milli-share).`,
    };
  }
  return { ok: true, milli };
}

/**
 * Pure pool precedence resolver (REQ-097):
 * - Worker lane `L`: `{ laneId: L }` -> `"worker"` -> `"shared"` (never `"judge"` or other lane).
 * - Judge: `"judge"` -> `"shared"` (strictly NEVER `"worker"` or `{ laneId }`).
 */
export function resolvePoolPrecedence(
  pools: readonly ResourcePoolEntry[],
  requester: PoolRequester,
): readonly ResourcePoolEntry[] {
  if (requester.role === "judge") {
    const judgePools: ResourcePoolEntry[] = [];
    const sharedPools: ResourcePoolEntry[] = [];
    for (const pool of pools) {
      if (pool.role === "judge") judgePools.push(pool);
      else if (pool.role === "shared") sharedPools.push(pool);
    }
    return [...judgePools, ...sharedPools];
  }
  const lanePools: ResourcePoolEntry[] = [];
  const workerPools: ResourcePoolEntry[] = [];
  const sharedPools: ResourcePoolEntry[] = [];
  for (const pool of pools) {
    if (requester.laneId && isLanePoolRole(pool.role) && pool.role.laneId === requester.laneId) {
      lanePools.push(pool);
    } else if (pool.role === "worker") {
      workerPools.push(pool);
    } else if (pool.role === "shared") {
      sharedPools.push(pool);
    }
  }
  return [...lanePools, ...workerPools, ...sharedPools];
}

export interface SelectedJudgeMachinePool {
  readonly machine: MachineState;
  readonly pool?: ResourcePoolEntry;
  readonly deviceIds: readonly string[];
}

export type SelectJudgeMachinePoolOptions = R<{
  hasHeadroom?: (machine: MachineState, pool?: ResourcePoolEntry) => boolean;
}>;

/**
 * Pure Sans-I/O Judge pool & machine selector (REQ-170, REQ-196):
 * - Respects `resolvePoolPrecedence(pools, { role: "judge" })` (never picking worker-only
 *   machines or mixing worker+judge `deviceIds`), falling back to `selectEligibleMachine`
 *   when no resource pools are configured.
 * - Counts `resources.pools[*].machineId` alongside `resources.machineId` / `resources.machines[*]`
 *   as explicit pinning.
 * - Evaluates `isContainerIsolatedMachine` across physically matching eligible machines BEFORE
 *   checking `opts.hasHeadroom` so unpinned jobs never spill onto `wall-host` when any isolated
 *   runner matches (solo/macOS `wall-host` clusters with zero matching isolated runners continue
 *   scheduling seamlessly).
 * - Ranks `isContainerIsolatedMachine(m)` first (`true` before `false`) ahead of load and IDs.
 */
export function selectJudgeMachineAndPool(
  state: ControlState,
  run: RunState | undefined,
  devicePool?: string,
  opts?: SelectJudgeMachinePoolOptions,
): SelectedJudgeMachinePool | undefined {
  const poolName =
    devicePool ??
    run?.devicePool ??
    (run?.config.resources?.gpuCount && run.config.resources.gpuCount > 0 ? "gpu" : undefined);
  const pools = run?.config.resources?.pools ?? [];
  if (pools.length > 0) {
    const orderedPools = resolvePoolPrecedence(pools, { role: "judge" });
    const hasDedicatedJudge = orderedPools.some((p) => p.role === "judge");
    const candidatePools = hasDedicatedJudge
      ? orderedPools.filter((p) => p.role === "judge")
      : orderedPools;
    const nonPoolPinned = new Set<string>();
    const resMachineId = run?.config.resources?.machineId?.trim();
    if (resMachineId) nonPoolPinned.add(resMachineId);
    for (const alloc of run?.config.resources?.machines ?? []) {
      const mid = alloc.machineId.trim();
      if (mid) nonPoolPinned.add(mid);
    }
    const candidates: Array<{
      machine: MachineState;
      pool: ResourcePoolEntry;
      deviceIds: string[];
    }> = [];
    for (const pool of candidatePools) {
      const pinnedPoolMachineId = pool.machineId?.trim() || undefined;
      const machines = pinnedPoolMachineId
        ? (() => {
            const m = state.machines[pinnedPoolMachineId];
            return m ? [m] : [];
          })()
        : Object.values(state.machines);
      const physicalMatches = machines.filter(
        (m) => isMachineEligible(m) && (!poolName || machineMatchesDevicePool(m, poolName)),
      );
      const poolPinned = new Set<string>(nonPoolPinned);
      if (pinnedPoolMachineId) poolPinned.add(pinnedPoolMachineId);
      const isolationFiltered = filterMachinesByIsolationPreference(physicalMatches, poolPinned);
      for (const m of isolationFiltered) {
        if (opts?.hasHeadroom && !opts.hasHeadroom(m, pool)) continue;
        const rawPoolIds: string[] = [];
        const seen = new Set<string>();
        for (const d of pool.devices ?? []) {
          if (d.deviceId && !seen.has(d.deviceId)) {
            seen.add(d.deviceId);
            rawPoolIds.push(d.deviceId);
          }
        }
        for (const id of pool.deviceIds ?? []) {
          if (id && !seen.has(id)) {
            seen.add(id);
            rawPoolIds.push(id);
          }
        }
        let deviceIds: string[];
        if (rawPoolIds.length > 0) {
          const existing = new Set(m.devices.map((d) => d.id));
          const matched = rawPoolIds.filter((id) => existing.has(id));
          deviceIds = matched.length > 0 ? matched : rawPoolIds;
        } else if (poolName && isGpuDevicePool(poolName)) {
          deviceIds = m.devices.filter((d) => deviceMatchesPool(d, poolName)).map((d) => d.id);
        } else {
          deviceIds = m.devices.map((d) => d.id);
        }
        candidates.push({ machine: m, pool, deviceIds });
      }
    }
    if (candidates.length === 0) return undefined;
    candidates.sort(
      (a, b) =>
        Number(isContainerIsolatedMachine(b.machine)) -
          Number(isContainerIsolatedMachine(a.machine)) ||
        a.machine.activeJobs.length - b.machine.activeJobs.length ||
        a.machine.machineId.localeCompare(b.machine.machineId) ||
        a.pool.poolId.localeCompare(b.pool.poolId),
    );
    const chosen = candidates[0];
    if (!chosen) return undefined;
    return { machine: chosen.machine, pool: chosen.pool, deviceIds: chosen.deviceIds };
  }
  const m = selectEligibleMachine(
    state,
    run,
    devicePool,
    opts?.hasHeadroom
      ? { hasHeadroom: (mach) => opts.hasHeadroom?.(mach, undefined) ?? true }
      : undefined,
  );
  if (!m) return undefined;
  const slice =
    getAllocationForMachine(run?.config.resources, m.machineId) ??
    (!run?.config.resources?.machines?.length ? run?.config.resources : undefined);
  const explicitIds = slice && "deviceIds" in slice ? slice.deviceIds : undefined;
  let deviceIds: readonly string[];
  if (explicitIds?.length) {
    deviceIds = [...explicitIds];
  } else if (poolName && isGpuDevicePool(poolName)) {
    const matched = m.devices.filter((d) => deviceMatchesPool(d, poolName)).map((d) => d.id);
    const limit =
      slice?.gpuCount !== undefined && slice.gpuCount > 0 ? slice.gpuCount : matched.length;
    deviceIds = matched.slice(0, limit);
  } else {
    deviceIds = m.devices.map((d) => d.id);
  }
  return { machine: m, deviceIds };
}

export function computePoolSlots(input: PoolSlotComputationInput): PoolSlotComputationResult {
  const { pool, machine, demand } = input;
  const errors: string[] = [];
  const warnings: string[] = [];
  const runnerCap = Math.max(
    1,
    Math.min(
      Math.trunc(input.maxSlotsPerRunner ?? RUNNER_CONSUMER_MAX_ACK_PENDING),
      RUNNER_CONSUMER_MAX_ACK_PENDING,
    ),
  );

  const poolTarget = input.devicePool?.trim() || undefined;
  const targetIsGpu = poolTarget !== undefined && canonicalDevicePool(poolTarget) !== "cpu";
  const hasExplicitGpuSpec =
    (pool.devices !== undefined && pool.devices.length > 0) ||
    (pool.gpuShare !== undefined && pool.gpuShare > 0) ||
    (pool.gpuMemoryMb !== undefined && pool.gpuMemoryMb > 0) ||
    (demand?.gpuShare !== undefined && demand.gpuShare > 0) ||
    (demand?.gpuMemoryMb !== undefined && demand.gpuMemoryMb > 0);
  const isCpuOnlyPool =
    !hasExplicitGpuSpec &&
    (pool.gpuShare === 0 || demand?.gpuShare === 0 || (poolTarget !== undefined && !targetIsGpu));

  const rawGpuMilliDemand = isCpuOnlyPool
    ? 0
    : demand?.gpuShare !== undefined
      ? toGpuMilliShare(demand.gpuShare)
      : hasExplicitGpuSpec || targetIsGpu
        ? WHOLE_GPU_MILLI_SHARE
        : 0;

  const demandCheck = validateGpuMilliShare(rawGpuMilliDemand, { allowZero: true });
  if (!demandCheck.ok) {
    errors.push(demandCheck.error ?? "Invalid GPU experiment demand.");
    return {
      ok: false,
      poolId: pool.poolId,
      ...(pool.machineId !== undefined ? { machineId: pool.machineId } : {}),
      effectiveSlots: 0,
      uncappedSlots: 0,
      gpuSlots: 0,
      cpuSlots: null,
      memorySlots: null,
      diskSlots: null,
      vramSlots: null,
      gpuMilliDemand: Number.isFinite(rawGpuMilliDemand) ? rawGpuMilliDemand : 0,
      cappedByRunnerLimit: false,
      bottleneck: "gpu",
      errors,
      warnings,
      devices: [],
    };
  }
  const gpuMilliDemand = demandCheck.milli;
  const fractionalDemand = gpuMilliDemand > 0 && gpuMilliDemand < WHOLE_GPU_MILLI_SHARE;

  if (demand?.attachedDevices?.length) {
    const available = new Set<string>(pool.attachedDevices ?? []);
    if (machine) {
      for (const d of machine.devices) {
        available.add(d.id);
        available.add(d.kind);
        for (const c of d.capabilities ?? []) available.add(c);
      }
    }
    const missing = demand.attachedDevices.filter((req) => !available.has(req));
    if (missing.length > 0) {
      errors.push(
        `Pool "${pool.poolId}" is missing required attached device(s): ${missing.join(", ")}.`,
      );
      return {
        ok: false,
        poolId: pool.poolId,
        ...(pool.machineId !== undefined ? { machineId: pool.machineId } : {}),
        effectiveSlots: 0,
        uncappedSlots: 0,
        gpuSlots: null,
        cpuSlots: null,
        memorySlots: null,
        diskSlots: null,
        vramSlots: null,
        gpuMilliDemand,
        cappedByRunnerLimit: false,
        bottleneck: "attached_devices",
        errors,
        warnings,
        devices: [],
      };
    }
  }

  const devById = new Map((machine?.devices ?? []).map((d) => [d.id, d]));
  const devices: PoolSlotDeviceCapacity[] = [];

  if (gpuMilliDemand > 0) {
    if (pool.devices?.length) {
      for (const spec of pool.devices) {
        const milli =
          spec.gpuMilliShare !== undefined
            ? spec.gpuMilliShare
            : toGpuMilliShare(spec.gpuShare ?? 1);
        const valid = validateGpuMilliShare(milli);
        if (!valid.ok) {
          errors.push(`Pool "${pool.poolId}" device "${spec.deviceId}": ${valid.error}`);
          continue;
        }
        if (milli > WHOLE_GPU_MILLI_SHARE) {
          errors.push(
            `Pool "${pool.poolId}" device "${spec.deviceId}" share (${milli}) cannot exceed ${WHOLE_GPU_MILLI_SHARE} milli-share on one physical device.`,
          );
          continue;
        }
        const devInfo = devById.get(spec.deviceId);
        if (machine && !devInfo) {
          errors.push(
            `Pool "${pool.poolId}" references unknown device "${spec.deviceId}" on machine "${machine.machineId}".`,
          );
          continue;
        }
        const pref = spec.isolationPreference ?? pool.isolationPreference;
        const iso = resolveDeviceIsolationMode(
          devInfo,
          pref,
          fractionalDemand || milli < WHOLE_GPU_MILLI_SHARE,
        );
        if (
          devInfo &&
          !iso.supportsFractional &&
          (fractionalDemand || milli < WHOLE_GPU_MILLI_SHARE)
        ) {
          warnings.push(
            `Device "${spec.deviceId}" omits fractionalCapabilities; enforcing whole-device exclusive mode.`,
          );
        }
        const memoryMb =
          spec.gpuMemoryMb ??
          (devInfo?.memoryBytes ? Math.floor(devInfo.memoryBytes / MIB) : undefined);
        devices.push({
          deviceId: spec.deviceId,
          milliShare: milli,
          ...(memoryMb !== undefined ? { memoryMb } : {}),
          supportsFractional: iso.supportsFractional,
          isolationMode: iso.mode,
        });
      }
    } else {
      const candidateGpus: DeviceInfo[] = machine
        ? pool.deviceIds?.length
          ? pool.deviceIds
              .map((id) => {
                const found = devById.get(id);
                if (!found) {
                  errors.push(
                    `Pool "${pool.poolId}" references unknown device "${id}" on machine "${machine.machineId}".`,
                  );
                }
                return found;
              })
              .filter((d): d is DeviceInfo => d !== undefined)
          : machine.devices.filter((d) =>
              poolTarget ? deviceMatchesPool(d, poolTarget) : isGpuDevice(d),
            )
        : [];

      const totalMilli =
        pool.gpuShare !== undefined
          ? toGpuMilliShare(pool.gpuShare)
          : pool.deviceIds?.length
            ? pool.deviceIds.length * WHOLE_GPU_MILLI_SHARE
            : candidateGpus.length * WHOLE_GPU_MILLI_SHARE;

      if (pool.gpuShare !== undefined) {
        if (!Number.isInteger(totalMilli) || totalMilli < MIN_GPU_MILLI_SHARE) {
          errors.push(
            `Pool "${pool.poolId}" gpuShare (${pool.gpuShare}) must be >= ${MIN_GPU_MILLI_SHARE / WHOLE_GPU_MILLI_SHARE}.`,
          );
        }
      }

      if (errors.length === 0 && totalMilli > 0) {
        const neededDevices = Math.ceil(totalMilli / WHOLE_GPU_MILLI_SHARE);
        if (machine && candidateGpus.length < neededDevices) {
          errors.push(
            `Pool "${pool.poolId}" requests ${totalMilli / WHOLE_GPU_MILLI_SHARE} GPU(s), but machine "${machine.machineId}" has ${candidateGpus.length} matching GPU(s).`,
          );
        } else {
          let rem = totalMilli;
          for (let i = 0; i < neededDevices && rem > 0; i++) {
            const share = Math.min(WHOLE_GPU_MILLI_SHARE, rem);
            rem -= share;
            const devInfo = candidateGpus[i];
            const deviceId = devInfo?.id ?? pool.deviceIds?.[i] ?? `${pool.poolId}:gpu-${i}`;
            const iso = resolveDeviceIsolationMode(
              devInfo,
              pool.isolationPreference,
              fractionalDemand || share < WHOLE_GPU_MILLI_SHARE,
            );
            if (
              devInfo &&
              !iso.supportsFractional &&
              (fractionalDemand || share < WHOLE_GPU_MILLI_SHARE)
            ) {
              warnings.push(
                `Device "${deviceId}" omits fractionalCapabilities; enforcing whole-device exclusive mode.`,
              );
            }
            const memoryMb = devInfo?.memoryBytes
              ? Math.floor(devInfo.memoryBytes / MIB)
              : undefined;
            devices.push({
              deviceId,
              milliShare: share,
              ...(memoryMb !== undefined ? { memoryMb } : {}),
              supportsFractional: iso.supportsFractional,
              isolationMode: iso.mode,
            });
          }
        }
      }
    }
  }

  let gpuSlots: number | null = null;
  if (gpuMilliDemand > 0) {
    if (gpuMilliDemand <= WHOLE_GPU_MILLI_SHARE) {
      let sum = 0;
      const forceExclusive =
        demand?.exclusiveDevice === true || pool.isolationPreference === "exclusive";
      for (const d of devices) {
        if (forceExclusive || !d.supportsFractional) {
          if (d.milliShare >= WHOLE_GPU_MILLI_SHARE) sum += 1;
        } else {
          sum += Math.floor(d.milliShare / gpuMilliDemand);
        }
      }
      gpuSlots = sum;
    } else {
      const gpusPerJob = gpuMilliDemand / WHOLE_GPU_MILLI_SHARE;
      const wholeDevices = devices.filter((d) => d.milliShare >= WHOLE_GPU_MILLI_SHARE).length;
      gpuSlots = Math.floor(wholeDevices / gpusPerJob);
    }
  }

  const hostCap = machine ? readMachineCpuAndRam(machine.devices) : { cpuCores: 0, ramMb: 0 };
  const topo = getMachineCpuTopology(machine);
  let resolvedCpuCap: number | undefined;
  if (pool.cpuSet !== undefined) {
    const parsedCpuSet = tryParseCpuSet(pool.cpuSet);
    if (!parsedCpuSet.ok) {
      errors.push(`Pool "${pool.poolId}": ${parsedCpuSet.error}`);
    } else {
      const resolved = resolvePoolCpuSet(pool, topo);
      resolvedCpuCap =
        resolved.smtExclusive && topo ? resolved.physicalCores : resolved.cpus.length;
    }
  } else if (
    pool.cpuCoreClass === "p_core" ||
    pool.cpuCoreClass === "e_core" ||
    pool.cpuSmtPolicy === "one_thread_per_core"
  ) {
    if (topo) {
      const resolved = resolvePoolCpuSet(pool, topo);
      resolvedCpuCap = resolved.cpus.length;
    }
  }
  const availCpu =
    resolvedCpuCap !== undefined
      ? pool.cpuCores !== undefined
        ? Math.min(resolvedCpuCap, pool.cpuCores)
        : resolvedCpuCap
      : (pool.cpuCores ?? (hostCap.cpuCores > 0 ? hostCap.cpuCores : undefined));
  const availMem = pool.memoryMb ?? (hostCap.ramMb > 0 ? hostCap.ramMb : undefined);
  const availDisk = pool.diskMb;

  const cpuSlots =
    demand?.cpuCores !== undefined && demand.cpuCores > 0 && availCpu !== undefined
      ? resolvedCpuCap !== undefined
        ? Math.floor(Math.floor(availCpu) / Math.max(1, Math.ceil(demand.cpuCores)))
        : Math.floor(availCpu / demand.cpuCores)
      : null;
  const memorySlots =
    demand?.memoryMb !== undefined && demand.memoryMb > 0 && availMem !== undefined
      ? Math.floor(availMem / demand.memoryMb)
      : null;
  const diskSlots =
    demand?.diskMb !== undefined && demand.diskMb > 0 && availDisk !== undefined
      ? Math.floor(availDisk / demand.diskMb)
      : null;

  let vramSlots: number | null = null;
  const reqVramMb = demand?.gpuMemoryMb;
  if (reqVramMb !== undefined && reqVramMb > 0) {
    if (pool.gpuMemoryMb !== undefined) {
      vramSlots = Math.floor(pool.gpuMemoryMb / reqVramMb);
    } else if (devices.length > 0 && devices.every((d) => d.memoryMb !== undefined)) {
      if (gpuMilliDemand > WHOLE_GPU_MILLI_SHARE) {
        const totalVram = devices.reduce(
          (acc, d) => acc + Math.floor(((d.memoryMb ?? 0) * d.milliShare) / WHOLE_GPU_MILLI_SHARE),
          0,
        );
        vramSlots = Math.floor(totalVram / reqVramMb);
      } else {
        vramSlots = devices.reduce((acc, d) => {
          const sliceVram = Math.floor(((d.memoryMb ?? 0) * d.milliShare) / WHOLE_GPU_MILLI_SHARE);
          return acc + Math.floor(sliceVram / reqVramMb);
        }, 0);
      }
    }
  }

  const dims: Array<readonly [PoolSlotBottleneck, number]> = [];
  if (gpuSlots !== null) dims.push(["gpu", gpuSlots]);
  if (cpuSlots !== null) dims.push(["cpu", cpuSlots]);
  if (memorySlots !== null) dims.push(["memory", memorySlots]);
  if (diskSlots !== null) dims.push(["disk", diskSlots]);
  if (vramSlots !== null) dims.push(["vram", vramSlots]);

  let uncappedSlots = 1;
  let bottleneck: PoolSlotBottleneck | undefined;
  if (dims.length > 0) {
    uncappedSlots = Number.POSITIVE_INFINITY;
    for (const [name, count] of dims) {
      if (count < uncappedSlots) {
        uncappedSlots = count;
        bottleneck = name;
      }
    }
  } else if (availCpu !== undefined) {
    const effectiveAvailCpu = resolvedCpuCap !== undefined ? Math.floor(availCpu) : availCpu;
    if (effectiveAvailCpu > 0) {
      uncappedSlots = Math.max(1, Math.floor(effectiveAvailCpu));
      bottleneck = "cpu";
    } else {
      uncappedSlots = 0;
      bottleneck = "cpu";
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      poolId: pool.poolId,
      ...(pool.machineId !== undefined ? { machineId: pool.machineId } : {}),
      effectiveSlots: 0,
      uncappedSlots: 0,
      gpuSlots,
      cpuSlots,
      memorySlots,
      diskSlots,
      vramSlots,
      gpuMilliDemand,
      cappedByRunnerLimit: false,
      ...(bottleneck ? { bottleneck } : {}),
      errors,
      warnings,
      devices,
    };
  }

  const cappedByRunnerLimit = uncappedSlots > runnerCap;
  const effectiveSlots = Math.max(0, Math.min(uncappedSlots, runnerCap));
  if (cappedByRunnerLimit) bottleneck = "runner_cap";

  return {
    ok: true,
    poolId: pool.poolId,
    ...(pool.machineId !== undefined ? { machineId: pool.machineId } : {}),
    effectiveSlots,
    uncappedSlots,
    gpuSlots,
    cpuSlots,
    memorySlots,
    diskSlots,
    vramSlots,
    gpuMilliDemand,
    cappedByRunnerLimit,
    ...(bottleneck ? { bottleneck } : {}),
    errors,
    warnings,
    devices,
  };
}

export function deriveDeviceLeaseSummary(
  state: Pick<ControlState, "jobs">,
  machineId: string,
  deviceId: string,
  externalLeases?: readonly ExternalMachineLease[],
): DeviceLeaseSummary {
  let allocatedMilli = 0;
  let hasExclusive = false;
  const activeJobIds: string[] = [];
  for (const job of Object.values(state.jobs)) {
    if (job.machineId !== machineId || job.status === "finished") continue;
    if (isControlPlaceholderJobId(job.jobId)) continue;
    const leasedIds = job.resourceLease?.deviceIds?.length
      ? job.resourceLease.deviceIds
      : job.deviceIds;
    if (!leasedIds.includes(deviceId)) continue;
    activeJobIds.push(job.jobId);
    if (!job.resourceLease) {
      allocatedMilli += WHOLE_GPU_MILLI_SHARE;
      hasExclusive = true;
      continue;
    }
    if (
      job.resourceLease.exclusive === true ||
      job.resourceLease.gpuMilliShare >= WHOLE_GPU_MILLI_SHARE
    ) {
      allocatedMilli += WHOLE_GPU_MILLI_SHARE;
      hasExclusive = true;
    } else if (job.resourceLease.gpuMilliShare > 0) {
      allocatedMilli += job.resourceLease.gpuMilliShare;
    }
  }
  if (externalLeases?.length) {
    for (const ext of externalLeases) {
      if (ext.machineId !== machineId) continue;
      const leasedIds = ext.resourceLease.deviceIds ?? [];
      if (!leasedIds.includes(deviceId)) continue;
      activeJobIds.push(ext.leaseId);
      if (
        ext.resourceLease.exclusive === true ||
        ext.resourceLease.gpuMilliShare >= WHOLE_GPU_MILLI_SHARE
      ) {
        allocatedMilli += WHOLE_GPU_MILLI_SHARE;
        hasExclusive = true;
      } else if (ext.resourceLease.gpuMilliShare > 0) {
        allocatedMilli += ext.resourceLease.gpuMilliShare;
      }
    }
  }
  return { allocatedMilli, activeJobIds, hasExclusive };
}

export function deriveDeviceAllocatedMilli(
  state: Pick<ControlState, "jobs">,
  machineId: string,
  deviceId: string,
  externalLeases?: readonly ExternalMachineLease[],
): number {
  return deriveDeviceLeaseSummary(state, machineId, deviceId, externalLeases).allocatedMilli;
}

export function canAdmitJobOnMachine(
  state: Pick<ControlState, "jobs">,
  machine: Pick<
    MachineState,
    "machineId" | "status" | "wallPassed" | "degraded" | "devices" | "activeJobs"
  >,
  lease: ResourceLease,
  externalLeases?: readonly ExternalMachineLease[],
): JobAdmissionResult {
  if (machine.status !== "online" || !machine.wallPassed || machine.degraded) {
    return { ok: false, reason: "machine_ineligible" };
  }
  const activeJobIds = new Set<string>(
    machine.activeJobs.filter((id) => !isControlPlaceholderJobId(id)),
  );
  let activeCpu = 0;
  let activeMemoryMb = 0;
  for (const job of Object.values(state.jobs)) {
    if (job.machineId !== machine.machineId || job.status === "finished") continue;
    if (isControlPlaceholderJobId(job.jobId)) continue;
    activeJobIds.add(job.jobId);
    if (job.resourceLease?.cpuCores) activeCpu += job.resourceLease.cpuCores;
    if (job.resourceLease?.memoryMb) activeMemoryMb += job.resourceLease.memoryMb;
  }
  if (externalLeases?.length) {
    for (const ext of externalLeases) {
      if (ext.machineId !== machine.machineId) continue;
      if (ext.resourceLease.cpuCores && ext.resourceLease.cpuCores > 0) {
        activeCpu += ext.resourceLease.cpuCores;
      }
      if (ext.resourceLease.memoryMb && ext.resourceLease.memoryMb > 0) {
        activeMemoryMb += ext.resourceLease.memoryMb;
      }
    }
  }
  if (activeJobIds.size >= RUNNER_CONSUMER_MAX_ACK_PENDING) {
    return { ok: false, reason: "runner_max_ack_pending_reached" };
  }

  const valid = validateGpuMilliShare(lease.gpuMilliShare, { allowZero: true });
  if (!valid.ok) {
    return { ok: false, reason: valid.error ?? "invalid_gpu_milli_share" };
  }

  const devById = new Map(machine.devices.map((d) => [d.id, d]));
  let effectiveIsolationMode: GpuIsolationMode | undefined = lease.isolationMode;
  if (lease.gpuMilliShare > 0 && lease.deviceIds?.length) {
    if (lease.gpuMilliShare > WHOLE_GPU_MILLI_SHARE) {
      const needed = lease.gpuMilliShare / WHOLE_GPU_MILLI_SHARE;
      if (lease.deviceIds.length < needed) {
        return { ok: false, reason: "insufficient_multi_gpu_devices" };
      }
    }
    const perDeviceMilli = Math.min(lease.gpuMilliShare, WHOLE_GPU_MILLI_SHARE);
    for (const deviceId of lease.deviceIds) {
      const dev = devById.get(deviceId);
      if (machine.devices.length > 0 && !dev) {
        return { ok: false, reason: `device_not_found:${deviceId}` };
      }
      const caps = dev?.fractionalCapabilities;
      const supportsFractional = caps?.supported === true;
      if (
        supportsFractional &&
        caps?.minMilliShare !== undefined &&
        perDeviceMilli < caps.minMilliShare
      ) {
        return { ok: false, reason: `below_device_min_milli_share:${deviceId}` };
      }
      const wantExclusive =
        lease.exclusive === true ||
        perDeviceMilli >= WHOLE_GPU_MILLI_SHARE ||
        (dev !== undefined && !supportsFractional);
      const summary = deriveDeviceLeaseSummary(state, machine.machineId, deviceId, externalLeases);
      if (summary.hasExclusive) {
        return { ok: false, reason: `device_exclusively_leased:${deviceId}` };
      }
      if (wantExclusive && summary.allocatedMilli > 0) {
        return { ok: false, reason: `device_busy_for_exclusive_lease:${deviceId}` };
      }
      const neededMilli = wantExclusive ? WHOLE_GPU_MILLI_SHARE : perDeviceMilli;
      if (summary.allocatedMilli + neededMilli > WHOLE_GPU_MILLI_SHARE) {
        return { ok: false, reason: `insufficient_device_milli_share:${deviceId}` };
      }
      if (effectiveIsolationMode === undefined) {
        effectiveIsolationMode = wantExclusive
          ? caps?.migInstance
            ? "mig"
            : "exclusive"
          : resolveDeviceIsolationMode(dev, undefined, true).mode;
      }
    }
  }

  const hostCap = readMachineCpuAndRam(machine.devices);
  if (lease.cpusetCpus !== undefined) {
    const parsedLeaseCpus = tryParseCpuSet(lease.cpusetCpus);
    if (!parsedLeaseCpus.ok) {
      return { ok: false, reason: "invalid_cpuset" };
    }
    const topo = getMachineCpuTopology(machine);
    if (!topo?.cpusetEnforceable) {
      return { ok: false, reason: "cpuset_unenforceable" };
    }
    const allHostCpus = new Set(getAllTopologyLogicalCpus(topo));
    if (parsedLeaseCpus.cpus.some((id) => !allHostCpus.has(id))) {
      return { ok: false, reason: "cpuset_out_of_bounds" };
    }
    const sibMap = buildCpuSiblingMap(topo);
    const activeLeases = collectActiveMachineLeases(machine.machineId, {
      state,
      externalLeases,
      devById,
    });
    const { busyLogical, busyForSmtExclusive, hasUnpinnedCpu } = buildBusyCpuSets(
      activeLeases,
      sibMap,
      devById,
    );
    if (lease.gpuMilliShare === 0 && hasUnpinnedCpu) {
      return {
        ok: false,
        reason: "cpuset_unpinned_conflict",
        transient: true,
        detail: `Machine "${machine.machineId}" has an active unpinned CPU workload; pinned CPU workloads must wait until it finishes.`,
      };
    }
    const checkSet = lease.cpuSmtExclusive === true ? busyForSmtExclusive : busyLogical;
    for (const cpu of parsedLeaseCpus.cpus) {
      if (checkSet.has(cpu)) {
        return { ok: false, reason: "cpuset_collision" };
      }
      if (lease.cpuSmtExclusive === true) {
        const siblings = sibMap.get(cpu) ?? [cpu];
        if (siblings.some((s) => busyLogical.has(s))) {
          return { ok: false, reason: "cpuset_smt_sibling_collision" };
        }
      }
    }
  } else if (isUnpinnedCpuLease(lease, devById)) {
    const activeLeases = collectActiveMachineLeases(machine.machineId, {
      state,
      externalLeases,
      devById,
    });
    const { hasPinnedCpu } = buildBusyCpuSets(activeLeases, new Map(), devById);
    if (hasPinnedCpu) {
      return {
        ok: false,
        reason: "cpuset_unpinned_conflict",
        transient: true,
        detail: `Machine "${machine.machineId}" has an active CPU-pinned workload; unpinned CPU workloads must wait until it finishes.`,
      };
    }
  }
  if (lease.cpuCores !== undefined && lease.cpuCores > 0 && hostCap.cpuCores > 0) {
    if (activeCpu + lease.cpuCores > hostCap.cpuCores) {
      return { ok: false, reason: "insufficient_cpu_cores" };
    }
  }
  if (lease.memoryMb !== undefined && lease.memoryMb > 0 && hostCap.ramMb > 0) {
    if (activeMemoryMb + lease.memoryMb > hostCap.ramMb) {
      return { ok: false, reason: "insufficient_memory_mb" };
    }
  }

  return {
    ok: true,
    ...(effectiveIsolationMode !== undefined ? { effectiveIsolationMode } : {}),
  };
}

/**
 * Hill-Climb Judge timing isolation guard (REQ-097, Gate 5 Q6):
 * Non-MIG fractional GPUs (`< 1.0`) or `mps`/`time_slice` isolation for Hill-Climb Judge
 * emit a `campaigns.dry_run` warning and require explicit `allowSharedJudgeTiming: true`.
 */
export function checkHillClimbJudgeTimingGuard(
  input: HillClimbJudgeTimingGuardInput,
): HillClimbJudgeTimingGuardResult {
  if (input.mode !== "hill_climb") {
    return { ok: true, requiresOptIn: false, warnings: [], errors: [] };
  }
  const warnings: string[] = [];
  const errors: string[] = [];
  const allowShared = input.parallelism?.allowSharedJudgeTiming === true;
  const judgeDemand = input.parallelism?.judgeDemand ?? input.parallelism?.experimentDemand;
  const demandMilli =
    judgeDemand?.gpuShare !== undefined
      ? toGpuMilliShare(judgeDemand.gpuShare)
      : WHOLE_GPU_MILLI_SHARE;
  const demandIsFractional =
    Number.isInteger(demandMilli) && demandMilli > 0 && demandMilli < WHOLE_GPU_MILLI_SHARE;
  const demandNonExclusive = judgeDemand?.exclusiveDevice === false;

  const machineById = new Map((input.machines ?? []).map((m) => [m.machineId, m]));
  const judgePools = input.pools?.length
    ? resolvePoolPrecedence(input.pools, { role: "judge" })
    : [];

  let nonMigSharedDetected = false;

  const isMigDevice = (machineId: string | undefined, deviceId: string): boolean => {
    const m = machineId ? machineById.get(machineId) : undefined;
    const d = m?.devices.find((x) => x.id === deviceId);
    return d?.fractionalCapabilities?.migInstance === true;
  };

  for (const pool of judgePools) {
    const pref = pool.isolationPreference;
    const prefShared = pref === "mps" || pref === "time_slice";
    const poolShareMilli = pool.gpuShare !== undefined ? toGpuMilliShare(pool.gpuShare) : undefined;
    const poolFractional =
      poolShareMilli !== undefined &&
      Number.isInteger(poolShareMilli) &&
      poolShareMilli > 0 &&
      poolShareMilli < WHOLE_GPU_MILLI_SHARE;
    const deviceSpecs = pool.devices ?? [];
    const deviceFractionalNonMig = deviceSpecs.some((d) => {
      const m = d.gpuMilliShare ?? toGpuMilliShare(d.gpuShare ?? 1);
      const dp = d.isolationPreference ?? pref;
      const isMig = dp === "mig" || isMigDevice(pool.machineId, d.deviceId);
      if (isMig) return false;
      return (m > 0 && m < WHOLE_GPU_MILLI_SHARE) || dp === "mps" || dp === "time_slice";
    });
    const allMig =
      pref === "mig" ||
      (pool.deviceIds?.length
        ? pool.deviceIds.every((id) => isMigDevice(pool.machineId, id))
        : deviceSpecs.length > 0 &&
          deviceSpecs.every((d) => isMigDevice(pool.machineId, d.deviceId)));

    if (
      prefShared ||
      deviceFractionalNonMig ||
      (!allMig && (poolFractional || demandIsFractional || demandNonExclusive))
    ) {
      nonMigSharedDetected = true;
      break;
    }
  }

  if (!judgePools.length && (demandIsFractional || demandNonExclusive)) {
    nonMigSharedDetected = true;
  }

  if (nonMigSharedDetected) {
    warnings.push(
      "Hill-Climb Judge uses non-MIG fractional GPU sharing; AB/BA timing measurements may experience cross-job contention.",
    );
    if (!allowShared) {
      errors.push(
        "Hill-Climb Judge requires whole-GPU exclusive or hardware MIG isolation by default; set parallelism.allowSharedJudgeTiming: true to opt into shared timing.",
      );
      return { ok: false, requiresOptIn: true, warnings, errors };
    }
  }

  return { ok: true, requiresOptIn: false, warnings, errors };
}

export type SharedExclusivePoolContentionInput = R<{
  mode: RunMode;
  pools?: readonly ResourcePoolEntry[];
  parallelism?: RunParallelismConfig;
  machines?: readonly Pick<MachineState, "machineId" | "devices">[];
  devicePool?: string;
}>;

/**
 * Pure Sans-I/O contention advisory for single-GPU exclusive `role: "shared"` pools
 * paired with `workerLanes > 1` + `laneSubmitPolicy: "async_continue"`.
 */
export function checkSharedExclusivePoolContentionWarnings(
  input: SharedExclusivePoolContentionInput,
): Strs {
  if (input.mode === "research") return [];
  const workerLanes = input.parallelism?.workerLanes ?? 1;
  if (workerLanes <= 1 || input.parallelism?.laneSubmitPolicy !== "async_continue") {
    return [];
  }
  const judgeDemand = input.parallelism?.judgeDemand ?? input.parallelism?.experimentDemand;
  const demandMilli =
    judgeDemand?.gpuShare !== undefined
      ? toGpuMilliShare(judgeDemand.gpuShare)
      : WHOLE_GPU_MILLI_SHARE;
  const machineById = new Map((input.machines ?? []).map((m) => [m.machineId, m]));
  const pools = input.pools ?? [];
  const isDeviceExclusiveMode = (
    pref: PoolIsolationPreference | undefined,
    milli: number,
    dev?: DeviceInfo,
  ): boolean => {
    if (judgeDemand?.exclusiveDevice === true || pref === "exclusive") return true;
    if (pref === "mps" || pref === "time_slice") return false;
    if (milli >= WHOLE_GPU_MILLI_SHARE) return true;
    return dev !== undefined && dev.fractionalCapabilities?.supported !== true;
  };

  if (pools.length > 0) {
    if (pools.some((p) => p.role === "judge")) return [];
    const sharedPools = pools.filter((p) => p.role === "shared");
    if (sharedPools.length === 0) return [];
    const hasWorkerPool = pools.some((p) => p.role === "worker");
    const lanePoolCount = pools.filter((p) => isLanePoolRole(p.role)).length;
    if (hasWorkerPool || lanePoolCount >= workerLanes) return [];

    let sharedGpuCount = 0;
    let anyExclusive = false;
    const poolLabels: string[] = [];
    for (const pool of sharedPools) {
      const m = pool.machineId ? machineById.get(pool.machineId) : input.machines?.[0];
      const slotRes = computePoolSlots({
        pool,
        ...(m ? { machine: m } : {}),
        demand: judgeDemand,
        devicePool: input.devicePool,
      });
      if (slotRes.gpuSlots === null) continue;
      const devCount = slotRes.devices.length > 0 ? slotRes.devices.length : slotRes.gpuSlots;
      if (devCount <= 0) continue;
      sharedGpuCount += devCount;
      poolLabels.push(pool.poolId);
      for (const d of slotRes.devices) {
        const info = m?.devices.find((x) => x.id === d.deviceId);
        if (
          isDeviceExclusiveMode(pool.isolationPreference, demandMilli, info) &&
          d.isolationMode !== "mps_soft" &&
          d.isolationMode !== "unisolated_time_slice"
        ) {
          anyExclusive = true;
        }
      }
      if (
        slotRes.devices.length === 0 &&
        isDeviceExclusiveMode(pool.isolationPreference, demandMilli)
      ) {
        anyExclusive = true;
      }
    }
    if (sharedGpuCount === 1 && anyExclusive) {
      return [
        `Run configures workerLanes=${workerLanes} with laneSubmitPolicy="async_continue" on a single exclusive shared GPU pool (${poolLabels.join(", ")}); queued Judge measurements will preempt worker previews and serialize on the GPU. Consider laneSubmitPolicy="await_verdict" or a dedicated Judge GPU pool to reduce queue contention.`,
      ];
    }
    return [];
  }

  if (!input.devicePool || !isGpuDevicePool(input.devicePool)) return [];
  const gpuMachines = (input.machines ?? []).filter((m) =>
    m.devices.some((d) => deviceMatchesPool(d, input.devicePool as string)),
  );
  if (gpuMachines.length !== 1) return [];
  const onlyMachine = gpuMachines[0] as Pick<MachineState, "machineId" | "devices">;
  const matchingGpus = onlyMachine.devices.filter((d) =>
    deviceMatchesPool(d, input.devicePool as string),
  );
  if (matchingGpus.length === 1 && isDeviceExclusiveMode(undefined, demandMilli, matchingGpus[0])) {
    return [
      `Run configures workerLanes=${workerLanes} with laneSubmitPolicy="async_continue" on a single exclusive shared GPU (${onlyMachine.machineId}:${matchingGpus[0]!.id}); queued Judge measurements will preempt worker previews and serialize on the GPU. Consider laneSubmitPolicy="await_verdict" or a dedicated Judge GPU pool to reduce queue contention.`,
    ];
  }
  return [];
}

export type WorkerPreviewComparabilityInput = R<{
  workerMachineId: string;
  judgeMachineId?: string;
  workerDeviceIds?: Strs;
  judgeDeviceIds?: Strs;
  workerLease?: ResourceLease;
  judgeLease?: ResourceLease;
  workerPool?: ResourcePoolEntry;
  judgePool?: ResourcePoolEntry;
  workerMachine?: Pick<MachineState, "machineId" | "devices">;
  judgeMachine?: Pick<MachineState, "machineId" | "devices">;
  workerLanes?: number;
}>;

export type WorkerPreviewComparabilityResult = R<{
  comparable: boolean;
  asymmetricPool: boolean;
  sharedPool: boolean;
  reasons: Strs;
  caveat?: string;
}>;

function inferCoreClassFromPoolOrLease(
  pool: ResourcePoolEntry | undefined,
  lease: ResourceLease | undefined,
  machine: Pick<MachineState, "devices"> | undefined,
): "p_core" | "e_core" | "mixed" | undefined {
  if (pool?.cpuCoreClass === "p_core" || pool?.cpuCoreClass === "e_core") {
    return pool.cpuCoreClass;
  }
  const spec = lease?.cpusetCpus ?? pool?.cpuSet;
  const topo = getMachineCpuTopology(machine);
  if (!spec || !topo?.hybrid) return undefined;
  const parsed = tryParseCpuSet(spec);
  if (!parsed.ok || parsed.cpus.length === 0) return undefined;
  const kinds = new Set<"p_core" | "e_core">();
  for (const cpu of parsed.cpus) {
    for (const g of topo.groups) {
      if ((g.kind === "p_core" || g.kind === "e_core") && g.logicalCpus.includes(cpu)) {
        kinds.add(g.kind);
      }
    }
  }
  if (kinds.size === 1) return [...kinds][0];
  if (kinds.size > 1) return "mixed";
  return undefined;
}

function inferCpuCountFromPoolOrLease(
  pool: ResourcePoolEntry | undefined,
  lease: ResourceLease | undefined,
): number | undefined {
  if (lease?.cpuCores !== undefined && lease.cpuCores > 0) return lease.cpuCores;
  if (lease?.cpusetCpus) {
    const parsed = tryParseCpuSet(lease.cpusetCpus);
    if (parsed.ok && parsed.cpus.length > 0) return parsed.cpus.length;
  }
  if (pool?.cpuCores !== undefined && pool.cpuCores > 0) return pool.cpuCores;
  if (pool?.cpuSet) {
    const parsed = tryParseCpuSet(pool.cpuSet);
    if (parsed.ok && parsed.cpus.length > 0) return parsed.cpus.length;
  }
  return undefined;
}

function inferCpuSmtExclusive(
  pool: ResourcePoolEntry | undefined,
  lease: ResourceLease | undefined,
): boolean | undefined {
  if (lease?.cpuSmtExclusive !== undefined) return lease.cpuSmtExclusive;
  if (pool?.cpuSmtPolicy !== undefined) return pool.cpuSmtPolicy === "one_thread_per_core";
  return undefined;
}

/**
 * Pure Sans-I/O classifier determining whether a Hill-Climb worker preview pool is
 * directly comparable to the Judge pool (so default 5% `WORKER_REGRESSION` soft-blocking
 * applies) vs asymmetric or shared/contended (advisory delta with caveat; paired Judge decides).
 *
 * Exclusive identical-class dual-GPU setups on the same machine (`cuda-1` vs `cuda-0`,
 * both exclusive whole-GPU) remain `comparable: true`.
 */
export function classifyWorkerPreviewComparability(
  input: WorkerPreviewComparabilityInput,
): WorkerPreviewComparabilityResult {
  const reasons: string[] = [];
  let asymmetricPool = false;
  let sharedPool = false;
  const addReason = (reason: string) => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (input.judgeMachineId && input.workerMachineId !== input.judgeMachineId) {
    asymmetricPool = true;
    addReason("different_machine");
  }

  const workerDevIds = input.workerLease?.deviceIds?.length
    ? input.workerLease.deviceIds
    : (input.workerDeviceIds ?? []);
  const judgeDevIds = input.judgeLease?.deviceIds?.length
    ? input.judgeLease.deviceIds
    : (input.judgeDeviceIds ?? []);
  const resolveDevices = (
    machine: Pick<MachineState, "devices"> | undefined,
    ids: Strs,
  ): DeviceInfo[] => {
    if (!machine) return [];
    if (ids.length === 0) return [...machine.devices];
    const byId = new Map(machine.devices.map((d) => [d.id, d]));
    return ids.map((id) => byId.get(id)).filter((d): d is DeviceInfo => d !== undefined);
  };
  const workerDevices = resolveDevices(input.workerMachine, workerDevIds);
  const judgeDevices = resolveDevices(input.judgeMachine, judgeDevIds);
  if (workerDevices.length > 0 && judgeDevices.length > 0) {
    const workerKinds = new Set(workerDevices.map((d) => canonicalDevicePool(d.kind)));
    const judgeKinds = new Set(judgeDevices.map((d) => canonicalDevicePool(d.kind)));
    if (workerKinds.size !== judgeKinds.size || [...workerKinds].some((k) => !judgeKinds.has(k))) {
      asymmetricPool = true;
      addReason("device_kind_mismatch");
    }
  }

  const workerGpuMilli =
    input.workerLease?.gpuMilliShare ??
    (input.workerPool?.gpuShare !== undefined
      ? toGpuMilliShare(input.workerPool.gpuShare)
      : undefined);
  const judgeGpuMilli =
    input.judgeLease?.gpuMilliShare ??
    (input.judgePool?.gpuShare !== undefined
      ? toGpuMilliShare(input.judgePool.gpuShare)
      : undefined);
  const isGpuPreview =
    (workerGpuMilli !== undefined && workerGpuMilli > 0) ||
    workerDevices.some((d) => isGpuDevice(d)) ||
    (workerDevices.length === 0 && workerDevIds.some((id) => !id.toLowerCase().startsWith("cpu")));

  const workerCoreClass = inferCoreClassFromPoolOrLease(
    input.workerPool,
    input.workerLease,
    input.workerMachine,
  );
  const judgeCoreClass = inferCoreClassFromPoolOrLease(
    input.judgePool,
    input.judgeLease,
    input.judgeMachine,
  );
  const hybridHost =
    getMachineCpuTopology(input.workerMachine)?.hybrid === true ||
    getMachineCpuTopology(input.judgeMachine)?.hybrid === true;
  if (workerCoreClass && judgeCoreClass && workerCoreClass !== judgeCoreClass) {
    asymmetricPool = true;
    addReason("cpu_core_class_mismatch");
  } else if (
    hybridHost &&
    (workerCoreClass === "p_core" || workerCoreClass === "e_core") !==
      (judgeCoreClass === "p_core" || judgeCoreClass === "e_core")
  ) {
    asymmetricPool = true;
    addReason("cpu_core_class_mismatch");
  }

  const workerCpuCount = inferCpuCountFromPoolOrLease(input.workerPool, input.workerLease);
  const judgeCpuCount = inferCpuCountFromPoolOrLease(input.judgePool, input.judgeLease);
  if (
    workerCpuCount !== undefined &&
    judgeCpuCount !== undefined &&
    workerCpuCount !== judgeCpuCount
  ) {
    asymmetricPool = true;
    addReason("cpu_core_count_mismatch");
  }

  const workerSmtExcl = inferCpuSmtExclusive(input.workerPool, input.workerLease);
  const judgeSmtExcl = inferCpuSmtExclusive(input.judgePool, input.judgeLease);
  if (workerSmtExcl !== undefined && judgeSmtExcl !== undefined && workerSmtExcl !== judgeSmtExcl) {
    asymmetricPool = true;
    addReason("cpu_smt_policy_mismatch");
  }

  if (
    workerGpuMilli !== undefined &&
    judgeGpuMilli !== undefined &&
    workerGpuMilli !== judgeGpuMilli
  ) {
    asymmetricPool = true;
    addReason("gpu_share_mismatch");
  }

  if (isGpuPreview) {
    const workerGpuShared =
      input.workerLease?.exclusive === false ||
      (workerGpuMilli !== undefined &&
        workerGpuMilli > 0 &&
        workerGpuMilli < WHOLE_GPU_MILLI_SHARE &&
        input.workerLease?.isolationMode !== "mig") ||
      input.workerLease?.isolationMode === "mps_soft" ||
      input.workerLease?.isolationMode === "unisolated_time_slice" ||
      input.workerPool?.isolationPreference === "mps" ||
      input.workerPool?.isolationPreference === "time_slice";
    const judgeGpuExclusive =
      input.judgeLease?.exclusive === true ||
      input.judgePool?.isolationPreference === "exclusive" ||
      (judgeGpuMilli !== undefined &&
        judgeGpuMilli >= WHOLE_GPU_MILLI_SHARE &&
        input.judgeLease?.exclusive !== false);
    if (workerGpuShared) {
      sharedPool = true;
      addReason("worker_gpu_shared");
      if (judgeGpuExclusive) {
        asymmetricPool = true;
        addReason("exclusivity_mismatch");
      }
    }
  } else {
    const workerCpuShared =
      input.workerPool?.cpuSmtPolicy === "allow_smt" ||
      input.workerLease?.cpuSmtExclusive === false ||
      (input.workerLease?.exclusive === false &&
        input.workerLease.cpusetCpus === undefined &&
        !input.workerPool?.cpuSet &&
        (!input.workerPool?.cpuCoreClass || input.workerPool.cpuCoreClass === "any")) ||
      (input.workerPool !== undefined &&
        (input.workerPool.role === "worker" || input.workerPool.role === "shared") &&
        input.workerPool.cpuSmtPolicy !== "one_thread_per_core" &&
        input.workerLease?.cpuSmtExclusive !== true &&
        (input.workerLanes ?? 1) > 1);
    if (workerCpuShared) {
      sharedPool = true;
      addReason("worker_cpu_shared");
    }
    if (input.workerLease?.exclusive === false && input.judgeLease?.exclusive === true) {
      asymmetricPool = true;
      addReason("exclusivity_mismatch");
    }
  }

  const comparable = !asymmetricPool && !sharedPool && reasons.length === 0;
  if (comparable) {
    return { comparable: true, asymmetricPool: false, sharedPool: false, reasons: [] };
  }
  const poolDesc =
    asymmetricPool && sharedPool
      ? "an asymmetric, shared"
      : asymmetricPool
        ? "an asymmetric"
        : "a shared/contended";
  return {
    comparable: false,
    asymmetricPool,
    sharedPool,
    reasons,
    caveat: `Worker preview runs on ${poolDesc} pool relative to Judge (${reasons.join(", ")}); cached worker baseline delta is advisory only and paired Judge AB/BA decides promotion.`,
  };
}
