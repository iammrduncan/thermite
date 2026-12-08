import {
  type ComputePoolValidationResult,
  type ControlState,
  type DeviceInfo,
  deviceMatchesPool,
  getAllocationForMachine,
  getMachineAllocations,
  isGpuDevicePool,
  type MachineResourceAllocation,
  type MachineState,
  type ModeRuntimeRequirements,
  type ResourceAllocation,
  type RunMode,
  resolveModeRuntimeRequirements,
  validateComputePoolMatch,
} from "@thermite/core/machine";
import type { CampaignPlugin } from "@thermite/core/plugin";

const CPU_CORES_RE = /\((\d+)\s+cores?\)/i;
const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export type MachineResources = Readonly<{
  cpuCores: number;
  ramBytes: number;
  ramMb: number;
  gpus: readonly DeviceInfo[];
  gpuCount: number;
  gpuVramBytes: number;
  gpuVramMb: number;
}>;

export type ReservedResources = Readonly<{
  cpuCores: number;
  memoryMb: number;
  gpuCount: number;
  gpuMemoryMb: number;
  runCount: number;
}>;

export type RemainingResources = Readonly<{
  cpuCores: number;
  memoryMb: number;
  gpuCount: number;
  gpuMemoryMb: number;
  total: MachineResources;
  reserved: ReservedResources;
}>;

export type RemainingHeadroomCheck = Readonly<{
  ok: boolean;
  reason?: string;
  remaining: RemainingResources;
}>;

