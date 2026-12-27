import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import { CpuIcon, MinusIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import * as Api from "./api.ts";
import {
  formatCpuSet,
  formatCpuTopologySummary,
  getMachineCpuTopology,
  parseCpuSetInput,
  resolvePoolResolvedCpus,
  suggestDisjointCpuSet,
  validateMachineCpuPoolsUi,
} from "./cpu-topology.ts";

const SHARE_PRESETS = [
  { label: "25%", share: 0.25 },
  { label: "50%", share: 0.5 },
  { label: "75%", share: 0.75 },
  { label: "All", share: 1 },
] as const;

const POOL_PRESET_OPTIONS = [
  { value: "auto", label: "Auto-balanced" },
  { value: "custom", label: "Custom pools" },
] as const;

const GPU_SHARE_OPTIONS = [
  { value: "1", label: "1.0 whole" },
  { value: "0.5", label: "0.5 half" },
  { value: "0.25", label: "0.25 quarter" },
] as const;

type PoolPresetMode = "auto" | "custom";
type DeviceRoleValue = "worker" | "judge" | "shared" | "unassigned" | `lane:${string}`;

export type ProbedIsolationBadge = Readonly<{
  mode: Api.GpuIsolationMode;
  label: "MIG" | "MPS" | "Exclusive" | "UNISOLATED_GPU_SHARE";
  tone: M.Tone;
  detail: string;
}>;

export type PoolSlotSummary = Readonly<{
  totalGpus: number;
  workerGpus: number;
  judgeGpus: number;
  sharedGpus: number;
  lanePinnedGpus: number;
  workerPinnedCpus: number;
  judgePinnedCpus: number;
  sharedPinnedCpus: number;
  workerSlots: number;
  judgeSlots: number;
  cappedByRunnerLimit: boolean;
  bottleneck?: Api.PoolSlotBottleneck;
  perPool: readonly Api.PoolSlotComputationResult[];
  unisolatedDevices: readonly Readonly<{
    machineId: string;
    machineName: string;
    device: Api.DeviceInfo;
    badge: ProbedIsolationBadge;
  }>[];
}>;

type ClaimTotals = Readonly<{
  cores: number;
  ramMb: number;
  gpus: number;
  gpuVramMb: number;
  runCount: number;
}>;

type PhysicalCapacity = Readonly<{
  detected: boolean;
  totalCores: number;
  totalRamMb: number;
  totalGpus: number;
  totalGpuVramMb: number;
  singleGpuVramMb: number;
}>;

type ResolvedCapacity = Readonly<{
  detected: boolean;
  totalCores: number;
  totalRamMb: number;
  totalGpus: number;
  totalGpuVramMb: number;
  claimedCores: number;
  claimedRamMb: number;
  claimedGpus: number;
  claimedGpuVramMb: number;
  claimedRunCount: number;
  availCores: number;
  availRamMb: number;
  availGpus: number;
  availGpuVramMb: number;
  exhausted: boolean;
  sourceLabel: string;
}>;

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

function isGpuDevice(device: Api.DeviceInfo): boolean {
  const k = device.kind.trim().toLowerCase();
  return k !== "cpu" || Boolean(device.capabilities?.some((c) => c.trim().toLowerCase() === "gpu"));
}

/**
 * Honest probed read-only GPU isolation badge (`AGENTS.md` Tenet #5).
 * Never lets the user fabricate hardware isolation via a manual dropdown.
 */
export function deriveProbedIsolationBadge(
  device: Api.DeviceInfo,
  gpuShare: number,
): ProbedIsolationBadge {
  const caps = device.fractionalCapabilities;
  const fractional = Number.isFinite(gpuShare) && gpuShare > 0 && gpuShare < 1;
  if (caps?.migInstance || (fractional && caps?.modes.includes("mig"))) {
    return {
      mode: "mig",
      label: "MIG",
      tone: "good",
      detail: "Hardware MIG partition (SM, L2, and VRAM isolated).",
    };
  }
  if (!fractional) {
    return {
      mode: "exclusive",
      label: "Exclusive",
      tone: "good",
      detail: "Whole-device exclusive allocation (1.0×).",
    };
  }
  if (caps?.supported && caps.modes.includes("mps_soft")) {
    return {
      mode: "mps_soft",
      label: "MPS",
      tone: "working",
      detail:
        caps.notice ??
        "SM % and VRAM capped via NVIDIA MPS daemon (shared GPU fault domain and L2/PCIe).",
    };
  }
  return {
    mode: "unisolated_time_slice",
    label: "UNISOLATED_GPU_SHARE",
    tone: "needs",
    detail:
      caps?.notice ??
      "UNISOLATED_GPU_SHARE: cooperative time-slicing only; zero hardware VRAM/SM enforcement.",
  };
}

function roleToSelectValue(role: Api.ResourcePoolRole): DeviceRoleValue {
  if (Api.isLanePoolRole(role)) return `lane:${role.laneId}`;
  return role;
}

function selectValueToRole(val: DeviceRoleValue): Api.ResourcePoolRole | null {
  if (val === "unassigned") return null;
  if (val.startsWith("lane:")) return { laneId: val.slice(5) };
  return val as "worker" | "judge" | "shared";
}

function roleKey(role: Api.ResourcePoolRole): string {
  return Api.isLanePoolRole(role) ? `lane-${role.laneId}` : role;
}

function badgeToneClass(tone: M.Tone): string {
  switch (tone) {
    case "good":
      return "border-good-edge bg-good-tint text-good";
    case "working":
      return "border-working-edge bg-working-tint text-working";
    case "needs":
      return "border-needs-edge bg-needs-tint text-needs";
    case "wrong":
      return "border-wrong-edge bg-wrong-tint text-wrong";
    default:
      return "border-border bg-sidebar text-soft";
  }
}

/**
 * Auto-balanced pool partitioner:
 * - >= 2 matching GPUs: assigns MIG-capable / datacenter GPU (or last GPU) to `judge` and the rest to `worker`.
 * - 1 GPU or CPU-only: assigns a `shared` pool (Judge keeps non-preemptive priority in Core).
 */
export function buildAutoBalancedPools(
  machines: readonly Api.MachineSummary[],
  targetDevice = "cpu",
  gpuShare = 1,
): readonly Api.ResourcePoolEntry[] {
  const poolTarget = (targetDevice || "cpu").trim() || "cpu";
  const wantGpu = Api.isGpuDevicePool(poolTarget);
  const online = machines.filter((m) => m.status === "online");
  const eligible = online.filter((m) => Api.machineMatchesDevicePool(m, poolTarget));
  const targetMachines = eligible.length > 0 ? eligible : online;
  if (targetMachines.length === 0) return [];

  if (!wantGpu) {
    return targetMachines.map((m) => ({
      poolId: `shared-${m.machineId}`,
      role: "shared" as const,
      machineId: m.machineId,
      gpuShare: 0,
    }));
  }

  const gpuEntries: { machine: Api.MachineSummary; device: Api.DeviceInfo; isMig: boolean }[] = [];
  for (const m of targetMachines) {
    for (const d of m.devices) {
      if (!isGpuDevice(d)) continue;
      if (!Api.deviceMatchesPool(d, poolTarget)) continue;
      const isMig = Boolean(
        d.fractionalCapabilities?.migInstance || d.fractionalCapabilities?.modes.includes("mig"),
      );
      gpuEntries.push({ machine: m, device: d, isMig });
    }
  }

  if (gpuEntries.length === 0) {
    return targetMachines.map((m) => ({
      poolId: `shared-${m.machineId}`,
      role: "shared" as const,
      machineId: m.machineId,
      gpuShare: 0,
    }));
  }

  const normalizedShare = Number.isFinite(gpuShare) && gpuShare > 0 && gpuShare <= 1 ? gpuShare : 1;
  if (gpuEntries.length === 1) {
    const only = gpuEntries[0];
    if (!only) return [];
    return [
      {
        poolId: `shared-${only.machine.machineId}`,
        role: "shared",
        machineId: only.machine.machineId,
        devices: [
          {
            deviceId: only.device.id,
            gpuShare: 1,
            ...(normalizedShare < 1 ? {} : {}),
          },
        ],
      },
    ];
  }

  // Pick 1 judge GPU (preferring MIG-capable, otherwise last GPU) and assign remaining to worker
  let judgeIdx = gpuEntries.findIndex((g) => g.isMig);
  if (judgeIdx === -1) judgeIdx = gpuEntries.length - 1;

  const grouped = new Map<
    string,
    { machineId: string; role: "worker" | "judge"; devices: Api.DeviceFractionSpec[] }
  >();
  for (let i = 0; i < gpuEntries.length; i += 1) {
    const entry = gpuEntries[i];
    if (!entry) continue;
    const role: "worker" | "judge" = i === judgeIdx ? "judge" : "worker";
    const key = `${entry.machine.machineId}:${role}`;
    const cur = grouped.get(key) ?? {
      machineId: entry.machine.machineId,
      role,
      devices: [],
    };
    cur.devices.push({ deviceId: entry.device.id, gpuShare: 1 });
    grouped.set(key, cur);
  }

  return [...grouped.values()].map((g) => ({
    poolId: `${g.role}-${g.machineId}`,
    role: g.role,
    machineId: g.machineId,
    devices: g.devices,
  }));
}

export function summarizePoolsSlotMath(input: {
  pools: readonly Api.ResourcePoolEntry[];
  machines: readonly Api.MachineSummary[];
  demand?: Api.ExperimentDemand;
  devicePool?: string;
}): PoolSlotSummary {
  const byId = new Map(input.machines.map((m) => [m.machineId, m]));
  const perPool: Api.PoolSlotComputationResult[] = [];
  let totalGpus = 0;
  let workerGpus = 0;
  let judgeGpus = 0;
  let sharedGpus = 0;
  let lanePinnedGpus = 0;
  let workerPinnedCpus = 0;
  let judgePinnedCpus = 0;
  let sharedPinnedCpus = 0;
  let workerSlots = 0;
  let judgeSlots = 0;
  let cappedByRunnerLimit = false;
  let bottleneck: Api.PoolSlotBottleneck | undefined;
  const unisolatedDevices: {
    machineId: string;
    machineName: string;
    device: Api.DeviceInfo;
    badge: ProbedIsolationBadge;
  }[] = [];
  const seenUnisolated = new Set<string>();

  const gpuShareDemand = input.demand?.gpuShare ?? 1;

  for (const pool of input.pools) {
    const machine = pool.machineId ? byId.get(pool.machineId) : undefined;
    const topo = machine ? getMachineCpuTopology(machine) : undefined;
    const resolvedPin = resolvePoolResolvedCpus(pool, topo);
    const pinnedCount = resolvedPin.ok ? resolvedPin.cpus.length : 0;
    const computed = Api.computePoolSlots({
      pool,
      ...(machine
        ? {
            machine: {
              machineId: machine.machineId,
              devices: machine.devices,
              status: machine.status,
              wallPassed: machine.wallPassed,
              degraded: Boolean(machine.degraded),
            },
          }
        : {}),
      ...(input.demand ? { demand: input.demand } : {}),
      ...(input.devicePool ? { devicePool: input.devicePool } : {}),
    });
    perPool.push(computed);
    if (computed.cappedByRunnerLimit) cappedByRunnerLimit = true;
    if (!bottleneck && computed.bottleneck) bottleneck = computed.bottleneck;

    const gpuCount = computed.devices.length;
    totalGpus += gpuCount;
    if (pool.role === "worker") {
      workerGpus += gpuCount;
      workerPinnedCpus += pinnedCount;
      workerSlots += computed.effectiveSlots;
    } else if (pool.role === "judge") {
      judgeGpus += gpuCount;
      judgePinnedCpus += pinnedCount;
      judgeSlots += computed.effectiveSlots;
    } else if (pool.role === "shared") {
      sharedGpus += gpuCount;
      sharedPinnedCpus += pinnedCount;
      workerSlots += computed.effectiveSlots;
      judgeSlots += computed.effectiveSlots;
    } else if (Api.isLanePoolRole(pool.role)) {
      lanePinnedGpus += gpuCount;
      workerPinnedCpus += pinnedCount;
      workerSlots += computed.effectiveSlots;
    }

    if (machine && gpuShareDemand > 0 && gpuShareDemand < 1) {
      const devMap = new Map(machine.devices.map((d) => [d.id, d]));
      for (const capDev of computed.devices) {
        const info = devMap.get(capDev.deviceId);
        if (!info) continue;
        const badge = deriveProbedIsolationBadge(info, gpuShareDemand);
        const key = `${machine.machineId}:${info.id}`;
        if (badge.mode === "unisolated_time_slice" && !seenUnisolated.has(key)) {
          seenUnisolated.add(key);
          unisolatedDevices.push({
            machineId: machine.machineId,
            machineName: machine.name,
            device: info,
            badge,
          });
        }
      }
    }
  }

  return {
    totalGpus,
    workerGpus,
    judgeGpus,
    sharedGpus,
    lanePinnedGpus,
    workerPinnedCpus,
    judgePinnedCpus,
    sharedPinnedCpus,
    workerSlots,
    judgeSlots,
    cappedByRunnerLimit,
    ...(bottleneck ? { bottleneck } : {}),
    perPool,
    unisolatedDevices,
  };
}

function maxSingleGpuVramBytes(summary: Api.MachineResourceSummary): number {
  let max = 0;
  for (const g of summary.gpus) {
    if (g.memoryBytes > max) max = g.memoryBytes;
  }
  return max;
}

function resolvePhysical(summary: Api.MachineResourceSummary): PhysicalCapacity {
  const detected = summary.cpuCores > 0 || summary.ramBytes > 0 || summary.gpus.length > 0;
  const totalCores =
    summary.cpuCores > 0 ? Math.min(1024, Math.max(1, Math.round(summary.cpuCores))) : 8;
  const rawRamMb = summary.ramBytes > 0 ? Math.floor(summary.ramBytes / MIB) : 16 * 1024;
  const totalRamMb = Math.max(512, rawRamMb);
  const totalGpus = Math.min(64, Math.max(0, summary.gpus.length));
  const totalGpuVramMb =
    summary.totalGpuVramBytes > 0 ? Math.max(512, Math.floor(summary.totalGpuVramBytes / MIB)) : 0;
  const singleVramBytes = maxSingleGpuVramBytes(summary);
  const singleGpuVramMb =
    singleVramBytes > 0 ? Math.max(512, Math.floor(singleVramBytes / MIB)) : 0;
  return { detected, totalCores, totalRamMb, totalGpus, totalGpuVramMb, singleGpuVramMb };
}

function resolveMachinePhysicalForPool(
  devices: readonly Api.DeviceInfo[],
  targetDevice?: string,
): PhysicalCapacity {
  const summary = Api.summarizeMachineResources(devices);
  const pool = (targetDevice || "").trim();
  if (!pool || !Api.isGpuDevicePool(pool)) return resolvePhysical(summary);
  const matchingGpus = devices.filter((d) => Api.deviceMatchesPool(d, pool));
  let totalGpuVramBytes = 0;
  let maxGpuVram = 0;
  for (const g of matchingGpus) {
    const b =
      typeof g.memoryBytes === "number" && Number.isFinite(g.memoryBytes) && g.memoryBytes > 0
        ? g.memoryBytes
        : 0;
    totalGpuVramBytes += b;
    if (b > maxGpuVram) maxGpuVram = b;
  }
  const base = resolvePhysical(summary);
  return {
    ...base,
    totalGpus: Math.min(64, matchingGpus.length),
    totalGpuVramMb: totalGpuVramBytes > 0 ? Math.max(512, Math.floor(totalGpuVramBytes / MIB)) : 0,
    singleGpuVramMb: maxGpuVram > 0 ? Math.max(512, Math.floor(maxGpuVram / MIB)) : 0,
  };
}

function addSliceClaims(
  acc: { cores: number; ramMb: number; gpus: number; gpuVramMb: number },
  slice: Pick<Api.MachineResourceAllocation, "cpuCores" | "memoryMb" | "gpuCount" | "gpuMemoryMb">,
): boolean {
  let claimed = false;
  if (typeof slice.cpuCores === "number" && Number.isFinite(slice.cpuCores) && slice.cpuCores > 0) {
    acc.cores += slice.cpuCores;
    claimed = true;
  }
  if (typeof slice.memoryMb === "number" && Number.isFinite(slice.memoryMb) && slice.memoryMb > 0) {
    acc.ramMb += slice.memoryMb;
    claimed = true;
  }
  if (typeof slice.gpuCount === "number" && Number.isFinite(slice.gpuCount) && slice.gpuCount > 0) {
    acc.gpus += slice.gpuCount;
    claimed = true;
  }
  if (
    typeof slice.gpuMemoryMb === "number" &&
    Number.isFinite(slice.gpuMemoryMb) &&
    slice.gpuMemoryMb > 0
  ) {
    acc.gpuVramMb += slice.gpuMemoryMb;
    claimed = true;
  }
  return claimed;
}

function sumClaims(
  runs: readonly Api.RunSummary[],
  opts?: { machineId?: string; machineIds?: ReadonlySet<string>; includeUnpinned?: boolean },
): ClaimTotals {
  const acc = { cores: 0, ramMb: 0, gpus: 0, gpuVramMb: 0 };
  let runCount = 0;
  for (const r of runs) {
    const res = r.resources;
    if (!res) continue;
    let claimed = false;
    if (res.machines && res.machines.length > 0) {
      for (const slice of res.machines) {
        if (opts?.machineId && slice.machineId !== opts.machineId) continue;
        if (opts?.machineIds && !opts.machineIds.has(slice.machineId)) continue;
        if (addSliceClaims(acc, slice)) claimed = true;
      }
    } else {
      const rid = res.machineId;
      const matches = opts?.machineId
        ? rid === opts.machineId || (Boolean(opts.includeUnpinned) && !rid)
        : opts?.machineIds
          ? (!rid && Boolean(opts.includeUnpinned)) ||
            (typeof rid === "string" && opts.machineIds.has(rid))
          : true;
      if (matches && addSliceClaims(acc, res)) claimed = true;
    }
    if (claimed) runCount += 1;
  }
  return { ...acc, runCount };
}

const floorClean = (v: number): number => Math.max(0, Math.floor(Math.round(v * 1e6) / 1e6));

function buildResolved(
  phys: PhysicalCapacity,
  claimed: ClaimTotals,
  sourceLabel: string,
): ResolvedCapacity {
  const availCores = floorClean(phys.totalCores - claimed.cores);
  const availRamMb = floorClean(phys.totalRamMb - claimed.ramMb);
  const availGpus = floorClean(phys.totalGpus - claimed.gpus);
  const availGpuVramMb =
    phys.totalGpuVramMb > 0 && availGpus > 0
      ? Math.min(phys.singleGpuVramMb, floorClean(phys.totalGpuVramMb - claimed.gpuVramMb))
      : 0;
  return {
    detected: phys.detected,
    totalCores: phys.totalCores,
    totalRamMb: phys.totalRamMb,
    totalGpus: phys.totalGpus,
    totalGpuVramMb: phys.singleGpuVramMb,
    claimedCores: claimed.cores,
    claimedRamMb: claimed.ramMb,
    claimedGpus: claimed.gpus,
    claimedGpuVramMb: claimed.gpuVramMb,
    claimedRunCount: claimed.runCount,
    availCores,
    availRamMb,
    availGpus,
    availGpuVramMb,
    exhausted: availCores <= 0 || availRamMb < 512,
    sourceLabel,
  };
}

function resolveMachineCapacity(
  machine: Api.MachineSummary,
  onlineCount: number,
  openRuns: readonly Api.RunSummary[],
  targetDevice?: string,
): ResolvedCapacity {
  const phys = resolveMachinePhysicalForPool(machine.devices, targetDevice);
  const claims = sumClaims(openRuns, {
    machineId: machine.machineId,
    includeUnpinned: onlineCount === 1,
  });
  return buildResolved(phys, claims, machine.name);
}

function resolveCapacity(
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
  machineId?: string,
  runs?: readonly Api.RunSummary[],
): ResolvedCapacity {
  const online = machines.filter((m) => m.status === "online");
  const pinned = machineId ? online.find((m) => m.machineId === machineId) : undefined;
  const openRuns = (runs ?? []).filter(Api.isOpenRun);

  const singleTarget = pinned ?? (online.length === 1 ? online[0] : undefined);
  if (singleTarget) {
    return resolveMachineCapacity(singleTarget, online.length, openRuns);
  }

  if (online.length > 1) {
    const onlineIds = new Set(online.map((m) => m.machineId));
    const unpinnedRuns = openRuns.filter(
      (r) => !r.resources?.machines?.length && !r.resources?.machineId,
    );
    const unpinnedClaims = sumClaims(unpinnedRuns);
    const poolClaims = sumClaims(openRuns, { machineIds: onlineIds, includeUnpinned: true });

    let detected = false;
    let totalCores = 0;
    let totalRamMb = 0;
    let totalGpus = 0;
    let totalGpuVramMb = 0;
    let bestCores = 0;
    let bestRamMb = 0;
    let bestGpus = 0;
    let bestVramMb = 0;
    let poolCoresAfterPinned = 0;
    let poolRamAfterPinned = 0;
    let poolGpusAfterPinned = 0;
    let poolVramAfterPinned = 0;

    for (const m of online) {
      const phys = resolvePhysical(Api.summarizeMachineResources(m.devices));
      if (phys.detected) detected = true;
      if (phys.totalCores > totalCores) totalCores = phys.totalCores;
      if (phys.totalRamMb > totalRamMb) totalRamMb = phys.totalRamMb;
      if (phys.totalGpus > totalGpus) totalGpus = phys.totalGpus;
      if (phys.singleGpuVramMb > totalGpuVramMb) totalGpuVramMb = phys.singleGpuVramMb;

      const pinnedClaims = sumClaims(openRuns, { machineId: m.machineId });
      const mCores = floorClean(phys.totalCores - pinnedClaims.cores);
      const mRamMb = floorClean(phys.totalRamMb - pinnedClaims.ramMb);
      const mGpus = floorClean(phys.totalGpus - pinnedClaims.gpus);
      const mPoolVramMb =
        phys.totalGpuVramMb > 0 && mGpus > 0
          ? floorClean(phys.totalGpuVramMb - pinnedClaims.gpuVramMb)
          : 0;
      const mSingleVramMb = Math.min(phys.singleGpuVramMb, mPoolVramMb);

      if (mCores > 0 && mRamMb >= 512) {
        poolCoresAfterPinned += mCores;
        poolRamAfterPinned += mRamMb;
        poolGpusAfterPinned += mGpus;
        poolVramAfterPinned += mPoolVramMb;
        if (mCores > bestCores) bestCores = mCores;
        if (mRamMb > bestRamMb) bestRamMb = mRamMb;
        if (mGpus > bestGpus) bestGpus = mGpus;
        if (mSingleVramMb > bestVramMb) bestVramMb = mSingleVramMb;
      }
    }

    const poolAvailCores = floorClean(poolCoresAfterPinned - unpinnedClaims.cores);
    const poolAvailRamMb = floorClean(poolRamAfterPinned - unpinnedClaims.ramMb);
    const poolAvailGpus = floorClean(poolGpusAfterPinned - unpinnedClaims.gpus);
    const poolAvailVramMb = floorClean(poolVramAfterPinned - unpinnedClaims.gpuVramMb);

    const availCores = Math.min(bestCores, poolAvailCores);
    const availRamMb = Math.min(bestRamMb, poolAvailRamMb);
    const availGpus = Math.min(bestGpus, poolAvailGpus);
    const availGpuVramMb = availGpus > 0 ? Math.min(bestVramMb, poolAvailVramMb) : 0;

    return {
      detected,
      totalCores: totalCores || 8,
      totalRamMb: totalRamMb || 16 * 1024,
      totalGpus,
      totalGpuVramMb,
      claimedCores: poolClaims.cores,
      claimedRamMb: poolClaims.ramMb,
      claimedGpus: poolClaims.gpus,
      claimedGpuVramMb: poolClaims.gpuVramMb,
      claimedRunCount: poolClaims.runCount,
      availCores,
      availRamMb,
      availGpus,
      availGpuVramMb,
      exhausted: availCores <= 0 || availRamMb < 512,
      sourceLabel: `${online.length} online`,
    };
  }

  if (fallbackDevices && fallbackDevices.length > 0) {
    const phys = resolvePhysical(Api.summarizeMachineResources(fallbackDevices));
    return buildResolved(phys, sumClaims(openRuns), "This machine");
  }

  const defaults: PhysicalCapacity = {
    detected: false,
    totalCores: 8,
    totalRamMb: 16 * 1024,
    totalGpus: 0,
    totalGpuVramMb: 0,
    singleGpuVramMb: 0,
  };
  return buildResolved(defaults, sumClaims(openRuns), "Default limits");
}

function snapMemoryMb(rawMb: number, maxMb: number): number {
  const minMb = Math.min(512, maxMb);
  if (rawMb >= maxMb) return maxMb;
  if (maxMb <= 1024) {
    const snapped = Math.round(rawMb / 128) * 128;
    return Math.min(maxMb, Math.max(minMb, snapped));
  }
  const stepGib = maxMb >= 16 * 1024 ? 1 : 0.5;
  const snappedGib = Math.round(rawMb / 1024 / stepGib) * stepGib;
  return Math.min(maxMb, Math.max(minMb, Math.round(snappedGib * 1024)));
}

function mbToFloorGiB(mb: number): number {
  if (mb <= 0) return 0;
  const floored = Math.floor((mb / 1024) * 10) / 10;
  return mb >= 512 ? Math.max(0.5, floored) : floored;
}

function mbToDisplayGiB(mb: number, maxMb: number): number {
  if (mb <= 0 || maxMb <= 0) return 0;
  if (mb >= maxMb) return mbToFloorGiB(maxMb);
  return Math.round((mb / 1024) * 10) / 10;
}

function formatGiB(gib: number): string {
  const rounded = Math.round(gib);
  return Math.abs(gib - rounded) < 0.05 ? String(rounded) : gib.toFixed(1);
}

function buildPresetSlice(
  cap: ResolvedCapacity,
  share: number,
  machineId: string,
  includeGpu: boolean,
): Api.MachineResourceAllocation {
  if (cap.exhausted) return { machineId };
  const cpuCores =
    share >= 1
      ? cap.availCores
      : Math.max(1, Math.min(cap.availCores, Math.round(cap.availCores * share)));
  const memoryMb =
    share >= 1 ? cap.availRamMb : snapMemoryMb(cap.availRamMb * share, cap.availRamMb);
  const base: Api.MachineResourceAllocation = { machineId, cpuCores, memoryMb };
  if (includeGpu && cap.availGpus > 0) {
    const gpuCount =
      share >= 1
        ? cap.availGpus
        : Math.max(1, Math.min(cap.availGpus, Math.round(cap.availGpus * share)));
    const gpuMemoryMb =
      cap.availGpuVramMb >= 512
        ? share >= 1
          ? cap.availGpuVramMb
          : snapMemoryMb(cap.availGpuVramMb * share, cap.availGpuVramMb)
        : undefined;
    return {
      ...base,
      gpuCount,
      ...(gpuMemoryMb ? { gpuMemoryMb } : {}),
    };
  }
  return base;
}

function buildPresetAllocation(
  cap: ResolvedCapacity,
  share: number,
  machineId: string | undefined,
  includeGpu: boolean,
): Api.ResourceAllocation {
  if (cap.exhausted) {
    return machineId ? { machineId } : {};
  }
  const slice = buildPresetSlice(cap, share, machineId ?? "", includeGpu);
  const { machineId: _m, ...rest } = slice;
  return { ...rest, ...(machineId ? { machineId } : {}) };
}

export function defaultResourceAllocation(
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
  opts?: { includeGpu?: boolean; runs?: readonly Api.RunSummary[] },
): Api.ResourceAllocation {
  const cap = resolveCapacity(machines, fallbackDevices, undefined, opts?.runs);
  return buildPresetAllocation(cap, 0.5, undefined, opts?.includeGpu ?? false);
}

export function defaultMultiMachineAllocation(
  machines: readonly Api.MachineSummary[],
  targetDevice = "cpu",
  runs?: readonly Api.RunSummary[],
): Api.ResourceAllocation {
  const pool = (targetDevice || "cpu").trim() || "cpu";
  const gpuPool = Api.isGpuDevicePool(pool);
  const online = machines.filter((m) => m.status === "online");
  const openRuns = (runs ?? []).filter(Api.isOpenRun);
  const matching = online.filter((m) => Api.machineMatchesDevicePool(m, pool));
  if (!matching.length) return {};

  const scored = matching
    .map((m) => ({ m, cap: resolveMachineCapacity(m, online.length, openRuns, pool) }))
    .sort((a, b) => {
      if (a.cap.exhausted !== b.cap.exhausted) return a.cap.exhausted ? 1 : -1;
      if (gpuPool && a.cap.availGpus !== b.cap.availGpus) return b.cap.availGpus - a.cap.availGpus;
      if (a.cap.availCores !== b.cap.availCores) return b.cap.availCores - a.cap.availCores;
      return a.m.name.localeCompare(b.m.name);
    });
  const best = scored[0];
  if (!best) return {};
  const slice = buildPresetSlice(
    best.cap,
    0.5,
    best.m.machineId,
    gpuPool && best.cap.availGpus > 0,
  );
  return { machines: [slice] };
}

function clampMachineSlice(
  slice: Api.MachineResourceAllocation,
  cap: ResolvedCapacity,
  requireGpu: boolean,
): Api.MachineResourceAllocation {
  if (cap.exhausted) return { machineId: slice.machineId };
  const cpuCores =
    slice.cpuCores !== undefined
      ? Math.max(1, Math.min(cap.availCores, Math.round(slice.cpuCores)))
      : Math.max(1, Math.min(cap.availCores, Math.round(cap.availCores * 0.5)));
  const minRamMb = Math.min(512, cap.availRamMb);
  const memoryMb =
    slice.memoryMb !== undefined
      ? Math.max(minRamMb, Math.min(cap.availRamMb, Math.round(slice.memoryMb)))
      : snapMemoryMb(cap.availRamMb * 0.5, cap.availRamMb);
  let gpuCount =
    slice.gpuCount !== undefined && slice.gpuCount > 0 && cap.availGpus > 0
      ? Math.min(cap.availGpus, Math.round(slice.gpuCount))
      : undefined;
  if (requireGpu && cap.availGpus > 0 && (!gpuCount || gpuCount <= 0)) {
    gpuCount = 1;
  }
  const minVramMb = cap.availGpuVramMb >= 512 ? 512 : 0;
  const gpuMemoryMb =
    gpuCount && gpuCount > 0 && cap.availGpuVramMb >= 512
      ? slice.gpuMemoryMb !== undefined
        ? Math.max(minVramMb, Math.min(cap.availGpuVramMb, Math.round(slice.gpuMemoryMb)))
        : snapMemoryMb(cap.availGpuVramMb * 0.5, cap.availGpuVramMb)
      : undefined;
  return {
    machineId: slice.machineId,
    cpuCores,
    memoryMb,
    ...(gpuCount !== undefined ? { gpuCount } : {}),
    ...(gpuMemoryMb !== undefined ? { gpuMemoryMb } : {}),
    ...(slice.deviceIds?.length ? { deviceIds: slice.deviceIds } : {}),
  };
}

export function clampResourceAllocation(
  value: Api.ResourceAllocation,
  machines: readonly Api.MachineSummary[],
  fallbackDevices?: readonly Api.DeviceInfo[],
  runs?: readonly Api.RunSummary[],
  targetDevice?: string,
): Api.ResourceAllocation {
  if (value.machines && value.machines.length > 0) {
    const online = machines.filter((m) => m.status === "online");
    const openRuns = (runs ?? []).filter(Api.isOpenRun);
    const byId = new Map(machines.map((m) => [m.machineId, m]));
    const pool = (targetDevice || "").trim();
    const gpuPool = Boolean(pool) && Api.isGpuDevicePool(pool);
    const nextMachines = value.machines.map((slice) => {
      const m = byId.get(slice.machineId);
      if (m?.status !== "online") return slice;
      const cap = resolveMachineCapacity(m, online.length, openRuns, pool || undefined);
      return clampMachineSlice(slice, cap, gpuPool && Api.machineMatchesDevicePool(m, pool));
    });
    return {
      ...(value.pools?.length ? { pools: value.pools } : {}),
      machines: nextMachines,
    };
  }

  const online = machines.filter((m) => m.status === "online");
  const validMachineId =
    value.machineId && online.some((m) => m.machineId === value.machineId)
      ? value.machineId
      : undefined;
  const cap = resolveCapacity(machines, fallbackDevices, validMachineId, runs);
  if (!cap.detected && cap.claimedRunCount === 0) return value;

  if (cap.exhausted) {
    const next: Api.ResourceAllocation = {
      ...(validMachineId ? { machineId: validMachineId } : {}),
      ...(value.pools?.length ? { pools: value.pools } : {}),
    };
    const unchanged =
      value.cpuCores === undefined &&
      value.memoryMb === undefined &&
      value.gpuCount === undefined &&
      value.gpuMemoryMb === undefined &&
      value.machineId === validMachineId;
    return unchanged ? value : next;
  }

  let changed = validMachineId !== value.machineId;
  const cpuCores =
    value.cpuCores !== undefined
      ? Math.max(1, Math.min(cap.availCores, Math.round(value.cpuCores)))
      : undefined;
  if (cpuCores !== value.cpuCores) changed = true;

  const minRamMb = Math.min(512, cap.availRamMb);
  const memoryMb =
    value.memoryMb !== undefined
      ? Math.max(minRamMb, Math.min(cap.availRamMb, Math.round(value.memoryMb)))
      : undefined;
  if (memoryMb !== value.memoryMb) changed = true;

  const gpuCount =
    value.gpuCount !== undefined && value.gpuCount > 0 && cap.availGpus > 0
      ? Math.min(cap.availGpus, Math.round(value.gpuCount))
      : undefined;
  if (gpuCount !== value.gpuCount) changed = true;

  const minVramMb = cap.availGpuVramMb >= 512 ? 512 : 0;
  const gpuMemoryMb =
    gpuCount && gpuCount > 0 && cap.availGpuVramMb >= 512 && value.gpuMemoryMb !== undefined
      ? Math.max(minVramMb, Math.min(cap.availGpuVramMb, Math.round(value.gpuMemoryMb)))
      : undefined;
  if (gpuMemoryMb !== value.gpuMemoryMb) changed = true;

  if (!changed) return value;
  return {
    ...(cpuCores !== undefined ? { cpuCores } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(gpuCount !== undefined ? { gpuCount } : {}),
    ...(gpuMemoryMb !== undefined ? { gpuMemoryMb } : {}),
    ...(validMachineId ? { machineId: validMachineId } : {}),
    ...(value.pools?.length ? { pools: value.pools } : {}),
  };
}

function NumericField({
  id,
  ariaLabel,
  value,
  min,
  max,
  step,
  disabled,
  integer = false,
  placeholder,
  onCommit,
}: {
  id: string;
  ariaLabel: string;
  value: number | undefined;
  min: number;
  max: number;
  step: number;
  disabled: boolean;
  integer?: boolean;
  placeholder?: string;
  onCommit: (next: number | undefined) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const formatted =
    value === undefined ? "" : integer ? String(Math.round(value)) : formatGiB(value);
  const shown = draft ?? formatted;

  const clampValue = (n: number) => {
    const clamped = Math.min(max, Math.max(min, n));
    return integer ? Math.round(clamped) : Math.round(clamped * 10) / 10;
  };

  return (
    <P.Input
      id={id}
      type="number"
      aria-label={ariaLabel}
      inputMode={integer ? "numeric" : "decimal"}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      placeholder={placeholder}
      value={shown}
      onFocus={() => setDraft(formatted)}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (!raw.trim()) {
          if (placeholder !== undefined) onCommit(undefined);
          return;
        }
        const parsed = Number(raw);
        if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
          onCommit(clampValue(parsed));
        }
      }}
      onBlur={() => {
        if (draft !== null) {
          if (!draft.trim()) {
            if (placeholder !== undefined) onCommit(undefined);
          } else {
            const parsed = Number(draft);
            if (Number.isFinite(parsed)) onCommit(clampValue(parsed));
          }
        }
        setDraft(null);
      }}
      className="h-8 w-20 bg-background px-2 text-right font-mono text-base tabular-nums sm:h-7 sm:text-xs md:text-xs"
    />
  );
}

