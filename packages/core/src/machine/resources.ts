import {
  type ControlState,
  canonicalDevicePool,
  deviceMatchesPool,
  type MachineState,
} from "./state.ts";
import type { DeviceInfo, RunMode, SubmissionGateMode } from "./types.ts";

type R<X> = Readonly<X>;
type Strs = readonly string[];

export const RUNNER_CONSUMER_MAX_ACK_PENDING = 16 as const;
export const MIN_GPU_MILLI_SHARE = 100 as const;
export const WHOLE_GPU_MILLI_SHARE = 1000 as const;

export type GpuIsolationMode = "exclusive" | "mig" | "mps_soft" | "unisolated_time_slice";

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
  memoryMb?: number;
  diskMb?: number;
  poolId?: string;
  deviceIds?: Strs;
  isolationMode?: GpuIsolationMode;
  exclusive?: boolean;
}>;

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
  | "gpu"
  | "cpu"
  | "memory"
  | "disk"
  | "vram"
  | "runner_cap"
  | "attached_devices";

export type PoolSlotComputationInput = R<{
  pool: ResourcePoolEntry;
  machine?: Pick<MachineState, "machineId" | "devices" | "status" | "wallPassed" | "degraded">;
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
  const availCpu = pool.cpuCores ?? (hostCap.cpuCores > 0 ? hostCap.cpuCores : undefined);
  const availMem = pool.memoryMb ?? (hostCap.ramMb > 0 ? hostCap.ramMb : undefined);
  const availDisk = pool.diskMb;

  const cpuSlots =
    demand?.cpuCores !== undefined && demand.cpuCores > 0 && availCpu !== undefined
      ? Math.floor(availCpu / demand.cpuCores)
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
  } else if (availCpu !== undefined && availCpu > 0) {
    uncappedSlots = Math.max(1, Math.floor(availCpu));
    bottleneck = "cpu";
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
  const activeJobIds = new Set<string>(machine.activeJobs);
  let activeCpu = 0;
  let activeMemoryMb = 0;
  for (const job of Object.values(state.jobs)) {
    if (job.machineId !== machine.machineId || job.status === "finished") continue;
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

  let effectiveIsolationMode: GpuIsolationMode | undefined = lease.isolationMode;
  if (lease.gpuMilliShare > 0 && lease.deviceIds?.length) {
    if (lease.gpuMilliShare > WHOLE_GPU_MILLI_SHARE) {
      const needed = lease.gpuMilliShare / WHOLE_GPU_MILLI_SHARE;
      if (lease.deviceIds.length < needed) {
        return { ok: false, reason: "insufficient_multi_gpu_devices" };
      }
    }
    const devById = new Map(machine.devices.map((d) => [d.id, d]));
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