function deviceCpuCores(d: DeviceInfo): number {
  if (typeof d.cpuCores === "number" && Number.isFinite(d.cpuCores) && d.cpuCores > 0) {
    return d.cpuCores;
  }
  const m = CPU_CORES_RE.exec(d.name);
  const parsed = m ? Number(m[1]) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function isGpuDevice(d: DeviceInfo): boolean {
  return d.kind !== "cpu" || (d.capabilities?.includes("gpu") ?? false);
}

export function extractMachineResources(devices: readonly DeviceInfo[]): MachineResources {
  let cpuCores = 0;
  let ramBytes = 0;
  let gpuVramBytes = 0;
  const gpus: DeviceInfo[] = [];

  for (const d of devices) {
    if (d.kind === "cpu") {
      cpuCores += deviceCpuCores(d);
      if (
        typeof d.memoryBytes === "number" &&
        Number.isFinite(d.memoryBytes) &&
        d.memoryBytes > 0
      ) {
        ramBytes += d.memoryBytes;
      }
    }
    if (isGpuDevice(d)) {
      gpus.push(d);
      if (
        typeof d.memoryBytes === "number" &&
        Number.isFinite(d.memoryBytes) &&
        d.memoryBytes > 0
      ) {
        gpuVramBytes += d.memoryBytes;
      }
    }
  }

  return {
    cpuCores,
    ramBytes,
    ramMb: ramBytes > 0 ? Math.floor(ramBytes / MIB) : 0,
    gpus,
    gpuCount: gpus.length,
    gpuVramBytes,
    gpuVramMb: gpuVramBytes > 0 ? Math.floor(gpuVramBytes / MIB) : 0,
  };
}

export function getMatchingGpuDevices(
  m: Pick<MachineState, "devices">,
  device: string,
): readonly DeviceInfo[] {
  const { gpus } = extractMachineResources(m.devices);
  if (device.trim().toLowerCase() === "cpu") return gpus;
  return gpus.filter((d) => deviceMatchesPool(d, device));
}

type ResourceSlice = Pick<
  MachineResourceAllocation,
  "cpuCores" | "memoryMb" | "gpuCount" | "gpuMemoryMb" | "deviceIds"
>;

function resolveSliceForMachine(
  machineId: string | undefined,
  resources?: ResourceAllocation | MachineResourceAllocation,
): ResourceSlice | undefined {
  if (!resources) return undefined;
  if (
    ("machines" in resources && resources.machines?.length) ||
    ("pools" in resources && resources.pools?.some((p) => Boolean(p.machineId?.trim())))
  ) {
    if (!machineId) return undefined;
    return getAllocationForMachine(resources as ResourceAllocation, machineId);
  }
  return resources;
}

export function machineMatchesResources(
  m: Pick<MachineState, "devices"> & { readonly machineId?: string },
  device: string,
  resources?: ResourceAllocation | MachineResourceAllocation,
): boolean {
  if (!resources) return true;
  const slice = resolveSliceForMachine(m.machineId, resources);
  if (!slice) return false;
  const gpuPool = isGpuDevicePool(device);
  if (gpuPool && slice.gpuCount === 0) return false;
  if (slice.deviceIds?.length) {
    const byId = new Map(m.devices.map((d) => [d.id, d]));
    for (const did of slice.deviceIds) {
      const dev = byId.get(did);
      if (!dev) return false;
      if (gpuPool && !deviceMatchesPool(dev, device)) return false;
    }
  }
  const cap = extractMachineResources(m.devices);
  if (slice.cpuCores !== undefined && cap.cpuCores < slice.cpuCores) return false;
  if (slice.memoryMb !== undefined && cap.ramMb < slice.memoryMb) return false;

  const needGpuCount = slice.gpuCount !== undefined && slice.gpuCount > 0;
  const needGpuMem = slice.gpuMemoryMb !== undefined;
  if (needGpuCount || needGpuMem) {
    const matchingGpus = getMatchingGpuDevices(m, device);
    const reqCount = needGpuCount ? (slice.gpuCount ?? 1) : 1;
    if (matchingGpus.length < reqCount) return false;
    if (needGpuMem && slice.gpuMemoryMb !== undefined) {
      const topGpus = [...matchingGpus]
        .sort((a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0))
        .slice(0, reqCount);
      const totalVramBytes = topGpus.reduce((sum, d) => sum + (d.memoryBytes ?? 0), 0);
      const availVramMb = Math.floor(totalVramBytes / MIB);
      if (availVramMb < slice.gpuMemoryMb) return false;
    }
  }
  return true;
}

export function computeRemainingResources(
  machine: MachineState,
  state: ControlState,
  excludeRunId?: string,
): RemainingResources {
  const total = extractMachineResources(machine.devices);
  const onlineMachines = Object.values(state.machines).filter((m) => m.status === "online");
  const isSoleOnlineMachine =
    machine.status === "online" &&
    onlineMachines.length === 1 &&
    onlineMachines[0]?.machineId === machine.machineId;

  let reservedCpuCores = 0;
  let reservedMemoryMb = 0;
  let reservedGpuCount = 0;
  let reservedGpuMemoryMb = 0;
  let runCount = 0;

  for (const r of Object.values(state.runs)) {
    if (r.runId === excludeRunId) continue;
    if (
      r.status !== "running" &&
      r.status !== "paused" &&
      r.status !== "bootstrapping" &&
      r.status !== "awaiting_confirmation"
    ) {
      continue;
    }
    const res = r.config.resources;
    if (!res) continue;
    const alloc = getAllocationForMachine(res, machine.machineId);
    const slice =
      alloc ?? (getMachineAllocations(res).length === 0 && isSoleOnlineMachine ? res : undefined);
    if (!slice) continue;

    let reservedAny = false;
    if (
      typeof slice.cpuCores === "number" &&
      Number.isFinite(slice.cpuCores) &&
      slice.cpuCores > 0
    ) {
      reservedCpuCores += slice.cpuCores;
      reservedAny = true;
    }
    if (
      typeof slice.memoryMb === "number" &&
      Number.isFinite(slice.memoryMb) &&
      slice.memoryMb > 0
    ) {
      reservedMemoryMb += slice.memoryMb;
      reservedAny = true;
    }
    if (
      typeof slice.gpuCount === "number" &&
      Number.isFinite(slice.gpuCount) &&
      slice.gpuCount > 0
    ) {
      reservedGpuCount += slice.gpuCount;
      reservedAny = true;
    }
    if (
      typeof slice.gpuMemoryMb === "number" &&
      Number.isFinite(slice.gpuMemoryMb) &&
      slice.gpuMemoryMb > 0
    ) {
      reservedGpuMemoryMb += slice.gpuMemoryMb;
      reservedAny = true;
    }
    if (reservedAny) runCount += 1;
  }

  const roundCpu = (v: number) => Math.max(0, Math.round(v * 1e6) / 1e6);
  return {
    cpuCores: roundCpu(total.cpuCores - reservedCpuCores),
    memoryMb: Math.max(0, total.ramMb - reservedMemoryMb),
    gpuCount: Math.max(0, total.gpuCount - reservedGpuCount),
    gpuMemoryMb: Math.max(0, total.gpuVramMb - reservedGpuMemoryMb),
    total,
    reserved: {
      cpuCores: roundCpu(reservedCpuCores),
      memoryMb: reservedMemoryMb,
      gpuCount: reservedGpuCount,
      gpuMemoryMb: reservedGpuMemoryMb,
      runCount,
    },
  };
}

function formatMb(mb: number): string {
  if (mb <= 0) return "0 MiB";
  if (mb >= 1024) {
    const gib = (mb / 1024).toFixed(1).replace(/\.0$/, "");
    return `${gib} GiB`;
  }
  return `${Math.floor(mb)} MiB`;
}

export function formatRemainingResourcesSummary(remaining: RemainingResources): string {
  const parts: string[] = [];
  if (remaining.total.cpuCores > 0) {
    parts.push(`${remaining.cpuCores}/${remaining.total.cpuCores} CPU cores`);
  }
  if (remaining.total.ramMb > 0) {
    parts.push(`${formatMb(remaining.memoryMb)}/${formatMb(remaining.total.ramMb)} RAM`);
  }
  if (remaining.total.gpuCount > 0) {
    const vram =
      remaining.total.gpuVramMb > 0
        ? ` (${formatMb(remaining.gpuMemoryMb)}/${formatMb(remaining.total.gpuVramMb)} VRAM)`
        : "";
    parts.push(`${remaining.gpuCount}/${remaining.total.gpuCount} GPUs${vram}`);
  }
  return parts.join(", ");
}

export function machineHasRemainingHeadroom(
  machine: MachineState,
  state: ControlState,
  requested?: ResourceAllocation | MachineResourceAllocation,
  excludeRunId?: string,
): RemainingHeadroomCheck {
  const remaining = computeRemainingResources(machine, state, excludeRunId);
  if (!requested) return { ok: true, remaining };
  const slice = resolveSliceForMachine(machine.machineId, requested);
  if (!slice) {
    return {
      ok: false,
      reason: `Machine "${machine.machineId}" is not in the requested allocation.`,
      remaining,
    };
  }

  const deficits: string[] = [];
  if (slice.cpuCores !== undefined && remaining.cpuCores < slice.cpuCores) {
    deficits.push(
      `CPU ${slice.cpuCores} requested, ${remaining.cpuCores} free of ${remaining.total.cpuCores}`,
    );
  }
  if (slice.memoryMb !== undefined && remaining.memoryMb < slice.memoryMb) {
    deficits.push(
      `RAM ${formatMb(slice.memoryMb)} requested, ${formatMb(remaining.memoryMb)} free of ${formatMb(remaining.total.ramMb)}`,
    );
  }
  const needGpuCount = slice.gpuCount !== undefined && slice.gpuCount > 0;
  const needGpuMem = slice.gpuMemoryMb !== undefined && slice.gpuMemoryMb > 0;
  if (needGpuCount || needGpuMem) {
    const reqGpuCount = needGpuCount ? (slice.gpuCount ?? 1) : 1;
    if (remaining.gpuCount < reqGpuCount) {
      deficits.push(
        `GPU ${reqGpuCount} requested, ${remaining.gpuCount} free of ${remaining.total.gpuCount}`,
      );
    }
    if (
      needGpuMem &&
      slice.gpuMemoryMb !== undefined &&
      remaining.gpuMemoryMb < slice.gpuMemoryMb
    ) {
      deficits.push(
        `GPU VRAM ${formatMb(slice.gpuMemoryMb)} requested, ${formatMb(remaining.gpuMemoryMb)} free of ${formatMb(remaining.total.gpuVramMb)}`,
      );
    }
  }

  if (deficits.length > 0) {
    return {
      ok: false,
      reason: deficits.join("; "),
      remaining,
    };
  }
  return { ok: true, remaining };
}

export function formatMemBytes(bytes: number): string {
  if (bytes >= GIB) {
    const gib = (bytes / GIB).toFixed(1).replace(/\.0$/, "");
    return `${gib} GiB`;
  }
  return `${Math.max(1, Math.floor(bytes / MIB))} MiB`;
}

export function formatMachineResourcesSummary(
  machines: readonly Pick<MachineState, "devices">[],
): string {
  let cpuCores = 0;
  let ramBytes = 0;
  let gpuCount = 0;
  let gpuVramBytes = 0;
  for (const m of machines) {
    const r = extractMachineResources(m.devices);
    cpuCores += r.cpuCores;
    ramBytes += r.ramBytes;
    gpuCount += r.gpuCount;
    gpuVramBytes += r.gpuVramBytes;
  }
  const parts: string[] = [];
  if (cpuCores > 0) parts.push(`${cpuCores} CPU ${cpuCores === 1 ? "core" : "cores"}`);
  if (ramBytes > 0) parts.push(`${formatMemBytes(ramBytes)} RAM`);
  if (gpuCount > 0) {
    const vram = gpuVramBytes > 0 ? ` (${formatMemBytes(gpuVramBytes)} VRAM)` : "";
    parts.push(`${gpuCount} ${gpuCount === 1 ? "GPU" : "GPUs"}${vram}`);
  }
  return parts.join(", ");
}

function formatSlice(slice: ResourceSlice & { readonly machineId?: string }): string {
  const parts: string[] = [];
  if (slice.machineId) parts.push(`machine=${slice.machineId}`);
  if (slice.cpuCores !== undefined) parts.push(`cpuCores>=${slice.cpuCores}`);
  if (slice.memoryMb !== undefined) parts.push(`memoryMb>=${slice.memoryMb} MiB`);
  if (slice.gpuCount !== undefined && slice.gpuCount > 0) {
    parts.push(`gpuCount>=${slice.gpuCount}`);
  }
  if (slice.gpuMemoryMb !== undefined) parts.push(`gpuMemoryMb>=${slice.gpuMemoryMb} MiB`);
  if (slice.deviceIds?.length) parts.push(`devices=${slice.deviceIds.join(",")}`);
  return parts.join(", ");
}

export function formatRequestedResources(resources: ResourceAllocation): string {
  if (resources.machines?.length) {
    return resources.machines.map((m) => formatSlice(m)).join("; ");
  }
  return formatSlice(resources);
}

export type ValidateRunComputeOptions = Readonly<{
  checkHeadroom?: boolean;
  requireAttachedMachine?: boolean;
  modeRequirements?: ModeRuntimeRequirements;
  modePlugin?: Pick<CampaignPlugin, "runtimeRequirements"> | null;
}>;

export function validateRunComputeAllocation(
  state: ControlState,
  mode: RunMode,
  device: string,
  resources?: ResourceAllocation,
  excludeRunId?: string,
  opts?: ValidateRunComputeOptions,
): ComputePoolValidationResult {
  const modeReqs = opts?.modeRequirements ?? resolveModeRuntimeRequirements(mode, opts?.modePlugin);
  const checkHeadroom = opts?.checkHeadroom !== false;
  const runs = checkHeadroom
    ? Object.values(state.runs).map((r) => ({
        runId: r.runId,
        status: r.status,
        resources: r.config.resources,
      }))
    : undefined;
  const base = validateComputePoolMatch({
    mode,
    device,
    resources,
    machines: Object.values(state.machines),
    runs,
    excludeRunId,
    requireAttachedMachine: opts?.requireAttachedMachine,
    modeRequirements: modeReqs,
  });
  if (!checkHeadroom || !base.ok || modeReqs.devicePolicy === "none") return base;

  const allocs = getMachineAllocations(resources);
  if (allocs.length === 0) return base;

  const extraErrors: string[] = [];
  for (const alloc of allocs) {
    const m = state.machines[alloc.machineId];
    if (!m) continue;
    const headroom = machineHasRemainingHeadroom(m, state, alloc, excludeRunId);
    if (!headroom.ok && headroom.reason) {
      extraErrors.push(`Not enough free compute on "${alloc.machineId}": ${headroom.reason}.`);
    }
  }
  if (extraErrors.length === 0) return base;
  return {
    ok: false,
    errors: [...base.errors, ...extraErrors],
    warnings: base.warnings,
    matchedMachineIds: base.matchedMachineIds,
  };
}