function StepperControl({
  value,
  min,
  max,
  disabled,
  decLabel,
  incLabel,
  valueTestId,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  disabled: boolean;
  decLabel: string;
  incLabel: string;
  valueTestId: string;
  onChange: (next: number) => void;
}) {
  return (
    <div className="inline-flex shrink-0 items-center gap-1.5">
      <P.Button
        type="button"
        size="icon-xs"
        variant="outline"
        disabled={disabled || value <= min}
        aria-label={decLabel}
        onClick={() => onChange(Math.max(min, value - 1))}
        className="size-8 sm:size-7"
      >
        <MinusIcon className="size-3.5" aria-hidden="true" />
      </P.Button>
      <span
        data-testid={valueTestId}
        className="min-w-7 text-center font-mono text-sm font-semibold text-foreground tabular-nums"
      >
        {value}
      </span>
      <P.Button
        type="button"
        size="icon-xs"
        variant="outline"
        disabled={disabled || value >= max}
        aria-label={incLabel}
        onClick={() => onChange(Math.min(max, value + 1))}
        className="size-8 sm:size-7"
      >
        <PlusIcon className="size-3.5" aria-hidden="true" />
      </P.Button>
    </div>
  );
}

function buildRoleOptions(
  workerLanes: number,
  extraLaneId?: string,
): readonly {
  value: DeviceRoleValue;
  label: string;
}[] {
  const opts: { value: DeviceRoleValue; label: string }[] = [
    { value: "worker", label: "Worker" },
    { value: "judge", label: "Judge" },
    { value: "shared", label: "Shared" },
  ];
  const count = Math.min(Math.max(workerLanes, 1), 8);
  const seenLanes = new Set<string>();
  for (let i = 1; i <= count; i += 1) {
    const lid = `lane-${i}`;
    seenLanes.add(lid);
    opts.push({ value: `lane:${lid}`, label: `Lane #${i}` });
  }
  if (extraLaneId && !seenLanes.has(extraLaneId)) {
    opts.push({ value: `lane:${extraLaneId}`, label: `Lane (${extraLaneId})` });
  }
  opts.push({ value: "unassigned", label: "Unassigned" });
  return opts;
}

