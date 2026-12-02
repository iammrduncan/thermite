import type {
  ControlState,
  DeviceInfo,
  MachineState,
  ResourceAllocation,
} from "@thermite/core/machine";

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
  if (device === "cpu") return gpus;
  return gpus.filter((d) => d.kind === device || (d.capabilities?.includes(device) ?? false));
}

export function machineMatchesResources(
  m: Pick<MachineState, "devices">,
  device: string,
  resources?: ResourceAllocation,
): boolean {
  if (!resources) return true;
  const cap = extractMachineResources(m.devices);
  if (resources.cpuCores !== undefined && cap.cpuCores < resources.cpuCores) return false;
  if (resources.memoryMb !== undefined && cap.ramMb < resources.memoryMb) return false;

  const needGpuCount = resources.gpuCount !== undefined && resources.gpuCount > 0;
  const needGpuMem = resources.gpuMemoryMb !== undefined;
  if (needGpuCount || needGpuMem) {
    const matchingGpus = getMatchingGpuDevices(m, device);
    const reqCount = needGpuCount ? (resources.gpuCount ?? 1) : 1;
    if (matchingGpus.length < reqCount) return false;
    if (needGpuMem && resources.gpuMemoryMb !== undefined) {
      const topGpus = [...matchingGpus]
        .sort((a, b) => (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0))
        .slice(0, reqCount);
      const totalVramBytes = topGpus.reduce((sum, d) => sum + (d.memoryBytes ?? 0), 0);
      const availVramMb = Math.floor(totalVramBytes / MIB);
      if (availVramMb < resources.gpuMemoryMb) return false;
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
    if (r.status !== "running" && r.status !== "paused") continue;
    const res = r.config.resources;
    if (!res) continue;
    const pinnedHere = res.machineId === machine.machineId;
    const unpinnedOnSole = !res.machineId && isSoleOnlineMachine;
    if (!pinnedHere && !unpinnedOnSole) continue;

    let reservedAny = false;
    if (typeof res.cpuCores === "number" && Number.isFinite(res.cpuCores) && res.cpuCores > 0) {
      reservedCpuCores += res.cpuCores;
      reservedAny = true;
    }
    if (typeof res.memoryMb === "number" && Number.isFinite(res.memoryMb) && res.memoryMb > 0) {
      reservedMemoryMb += res.memoryMb;
      reservedAny = true;
    }
    if (typeof res.gpuCount === "number" && Number.isFinite(res.gpuCount) && res.gpuCount > 0) {
      reservedGpuCount += res.gpuCount;
      reservedAny = true;
    }
    if (
      typeof res.gpuMemoryMb === "number" &&
      Number.isFinite(res.gpuMemoryMb) &&
      res.gpuMemoryMb > 0
    ) {
      reservedGpuMemoryMb += res.gpuMemoryMb;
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
  requested?: ResourceAllocation,
  excludeRunId?: string,
): RemainingHeadroomCheck {
  const remaining = computeRemainingResources(machine, state, excludeRunId);
  if (!requested) return { ok: true, remaining };

  const deficits: string[] = [];
  if (requested.cpuCores !== undefined && remaining.cpuCores < requested.cpuCores) {
    deficits.push(
      `CPU ${requested.cpuCores} requested, ${remaining.cpuCores} free of ${remaining.total.cpuCores}`,
    );
  }
  if (requested.memoryMb !== undefined && remaining.memoryMb < requested.memoryMb) {
    deficits.push(
      `RAM ${formatMb(requested.memoryMb)} requested, ${formatMb(remaining.memoryMb)} free of ${formatMb(remaining.total.ramMb)}`,
    );
  }
  const needGpuCount = requested.gpuCount !== undefined && requested.gpuCount > 0;
  const needGpuMem = requested.gpuMemoryMb !== undefined && requested.gpuMemoryMb > 0;
  if (needGpuCount || needGpuMem) {
    const reqGpuCount = needGpuCount ? (requested.gpuCount ?? 1) : 1;
    if (remaining.gpuCount < reqGpuCount) {
      deficits.push(
        `GPU ${reqGpuCount} requested, ${remaining.gpuCount} free of ${remaining.total.gpuCount}`,
      );
    }
    if (
      needGpuMem &&
      requested.gpuMemoryMb !== undefined &&
      remaining.gpuMemoryMb < requested.gpuMemoryMb
    ) {
      deficits.push(
        `GPU VRAM ${formatMb(requested.gpuMemoryMb)} requested, ${formatMb(remaining.gpuMemoryMb)} free of ${formatMb(remaining.total.gpuVramMb)}`,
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

export function formatRequestedResources(resources: ResourceAllocation): string {
  const parts: string[] = [];
  if (resources.machineId) parts.push(`machine=${resources.machineId}`);
  if (resources.cpuCores !== undefined) parts.push(`cpuCores>=${resources.cpuCores}`);
  if (resources.memoryMb !== undefined) parts.push(`memoryMb>=${resources.memoryMb} MiB`);
  if (resources.gpuCount !== undefined && resources.gpuCount > 0) {
    parts.push(`gpuCount>=${resources.gpuCount}`);
  }
  if (resources.gpuMemoryMb !== undefined) parts.push(`gpuMemoryMb>=${resources.gpuMemoryMb} MiB`);
  return parts.join(", ");
}
