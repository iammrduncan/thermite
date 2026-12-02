import type { DeviceInfo, MachineState, ResourceAllocation } from "@thermite/core/machine";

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