function lookupDeviceRole(
  pools: readonly Api.ResourcePoolEntry[],
  machineId: string,
  deviceId?: string,
): DeviceRoleValue {
  for (const p of pools) {
    if (p.machineId && p.machineId !== machineId) continue;
    if (deviceId) {
      if (p.devices?.some((d) => d.deviceId === deviceId)) return roleToSelectValue(p.role);
      if (p.deviceIds?.includes(deviceId)) return roleToSelectValue(p.role);
      if (!p.devices?.length && !p.deviceIds?.length && p.machineId === machineId) {
        return roleToSelectValue(p.role);
      }
    } else if (p.machineId === machineId) {
      return roleToSelectValue(p.role);
    }
  }
  return "unassigned";
}

function rebuildPoolsFromRoleAssignment(
  machines: readonly Api.MachineSummary[],
  currentPools: readonly Api.ResourcePoolEntry[],
  targetMachineId: string,
  targetDeviceId: string | null,
  nextRoleVal: DeviceRoleValue,
): readonly Api.ResourcePoolEntry[] {
  const byKey = new Map<
    string,
    {
      machineId: string;
      role: Api.ResourcePoolRole;
      devices: Api.DeviceFractionSpec[];
      cpuOnly: boolean;
    }
  >();

  for (const m of machines) {
    const gpus = m.devices.filter(isGpuDevice);
    if (gpus.length > 0) {
      for (const gpu of gpus) {
        const assignedVal =
          m.machineId === targetMachineId && targetDeviceId === gpu.id
            ? nextRoleVal
            : lookupDeviceRole(currentPools, m.machineId, gpu.id);
        const role = selectValueToRole(assignedVal);
        if (!role) continue;
        const key = `${m.machineId}:${roleKey(role)}`;
        const group = byKey.get(key) ?? {
          machineId: m.machineId,
          role,
          devices: [],
          cpuOnly: false,
        };
        group.devices.push({ deviceId: gpu.id, gpuShare: 1 });
        byKey.set(key, group);
      }
    } else {
      const assignedVal =
        m.machineId === targetMachineId && targetDeviceId === null
          ? nextRoleVal
          : lookupDeviceRole(currentPools, m.machineId);
      const role = selectValueToRole(assignedVal);
      if (!role) continue;
      const key = `${m.machineId}:${roleKey(role)}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          machineId: m.machineId,
          role,
          devices: [],
          cpuOnly: true,
        });
      }
    }
  }

  return [...byKey.values()].map((g) => ({
    poolId: `${roleKey(g.role)}-${g.machineId}`,
    role: g.role,
    machineId: g.machineId,
    ...(g.cpuOnly ? { gpuShare: 0 } : { devices: g.devices }),
  }));
}

const CPU_SMT_OPTIONS = [
  { value: "one_thread_per_core", label: "1 thr/core" },
  { value: "allow_smt", label: "Allow SMT" },
] as const;

export function buildNewCpuPoolEntry(opts: {
  machineId: string;
  existingPools: readonly Api.ResourcePoolEntry[];
  topo?: Api.CpuTopology;
  workerLanes: number;
}): Api.ResourcePoolEntry {
  const { machineId, existingPools, topo, workerLanes } = opts;
  const usedLogical = new Set<number>();
  for (const p of existingPools) {
    const r = resolvePoolResolvedCpus(p, topo);
    if (r.ok) {
      for (const id of r.cpus) usedLogical.add(id);
    }
  }
  const hasJudge = existingPools.some((p) => p.role === "judge");
  const hasWorker = existingPools.some((p) => p.role === "worker");
  const nextRole: Api.ResourcePoolRole = !hasJudge
    ? "judge"
    : !hasWorker
      ? "worker"
      : { laneId: `lane-${Math.max(1, Math.min(workerLanes, existingPools.length))}` };
  const rolePrefix = Api.isLanePoolRole(nextRole) ? nextRole.laneId : nextRole;
  let poolId = `${rolePrefix}-${machineId}`;
  let idx = 2;
  while (existingPools.some((p) => p.poolId === poolId)) {
    poolId = `${rolePrefix}-${idx}-${machineId}`;
    idx += 1;
  }
  const nextCount = nextRole === "judge" ? 2 : 4;
  const nextClass: Api.CpuCoreClass = topo?.hybrid ? "p_core" : "any";
  // Decision 3A: default new pinned CPU pools to one_thread_per_core (toggleable in 1 click to Allow SMT).
  const nextSmt: Api.CpuSmtPolicy = "one_thread_per_core";
  const suggested = topo?.cpusetEnforceable
    ? suggestDisjointCpuSet({
        topo,
        coreClass: nextClass,
        smtPolicy: nextSmt,
        count: nextCount,
        usedLogicalCpus: usedLogical,
      })
    : { cpuSet: "", cpus: [] };
  const isPinned = Boolean(suggested.cpuSet || nextClass !== "any");
  return {
    poolId,
    role: nextRole,
    machineId,
    gpuShare: 0,
    cpuCores: suggested.cpus.length > 0 ? suggested.cpus.length : nextCount,
    ...(topo?.cpusetEnforceable && nextClass !== "any" ? { cpuCoreClass: nextClass } : {}),
    ...(topo?.cpusetEnforceable && (isPinned || topo.smtEnabled) ? { cpuSmtPolicy: nextSmt } : {}),
    ...(suggested.cpuSet ? { cpuSet: suggested.cpuSet } : {}),
  };
}

function CpuPinPoolRow({
  machine,
  topo,
  poolEntry,
  workerLanes,
  demandCpuCores,
  disabled,
  canRemove,
  hasError,
  otherUsedCpus,
  onUpdate,
  onRemove,
}: {
  machine: Api.MachineSummary;
  topo?: Api.CpuTopology;
  poolEntry: Api.ResourcePoolEntry;
  workerLanes: number;
  demandCpuCores?: number;
  disabled: boolean;
  canRemove: boolean;
  hasError: boolean;
  otherUsedCpus: ReadonlySet<number>;
  onUpdate: (next: Api.ResourcePoolEntry) => void;
  onRemove: () => void;
}) {
  const rowId = useId();
  const assignedVal = roleToSelectValue(poolEntry.role);
  const extraLane = assignedVal.startsWith("lane:") ? assignedVal.slice(5) : undefined;
  const roleOpts = buildRoleOptions(workerLanes, extraLane).filter((o) => o.value !== "unassigned");
  const coreClass: Api.CpuCoreClass = poolEntry.cpuCoreClass ?? "any";
  const smtPolicy: Api.CpuSmtPolicy = poolEntry.cpuSmtPolicy ?? "one_thread_per_core";
  const parsedSet = parseCpuSetInput(poolEntry.cpuSet ?? "");
  const effectiveCores =
    parsedSet.ok && parsedSet.cpus.length > 0
      ? parsedSet.cpus.length
      : Math.max(1, Math.round(poolEntry.cpuCores ?? Math.min(4, topo?.physicalCores ?? 4)));
  const estSlots =
    demandCpuCores && demandCpuCores > 0
      ? Math.max(0, Math.floor(effectiveCores / demandCpuCores))
      : effectiveCores;
  const roleTone: M.Tone =
    poolEntry.role === "judge" ? "good" : poolEntry.role === "shared" ? "none" : "working";

  const pGroup = topo?.groups.find((g) => g.kind === "p_core");
  const eGroup = topo?.groups.find((g) => g.kind === "e_core");
  const maxClassCores = topo
    ? coreClass === "p_core"
      ? smtPolicy === "one_thread_per_core"
        ? (pGroup?.physicalCores ?? topo.physicalCores)
        : (pGroup?.logicalCpus.length ?? topo.logicalCpus)
      : coreClass === "e_core"
        ? smtPolicy === "one_thread_per_core"
          ? (eGroup?.physicalCores ?? topo.physicalCores)
          : (eGroup?.logicalCpus.length ?? topo.logicalCpus)
        : smtPolicy === "one_thread_per_core"
          ? topo.physicalCores
          : topo.logicalCpus
    : 128;

  const isPinned = Boolean(poolEntry.cpuSet?.trim() || coreClass !== "any");

  const applyClassOrPolicy = (
    nextClass: Api.CpuCoreClass,
    nextSmt: Api.CpuSmtPolicy,
    nextCount: number,
  ) => {
    if (!topo?.cpusetEnforceable) {
      onUpdate({
        ...poolEntry,
        cpuCores: nextCount,
        cpuCoreClass: nextClass === "any" ? undefined : nextClass,
        ...(nextClass !== "any" || poolEntry.cpuSet?.trim() || poolEntry.cpuSmtPolicy
          ? { cpuSmtPolicy: nextSmt }
          : {}),
      });
      return;
    }
    if (nextClass === "any" && !poolEntry.cpuSet?.trim()) {
      onUpdate({
        ...poolEntry,
        cpuCores: nextCount,
        cpuCoreClass: undefined,
        cpuSmtPolicy: nextSmt,
        cpuSet: undefined,
      });
      return;
    }
    const suggested = suggestDisjointCpuSet({
      topo,
      coreClass: nextClass,
      smtPolicy: nextSmt,
      count: nextCount,
      usedLogicalCpus: otherUsedCpus,
    });
    onUpdate({
      ...poolEntry,
      cpuCores: suggested.cpus.length > 0 ? suggested.cpus.length : nextCount,
      cpuCoreClass: nextClass === "any" ? undefined : nextClass,
      cpuSmtPolicy: nextSmt,
      cpuSet: suggested.cpuSet || poolEntry.cpuSet,
    });
  };

  return (
    <div
      data-testid={`cpu-pool-row-${poolEntry.poolId}`}
      className={
        hasError
          ? "flex min-w-0 flex-col gap-2.5 rounded-md border border-wrong-edge bg-wrong-tint/20 p-2.5"
          : "flex min-w-0 flex-col gap-2.5 rounded-md border border-border bg-sidebar/40 p-2.5"
      }
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <M.Dot tone={hasError ? "wrong" : roleTone} className="size-1.5 shrink-0" />
          <span className="truncate font-mono text-xs font-semibold text-foreground">
            {poolEntry.poolId}
          </span>
          <P.Badge
            variant="outline"
            className={`font-mono text-[10.5px] tabular-nums ${badgeToneClass(hasError ? "wrong" : isPinned ? roleTone : "none")}`}
          >
            {isPinned
              ? `${effectiveCores} ${coreClass === "p_core" ? "P-core" : coreClass === "e_core" ? "E-core" : "core"}${effectiveCores === 1 ? "" : "s"} · ${estSlots} ${estSlots === 1 ? "slot" : "slots"}`
              : `${effectiveCores} cores · unpinned`}
          </P.Badge>
          {isPinned && topo?.smtEnabled && smtPolicy === "one_thread_per_core" && (
            <span className="font-mono text-[10.5px] text-quiet">SMT idle</span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div className="w-full min-w-[120px] sm:w-32">
            <M.Select
              aria-label={`CPU pool role for ${poolEntry.poolId}`}
              data-testid={`cpu-pool-role-${poolEntry.poolId}`}
              value={assignedVal}
              disabled={disabled}
              onChange={(e) => {
                const nextRole = selectValueToRole(e.target.value as DeviceRoleValue);
                if (!nextRole) return;
                onUpdate({ ...poolEntry, role: nextRole });
              }}
              className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
            >
              {roleOpts.map((opt) => (
                <P.NativeSelectOption key={opt.value} value={opt.value}>
                  {opt.label}
                </P.NativeSelectOption>
              ))}
            </M.Select>
          </div>
          {canRemove && (
            <P.Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={disabled}
              aria-label={`Remove CPU pool ${poolEntry.poolId}`}
              onClick={onRemove}
              className="size-8 shrink-0 text-quiet hover:text-wrong sm:size-7"
            >
              <XIcon className="size-3.5" aria-hidden="true" />
            </P.Button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 border-t border-border/70 pt-2 sm:grid-cols-2">
        {topo?.hybrid && (
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`${rowId}-class`} className="text-[11px] font-medium text-quiet">
              Core class
            </label>
            <M.Select
              id={`${rowId}-class`}
              aria-label={`Core class for ${poolEntry.poolId}`}
              value={coreClass}
              disabled={disabled}
              onChange={(e) =>
                applyClassOrPolicy(e.target.value as Api.CpuCoreClass, smtPolicy, effectiveCores)
              }
              className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
            >
              <P.NativeSelectOption value="p_core">
                P-cores ({pGroup?.physicalCores ?? 0})
              </P.NativeSelectOption>
              <P.NativeSelectOption value="e_core">
                E-cores ({eGroup?.physicalCores ?? 0})
              </P.NativeSelectOption>
              <P.NativeSelectOption value="any">Any (unpinned)</P.NativeSelectOption>
            </M.Select>
          </div>
        )}

        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${rowId}-cores`} className="text-[11px] font-medium text-quiet">
            Cores
          </label>
          <div className="flex items-center gap-1.5">
            <NumericField
              id={`${rowId}-cores`}
              ariaLabel={`CPU cores for ${poolEntry.poolId}`}
              value={effectiveCores}
              min={1}
              max={Math.max(1, maxClassCores)}
              step={1}
              integer
              disabled={disabled}
              onCommit={(n) => {
                if (n !== undefined) applyClassOrPolicy(coreClass, smtPolicy, n);
              }}
            />
            <span className="font-mono text-[11px] text-quiet">/ {maxClassCores}</span>
          </div>
        </div>

        {(topo?.smtEnabled || poolEntry.cpuSmtPolicy !== undefined) && (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-[11px] font-medium text-quiet">SMT policy</span>
            <M.Segmented
              small
              label={`SMT policy for ${poolEntry.poolId}`}
              options={CPU_SMT_OPTIONS}
              chosen={smtPolicy}
              onChoose={(next) => {
                if (!disabled) {
                  applyClassOrPolicy(coreClass, next as Api.CpuSmtPolicy, effectiveCores);
                }
              }}
            />
          </div>
        )}

        <div className="flex flex-col gap-1">
          <label htmlFor={`${rowId}-cpuset`} className="text-[11px] font-medium text-quiet">
            Pin (
            <span className="font-mono">
              {topo?.cpusetMethod === "taskset" ? "taskset" : "--cpuset-cpus"}
            </span>
            )
          </label>
          <P.Input
            id={`${rowId}-cpuset`}
            aria-label={`Explicit CPU set for ${poolEntry.poolId}`}
            data-testid={`cpu-pool-set-${poolEntry.poolId}`}
            placeholder="Auto (unpinned)"
            disabled={disabled}
            value={poolEntry.cpuSet ?? ""}
            aria-invalid={hasError || !parsedSet.ok}
            onChange={(e) => {
              const raw = e.target.value;
              const trimmed = raw.trim();
              const p = parseCpuSetInput(raw);
              onUpdate({
                ...poolEntry,
                cpuSet: trimmed ? raw : undefined,
                ...(trimmed && poolEntry.cpuSmtPolicy === undefined
                  ? { cpuSmtPolicy: "one_thread_per_core" }
                  : {}),
                ...(trimmed && p.ok && p.cpus.length > 0 ? { cpuCores: p.cpus.length } : {}),
              });
            }}
            className="h-8 bg-background px-2 font-mono text-base sm:h-7 sm:text-xs"
          />
        </div>
      </div>

      {!parsedSet.ok && parsedSet.error && (
        <p className="text-[11px] text-wrong">{parsedSet.error}</p>
      )}
      {parsedSet.ok && poolEntry.cpuSet?.trim() && topo?.cpusetEnforceable && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-quiet">
          <span className="font-mono">
            {topo.cpusetMethod === "cgroup_cpuset" ? "--cpuset-cpus" : "taskset -c"}{" "}
            {formatCpuSet(parsedSet.cpus)}
          </span>
          <span>{machine.name} · disjoint physical core lease per slot</span>
        </div>
      )}
    </div>
  );
}

function MachineHardwareSection({
  machine,
  slice,
  onlineCount,
  openRuns,
  targetDevice,
  gpuShare,
  workerLanes,
  demandCpuCores,
  effectivePools,
  overlappingPoolIds,
  invalidPoolIds,
  disabled,
  canRemove,
  onRoleChange,
  onCpuPoolsChange,
  onSliceUpdate,
  onRemove,
}: {
  machine: Api.MachineSummary;
  slice?: Api.MachineResourceAllocation;
  onlineCount: number;
  openRuns: readonly Api.RunSummary[];
  targetDevice: string;
  gpuShare: number;
  workerLanes: number;
  demandCpuCores?: number;
  effectivePools: readonly Api.ResourcePoolEntry[];
  overlappingPoolIds: ReadonlySet<string>;
  invalidPoolIds: ReadonlySet<string>;
  disabled: boolean;
  canRemove: boolean;
  onRoleChange: (deviceId: string | null, nextRole: DeviceRoleValue) => void;
  onCpuPoolsChange: (nextMachinePools: readonly Api.ResourcePoolEntry[]) => void;
  onSliceUpdate: (next: Api.MachineResourceAllocation) => void;
  onRemove?: () => void;
}) {
  const cardId = useId();
  const pool = (targetDevice || "cpu").trim() || "cpu";
  const gpuPool = Api.isGpuDevicePool(pool);
  const isOnline = machine.status === "online";
  const hasAnyGpu = machine.devices.some(isGpuDevice);
  const gpus = gpuPool
    ? machine.devices.filter((d) => isGpuDevice(d) && Api.deviceMatchesPool(d, pool))
    : [];
  const cpuTopo = getMachineCpuTopology(machine);
  const hwSummary = Api.formatMachineResources(Api.summarizeMachineResources(machine.devices));
  const cap = resolveMachineCapacity(machine, onlineCount, openRuns, pool);
  const controlsDisabled = disabled || !isOnline || cap.exhausted;

  const machineCpuPools: readonly Api.ResourcePoolEntry[] = useMemo(() => {
    const existing = effectivePools.filter((p) => p.machineId === machine.machineId);
    if (existing.length > 0) return existing;
    return [
      {
        poolId: `shared-${machine.machineId}`,
        role: "shared",
        machineId: machine.machineId,
        gpuShare: 0,
        cpuCores: cap.availCores > 0 ? cap.availCores : undefined,
      },
    ];
  }, [effectivePools, machine.machineId, cap.availCores]);

  const cpuPinLedger = useMemo(() => {
    if (!cpuTopo) return null;
    const allClaimed = new Set<number>();
    for (const p of machineCpuPools) {
      const resolved = resolvePoolResolvedCpus(p, cpuTopo);
      if (resolved.ok) {
        for (const id of resolved.cpus) allClaimed.add(id);
      }
    }
    if (allClaimed.size === 0) return `${cap.availCores} cores unpinned`;
    if (cpuTopo.hybrid) {
      const pGroup = cpuTopo.groups.find((g) => g.kind === "p_core");
      const eGroup = cpuTopo.groups.find((g) => g.kind === "e_core");
      const pSet = new Set(pGroup?.logicalCpus ?? []);
      const eSet = new Set(eGroup?.logicalCpus ?? []);
      const pUsed = [...allClaimed].filter((c) => pSet.has(c)).length;
      const eUsed = [...allClaimed].filter((c) => eSet.has(c)).length;
      return `${pUsed}/${pGroup?.physicalCores ?? 0} P-cores · ${eUsed}/${eGroup?.physicalCores ?? 0} E-cores pinned`;
    }
    return `${allClaimed.size}/${cpuTopo.physicalCores} physical cores pinned`;
  }, [cpuTopo, machineCpuPools, cap.availCores]);

  const handleAddCpuPool = () => {
    const nextEntry = buildNewCpuPoolEntry({
      machineId: machine.machineId,
      existingPools: machineCpuPools,
      topo: cpuTopo,
      workerLanes,
    });
    onCpuPoolsChange([...machineCpuPools, nextEntry]);
  };

  const fallbackSlice = buildPresetSlice(cap, 0.5, machine.machineId, gpuPool && cap.availGpus > 0);
  const currentCores =
    cap.availCores > 0
      ? Math.max(
          1,
          Math.min(cap.availCores, Math.round(slice?.cpuCores ?? fallbackSlice.cpuCores ?? 1)),
        )
      : 0;
  const minRamMb = cap.availRamMb >= 512 ? 512 : 0;
  const currentRamMb =
    cap.availRamMb >= 512
      ? Math.max(
          minRamMb,
          Math.min(
            cap.availRamMb,
            Math.round(slice?.memoryMb ?? fallbackSlice.memoryMb ?? minRamMb),
          ),
        )
      : 0;
  const maxRamGiB = mbToFloorGiB(cap.availRamMb);
  const minRamGiB =
    cap.availRamMb < 512
      ? 0
      : maxRamGiB >= 2 && currentRamMb >= 1024
        ? 1
        : Math.min(0.5, maxRamGiB);
  const ramStep = maxRamGiB >= 64 ? 1 : maxRamGiB > 0 && maxRamGiB < 1 ? 0.1 : 0.5;
  const currentRamGiB = mbToDisplayGiB(currentRamMb, cap.availRamMb);
  const slotsPerGpu = gpuShare > 0 && gpuShare <= 1 ? Math.max(1, Math.floor(1 / gpuShare)) : 1;

  const emitSlice = (patch: Partial<Api.MachineResourceAllocation>) => {
    if (controlsDisabled) return;
    onSliceUpdate({
      machineId: machine.machineId,
      cpuCores: currentCores,
      memoryMb: currentRamMb,
      ...(slice?.gpuCount !== undefined ? { gpuCount: slice.gpuCount } : {}),
      ...(slice?.gpuMemoryMb !== undefined ? { gpuMemoryMb: slice.gpuMemoryMb } : {}),
      ...(slice?.deviceIds?.length ? { deviceIds: slice.deviceIds } : {}),
      ...patch,
    });
  };

  const setRamFromGiB = (gib: number | undefined) => {
    if (gib === undefined || cap.availRamMb < 512) return;
    const mb =
      Math.abs(gib - maxRamGiB) < 0.01
        ? cap.availRamMb
        : Math.max(minRamMb, Math.min(cap.availRamMb, Math.round(gib * 1024)));
    emitSlice({ memoryMb: mb });
  };

  return (
    <div
      data-testid={`pool-host-${machine.machineId}`}
      className="flex min-w-0 flex-col gap-2.5 rounded-md border border-border bg-background p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <M.Dot tone={Api.machineTone(machine.status)} className="size-1.5 shrink-0" />
            <strong className="truncate font-mono text-xs font-semibold text-foreground">
              {machine.name}
            </strong>
            {machine.status !== "online" && (
              <M.Status tone={Api.machineTone(machine.status)}>{machine.status}</M.Status>
            )}
            {gpus.length === 0 && cpuTopo && (
              <P.Badge
                variant="outline"
                data-testid={`cpu-pin-cap-badge-${machine.machineId}`}
                title={
                  cpuTopo.cpusetEnforceable
                    ? `Probed read-only by runner selfTest(): ${cpuTopo.cpusetMethod}`
                    : cpuTopo.cpusetDetail || "CPU pinning unavailable on this runner"
                }
                className={`font-mono text-[10px] ${badgeToneClass(
                  cpuTopo.cpusetEnforceable
                    ? cpuTopo.cpusetMethod === "cgroup_cpuset"
                      ? "good"
                      : "working"
                    : "needs",
                )}`}
              >
                {cpuTopo.cpusetEnforceable
                  ? cpuTopo.cpusetMethod === "cgroup_cpuset"
                    ? "cgroup cpuset"
                    : "taskset"
                  : "Unpinned only"}
              </P.Badge>
            )}
          </div>
          {gpus.length === 0 && cpuTopo ? (
            <span className="inline-flex flex-wrap items-center gap-1.5 text-[11px] text-quiet">
              <CpuIcon className="size-3 shrink-0 text-soft" aria-hidden="true" />
              <span>{formatCpuTopologySummary(cpuTopo)}</span>
              {cap.totalRamMb > 0 && <span>· {Api.formatMemoryMb(cap.totalRamMb)} RAM</span>}
            </span>
          ) : (
            hwSummary && <span className="text-[11px] text-quiet">{hwSummary}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {SHARE_PRESETS.map((preset) => (
            <P.Button
              key={preset.label}
              type="button"
              size="xs"
              variant="outline"
              disabled={controlsDisabled}
              onClick={() =>
                onSliceUpdate(
                  buildPresetSlice(
                    cap,
                    preset.share,
                    machine.machineId,
                    cap.availGpus > 0 && gpuPool,
                  ),
                )
              }
              className="bg-background text-soft hover:text-foreground"
            >
              {preset.label}
            </P.Button>
          ))}
          {canRemove && onRemove && (
            <P.Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={disabled}
              aria-label={`Remove machine ${machine.name}`}
              onClick={onRemove}
              className="text-quiet hover:text-wrong"
            >
              <XIcon className="size-3.5" aria-hidden="true" />
            </P.Button>
          )}
        </div>
      </div>

      {gpus.length > 0 ? (
        <div className="flex flex-col gap-2">
          {gpus.map((gpu) => {
            const badge = deriveProbedIsolationBadge(gpu, gpuShare);
            const assignedVal = lookupDeviceRole(effectivePools, machine.machineId, gpu.id);
            const extraLane = assignedVal.startsWith("lane:") ? assignedVal.slice(5) : undefined;
            const roleOpts = buildRoleOptions(workerLanes, extraLane);
            const vramGb =
              gpu.memoryBytes && gpu.memoryBytes > 0 ? Math.round(gpu.memoryBytes / GIB) : 0;
            const perSlotVram = vramGb > 0 ? Math.round(vramGb * Math.min(1, gpuShare)) : 0;

            return (
              <div
                key={gpu.id}
                data-testid={`pool-gpu-row-${machine.machineId}-${gpu.id}`}
                className="flex flex-col gap-2 rounded-md border border-border bg-sidebar/40 p-2.5"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-mono text-xs font-semibold text-foreground">
                      {gpu.id}
                    </span>
                    <span className="truncate text-xs text-soft">{gpu.name}</span>
                    {vramGb > 0 && (
                      <span className="font-mono text-[11px] text-quiet tabular-nums">
                        {vramGb} GiB
                      </span>
                    )}
                    {gpu.parentDeviceId && (
                      <P.Badge variant="outline" className="font-mono text-[10px] text-quiet">
                        parent {gpu.parentDeviceId}
                      </P.Badge>
                    )}
                    <P.Badge
                      variant="outline"
                      data-testid={`device-isolation-badge-${gpu.id}`}
                      title={`Probed read-only by runner selfTest(): ${badge.detail}`}
                      className={`font-mono text-[10.5px] ${badgeToneClass(badge.tone)}`}
                    >
                      {badge.label}
                    </P.Badge>
                  </div>

                  <div className="w-full shrink-0 sm:w-36">
                    <M.Select
                      aria-label={`Pool role for ${machine.name} ${gpu.id}`}
                      data-testid={`device-role-select-${machine.machineId}-${gpu.id}`}
                      value={assignedVal}
                      disabled={disabled || !isOnline}
                      onChange={(e) => onRoleChange(gpu.id, e.target.value as DeviceRoleValue)}
                      className="max-w-none [&_select]:h-8 [&_select]:text-base sm:[&_select]:h-7 sm:[&_select]:text-xs"
                    >
                      {roleOpts.map((opt) => (
                        <P.NativeSelectOption key={opt.value} value={opt.value}>
                          {opt.label}
                        </P.NativeSelectOption>
                      ))}
                    </M.Select>
                  </div>
                </div>

                {assignedVal !== "unassigned" && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-quiet">
                    <span className="font-mono tabular-nums">
                      {slotsPerGpu} {slotsPerGpu === 1 ? "slot" : "slots"} @ {gpuShare}×
                      {perSlotVram > 0 ? ` · ~${perSlotVram} GiB/slot` : ""}
                    </span>
                    <span className="truncate">{badge.detail}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
              <span className="font-mono font-semibold text-foreground">CPU pools</span>
              <span className="text-[11px] text-quiet">
                {cpuPinLedger ??
                  (!gpuPool && hasAnyGpu
                    ? "CPU-targeted campaign (GPUs unused)"
                    : "No GPU devices probed on this host")}
              </span>
            </div>
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled || !isOnline}
              data-testid={`add-cpu-pool-${machine.machineId}`}
              onClick={handleAddCpuPool}
              className="h-7 gap-1 bg-background px-2 text-xs"
            >
              <PlusIcon className="size-3" aria-hidden="true" />
              Add CPU pool
            </P.Button>
          </div>

          {cpuTopo && !cpuTopo.cpusetEnforceable && (
            <div
              data-testid={`cpu-pin-unenforceable-hint-${machine.machineId}`}
              className="flex items-start gap-2 rounded-md border border-needs-edge bg-needs-tint/30 px-2.5 py-2 text-[11px] leading-relaxed text-needs"
            >
              <M.Dot tone="needs" className="mt-1 size-1.5 shrink-0" />
              <span>
                {cpuTopo.cpusetDetail ||
                  "CPU core pinning is unavailable on this runner (enable systemd Delegate=yes for cgroup v2 cpuset, or install util-linux taskset on Linux wall-host). Plain CPU core budgets still work."}
              </span>
            </div>
          )}

          <div className="flex flex-col gap-2">
            {machineCpuPools.map((poolEntry, idx) => {
              const otherUsed = new Set<number>();
              for (let j = 0; j < machineCpuPools.length; j += 1) {
                if (j === idx) continue;
                const otherPool = machineCpuPools[j];
                if (!otherPool) continue;
                const r = resolvePoolResolvedCpus(otherPool, cpuTopo);
                if (r.ok) {
                  for (const id of r.cpus) otherUsed.add(id);
                }
              }
              return (
                <CpuPinPoolRow
                  key={poolEntry.poolId}
                  machine={machine}
                  topo={cpuTopo}
                  poolEntry={poolEntry}
                  workerLanes={workerLanes}
                  demandCpuCores={demandCpuCores}
                  disabled={disabled || !isOnline}
                  canRemove={machineCpuPools.length > 1}
                  hasError={
                    overlappingPoolIds.has(poolEntry.poolId) || invalidPoolIds.has(poolEntry.poolId)
                  }
                  otherUsedCpus={otherUsed}
                  onUpdate={(nextEntry) => {
                    const updated = machineCpuPools.map((p, i) => (i === idx ? nextEntry : p));
                    onCpuPoolsChange(updated);
                  }}
                  onRemove={() => {
                    const remaining = machineCpuPools.filter((_, i) => i !== idx);
                    onCpuPoolsChange(remaining);
                  }}
                />
              );
            })}
          </div>
        </div>
      )}

      {isOnline && !cap.exhausted && (
        <div className="grid grid-cols-1 gap-2.5 border-t border-border pt-2.5 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={`${cardId}-cpu-n`} className="text-xs text-soft">
              CPU limit ({cap.availCores} avail)
            </label>
            <div className="flex items-center gap-1.5">
              <NumericField
                id={`${cardId}-cpu-n`}
                ariaLabel={`CPU cores on ${machine.name}`}
                value={currentCores}
                min={cap.availCores > 0 ? 1 : 0}
                max={cap.availCores}
                step={1}
                integer
                disabled={controlsDisabled || cap.availCores <= 1}
                onCommit={(n) => {
                  if (n !== undefined) emitSlice({ cpuCores: n });
                }}
              />
              <span className="font-mono text-[11px] text-quiet">cores</span>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <label htmlFor={`${cardId}-ram-n`} className="text-xs text-soft">
              RAM limit ({formatGiB(maxRamGiB)} GiB avail)
            </label>
            <div className="flex items-center gap-1.5">
              <NumericField
                id={`${cardId}-ram-n`}
                ariaLabel={`RAM in GiB on ${machine.name}`}
                value={currentRamGiB}
                min={minRamGiB}
                max={maxRamGiB}
                step={ramStep}
                disabled={controlsDisabled || maxRamGiB <= minRamGiB}
                onCommit={setRamFromGiB}
              />
              <span className="font-mono text-[11px] text-quiet">GiB</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export interface ResourceAllocationPickerProps {
  machines: readonly Api.MachineSummary[];
  fallbackDevices?: readonly Api.DeviceInfo[];
  runs?: readonly Api.RunSummary[];
  value: Api.ResourceAllocation;
  onChange: (next: Api.ResourceAllocation) => void;
  disabled?: boolean;
  compact?: boolean;
  multiMachine?: boolean;
  autoAttachDefault?: boolean;
  targetDevice?: string;
  validationError?: string | null;
  mode?: "hill_climb" | "goal" | "research";
  pools?: readonly Api.ResourcePoolEntry[];
  onPoolsChange?: (next: readonly Api.ResourcePoolEntry[] | undefined) => void;
  parallelism?: Api.RunParallelismConfig;
  onParallelismChange?: (next: Api.RunParallelismConfig | undefined) => void;
  liveUtilization?: Api.PoolUtilization | null;
}

export function ResourceAllocationPicker({
  machines,
  fallbackDevices,
  runs,
  value,
  onChange,
  disabled = false,
  compact = false,
  multiMachine = false,
  autoAttachDefault = true,
  targetDevice = "cpu",
  validationError,
  mode,
  pools: poolsProp,
  onPoolsChange,
  parallelism: parallelismProp,
  onParallelismChange,
  liveUtilization,
}: ResourceAllocationPickerProps) {
  const idPrefix = useId();
  const [addOpen, setAddOpen] = useState(false);
  const userRemovedAllRef = useRef(false);

  const [localParallelism, setLocalParallelism] = useState<Api.RunParallelismConfig>(
    () => parallelismProp ?? {},
  );
  const effectiveParallelism = parallelismProp ?? localParallelism;

  const explicitPools = poolsProp ?? value.pools;
  const userChoseAutoRef = useRef(false);
  const [presetMode, setPresetMode] = useState<PoolPresetMode>(() =>
    explicitPools && explicitPools.length > 0 ? "custom" : "auto",
  );
  useEffect(() => {
    if (explicitPools && explicitPools.length > 0 && !userChoseAutoRef.current) {
      setPresetMode("custom");
    }
  }, [explicitPools]);

  const onlineMachines = useMemo(() => machines.filter((m) => m.status === "online"), [machines]);
  const openRuns = useMemo(() => (runs ?? []).filter(Api.isOpenRun), [runs]);
  const pool = (targetDevice || "cpu").trim() || "cpu";
  const gpuPool = Api.isGpuDevicePool(pool);
  const isResearchMode = mode === "research";

  const attached = Api.getMachineAllocations(value);
  const attachedIds = new Set(attached.map((m) => m.machineId));
  const remainingOnline = onlineMachines.filter((m) => !attachedIds.has(m.machineId));

  // Synthetic fallback host when no runner is enrolled yet (e.g. Onboarding with local host probe)
  const displayMachines = useMemo<readonly Api.MachineSummary[]>(() => {
    if (attached.length > 0) {
      const byId = new Map(machines.map((m) => [m.machineId, m]));
      return attached
        .map((s) => byId.get(s.machineId))
        .filter((m): m is Api.MachineSummary => m !== undefined);
    }
    if (onlineMachines.length > 0) return onlineMachines;
    if (fallbackDevices && fallbackDevices.length > 0) {
      return [
        {
          machineId: "local-host",
          name: "This machine",
          status: "online",
          wallPlugin: "host",
          wallVersion: "1.0.0",
          wallPassed: true,
          devices: fallbackDevices.map(({ capabilities, ...rest }) => ({
            ...rest,
            ...(capabilities ? { capabilities: [...capabilities] } : {}),
          })),
          activeJobs: [],
          artifacts: [],
        },
      ];
    }
    return [];
  }, [attached, machines, onlineMachines, fallbackDevices]);

  // Preserve backwards-compatible auto-attach behavior when multiMachine is enabled
  useEffect(() => {
    if (!multiMachine || disabled || isResearchMode) return;
    if (
      autoAttachDefault &&
      attached.length === 0 &&
      !userRemovedAllRef.current &&
      onlineMachines.length > 0 &&
      (!explicitPools || explicitPools.length === 0)
    ) {
      const def = defaultMultiMachineAllocation(machines, pool, openRuns);
      if (def.machines?.length) {
        onChange(def);
      }
    }
  }, [
    multiMachine,
    autoAttachDefault,
    disabled,
    isResearchMode,
    attached.length,
    explicitPools,
    machines,
    onlineMachines.length,
    openRuns,
    pool,
    onChange,
  ]);

  const workerLanes = Math.max(1, Math.min(64, effectiveParallelism.workerLanes ?? 1));
  const judgeConcurrency = Math.max(1, Math.min(32, effectiveParallelism.judgeConcurrency ?? 1));
  const gpuShare = effectiveParallelism.experimentDemand?.gpuShare ?? 1;
  const gpuShareStr: "1" | "0.5" | "0.25" =
    gpuShare <= 0.3 ? "0.25" : gpuShare <= 0.75 ? "0.5" : "1";

  const autoPools = useMemo(
    () => buildAutoBalancedPools(displayMachines, pool, gpuShare),
    [displayMachines, pool, gpuShare],
  );
  const effectivePools =
    presetMode === "custom" && explicitPools && explicitPools.length > 0
      ? explicitPools
      : autoPools;

  const demand: Api.ExperimentDemand = useMemo(
    () => ({
      ...(effectiveParallelism.experimentDemand ?? {}),
      ...(gpuPool ? { gpuShare } : { gpuShare: 0 }),
    }),
    [effectiveParallelism.experimentDemand, gpuPool, gpuShare],
  );

  const slotMath = useMemo(
    () =>
      summarizePoolsSlotMath({
        pools: effectivePools,
        machines: displayMachines,
        demand,
        devicePool: pool,
      }),
    [effectivePools, displayMachines, demand, pool],
  );

  const timingGuard = useMemo(
    () =>
      Api.checkHillClimbJudgeTimingGuard({
        mode: mode ?? "goal",
        pools: effectivePools,
        parallelism: effectiveParallelism,
        machines: displayMachines,
      }),
    [mode, effectivePools, effectiveParallelism, displayMachines],
  );

  const cpuValidation = useMemo(() => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const overlappingPoolIds = new Set<string>();
    const invalidPoolIds = new Set<string>();
    if (!isResearchMode && !gpuPool) {
      for (const m of displayMachines) {
        const res = validateMachineCpuPoolsUi({
          pools: effectivePools,
          machine: m,
          mode,
        });
        errors.push(...res.errors);
        warnings.push(...res.warnings);
        for (const id of res.overlappingPoolIds) overlappingPoolIds.add(id);
        for (const id of res.invalidPoolIds) invalidPoolIds.add(id);
      }
    }
    return { errors, warnings, overlappingPoolIds, invalidPoolIds };
  }, [isResearchMode, gpuPool, displayMachines, effectivePools, mode]);

  const hasExplicitCpuPools = useMemo(
    () =>
      !gpuPool &&
      Boolean(
        explicitPools?.some(
          (p) =>
            Boolean(p.cpuSet?.trim()) ||
            (p.cpuCoreClass !== undefined && p.cpuCoreClass !== "any") ||
            p.role === "judge" ||
            p.role === "worker",
        ),
      ),
    [gpuPool, explicitPools],
  );

  const handleMachineCpuPoolsChange = (
    machineId: string,
    nextMachinePools: readonly Api.ResourcePoolEntry[],
  ) => {
    userChoseAutoRef.current = false;
    setPresetMode("custom");
    const otherPools = effectivePools.filter((p) => p.machineId !== machineId);
    emitPools([...otherPools, ...nextMachinePools]);
  };

  const emitParallelism = (patch: Partial<Api.RunParallelismConfig>) => {
    const next: Record<string, unknown> = {
      ...effectiveParallelism,
      ...patch,
    };
    if (next.workerLanes === 1 && patch.workerLanes === 1 && !parallelismProp?.workerLanes) {
      // keep explicit value when changed
    }
    if (next.experimentDemand) {
      const cleanedDemand = Object.fromEntries(
        Object.entries(next.experimentDemand as Record<string, unknown>).filter(
          ([, v]) => v !== undefined,
        ),
      );
      if (Object.keys(cleanedDemand).length === 0) delete next.experimentDemand;
      else next.experimentDemand = cleanedDemand;
    }
    for (const [k, v] of Object.entries(next)) {
      if (v === undefined) delete next[k];
    }
    const clean = next as Api.RunParallelismConfig;
    const isEmpty = Object.keys(clean).length === 0;
    if (onParallelismChange) {
      onParallelismChange(isEmpty ? undefined : clean);
    } else {
      setLocalParallelism(clean);
    }
  };

  const emitPools = (nextPools: readonly Api.ResourcePoolEntry[] | undefined) => {
    if (onPoolsChange) {
      onPoolsChange(nextPools && nextPools.length > 0 ? nextPools : undefined);
      return;
    }
    const { pools: _old, ...rest } = value;
    onChange(nextPools && nextPools.length > 0 ? { ...rest, pools: nextPools } : rest);
  };

  const handlePresetChange = (nextPreset: PoolPresetMode) => {
    userChoseAutoRef.current = nextPreset === "auto";
    setPresetMode(nextPreset);
    if (nextPreset === "auto") {
      emitPools(undefined);
    } else {
      emitPools(effectivePools.length > 0 ? effectivePools : autoPools);
    }
  };

  const handleGpuShareChange = (nextShareStr: "1" | "0.5" | "0.25") => {
    const nextShare = Number(nextShareStr);
    emitParallelism({
      experimentDemand: {
        ...(effectiveParallelism.experimentDemand ?? {}),
        gpuShare: nextShare,
      },
    });
  };

  const handleDemandNumberChange = (
    field: "cpuCores" | "memoryMb" | "diskMb",
    nextVal: number | undefined,
  ) => {
    emitParallelism({
      experimentDemand: {
        ...(effectiveParallelism.experimentDemand ?? {}),
        [field]: nextVal,
      },
    });
  };

  const handleDeviceRoleChange = (
    machineId: string,
    deviceId: string | null,
    nextRole: DeviceRoleValue,
  ) => {
    setPresetMode("custom");
    const nextPools = rebuildPoolsFromRoleAssignment(
      displayMachines,
      effectivePools,
      machineId,
      deviceId,
      nextRole,
    );
    emitPools(nextPools);
  };

  const handleAddMachine = (m: Api.MachineSummary) => {
    userRemovedAllRef.current = false;
    const cap = resolveMachineCapacity(m, onlineMachines.length, openRuns, pool);
    const slice = buildPresetSlice(
      cap,
      0.5,
      m.machineId,
      gpuPool && Api.machineMatchesDevicePool(m, pool) && cap.availGpus > 0,
    );
    onChange({
      ...(value.pools?.length ? { pools: value.pools } : {}),
      machines: [...attached, slice],
    });
    setAddOpen(false);
  };

  const handleSliceUpdate = (machineId: string, nextSlice: Api.MachineResourceAllocation) => {
    if (attached.length === 0) {
      if (multiMachine) {
        onChange({
          ...(value.pools?.length ? { pools: value.pools } : {}),
          machines: [nextSlice],
        });
      } else {
        const { machineId: _m, ...rest } = nextSlice;
        onChange({
          ...(value.pools?.length ? { pools: value.pools } : {}),
          ...rest,
          ...(machineId !== "local-host" ? { machineId } : {}),
        });
      }
      return;
    }
    const exists = attached.some((s) => s.machineId === machineId);
    const next = exists
      ? attached.map((s) => (s.machineId === machineId ? nextSlice : s))
      : [...attached, nextSlice];
    onChange({
      ...(value.pools?.length ? { pools: value.pools } : {}),
      machines: next,
    });
  };

  const handleRemoveMachine = (machineId: string) => {
    const next = attached.filter((s) => s.machineId !== machineId);
    const nextPools = explicitPools?.filter((p) => p.machineId !== machineId);
    if (onPoolsChange && explicitPools) {
      onPoolsChange(nextPools && nextPools.length > 0 ? nextPools : undefined);
    }
    if (next.length === 0) {
      userRemovedAllRef.current = true;
      onChange(!onPoolsChange && nextPools && nextPools.length > 0 ? { pools: nextPools } : {});
    } else {
      onChange({
        ...(!onPoolsChange && nextPools && nextPools.length > 0 ? { pools: nextPools } : {}),
        machines: next,
      });
    }
  };

  // Compute live worker/judge readout
  const workerSlotsTotal = liveUtilization?.workerSlotsTotal ?? slotMath.workerSlots;
  const judgeSlotsTotal = liveUtilization?.judgeSlotsTotal ?? slotMath.judgeSlots;
  const activeWorkers =
    liveUtilization?.activeWorkerLanes ??
    liveUtilization?.workerSlotsUsed ??
    (isResearchMode ? workerLanes : Math.min(workerLanes, workerSlotsTotal));
  const queuedWorkers = isResearchMode ? 0 : Math.max(0, workerLanes - activeWorkers);
  const activeJudges =
    liveUtilization?.judgeSlotsUsed ?? Math.min(judgeConcurrency, judgeSlotsTotal);

  const workerStatusText = isResearchMode
    ? `${workerLanes} concurrent research ${workerLanes === 1 ? "lane" : "lanes"}`
    : displayMachines.length === 0
      ? `0 active · ${workerLanes} waiting for hardware`
      : liveUtilization
        ? `${activeWorkers} active · ${queuedWorkers} queued`
        : `${activeWorkers} active · ${queuedWorkers} queued for worker slot`;

  const showGpuSlotSummary = gpuPool && slotMath.totalGpus > 0;
  const slotMathText = isResearchMode
    ? "No GPU hardware pool required in Research mode"
    : showGpuSlotSummary
      ? `${slotMath.totalGpus} ${slotMath.totalGpus === 1 ? "GPU" : "GPUs"} @ ${gpuShare}× → ${workerSlotsTotal} worker + ${judgeSlotsTotal} judge slots${slotMath.cappedByRunnerLimit ? " (capped at 16/runner)" : ""}`
      : displayMachines.length > 0
        ? `CPU pool → ${workerSlotsTotal} worker + ${judgeSlotsTotal} judge slots${slotMath.cappedByRunnerLimit ? " (capped at 16/runner)" : ""}`
        : "0 devices attached · 0 concurrent slots";

  const wPct =
    workerSlotsTotal > 0 ? Math.min(100, Math.round((activeWorkers / workerSlotsTotal) * 100)) : 0;
  const jPct =
    judgeSlotsTotal > 0 ? Math.min(100, Math.round((activeJudges / judgeSlotsTotal) * 100)) : 0;

  const sliceByMachineId = new Map(attached.map((s) => [s.machineId, s]));

  return (
    <section
      aria-label="Compute & lane allocation"
      data-testid="fractional-pool-allocator"
      className={
        compact
          ? "flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-sidebar p-3.5 text-sm"
          : "flex min-w-0 max-w-[760px] flex-col gap-3.5 rounded-lg border border-border bg-sidebar p-4 text-sm"
      }
    >
      {/* Simple-First Top Controls: Worker Lanes + Pool Preset */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col justify-between gap-2 rounded-md border border-border bg-background p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-foreground">Worker Lanes</div>
              <div className="mt-0.5 text-[11px] text-quiet">
                Removed lanes drain gracefully without restarting active lanes
              </div>
            </div>
            <StepperControl
              value={workerLanes}
              min={1}
              max={64}
              disabled={disabled}
              decLabel="Decrease worker lanes"
              incLabel="Increase worker lanes"
              valueTestId="worker-lanes-value"
              onChange={(next) => emitParallelism({ workerLanes: next })}
            />
          </div>
          <div
            data-testid="worker-lanes-live-status"
            className="font-mono text-[11px] text-soft tabular-nums"
          >
            {workerStatusText}
          </div>
        </div>

        <div className="flex min-w-0 flex-col justify-between gap-2 rounded-md border border-border bg-background p-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-foreground">Pool preset</div>
              <div className="mt-0.5 text-[11px] text-quiet">
                Auto-partitions Worker &amp; clean-room Judge pools
              </div>
            </div>
            <M.Segmented
              small
              label="Pool preset"
              options={POOL_PRESET_OPTIONS}
              chosen={presetMode}
              onChoose={(next) => {
                if (!disabled) handlePresetChange(next);
              }}
            />
          </div>
          <div
            data-testid="pool-slot-math-formula"
            className="font-mono text-[11px] text-soft tabular-nums"
          >
            {slotMathText}
          </div>
        </div>
      </div>

      {/* Honest Probed Isolation Fallback Notice (UNISOLATED_GPU_SHARE) */}
      {!isResearchMode && gpuPool && slotMath.unisolatedDevices.length > 0 && (
        <M.Callout
          tone="needs"
          eyebrow="UNISOLATED_GPU_SHARE · cooperative time-slicing"
          data-testid="unisolated-gpu-share-notice"
          action={
            <P.Button
              type="button"
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => handleGpuShareChange("1")}
              className="h-7 px-2.5 text-xs"
            >
              Switch to 1.0 whole (Exclusive)
            </P.Button>
          }
        >
          <p className="text-xs leading-relaxed text-needs">
            {slotMath.unisolatedDevices.map((d) => `${d.machineName} (${d.device.id})`).join(", ")}{" "}
            reported neither hardware MIG nor live NVIDIA MPS — fractional slots (
            <span className="font-mono">{gpuShare}×</span>) run with cooperative CUDA time-slicing
            only and zero hardware VRAM/SM enforcement.
          </p>
        </M.Callout>
      )}

      {/* Hill-Climb Judge Timing Isolation Warning */}
      {!isResearchMode && (!timingGuard.ok || timingGuard.warnings.length > 0) && (
        <M.Callout
          tone="needs"
          eyebrow="Hill-Climb Judge timing isolation"
          data-testid="hill-climb-judge-timing-warning"
        >
          <p className="text-xs leading-relaxed text-needs">
            {timingGuard.errors[0] ?? timingGuard.warnings[0]}
          </p>
        </M.Callout>
      )}

      {/* CPU Pinning Errors & Hybrid Timing Advisories */}
      {!isResearchMode && !gpuPool && cpuValidation.errors.length > 0 && (
        <M.Callout
          tone="wrong"
          eyebrow="CPU core pinning conflict"
          data-testid="cpu-pinning-error-callout"
        >
          <div className="flex flex-col gap-1 text-xs leading-relaxed text-wrong">
            {cpuValidation.errors.map((err) => (
              <p key={err}>{err}</p>
            ))}
          </div>
        </M.Callout>
      )}
      {!isResearchMode &&
        !gpuPool &&
        cpuValidation.errors.length === 0 &&
        cpuValidation.warnings.length > 0 && (
          <M.Callout
            tone="needs"
            eyebrow="Hybrid CPU timing isolation"
            data-testid="cpu-pinning-warning-callout"
          >
            <div className="flex flex-col gap-1 text-xs leading-relaxed text-needs">
              {cpuValidation.warnings.map((w) => (
                <p key={w}>{w}</p>
              ))}
            </div>
          </M.Callout>
        )}

      {/* Concise Live Pool Capacity Summary (2 cards normally, 3rd only when Lane-Pinned > 0) */}
      {!isResearchMode && displayMachines.length > 0 && (
        <div
          data-testid="pool-capacity-summary"
          className={
            gpuPool && slotMath.lanePinnedGpus > 0
              ? "grid grid-cols-1 gap-2.5 sm:grid-cols-3"
              : "grid grid-cols-1 gap-2.5 sm:grid-cols-2"
          }
        >
          <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-background p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <strong className="text-xs font-semibold text-foreground">Worker Pool</strong>
              <P.Badge
                variant="outline"
                className={`font-mono text-[10.5px] tabular-nums ${badgeToneClass(queuedWorkers > 0 ? "needs" : "working")}`}
              >
                {activeWorkers}/{workerSlotsTotal} slots · {queuedWorkers} queued
              </P.Badge>
            </div>
            <M.UtilBar
              pct={wPct}
              className="w-full"
              widthClass="min-w-0 flex-1"
              tone={queuedWorkers > 0 ? "needs" : "working"}
            />
            <span className="text-[11px] text-quiet">
              {showGpuSlotSummary
                ? `${slotMath.workerGpus} dedicated${slotMath.sharedGpus ? ` + ${slotMath.sharedGpus} shared` : ""} GPU · ${workerLanes} ${workerLanes === 1 ? "lane" : "lanes"}`
                : slotMath.workerPinnedCpus > 0
                  ? `${slotMath.workerPinnedCpus} pinned CPU cores · ${workerLanes} ${workerLanes === 1 ? "lane" : "lanes"}`
                  : `CPU host pool · ${workerLanes} ${workerLanes === 1 ? "lane" : "lanes"}`}
            </span>
          </div>

          <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-background p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <strong className="text-xs font-semibold text-foreground">Judge Pool</strong>
              <P.Badge
                variant="outline"
                className={`font-mono text-[10.5px] tabular-nums ${badgeToneClass(judgeSlotsTotal === 0 ? "wrong" : "good")}`}
              >
                {activeJudges}/{judgeSlotsTotal} slots
              </P.Badge>
            </div>
            <M.UtilBar
              pct={jPct}
              className="w-full"
              widthClass="min-w-0 flex-1"
              tone={judgeSlotsTotal === 0 ? "wrong" : "good"}
            />
            <span className="text-[11px] text-quiet">
              {showGpuSlotSummary
                ? `${slotMath.judgeGpus} dedicated${slotMath.sharedGpus ? ` + ${slotMath.sharedGpus} shared` : ""} GPU · Clean-room verifiers`
                : slotMath.judgePinnedCpus > 0
                  ? `${slotMath.judgePinnedCpus} pinned CPU cores · Clean-room verifiers`
                  : "Clean-room verifiers (non-preemptive priority)"}
            </span>
          </div>

          {gpuPool && slotMath.lanePinnedGpus > 0 && (
            <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border bg-background p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <strong className="text-xs font-semibold text-foreground">Lane-Pinned</strong>
                <P.Badge
                  variant="outline"
                  className="border-brand-accent bg-brand-accent-tint font-mono text-[10.5px] text-brand-accent tabular-nums"
                >
                  {slotMath.lanePinnedGpus} {slotMath.lanePinnedGpus === 1 ? "GPU" : "GPUs"}
                </P.Badge>
              </div>
              <M.UtilBar pct={100} className="w-full" widthClass="min-w-0 flex-1" tone="working" />
              <span className="text-[11px] text-quiet">Dedicated lane-pinned device slices</span>
            </div>
          )}
        </div>
      )}

      {/* Collapsed Expert Disclosure (Simple-First Default; auto-opens when explicit CPU pools exist) */}
      <M.Fold title="Advanced pool & hardware allocation" defaultOpen={hasExplicitCpuPools}>
        <div className="flex min-w-0 flex-col gap-3.5 text-foreground">
          {/* Row 1: Judge Concurrency + GPU Share */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex min-w-0 flex-col justify-between gap-2 rounded-md border border-border bg-background p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-foreground">Judge Concurrency</div>
                  <div className="mt-0.5 text-[11px] text-quiet">
                    Concurrent clean-room verifiers (1..32)
                  </div>
                </div>
                <StepperControl
                  value={judgeConcurrency}
                  min={1}
                  max={32}
                  disabled={disabled}
                  decLabel="Decrease judge concurrency"
                  incLabel="Increase judge concurrency"
                  valueTestId="judge-concurrency-value"
                  onChange={(next) => emitParallelism({ judgeConcurrency: next })}
                />
              </div>
              <div
                className={
                  !isResearchMode && judgeSlotsTotal > 0 && judgeConcurrency > judgeSlotsTotal
                    ? "font-mono text-[11px] text-needs"
                    : "font-mono text-[11px] text-quiet"
                }
              >
                {isResearchMode
                  ? `Up to ${judgeConcurrency} parallel review tasks`
                  : judgeSlotsTotal < judgeConcurrency
                    ? `Concurrency (${judgeConcurrency}) exceeds Judge Pool slots (${judgeSlotsTotal})`
                    : `Judge Pool capacity: ${judgeSlotsTotal} concurrent ${judgeSlotsTotal === 1 ? "slot" : "slots"}`}
              </div>
            </div>

            {!isResearchMode && gpuPool && (
              <div className="flex min-w-0 flex-col justify-between gap-2 rounded-md border border-border bg-background p-3">
                <div className="flex flex-col gap-1.5">
                  <div>
                    <div className="text-xs font-semibold text-foreground">
                      GPU Share per experiment
                    </div>
                    <div className="mt-0.5 text-[11px] text-quiet">
                      Fractional slice per slot (capped at {Api.RUNNER_CONSUMER_MAX_ACK_PENDING}
                      /runner)
                    </div>
                  </div>
                  <M.Segmented
                    small
                    label="GPU share"
                    options={GPU_SHARE_OPTIONS}
                    chosen={gpuShareStr}
                    onChoose={(next) => {
                      if (!disabled) handleGpuShareChange(next);
                    }}
                  />
                </div>
                <div className="font-mono text-[11px] text-quiet tabular-nums">
                  {Math.max(1, Math.floor(1 / gpuShare))} slot
                  {Math.floor(1 / gpuShare) > 1 ? "s" : ""}/GPU · {Api.toGpuMilliShare(gpuShare)}
                  m/slot
                </div>
              </div>
            )}
          </div>

          {/* Hill-Climb Opt-In Toggle for Shared Judge Timing */}
          {!isResearchMode &&
            (gpuPool || effectiveParallelism.allowSharedJudgeTiming) &&
            (mode === "hill_climb" || effectiveParallelism.allowSharedJudgeTiming) && (
              <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-background px-3 py-2.5">
                <div className="min-w-0">
                  <label
                    htmlFor={`${idPrefix}-allow-shared-judge`}
                    className="cursor-pointer text-xs font-semibold text-foreground"
                  >
                    Allow shared Judge timing
                  </label>
                  <p className="text-[11px] text-quiet">
                    Opt into non-MIG fractional GPU sharing for Hill-Climb AB/BA Judge timing (Tier
                    3 judge change).
                  </p>
                </div>
                <P.Switch
                  id={`${idPrefix}-allow-shared-judge`}
                  data-testid="allow-shared-judge-timing-switch"
                  checked={Boolean(effectiveParallelism.allowSharedJudgeTiming)}
                  disabled={disabled}
                  onCheckedChange={(checked) =>
                    emitParallelism({ allowSharedJudgeTiming: checked ? true : undefined })
                  }
                />
              </div>
            )}

          {/* Per-Machine & Per-GPU Role Allocator */}
          {!isResearchMode && (
            <div className="flex min-w-0 flex-col gap-2.5" data-testid="pool-hosts-grid">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    Per-machine &amp; per-device pools
                  </span>
                  <span className="font-mono text-[11px] text-quiet">
                    Probed isolation is read-only
                  </span>
                </div>
                {remainingOnline.length > 0 && (
                  <P.Popover open={addOpen} onOpenChange={setAddOpen}>
                    <P.PopoverTrigger asChild>
                      <P.Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={disabled}
                        className="gap-1 bg-background"
                      >
                        <PlusIcon className="size-3.5" aria-hidden="true" />
                        Add machine
                      </P.Button>
                    </P.PopoverTrigger>
                    <P.PopoverContent
                      align="end"
                      className="w-80 max-w-[calc(100vw-2rem)] gap-1 p-1.5"
                    >
                      <div className="px-2 py-1 text-[11px] font-semibold text-quiet">
                        Online machines ({remainingOnline.length} available)
                      </div>
                      {remainingOnline.map((m) => {
                        const matches = Api.machineMatchesDevicePool(m, pool);
                        const mCap = resolveMachineCapacity(
                          m,
                          onlineMachines.length,
                          openRuns,
                          pool,
                        );
                        return (
                          <button
                            key={m.machineId}
                            type="button"
                            onClick={() => handleAddMachine(m)}
                            className="flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left text-xs outline-none transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span className="flex items-center justify-between gap-2">
                              <span className="inline-flex min-w-0 items-center gap-1.5 font-semibold text-foreground">
                                <M.Dot
                                  tone={matches ? "good" : "wrong"}
                                  className="size-1.5 shrink-0"
                                />
                                <span className="truncate">{m.name}</span>
                              </span>
                              <span
                                className={
                                  matches
                                    ? "shrink-0 font-mono text-[10.5px] text-good"
                                    : "shrink-0 font-mono text-[10.5px] text-wrong"
                                }
                              >
                                {matches ? `matches ${pool}` : `no ${pool}`}
                              </span>
                            </span>
                            <span className="pl-3 font-mono text-[11px] text-quiet tabular-nums">
                              {mCap.availCores}/{mCap.totalCores} cores ·{" "}
                              {Api.formatMemoryMb(mCap.availRamMb) || "0 MiB"} RAM
                              {mCap.totalGpus > 0
                                ? ` · ${mCap.availGpus}/${mCap.totalGpus} GPU`
                                : ""}
                            </span>
                          </button>
                        );
                      })}
                    </P.PopoverContent>
                  </P.Popover>
                )}
              </div>

              {displayMachines.length === 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-dashed border-border bg-background px-3 py-3 text-xs text-soft">
                  <span>
                    No compute machines are online yet. Enroll or start a runner to allocate pools.
                  </span>
                  <a
                    href="#/compute"
                    className="shrink-0 font-semibold text-brand-accent hover:underline"
                  >
                    Open Compute
                  </a>
                </div>
              ) : (
                <div className="flex flex-col gap-2.5">
                  {displayMachines.map((m) => (
                    <MachineHardwareSection
                      key={m.machineId}
                      machine={m}
                      slice={sliceByMachineId.get(m.machineId)}
                      onlineCount={onlineMachines.length}
                      openRuns={openRuns}
                      targetDevice={pool}
                      gpuShare={gpuShare}
                      workerLanes={workerLanes}
                      demandCpuCores={effectiveParallelism.experimentDemand?.cpuCores}
                      effectivePools={effectivePools}
                      overlappingPoolIds={cpuValidation.overlappingPoolIds}
                      invalidPoolIds={cpuValidation.invalidPoolIds}
                      disabled={disabled}
                      canRemove={attached.length > 0 && attachedIds.has(m.machineId)}
                      onRoleChange={(deviceId, nextRole) =>
                        handleDeviceRoleChange(m.machineId, deviceId, nextRole)
                      }
                      onCpuPoolsChange={(nextMachinePools) =>
                        handleMachineCpuPoolsChange(m.machineId, nextMachinePools)
                      }
                      onSliceUpdate={(nextSlice) => handleSliceUpdate(m.machineId, nextSlice)}
                      onRemove={() => handleRemoveMachine(m.machineId)}
                    />
                  ))}
                </div>
              )}

              {/* Per-Experiment CPU / RAM / Disk Demand */}
              <div className="flex min-w-0 flex-col gap-2.5 rounded-md border border-border bg-background p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    Per-experiment slot demand (optional)
                  </span>
                  {slotMath.bottleneck && (
                    <span className="font-mono text-[11px] text-quiet">
                      Bottleneck: {slotMath.bottleneck}
                      {slotMath.cappedByRunnerLimit ? " (16/runner max)" : ""}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={`${idPrefix}-dem-cpu`} className="text-xs text-soft">
                      CPU / slot
                    </label>
                    <div className="flex items-center gap-1">
                      <NumericField
                        id={`${idPrefix}-dem-cpu`}
                        ariaLabel="CPU cores per experiment slot"
                        value={effectiveParallelism.experimentDemand?.cpuCores}
                        min={1}
                        max={1024}
                        step={1}
                        integer
                        placeholder="Auto"
                        disabled={disabled}
                        onCommit={(n) => handleDemandNumberChange("cpuCores", n)}
                      />
                      <span className="font-mono text-[11px] text-quiet">vCPU</span>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={`${idPrefix}-dem-ram`} className="text-xs text-soft">
                      RAM / slot
                    </label>
                    <div className="flex items-center gap-1">
                      <NumericField
                        id={`${idPrefix}-dem-ram`}
                        ariaLabel="RAM GiB per experiment slot"
                        value={
                          effectiveParallelism.experimentDemand?.memoryMb !== undefined
                            ? Math.round(
                                (effectiveParallelism.experimentDemand.memoryMb / 1024) * 10,
                              ) / 10
                            : undefined
                        }
                        min={0.5}
                        max={2048}
                        step={0.5}
                        placeholder="Auto"
                        disabled={disabled}
                        onCommit={(gib) =>
                          handleDemandNumberChange(
                            "memoryMb",
                            gib !== undefined ? Math.round(gib * 1024) : undefined,
                          )
                        }
                      />
                      <span className="font-mono text-[11px] text-quiet">GiB</span>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={`${idPrefix}-dem-disk`} className="text-xs text-soft">
                      Disk / slot
                    </label>
                    <div className="flex items-center gap-1">
                      <NumericField
                        id={`${idPrefix}-dem-disk`}
                        ariaLabel="Disk GiB per experiment slot"
                        value={
                          effectiveParallelism.experimentDemand?.diskMb !== undefined
                            ? Math.round(
                                (effectiveParallelism.experimentDemand.diskMb / 1024) * 10,
                              ) / 10
                            : undefined
                        }
                        min={1}
                        max={4096}
                        step={1}
                        integer
                        placeholder="Auto"
                        disabled={disabled}
                        onCommit={(gib) =>
                          handleDemandNumberChange(
                            "diskMb",
                            gib !== undefined ? Math.round(gib * 1024) : undefined,
                          )
                        }
                      />
                      <span className="font-mono text-[11px] text-quiet">GiB</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </M.Fold>

      {validationError && (
        <M.Callout tone="wrong" className="px-3 py-2">
          <span className="text-xs font-medium text-wrong">{validationError}</span>
        </M.Callout>
      )}
    </section>
  );
}

export const FractionalPoolAllocator = ResourceAllocationPicker;
