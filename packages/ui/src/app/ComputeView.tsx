import * as M from "@iammrduncan/magnesium/parts";
import * as P from "@iammrduncan/magnesium/primitives";
import type { ThermiteClient } from "@thermite/core/client";
import {
  CheckIcon,
  CopyIcon,
  EyeIcon,
  HelpCircleIcon,
  MoreHorizontalIcon,
  PauseCircleIcon,
  PlayCircleIcon,
  PlusIcon,
  PowerOffIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { Thermy } from "../brand/index.ts";
import * as Api from "./api.ts";
import { formatCpuTopologyCompact, getMachineCpuTopology } from "./cpu-topology.ts";
import { LocalRunnerCard } from "./LocalRunnerCard.tsx";
import { goPluginHash, PluginErrorBoundary, usePluginSlots } from "./plugin-bridge.ts";
import { FieldInput, useAsync, useForm } from "./ui.tsx";

const REVERIFY_POLL_MS = 1500;
const REVERIFY_TIMEOUT_MS = 10_000;

type ComputeFilter = "all" | "cuda" | "mlx" | "cpu";
type JoinPlatform = "linux" | "macos" | "cli";
type JoinWall = "container" | "host";

const PLATFORM_OPTIONS = [
  { value: "linux", label: "Linux (systemd)" },
  { value: "macos", label: "macOS MLX (launchd)" },
  { value: "cli", label: "CLI Join" },
] as const;

const WALL_DIAG_COMMANDS = [
  {
    label: "runner service status",
    cmd: "sudo systemctl status thermite-runner.service",
  },
  {
    label: "runner service logs",
    cmd: "sudo journalctl -u thermite-runner.service -n 40 --no-pager",
  },
  {
    label: "control and bus logs",
    cmd: "sudo thermite logs --tail 40 control nats",
  },
] as const;

type ReverifyPoll = Readonly<{
  prevWallPassed: boolean;
  prevWallDetail: string | undefined;
  prevWallProofDigest: string | undefined;
  prevStatus: string;
  deadline: number;
  tick: number;
}>;

type PoolAllocationSummary = Readonly<{
  reserved: string;
  available: string;
  runCount: number;
}>;

export function matchesPoolFilter(m: Api.MachineSummary, filter: ComputeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "cuda") {
    return m.devices.some(
      (d) =>
        d.kind.toLowerCase() === "cuda" || Boolean(d.capabilities?.some((c) => /cuda/i.test(c))),
    );
  }
  if (filter === "mlx") {
    return m.devices.some((d) => {
      const k = d.kind.toLowerCase();
      if (k === "cuda") return false;
      return (
        k === "metal" || k === "mlx" || Boolean(d.capabilities?.some((c) => /metal|mlx/i.test(c)))
      );
    });
  }
  return m.devices.some((d) => d.kind.toLowerCase() === "cpu");
}

function matchesSearch(m: Api.MachineSummary, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (m.name.toLowerCase().includes(q)) return true;
  if (m.machineId.toLowerCase().includes(q)) return true;
  if (m.wallPlugin.toLowerCase().includes(q)) return true;
  if (m.transport?.toLowerCase().includes(q)) return true;
  if (m.runnerVersion?.toLowerCase().includes(q)) return true;
  return m.devices.some(
    (d) =>
      d.name.toLowerCase().includes(q) ||
      d.kind.toLowerCase().includes(q) ||
      Boolean(d.capabilities?.some((c) => c.toLowerCase().includes(q))),
  );
}

const DEFAULT_JOIN_SCRIPT_URL = "https://usethermite.com/join.sh";

function quoteShellArg(raw: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(raw)) return raw;
  return `'${raw.replaceAll("'", "'\\''")}'`;
}

function buildJoinCommand(
  platform: JoinPlatform,
  origin: string,
  token: string,
  wall: JoinWall,
  label: string,
  install?: { joinScriptUrl?: string; appTarballUrl?: string },
): string {
  const safeName = label.trim() ? ` --name ${quoteShellArg(label.trim())}` : "";
  const joinUrl = install?.joinScriptUrl?.trim() || DEFAULT_JOIN_SCRIPT_URL;
  const tarEnv = install?.appTarballUrl?.trim()
    ? `THERMITE_APP_TARBALL_URL=${install.appTarballUrl.trim()} `
    : "";
  if (platform === "linux") {
    return `curl -fsSL ${joinUrl} | sudo ${tarEnv}sh -s -- ${origin} --token ${token} --wall ${wall}${safeName}`;
  }
  if (platform === "macos") {
    return `curl -fsSL ${joinUrl} | ${tarEnv}sh -s -- ${origin} --token ${token} --wall host${safeName}`;
  }
  return `thermite join ${origin} --token ${token}${safeName}`;
}

function summarizePoolAllocation(
  openRuns: readonly Api.RunSummary[],
  pool: Api.MachineResourceSummary,
): PoolAllocationSummary | null {
  let cpuCores = 0;
  let memoryMb = 0;
  let gpuCount = 0;
  let gpuMemoryMb = 0;
  let runCount = 0;

  for (const r of openRuns) {
    const res = r.resources;
    if (!res) continue;
    let claimed = false;
    if (res.pools && res.pools.length > 0) {
      for (const p of res.pools) {
        if (typeof p.cpuCores === "number" && Number.isFinite(p.cpuCores) && p.cpuCores > 0) {
          cpuCores += p.cpuCores;
          claimed = true;
        }
        if (typeof p.memoryMb === "number" && Number.isFinite(p.memoryMb) && p.memoryMb > 0) {
          memoryMb += p.memoryMb;
          claimed = true;
        }
        if (p.devices?.length) {
          for (const d of p.devices) {
            const share =
              d.gpuMilliShare !== undefined ? d.gpuMilliShare / 1000 : (d.gpuShare ?? 1);
            if (Number.isFinite(share) && share > 0) {
              gpuCount += share;
              claimed = true;
            }
            if (
              typeof d.gpuMemoryMb === "number" &&
              Number.isFinite(d.gpuMemoryMb) &&
              d.gpuMemoryMb > 0
            ) {
              gpuMemoryMb += d.gpuMemoryMb;
              claimed = true;
            }
          }
        } else if (
          typeof p.gpuShare === "number" &&
          Number.isFinite(p.gpuShare) &&
          p.gpuShare > 0
        ) {
          gpuCount += p.gpuShare;
          claimed = true;
        }
        if (
          typeof p.gpuMemoryMb === "number" &&
          Number.isFinite(p.gpuMemoryMb) &&
          p.gpuMemoryMb > 0
        ) {
          gpuMemoryMb += p.gpuMemoryMb;
          claimed = true;
        }
      }
      if (claimed) runCount += 1;
      continue;
    }
    const slices = res.machines && res.machines.length > 0 ? res.machines : [res];
    for (const s of slices) {
      if (typeof s.cpuCores === "number" && Number.isFinite(s.cpuCores) && s.cpuCores > 0) {
        cpuCores += s.cpuCores;
        claimed = true;
      }
      if (typeof s.memoryMb === "number" && Number.isFinite(s.memoryMb) && s.memoryMb > 0) {
        memoryMb += s.memoryMb;
        claimed = true;
      }
      if (typeof s.gpuCount === "number" && Number.isFinite(s.gpuCount) && s.gpuCount > 0) {
        gpuCount += s.gpuCount;
        claimed = true;
      }
      if (
        typeof s.gpuMemoryMb === "number" &&
        Number.isFinite(s.gpuMemoryMb) &&
        s.gpuMemoryMb > 0
      ) {
        gpuMemoryMb += s.gpuMemoryMb;
        claimed = true;
      }
    }
    if (claimed) runCount += 1;
  }

  if (runCount === 0) return null;

  const reserved = Api.formatResourceAllocation({
    ...(cpuCores > 0 ? { cpuCores } : {}),
    ...(memoryMb > 0 ? { memoryMb } : {}),
    ...(gpuCount > 0 ? { gpuCount } : {}),
    ...(gpuMemoryMb > 0 ? { gpuMemoryMb } : {}),
  });
  if (!reserved) return null;

  const availParts: string[] = [];
  if (pool.cpuCores > 0) {
    const availCores = Math.max(0, pool.cpuCores - cpuCores);
    const fmtCores = Number.isInteger(availCores) ? availCores : Number(availCores.toFixed(1));
    availParts.push(`${fmtCores} ${fmtCores === 1 ? "CPU core" : "CPU cores"}`);
  }
  if (pool.ramBytes > 0) {
    const poolRamMb = Math.floor(pool.ramBytes / 1024 ** 2);
    const availRamMb = Math.max(0, poolRamMb - memoryMb);
    availParts.push(`${availRamMb > 0 ? Api.formatMemoryMb(availRamMb) : "0 MiB"} RAM`);
  }
  if (pool.gpus.length > 0) {
    const availGpus = Math.max(0, pool.gpus.length - gpuCount);
    const base = `${availGpus} ${availGpus === 1 ? "GPU" : "GPUs"}`;
    if (pool.totalGpuVramBytes > 0) {
      const poolVramMb = Math.floor(pool.totalGpuVramBytes / 1024 ** 2);
      const availVramMb = Math.max(0, poolVramMb - gpuMemoryMb);
      const vramLabel = availVramMb > 0 ? Api.formatMemoryMb(availVramMb) : "0 MiB";
      availParts.push(`${base} (${vramLabel} VRAM)`);
    } else {
      availParts.push(base);
    }
  }

  return { reserved, available: availParts.join(" · "), runCount };
}

export function proofDigestPrefix(digest: string): string {
  const limit = digest.startsWith("sha256:") ? 19 : 12;
  return digest.length > limit ? `${digest.slice(0, limit)}…` : digest;
}

const TRAILING_CORES_RE = /\s*\(\d+\s+cores?\)\s*$/i;

export function formatMachineStatusLabel(status: string): string {
  if (!status) return "Unknown";
  return status.charAt(0).toUpperCase() + status.slice(1);
}

export function formatBytesOrZero(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MiB";
  return Api.formatBytes(bytes) || "0 MiB";
}

export function formatDeviceModelName(device: Api.DeviceInfo, stripTrailingCores: boolean): string {
  const raw = device.name.trim();
  if (!stripTrailingCores) return raw;
  const cleaned = raw.replace(TRAILING_CORES_RE, "").trim();
  return cleaned || raw;
}

export function formatDeviceMemorySpec(
  usedBytes: number | undefined,
  totalBytes: number | undefined,
  isGpu: boolean,
): string {
  const unitTag = isGpu ? " VRAM" : "";
  if (usedBytes !== undefined && Number.isFinite(usedBytes) && usedBytes >= 0) {
    if (totalBytes && totalBytes > 0) {
      if (usedBytes >= 1024 ** 3 && totalBytes >= 1024 ** 3) {
        return `${(usedBytes / 1024 ** 3).toFixed(1)} / ${(totalBytes / 1024 ** 3).toFixed(1)} GiB${unitTag} used`;
      }
      return `${formatBytesOrZero(usedBytes)} / ${Api.formatBytes(totalBytes)}${unitTag} used`;
    }
    if (usedBytes > 0) {
      return `${Api.formatBytes(usedBytes)}${unitTag} used`;
    }
  }
  if (totalBytes && totalBytes > 0) {
    return `${Api.formatBytes(totalBytes)}${isGpu ? " VRAM" : " RAM"}`;
  }
  return "";
}

export function formatDeviceCapabilities(device: Api.DeviceInfo): string {
  if (!device.capabilities?.length) return "";
  const kindLower = device.kind.toLowerCase();
  const filtered = device.capabilities.filter((cap) => {
    const c = cap.toLowerCase();
    return c !== kindLower && !(kindLower !== "cpu" && c === "gpu");
  });
  return filtered.join(" · ");
}

export type MachineDeviceTelemetry = NonNullable<Api.MachineSummary["telemetry"]>[number];

export type DeviceIsolationBadge = Readonly<{
  mode: Api.GpuIsolationMode;
  label: "MIG" | "MPS" | "Exclusive" | "UNISOLATED_GPU_SHARE";
  tone: M.Tone;
  title: string;
}>;

export function sliceBadgeToneClass(tone: M.Tone): string {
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

export function getDeviceIsolationBadge(
  device: Api.DeviceInfo,
  telemetry?: MachineDeviceTelemetry,
): DeviceIsolationBadge | null {
  const isGpu =
    device.kind.toLowerCase() !== "cpu" || Boolean(device.capabilities?.includes("gpu"));
  const caps = device.fractionalCapabilities;
  const activeMode = telemetry?.isolationMode;

  if (activeMode === "mig") {
    return { mode: "mig", label: "MIG", tone: "good", title: "Hardware MIG isolation" };
  }
  if (activeMode === "mps_soft") {
    return {
      mode: "mps_soft",
      label: "MPS",
      tone: "working",
      title: caps?.notice ?? "NVIDIA MPS soft SM/VRAM cap (shared fault domain)",
    };
  }
  if (activeMode === "unisolated_time_slice") {
    return {
      mode: "unisolated_time_slice",
      label: "UNISOLATED_GPU_SHARE",
      tone: "needs",
      title:
        caps?.notice ??
        "UNISOLATED_GPU_SHARE: cooperative time-slicing only; zero hardware VRAM/SM enforcement",
    };
  }
  if (activeMode === "exclusive") {
    return {
      mode: "exclusive",
      label: "Exclusive",
      tone: "good",
      title: "Whole-device exclusive mode",
    };
  }
  if (caps) {
    if (caps.migInstance || caps.modes.includes("mig")) {
      return { mode: "mig", label: "MIG", tone: "good", title: "Hardware MIG partition" };
    }
    if (caps.supported && caps.modes.includes("mps_soft")) {
      return {
        mode: "mps_soft",
        label: "MPS",
        tone: "working",
        title: caps.notice ?? "NVIDIA MPS fractional sharing probed",
      };
    }
    if (caps.supported && caps.modes.includes("unisolated_time_slice")) {
      return {
        mode: "unisolated_time_slice",
        label: "UNISOLATED_GPU_SHARE",
        tone: "needs",
        title:
          caps.notice ??
          "UNISOLATED_GPU_SHARE: cooperative time-slicing only; zero hardware VRAM/SM enforcement",
      };
    }
    return {
      mode: "exclusive",
      label: "Exclusive",
      tone: "none",
      title: "Whole-device exclusive mode",
    };
  }
  if (isGpu) {
    return {
      mode: "exclusive",
      label: "Exclusive",
      tone: "none",
      title: "Whole-device exclusive (no fractional capabilities probed)",
    };
  }
  return null;
}

export function formatDeviceSliceLedger(
  device: Api.DeviceInfo,
  telemetry?: MachineDeviceTelemetry,
): string {
  const parts: string[] = [];
  if (
    telemetry?.allocatedMilliShare !== undefined &&
    Number.isFinite(telemetry.allocatedMilliShare)
  ) {
    parts.push(`${Math.round(telemetry.allocatedMilliShare)}/1000m`);
  } else if (device.fractionalCapabilities?.supported) {
    parts.push("0/1000m");
  }
  if (
    telemetry?.activeSlots !== undefined &&
    Number.isFinite(telemetry.activeSlots) &&
    telemetry.activeSlots > 0
  ) {
    const slots = Math.round(telemetry.activeSlots);
    parts.push(`${slots} ${slots === 1 ? "slot" : "slots"}`);
  }
  return parts.join(" · ");
}

export function formatDeviceFreeMemory(telemetry?: MachineDeviceTelemetry): string {
  if (
    telemetry?.memoryFreeBytes !== undefined &&
    Number.isFinite(telemetry.memoryFreeBytes) &&
    telemetry.memoryFreeBytes > 0
  ) {
    const fmt = Api.formatBytes(telemetry.memoryFreeBytes);
    return fmt ? `${fmt} free` : "";
  }
  return "";
}

export type MachineSliceLedgerSummary = Readonly<{
  badges: readonly DeviceIsolationBadge[];
  allocatedMilli: number;
  totalMilli: number;
  activeSlots: number;
  freeBytes: number;
  migChildCount: number;
  hasSliceInfo: boolean;
}>;

export function summarizeMachineSliceLedger(
  machine: Pick<Api.MachineSummary, "devices" | "telemetry">,
): MachineSliceLedgerSummary {
  const badges: DeviceIsolationBadge[] = [];
  const seenLabels = new Set<string>();
  let allocatedMilli = 0;
  let totalMilli = 0;
  let activeSlots = 0;
  let freeBytes = 0;
  let migChildCount = 0;
  let hasFractionalOrTelemetry = false;

  for (const d of machine.devices) {
    const tel = machine.telemetry?.find((t) => t.id === d.id);
    const isGpu = d.kind.toLowerCase() !== "cpu" || Boolean(d.capabilities?.includes("gpu"));
    if (d.parentDeviceId) {
      migChildCount += 1;
      hasFractionalOrTelemetry = true;
    }
    if (d.fractionalCapabilities) hasFractionalOrTelemetry = true;
    if (
      tel?.allocatedMilliShare !== undefined ||
      tel?.activeSlots !== undefined ||
      tel?.isolationMode !== undefined ||
      tel?.memoryFreeBytes !== undefined
    ) {
      hasFractionalOrTelemetry = true;
    }
    if (isGpu || d.fractionalCapabilities || tel?.allocatedMilliShare !== undefined) {
      totalMilli += Api.WHOLE_GPU_MILLI_SHARE;
      if (tel?.allocatedMilliShare !== undefined && Number.isFinite(tel.allocatedMilliShare)) {
        allocatedMilli += Math.round(tel.allocatedMilliShare);
      }
      if (tel?.activeSlots !== undefined && Number.isFinite(tel.activeSlots)) {
        activeSlots += Math.round(tel.activeSlots);
      }
      if (tel?.memoryFreeBytes !== undefined && Number.isFinite(tel.memoryFreeBytes)) {
        freeBytes += tel.memoryFreeBytes;
      }
      const badge = getDeviceIsolationBadge(d, tel);
      if (badge && !seenLabels.has(badge.label)) {
        seenLabels.add(badge.label);
        badges.push(badge);
      }
    }
  }

  return {
    badges,
    allocatedMilli,
    totalMilli,
    activeSlots,
    freeBytes,
    migChildCount,
    hasSliceInfo: hasFractionalOrTelemetry || badges.length > 0,
  };
}

export function matchDeviceProbe(
  device: Api.DeviceInfo,
  probes?: readonly Api.MachineDeviceProbe[],
): Api.MachineDeviceProbe | undefined {
  if (!probes?.length) return undefined;
  const kind = device.kind.toLowerCase();
  const normalized = kind === "mps" || kind === "mlx" ? "metal" : kind;
  return probes.find((p) => {
    const pid = p.devicePluginId.toLowerCase();
    return pid === normalized || pid === `device-${normalized}` || pid.endsWith(`-${normalized}`);
  });
}

export function formatDeviceProbeSummary(probe: Api.MachineDeviceProbe): string {
  const entries = Object.entries(probe.probes ?? {});
  if (probe.ok) {
    if (entries.length > 0) {
      return entries
        .slice(0, 3)
        .map(([k, v]) => (v === "ok" || v === "ready" ? `${k} ready` : `${k}: ${v}`))
        .join(" · ");
    }
    return probe.detail?.trim() || "Ready";
  }
  return (
    probe.detail?.trim() ||
    entries
      .filter(([, v]) => v !== "ok" && v !== "ready")
      .map(([k, v]) => `${k}: ${v}`)
      .join(" · ") ||
    "Probe failed"
  );
}

const FIX_CMD_RE =
  /['`]((?:sudo\s+)?(?:nvidia-ctk|apt-get|dnf|pacman|usermod|systemctl|podman|thermite)\s+[^'`\n]+)['`]/;

export function extractRemediationCommand(
  machine: Api.MachineSummary,
  failingProbes: readonly Api.MachineDeviceProbe[],
): string | null {
  const candidates = [
    machine.degradedReason,
    machine.wallDetail,
    ...failingProbes.map((p) => p.detail),
    ...failingProbes.flatMap((p) => Object.values(p.probes ?? {})),
  ];
  for (const text of candidates) {
    if (!text) continue;
    const m = FIX_CMD_RE.exec(text);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

export function summarizeMachineDevicesInline(
  devices: readonly Api.DeviceInfo[],
  cpuDeviceCount: number,
  totalCpuCores: number,
): readonly { key: string; label: string; kind: string; count: number }[] {
  const groups: { key: string; label: string; kind: string; count: number }[] = [];
  const byKey = new Map<string, { key: string; label: string; kind: string; count: number }>();
  for (const d of devices) {
    const isGpu = d.kind.toLowerCase() !== "cpu" || Boolean(d.capabilities?.includes("gpu"));
    const stripTrailingCores = !isGpu && cpuDeviceCount === 1 && totalCpuCores > 0;
    const modelName = formatDeviceModelName(d, stripTrailingCores);
    const kind = d.kind.toUpperCase();
    const key = `${kind}:${modelName}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      const entry = { key, label: modelName, kind, count: 1 };
      byKey.set(key, entry);
      groups.push(entry);
    }
  }
  groups.sort((a, b) => Number(a.kind === "CPU") - Number(b.kind === "CPU"));
  return groups;
}

export function isMachineDegraded(machine: Api.MachineSummary): boolean {
  if (machine.status === "retired") return false;
  if (machine.degraded) return true;
  const failingProbes = (machine.deviceProbes ?? []).filter((p) => !p.ok);
  return (
    failingProbes.length > 0 ||
    (!machine.wallPassed && Boolean(machine.wallDetail || machine.lastHeartbeatAt))
  );
}

export type MachineDrainToggleAction = "machines.drain" | "machines.undrain" | null;

export function getMachineDrainToggleAction(
  machine: Pick<Api.MachineSummary, "status">,
): MachineDrainToggleAction {
  if (machine.status === "retired") return null;
  return machine.status === "draining" ? "machines.undrain" : "machines.drain";
}

export function getMachineAbnormalStatus(
  machine: Api.MachineSummary,
  degraded: boolean,
): { label: string; tone: M.Tone } | null {
  if (degraded) return { label: "Degraded", tone: "wrong" };
  if (machine.status === "draining") return { label: "Draining", tone: "needs" };
  if (machine.status === "offline") return { label: "Offline", tone: "wrong" };
  if (machine.status === "retired") return { label: "Retired", tone: "none" };
  if (machine.status === "online" && !machine.wallPassed) {
    return { label: "Unverified", tone: "needs" };
  }
  return null;
}

export function formatHardwareSummary(
  devices: readonly Api.DeviceInfo[],
  cpuDeviceCount: number,
  totalCpuCores: number,
): string {
  const groups = summarizeMachineDevicesInline(devices, cpuDeviceCount, totalCpuCores);
  return groups
    .map((g) => `${g.count > 1 ? `${g.count}× ` : ""}${g.label} (${g.kind})`)
    .join(" · ");
}

export function formatMachineCapacityLines(
  summary: Api.MachineResourceSummary,
  machine?: Api.MachineSummary,
): {
  primary: string;
  secondary: string;
} {
  const primaryParts: string[] = [];
  if (summary.cpuCores > 0) {
    primaryParts.push(`${summary.cpuCores} ${summary.cpuCores === 1 ? "core" : "cores"}`);
  }
  if (summary.ramBytes > 0) {
    primaryParts.push(Api.formatBytes(summary.ramBytes));
  }
  let secondary = "";
  const topo = machine ? getMachineCpuTopology(machine) : undefined;
  if (summary.gpus.length > 0) {
    const gpuLabel = `${summary.gpus.length} ${summary.gpus.length === 1 ? "GPU" : "GPUs"}`;
    const vram =
      summary.totalGpuVramBytes > 0
        ? Api.formatMemoryMb(summary.totalGpuVramBytes / 1024 ** 2)
        : "";
    secondary = vram ? `${gpuLabel} · ${vram} VRAM` : gpuLabel;
  } else if (topo) {
    secondary = formatCpuTopologyCompact(topo);
  } else if (summary.cpuCores > 0) {
    secondary = "CPU only";
  }
  return { primary: primaryParts.join(" · "), secondary };
}

export function formatRuntimeSubline(machine: Api.MachineSummary): string {
  const engine =
    machine.runtimeCapabilities?.containerEngine &&
    machine.runtimeCapabilities.containerEngine !== "none"
      ? machine.runtimeCapabilities.containerEngine
      : "";
  const parts = [engine, machine.transport ?? ""].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : machine.wallVersion;
}

export function formatCacheSummary(caps?: Api.MachineRuntimeCapabilities): string {
  if (!caps) return "";
  const used =
    typeof caps.cacheUsedBytes === "number" && Number.isFinite(caps.cacheUsedBytes)
      ? formatBytesOrZero(caps.cacheUsedBytes)
      : "";
  const limit =
    typeof caps.cacheLimitBytes === "number" &&
    Number.isFinite(caps.cacheLimitBytes) &&
    caps.cacheLimitBytes > 0
      ? Api.formatBytes(caps.cacheLimitBytes)
      : "";
  if (used && limit) return `${used} / ${limit}`;
  if (used) return used;
  if (limit) return `0 MiB / ${limit}`;
  return "";
}

export type MachineConfirmAction = "machines.drain" | "machines.retire" | "machines.delete";
export type AddMachineModalMode = "plugin" | "direct" | "local";

export function shouldShowLocalAttachStrip(opts: {
  readonly localHostAvailable: boolean;
  readonly attachedLocal: boolean;
  readonly localLimitsOpen: boolean;
  readonly addLocalModalOpen?: boolean;
  readonly localPending: boolean;
  readonly machineCount: number;
}): boolean {
  return Boolean(
    opts.localHostAvailable &&
      !opts.localLimitsOpen &&
      !opts.addLocalModalOpen &&
      (opts.localPending || (!opts.attachedLocal && opts.machineCount === 0)),
  );
}

export function buildAddMachineModes(opts: {
  readonly pluginLabel?: string;
  readonly hasPluginSlots: boolean;
  readonly canAttachLocal: boolean;
}): readonly { value: AddMachineModalMode; label: string }[] {
  const out: { value: AddMachineModalMode; label: string }[] = [];
  if (opts.hasPluginSlots) {
    out.push({ value: "plugin", label: opts.pluginLabel ?? "P2P Pairing" });
  }
  out.push({ value: "direct", label: "Direct token" });
  if (opts.canAttachLocal) {
    out.push({ value: "local", label: "This machine" });
  }
  return out;
}

export function machineLifecycleConfirmCopy(
  machine: Api.MachineSummary,
  action: MachineConfirmAction,
): { title: string; text: string; keep: string; lose: string } {
  if (action === "machines.delete") {
    return {
      title: `Delete ${machine.name}?`,
      text: `Permanently removes retired machine ${machine.name} from Compute. Past run, attempt, event, and log history is preserved.`,
      keep: "Keep record",
      lose: "Delete machine",
    };
  }
  const activeJobs = machine.activeJobs?.length ?? 0;
  if (action === "machines.retire") {
    return {
      title: `Retire ${machine.name}?`,
      text:
        activeJobs > 0
          ? `Retiring permanently revokes ${machine.name}'s NATS credentials while ${activeJobs} active ${activeJobs === 1 ? "job is" : "jobs are"} running. To reconnect later, mint a new join token.`
          : `Retiring permanently revokes ${machine.name}'s NATS credentials and removes it from the compute pool. To reconnect later, mint a new join token.`,
      keep: "Keep machine",
      lose: "Retire machine",
    };
  }
  return {
    title: `Drain ${machine.name}?`,
    text:
      activeJobs > 0
        ? `Draining stops new jobs from scheduling on ${machine.name} while letting its ${activeJobs} active ${activeJobs === 1 ? "job" : "jobs"} finish.`
        : `Draining marks ${machine.name} unavailable for new runs until you undrain it.`,
    keep: "Cancel",
    lose: "Drain machine",
  };
}

export function MachineDegradedCallout({
  machine,
  failingProbes,
  busy,
  copied,
  onCopyFix,
  onReverify,
  reverifyLabel,
  testId,
  reverifyTestId,
}: {
  machine: Api.MachineSummary;
  failingProbes: readonly Api.MachineDeviceProbe[];
  busy: boolean;
  copied: boolean;
  onCopyFix: (cmd: string) => void;
  onReverify: () => void;
  reverifyLabel: string;
  testId?: string;
  reverifyTestId?: string;
}) {
  const fixCmd = extractRemediationCommand(machine, failingProbes);
  const crashStreak = machine.infraCrashStreak ?? 0;
  const eyebrow =
    failingProbes.length > 0
      ? `${failingProbes.length} device ${failingProbes.length === 1 ? "probe" : "probes"} failed`
      : machine.degraded
        ? crashStreak > 0
          ? `Machine degraded (${crashStreak} consecutive infra ${crashStreak === 1 ? "crash" : "crashes"})`
          : "Machine degraded"
        : "Wall verification failed";
  const showWallDetail = Boolean(
    !machine.wallPassed && machine.wallDetail && machine.wallDetail !== machine.degradedReason,
  );
  const showFallback = Boolean(
    machine.degraded && !machine.degradedReason && !showWallDetail && failingProbes.length === 0,
  );
  return (
    <M.Callout
      tone="wrong"
      data-testid={testId}
      eyebrow={eyebrow}
      action={
        <div className="flex flex-wrap items-center gap-1.5">
          {fixCmd && (
            <P.Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => onCopyFix(fixCmd)}
              className="h-7 gap-1 px-2 text-xs"
            >
              {copied ? (
                <>
                  <CheckIcon className="size-3 text-good" aria-hidden="true" />
                  Copied
                </>
              ) : (
                <>
                  <CopyIcon className="size-3" aria-hidden="true" />
                  Copy fix cmd
                </>
              )}
            </P.Button>
          )}
          <P.Button
            type="button"
            size="xs"
            variant="outline"
            data-testid={reverifyTestId}
            disabled={busy}
            onClick={onReverify}
            className="h-7 gap-1 px-2.5 text-xs"
          >
            <RefreshCwIcon className={busy ? "size-3 animate-spin" : "size-3"} aria-hidden="true" />
            {busy ? "Reverifying…" : reverifyLabel}
          </P.Button>
        </div>
      }
    >
      <div className="flex flex-col gap-1 text-xs text-wrong">
        {machine.degradedReason && (
          <div data-testid="machine-degraded-reason">{machine.degradedReason}</div>
        )}
        {showWallDetail && <div>{machine.wallDetail}</div>}
        {failingProbes.map((p) => (
          <div key={p.devicePluginId}>
            <strong className="font-mono font-semibold">{p.devicePluginId}:</strong>{" "}
            {formatDeviceProbeSummary(p)}
          </div>
        ))}
        {showFallback && (
          <div>
            Machine quarantined after repeated infrastructure failures. Run Reverify to restore
            scheduling.
          </div>
        )}
      </div>
    </M.Callout>
  );
}

export function WallStatusPopover({
  machine,
  onRefresh,
  iconVariant = "help",
}: {
  machine: Api.MachineSummary;
  onRefresh: () => Promise<unknown>;
  /** Render a semantic shield trigger (Compute list) or quiet help icon (Machine detail KPI). */
  iconVariant?: "shield" | "help";
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [note, setNote] = useState("");
  const [poll, setPoll] = useState<ReverifyPoll | null>(null);
  const [copiedCmd, setCopiedCmd] = useState("");

  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!poll) return;
    const updated =
      machine.wallPassed !== poll.prevWallPassed ||
      machine.wallDetail !== poll.prevWallDetail ||
      machine.wallProofDigest !== poll.prevWallProofDigest ||
      machine.status !== poll.prevStatus;
    if (updated) {
      setPoll(null);
      setNote(machine.wallPassed ? "Wall verified." : "Wall status updated.");
      return;
    }
    const remaining = poll.deadline - Date.now();
    if (remaining <= 0) {
      setPoll(null);
      setNote("Verification requested. Refresh shortly if still running.");
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(
      () => {
        void Promise.resolve(onRefreshRef.current())
          .catch(() => {
            // Ignore transient refresh failures while polling for wall re-verification; next tick retries.
          })
          .finally(() => {
            if (!cancelled) setPoll((p) => (p ? { ...p, tick: p.tick + 1 } : null));
          });
      },
      Math.min(REVERIFY_POLL_MS, remaining),
    );
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [poll, machine.wallPassed, machine.wallDetail, machine.wallProofDigest, machine.status]);

  const onReverify = () => {
    if (busy || poll || machine.status === "retired") return;
    setBusy(true);
    setErr("");
    setNote("");
    const snapshot = {
      prevWallPassed: machine.wallPassed,
      prevWallDetail: machine.wallDetail,
      prevWallProofDigest: machine.wallProofDigest,
      prevStatus: machine.status,
    };
    void Api.reverifyMachine(machine.machineId)
      .then(
        () => {
          setPoll({ ...snapshot, deadline: Date.now() + REVERIFY_TIMEOUT_MS, tick: 0 });
        },
        (e) => setErr(Api.errMsg(e)),
      )
      .finally(() => setBusy(false));
  };

  const onCopy = (cmd: string) => {
    void M.copyText(cmd).then((ok) => {
      if (!ok) return;
      setCopiedCmd(cmd);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedCmd(""), 2000);
    });
  };

  const heartbeatAge = Api.formatRelativeAge(machine.lastHeartbeatAt);
  const requesting = busy || Boolean(poll);
  const degraded = isMachineDegraded(machine);

  return (
    <P.Popover>
      <P.PopoverTrigger asChild>
        <P.Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-row-action="wall"
          aria-label={
            machine.wallPassed
              ? "Wall verified — view proof and diagnostics"
              : "Wall verification status and diagnostics"
          }
          onClick={(e) => e.stopPropagation()}
          className="size-6 rounded-xs text-quiet hover:text-foreground"
        >
          {iconVariant === "shield" ? (
            degraded ? (
              <ShieldAlertIcon className="size-3.5 text-wrong" aria-hidden="true" />
            ) : machine.wallPassed ? (
              <ShieldCheckIcon className="size-3.5 text-good" aria-hidden="true" />
            ) : (
              <ShieldAlertIcon className="size-3.5 text-needs" aria-hidden="true" />
            )
          ) : (
            <HelpCircleIcon className="size-3" aria-hidden="true" />
          )}
        </P.Button>
      </P.PopoverTrigger>
      <P.PopoverContent
        align="start"
        onClick={(e) => e.stopPropagation()}
        className="w-96 max-w-[calc(100vw-2rem)] gap-3 p-3.5 text-xs"
      >
        <P.PopoverHeader>
          <P.PopoverTitle className="text-xs font-semibold text-foreground">
            Wall verification
          </P.PopoverTitle>
        </P.PopoverHeader>

        {machine.degraded ? (
          <M.Callout tone="wrong" eyebrow="Machine degraded" className="px-2.5 py-2">
            <div className="flex flex-col gap-1 text-xs">
              <p className="leading-relaxed text-wrong">
                {machine.degradedReason ||
                  "Machine quarantined after repeated infrastructure failures. Run Re-verify wall to restore scheduling."}
              </p>
              {heartbeatAge && <p className="text-quiet">Last heartbeat: {heartbeatAge}</p>}
            </div>
          </M.Callout>
        ) : machine.wallPassed ? (
          <M.Callout tone="good" eyebrow="Wall self-test passed" className="px-2.5 py-2">
            <div className="flex flex-col gap-1 text-xs">
              {machine.wallProofDigest && (
                <p className="text-soft">
                  Proof:{" "}
                  <span className="font-mono" title={machine.wallProofDigest}>
                    {proofDigestPrefix(machine.wallProofDigest)}
                  </span>
                </p>
              )}
              {heartbeatAge && <p className="text-quiet">Last heartbeat: {heartbeatAge}</p>}
            </div>
          </M.Callout>
        ) : (
          <M.Callout tone="needs" eyebrow="Wall unverified" className="px-2.5 py-2">
            <div className="flex flex-col gap-1 text-xs">
              <p className="leading-relaxed text-needs">
                {machine.wallDetail
                  ? machine.wallDetail
                  : heartbeatAge
                    ? `Runner connected (last heartbeat ${heartbeatAge}), waiting for wall self-test result.`
                    : "Waiting for the runner service to connect and send its first heartbeat."}
              </p>
              {machine.wallDetail && heartbeatAge && (
                <p className="text-quiet">Last heartbeat: {heartbeatAge}</p>
              )}
            </div>
          </M.Callout>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <P.Button
            type="button"
            size="xs"
            variant="outline"
            disabled={requesting || machine.status === "retired"}
            onClick={onReverify}
          >
            <RefreshCwIcon
              className={requesting ? "size-3 animate-spin" : "size-3"}
              aria-hidden="true"
            />
            {requesting ? "Re-verifying..." : "Re-verify wall"}
          </P.Button>
          {requesting && <span className="text-quiet">Verification requested...</span>}
          {!requesting && note && <span className="text-quiet">{note}</span>}
          {err && <span className="text-wrong">{err}</span>}
        </div>

        <P.Separator />

        <div className="flex flex-col gap-1.5">
          <span className="font-semibold text-foreground">CLI diagnostics</span>
          <ul className="flex flex-col gap-1.5">
            {WALL_DIAG_COMMANDS.map((item) => {
              const copied = copiedCmd === item.cmd;
              return (
                <li
                  key={item.cmd}
                  className="flex items-center gap-1.5 rounded-md border border-border bg-sidebar px-2 py-1.5"
                >
                  <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[11px] text-foreground">
                    {item.cmd}
                  </code>
                  <P.Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={copied ? `Copied ${item.label}` : `Copy ${item.label}`}
                    onClick={() => onCopy(item.cmd)}
                    className="shrink-0 text-quiet hover:text-foreground"
                  >
                    {copied ? (
                      <CheckIcon className="size-3 text-good" aria-hidden="true" />
                    ) : (
                      <CopyIcon className="size-3" aria-hidden="true" />
                    )}
                  </P.Button>
                </li>
              );
            })}
          </ul>
        </div>
      </P.PopoverContent>
    </P.Popover>
  );
}

export function RunnerUpdatesBanner({
  runners,
  controlVersion,
  upgradeCommand,
}: {
  runners: readonly Api.SystemRunnerUpdate[];
  controlVersion: string;
  upgradeCommand: string;
}) {
  const drifted = runners.filter((r) => r.status === "outdated" || r.status === "incompatible");
  if (drifted.length === 0) return null;
  const hasIncompatible = drifted.some((r) => r.status === "incompatible");
  const allIncompatible = drifted.every((r) => r.status === "incompatible");
  const heading = allIncompatible
    ? `${drifted.length} ${drifted.length === 1 ? "runner" : "runners"} incompatible`
    : hasIncompatible
      ? `${drifted.length} runners need upgrade`
      : `${drifted.length} ${drifted.length === 1 ? "runner" : "runners"} outdated`;

  return (
    <div
      data-testid="compute-runner-updates-wrap"
      className="border-b bg-background px-4 py-3 md:px-5"
    >
      <M.Callout
        tone={hasIncompatible ? "wrong" : "needs"}
        data-testid="compute-runner-updates-banner"
        className="py-2.5"
      >
        <div className="flex flex-col gap-2 text-xs text-foreground">
          <span>
            <strong>{heading}</strong>{" "}
            <span className="text-soft">
              (
              {drifted
                .map((r) => (r.runnerVersion ? `${r.name} v${r.runnerVersion}` : r.name))
                .join(", ")}{" "}
              vs Control v{controlVersion}). Upgrade without re-enrolling:
            </span>
          </span>
          <div className="rounded-sm border bg-background px-2.5 py-1.5">
            <M.CopyId id={upgradeCommand} label="runner upgrade command" />
          </div>
        </div>
      </M.Callout>
    </div>
  );
}

export function ComputeView({
  client,
  onNavigate,
}: {
  client: ThermiteClient;
  onNavigate?: (hash: string) => void;
}) {
  const id = useId();
  const [actErr, setActErr] = useState("");
  const [busyId, setBusyId] = useState("");
  const [reverifyBusyId, setReverifyBusyId] = useState("");
  const [pruneBusyId, setPruneBusyId] = useState("");
  const [machineNotice, setMachineNotice] = useState<Record<string, string>>({});
  const [copiedFixId, setCopiedFixId] = useState("");
  const [pendingAction, setPendingAction] = useState<{
    machine: Api.MachineSummary;
    action: MachineConfirmAction;
  } | null>(null);
  const [open, setOpenState] = useState(false);
  const [filter, setFilter] = useState<ComputeFilter>("all");
  const [search, setSearch] = useState("");
  const [platform, setPlatform] = useState<JoinPlatform>("linux");
  const [joinWall, setJoinWall] = useState<JoinWall>("container");
  const [modalMode, setModalMode] = useState<AddMachineModalMode>("plugin");
  const [mint, setMint] = useState({
    busy: false,
    err: "",
    token: "",
    expiresAt: "",
    label: "",
    joinScriptUrl: "",
    appTarballUrl: "",
    copied: false,
  });
  const [localLimitsOpen, setLocalLimitsOpen] = useState(false);
  const [localPending, setLocalPending] = useState(false);
  const form = useForm({ label: "", ttl: "900" });
  const addSlots = usePluginSlots("compute.add_machine");
  const summarySlots = usePluginSlots("compute.machine.summary");
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const view = useAsync(async (signal) => {
    const [m, localHost, allRuns] = await Promise.all([
      Api.listMachines(client, {}, { signal }),
      Api.getLocalHost().catch(() => null),
      Api.listRuns(client, { archived: false, includeCost: false }, { signal }).catch(() => ({
        runs: [] as Api.RunSummary[],
      })),
    ]);
    return { machines: m.machines, localHost, runs: allRuns.runs };
  });
  const updatesView = useAsync(
    (signal) => Api.getSystemUpdates(client, {}, { signal }).catch(() => null),
    "compute-system-updates",
  );
  const machines = view.data?.machines ?? [];
  const localHost = view.data?.localHost ?? null;
  const systemUpdates = updatesView.data ?? null;
  const runnerById = useMemo(
    () => new Map((systemUpdates?.runners ?? []).map((r) => [r.machineId, r])),
    [systemUpdates?.runners],
  );
  const openRuns = (view.data?.runs ?? []).filter(Api.isOpenRun);
  const attachedLocal =
    localHost?.machine && localHost.machine.status !== "retired" ? localHost.machine : null;
  const showLocalLimitsTrigger = Boolean(localHost?.available && attachedLocal);
  const showLocalAttachStrip = shouldShowLocalAttachStrip({
    localHostAvailable: Boolean(localHost?.available),
    attachedLocal: Boolean(attachedLocal),
    localLimitsOpen,
    addLocalModalOpen: Boolean(open && modalMode === "local"),
    localPending,
    machineCount: machines.length,
  });
  const canAttachLocalInModal = Boolean(
    localHost?.available && (!attachedLocal || modalMode === "local"),
  );

  const setOpen = (next: boolean) => {
    setOpenState(next);
    if (next) {
      setModalMode(addSlots.length > 0 ? "plugin" : "direct");
    } else {
      form.reset();
      setMint({
        busy: false,
        err: "",
        token: "",
        expiresAt: "",
        label: "",
        joinScriptUrl: "",
        appTarballUrl: "",
        copied: false,
      });
    }
  };

  const onMint = (e: FormEvent) => {
    e.preventDefault();
    const label = form.values.label.trim();
    setMint((m) => ({ ...m, busy: true, err: "" }));
    const ttlSeconds = Math.min(86400, Math.max(60, Number.parseInt(form.values.ttl, 10) || 900));
    void client.call("machines.token_create", { label, ttlSeconds }).then(
      (res) =>
        setMint({
          busy: false,
          err: "",
          token: res.token,
          expiresAt: res.expiresAt,
          label,
          joinScriptUrl: res.joinScriptUrl ?? "",
          appTarballUrl: res.appTarballUrl ?? "",
          copied: false,
        }),
      (er) => setMint((m) => ({ ...m, busy: false, err: Api.errMsg(er) })),
    );
  };

  const executeAction = (
    machineId: string,
    action: "machines.drain" | "machines.undrain" | "machines.retire" | "machines.delete",
    machineDegraded = false,
  ) => {
    setBusyId(machineId);
    setActErr("");
    const req =
      action === "machines.delete"
        ? Api.deleteMachine(client, machineId)
        : client.call(action, { machineId }).then(() => {
            Api.invalidateClientQueries(client, ["machines"]);
            Api.invalidateActiveQueryTags(["machines"]);
          });
    void req
      .then(
        () => {
          if (action === "machines.undrain") {
            setMachineNotice((prev) => ({
              ...prev,
              [machineId]: machineDegraded
                ? "Machine undrained — run Reverify to clear degraded status."
                : "Machine undrained.",
            }));
          }
          return view.reload();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setBusyId(""));
  };

  const handleReverifyRecover = (machineId: string) => {
    if (reverifyBusyId === machineId) return;
    setReverifyBusyId(machineId);
    setActErr("");
    void Api.reverifyMachine(machineId)
      .then(
        () => {
          setMachineNotice((prev) => ({
            ...prev,
            [machineId]: "Reverification queued — refreshing machine probes…",
          }));
          return view.reload();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setReverifyBusyId(""));
  };

  const handlePruneCache = (machineId: string) => {
    if (pruneBusyId === machineId) return;
    setPruneBusyId(machineId);
    setActErr("");
    void Api.pruneMachineRuntimeCache(machineId)
      .then(
        () => {
          setMachineNotice((prev) => ({
            ...prev,
            [machineId]: "Runtime cache prune queued — active images are preserved.",
          }));
          return view.reload();
        },
        (e) => setActErr(Api.errMsg(e)),
      )
      .finally(() => setPruneBusyId(""));
  };

  const handleCopyFixCmd = (machineId: string, cmd: string) => {
    void M.copyText(cmd).then((ok) => {
      if (!ok) return;
      setCopiedFixId(machineId);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedFixId(""), 2000);
    });
  };

  const installOpts = {
    joinScriptUrl: mint.joinScriptUrl || undefined,
    appTarballUrl: mint.appTarballUrl || undefined,
  };
  const realJoinCmd = mint.token
    ? buildJoinCommand(
        platform,
        window.location.origin,
        mint.token,
        joinWall,
        mint.label,
        installOpts,
      )
    : "";
  const maskedJoinCmd = mint.token
    ? buildJoinCommand(
        platform,
        window.location.origin,
        M.maskSecret(mint.token),
        joinWall,
        mint.label,
        installOpts,
      )
    : "";

  const copyCmd = () => {
    if (!realJoinCmd) return;
    void M.copyText(realJoinCmd).then((ok) => {
      if (!ok) return;
      setMint((m) => ({ ...m, copied: true }));
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(
        () => setMint((m) => ({ ...m, copied: false })),
        2000,
      );
    });
  };

  const [onClose, onRefresh] = [() => setOpen(false), () => void view.reload()];
  const navigate = (h: string) => {
    setOpen(false);
    if (onNavigate) onNavigate(h);
    else goPluginHash(h);
  };
  const slotCtx = (pluginId: string) => ({ client, pluginId, navigate, onClose, onRefresh });
  const onlineMachines = machines.filter((m) => m.status === "online");
  const online = onlineMachines.length;
  const pool: Api.MachineResourceSummary = onlineMachines.reduce(
    (acc, m) => {
      const s = Api.summarizeMachineResources(m.devices);
      return {
        cpuCores: acc.cpuCores + s.cpuCores,
        ramBytes: acc.ramBytes + s.ramBytes,
        gpus: [...acc.gpus, ...s.gpus],
        totalGpuVramBytes: acc.totalGpuVramBytes + s.totalGpuVramBytes,
      };
    },
    { cpuCores: 0, ramBytes: 0, gpus: [] as Api.GpuDeviceSummary[], totalGpuVramBytes: 0 },
  );
  const poolHint = Api.formatMachineResources(pool) || undefined;
  const poolSummary = summarizePoolAllocation(openRuns, pool);

  const filterTabs: M.Tab[] = useMemo(
    () => [
      { id: "all", label: "All", count: machines.length },
      {
        id: "cuda",
        label: "Linux CUDA",
        count: machines.filter((m) => matchesPoolFilter(m, "cuda")).length,
      },
      {
        id: "mlx",
        label: "macOS MLX",
        count: machines.filter((m) => matchesPoolFilter(m, "mlx")).length,
      },
      {
        id: "cpu",
        label: "Local CPU",
        count: machines.filter((m) => matchesPoolFilter(m, "cpu")).length,
      },
    ],
    [machines],
  );

  const filtered = useMemo(
    () => machines.filter((m) => matchesPoolFilter(m, filter) && matchesSearch(m, search)),
    [machines, filter, search],
  );

  const confirmCopy = useMemo(
    () =>
      pendingAction
        ? machineLifecycleConfirmCopy(pendingAction.machine, pendingAction.action)
        : null,
    [pendingAction],
  );

  const addModeOptions = useMemo(
    () =>
      buildAddMachineModes({
        pluginLabel: addSlots[0]?.label,
        hasPluginSlots: addSlots.length > 0,
        canAttachLocal: canAttachLocalInModal,
      }),
    [addSlots, canAttachLocalInModal],
  );
  const showPluginSlot = addSlots.length > 0 && modalMode === "plugin";
  const showLocalModalSlot = modalMode === "local" && Boolean(localHost?.available);

  return (
    <M.Workbench>
      <M.WorkbenchBar
        title="Compute"
        state={<M.Status tone={online ? "good" : "none"}>{online} online</M.Status>}
        meta={poolHint ? <span className="min-w-0 break-words">{poolHint}</span> : undefined}
        actions={
          <M.Act look="main" icon={PlusIcon} onClick={() => setOpen(true)}>
            Add machine
          </M.Act>
        }
      />

      <M.WorkbenchSubbar
        className="max-md:h-auto max-md:min-h-0 max-md:flex-col max-md:items-stretch max-md:gap-0 max-md:overflow-x-visible max-md:px-0 max-md:[&>*:first-child]:overflow-x-auto max-md:[&>*:first-child]:border-b max-md:[&>*:first-child]:px-4 max-md:[&>*:last-child]:w-full max-md:[&>*:last-child]:px-4 max-md:[&>*:last-child]:py-2"
        tabs={
          <M.Tabs
            bare
            label="Filter machines by compute pool"
            tabs={filterTabs}
            chosen={filter}
            onChoose={(next) => setFilter(next as ComputeFilter)}
            className="max-md:gap-x-3.5 max-md:pr-4"
          />
        }
        end={
          <>
            {showLocalLimitsTrigger && (
              <P.Button
                type="button"
                size="xs"
                variant="ghost"
                data-testid="local-limits-trigger"
                onClick={() => setLocalLimitsOpen(true)}
                className="h-8 shrink-0 px-2.5 text-xs font-medium text-soft hover:text-foreground"
              >
                Local limits
              </P.Button>
            )}
            <div className="relative min-w-0 flex-1 md:w-56 md:flex-none">
              <SearchIcon
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-quiet"
                aria-hidden="true"
              />
              <P.Input
                type="search"
                aria-label="Filter machines or devices"
                placeholder="Filter machines or devices…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="h-8 w-full bg-background pl-8 text-base md:text-xs"
              />
            </div>
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="compute-view">
        {view.loading && !view.data && (
          <div className="px-4 py-6 md:px-5">
            <M.Loading what="Loading machines" />
          </div>
        )}
        {view.error && (
          <div className="px-4 py-6 md:px-5">
            <M.Failure said={view.error} again={() => void view.reload()} />
          </div>
        )}
        {actErr && (
          <div className="px-4 pt-4 md:px-5">
            <M.Wrong said={actErr} />
          </div>
        )}

        {!view.error && view.data && (
          <>
            {poolSummary && (
              <section
                aria-label="Pool compute allocation"
                data-testid="pool-allocation-strip"
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b bg-sidebar/40 px-4 py-2 text-xs md:px-5"
              >
                <span className="text-soft">
                  <span className="font-semibold text-foreground">Pool allocated:</span>{" "}
                  <span className="font-mono tabular-nums">{poolSummary.reserved}</span>{" "}
                  <span className="text-quiet">
                    ({poolSummary.runCount} {poolSummary.runCount === 1 ? "open run" : "open runs"})
                  </span>
                </span>
                {poolSummary.available && (
                  <span className="font-mono text-quiet tabular-nums">
                    Available: <span className="text-foreground">{poolSummary.available}</span>
                  </span>
                )}
              </section>
            )}

            {showLocalAttachStrip && localHost && (
              <section
                aria-label="Attach local machine"
                data-testid="local-runner-attach-strip"
                className="border-b bg-sidebar/40 px-4 py-3.5 md:px-5"
              >
                <LocalRunnerCard
                  bare
                  localHost={localHost}
                  onRefresh={view.reload}
                  onPendingChange={setLocalPending}
                />
              </section>
            )}

            {!machines.length ? (
              <div className="mx-auto max-w-[960px] px-4 py-8 md:px-5">
                <M.Empty
                  art={<Thermy size="medium" />}
                  action={<M.Act onClick={() => setOpen(true)}>Add machine</M.Act>}
                >
                  No compute machines enrolled yet. Mint a one-time join token to enroll a runner.
                </M.Empty>
              </div>
            ) : !filtered.length ? (
              <div className="mx-auto max-w-[960px] px-4 py-8 md:px-5">
                <M.Empty
                  action={
                    <M.Act
                      onClick={() => {
                        setFilter("all");
                        setSearch("");
                      }}
                    >
                      Show all machines
                    </M.Act>
                  }
                >
                  No machines match the current filter.
                </M.Empty>
              </div>
            ) : (
              <div data-testid="compute-machine-list">
                {systemUpdates && (
                  <RunnerUpdatesBanner
                    runners={systemUpdates.runners}
                    controlVersion={systemUpdates.control.current}
                    upgradeCommand={systemUpdates.upgradeCommand}
                  />
                )}
                <div data-testid="compute-machine-table" data-mg-surface="pane">
                  <div
                    aria-hidden="true"
                    className="hidden border-b bg-surface-header px-5 py-2.5 text-[11.5px] font-semibold text-quiet lg:grid lg:grid-cols-[minmax(0,1.95fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1.55fr)_minmax(136px,auto)] lg:items-center lg:gap-6"
                  >
                    <span>Machine &amp; hardware</span>
                    <span>Capacity</span>
                    <span>Wall &amp; runtime</span>
                    <span>Storage</span>
                    <span className="text-right">Activity</span>
                  </div>

                  <div className="divide-y border-b bg-background">
                    {filtered.map((m) => {
                      const busy = busyId === m.machineId;
                      const heartbeatAge = Api.formatRelativeAge(m.lastHeartbeatAt);
                      const machineSummary = Api.summarizeMachineResources(m.devices);
                      const capacity = formatMachineCapacityLines(machineSummary, m);
                      const sliceLedger = summarizeMachineSliceLedger(m);
                      const activeCount = m.activeJobs?.length ?? 0;
                      const machineTone = Api.machineTone(m.status);
                      const cpuDeviceCount = m.devices.filter(
                        (d) => d.kind.toLowerCase() === "cpu",
                      ).length;
                      const deviceProbes = m.deviceProbes ?? [];
                      const failingProbes = deviceProbes.filter((p) => !p.ok);
                      const degraded = isMachineDegraded(m);
                      const abnormalStatus = getMachineAbnormalStatus(m, degraded);
                      const dotTone: M.Tone = degraded
                        ? "wrong"
                        : m.status === "online" && !m.wallPassed
                          ? "needs"
                          : machineTone;
                      const hardwareSummary = formatHardwareSummary(
                        m.devices,
                        cpuDeviceCount,
                        machineSummary.cpuCores,
                      );
                      const runtimeSubline = formatRuntimeSubline(m);
                      const runnerInfo = runnerById.get(m.machineId) ?? null;
                      const runnerVersion = runnerInfo?.runnerVersion ?? m.runnerVersion ?? null;
                      const runnerStatus = runnerInfo?.status ?? null;
                      const isRunnerDrifted =
                        runnerStatus === "outdated" || runnerStatus === "incompatible";
                      const availableArtifacts = (m.artifacts ?? []).filter((a) => a.available);
                      const cacheSummary = formatCacheSummary(m.runtimeCapabilities);
                      const hasContainerEngine = Boolean(
                        m.runtimeCapabilities?.containerEngine &&
                          m.runtimeCapabilities.containerEngine !== "none",
                      );
                      const detailHash = `#/compute/${encodeURIComponent(m.machineId)}`;
                      const noticeText = machineNotice[m.machineId];

                      const menuLines: M.MenuLine[] = [
                        {
                          label: "View details",
                          icon: EyeIcon,
                          onChoose: () => navigate(detailHash),
                        },
                      ];
                      if (m.status !== "retired") {
                        menuLines.push({
                          label: reverifyBusyId === m.machineId ? "Reverifying…" : "Reverify wall",
                          icon: RefreshCwIcon,
                          onChoose: () => handleReverifyRecover(m.machineId),
                        });
                      }
                      if (hasContainerEngine && m.status !== "offline" && m.status !== "retired") {
                        menuLines.push({
                          label: pruneBusyId === m.machineId ? "Pruning…" : "Prune OCI cache",
                          icon: Trash2Icon,
                          onChoose: () => handlePruneCache(m.machineId),
                        });
                      }
                      const drainToggle = getMachineDrainToggleAction(m);
                      if (!busy && drainToggle === "machines.undrain") {
                        menuLines.push({
                          label: "Undrain",
                          icon: PlayCircleIcon,
                          onChoose: () => executeAction(m.machineId, "machines.undrain", degraded),
                        });
                      } else if (!busy && drainToggle === "machines.drain") {
                        menuLines.push({
                          label: "Drain",
                          icon: PauseCircleIcon,
                          onChoose: () =>
                            setPendingAction({ machine: m, action: "machines.drain" }),
                        });
                      }
                      if (!busy && m.status !== "retired") {
                        menuLines.push({
                          label: "Retire",
                          icon: PowerOffIcon,
                          red: true,
                          onChoose: () =>
                            setPendingAction({ machine: m, action: "machines.retire" }),
                        });
                      }
                      if (!busy && m.status === "retired") {
                        menuLines.push({
                          label: "Delete",
                          icon: Trash2Icon,
                          red: true,
                          onChoose: () =>
                            setPendingAction({ machine: m, action: "machines.delete" }),
                        });
                      }

                      const nonDefaultSliceBadges = sliceLedger.badges.filter(
                        (b) => b.mode !== "exclusive",
                      );
                      const cpuTopo = getMachineCpuTopology(m);
                      const capacityTooltipParts = [
                        capacity.primary,
                        capacity.secondary,
                        cpuTopo
                          ? cpuTopo.cpusetEnforceable
                            ? "CPU core pinning supported (cpuset)"
                            : "CPU core pinning unavailable (unpinned only)"
                          : "",
                        sliceLedger.badges.length > 0
                          ? `Mode: ${sliceLedger.badges.map((b) => b.label).join(", ")}`
                          : "",
                        sliceLedger.totalMilli > 0 && sliceLedger.allocatedMilli > 0
                          ? `Allocated: ${sliceLedger.allocatedMilli}/${sliceLedger.totalMilli}m${
                              sliceLedger.activeSlots > 0
                                ? ` (${sliceLedger.activeSlots} ${sliceLedger.activeSlots === 1 ? "slot" : "slots"})`
                                : ""
                            }`
                          : "",
                        sliceLedger.freeBytes > 0
                          ? `${Api.formatBytes(sliceLedger.freeBytes)} free`
                          : "",
                      ].filter(Boolean);
                      const capacityTooltip =
                        capacityTooltipParts.length > 0
                          ? capacityTooltipParts.join(" · ")
                          : undefined;
                      const runtimeTooltip = [
                        m.wallPlugin,
                        runtimeSubline,
                        runnerVersion ? `runner v${runnerVersion}` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ");

                      return (
                        <div
                          key={m.machineId}
                          data-testid={`machine-row-${m.machineId}`}
                          className="bg-background"
                        >
                          <div className="relative grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-2 px-4 py-3.5 transition-colors hover:bg-muted/60 focus-within:bg-muted/40 md:px-5 lg:grid-cols-[minmax(0,1.95fr)_minmax(0,1.2fr)_minmax(0,1.2fr)_minmax(0,1.55fr)_minmax(136px,auto)] lg:items-center lg:gap-6">
                            {/* Col 1: Machine & hardware */}
                            <div className="min-w-0">
                              <div className="flex min-w-0 items-center gap-2">
                                <M.Dot
                                  tone={dotTone}
                                  label={abnormalStatus ? undefined : "Online"}
                                  className="size-1.5"
                                />
                                <a
                                  href={detailHash}
                                  data-testid={`machine-link-${m.machineId}`}
                                  onClick={(e) => {
                                    if (
                                      onNavigate &&
                                      !e.metaKey &&
                                      !e.ctrlKey &&
                                      !e.shiftKey &&
                                      !e.altKey &&
                                      e.button === 0
                                    ) {
                                      e.preventDefault();
                                      navigate(detailHash);
                                    }
                                  }}
                                  className="inline-flex min-w-0 max-w-full font-mono text-[14px] font-semibold text-foreground outline-none after:absolute after:inset-0 after:content-[''] hover:text-brand-accent focus-visible:underline"
                                >
                                  <span className="truncate">{m.name}</span>
                                </a>
                                {abnormalStatus && (
                                  <span
                                    className={`shrink-0 text-xs font-medium whitespace-nowrap ${M.toneText[abnormalStatus.tone]}`}
                                  >
                                    {abnormalStatus.label}
                                  </span>
                                )}
                              </div>
                              <div
                                title={hardwareSummary || undefined}
                                className="mt-0.5 truncate pl-3.5 text-xs text-quiet"
                              >
                                {hardwareSummary || "No hardware devices reported yet"}
                              </div>
                            </div>

                            {/* Col 2: Capacity */}
                            <div
                              className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 pl-3.5 font-mono text-[11.5px] text-quiet tabular-nums lg:col-span-1 lg:flex-col lg:flex-nowrap lg:items-stretch lg:gap-1 lg:overflow-hidden lg:pl-0"
                              title={capacityTooltip}
                            >
                              <span
                                className={
                                  capacity.primary
                                    ? "block max-w-full truncate text-foreground lg:text-xs"
                                    : "block max-w-full truncate text-quiet"
                                }
                              >
                                {capacity.primary || "Awaiting report"}
                              </span>
                              {capacity.secondary && (
                                <>
                                  <span aria-hidden="true" className="lg:hidden">
                                    ·
                                  </span>
                                  <span className="block max-w-full truncate text-[11.5px] text-quiet">
                                    {capacity.secondary}
                                  </span>
                                </>
                              )}
                              {nonDefaultSliceBadges.length > 0 && (
                                <div
                                  data-testid={`machine-slice-ledger-${m.machineId}`}
                                  className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10.5px]"
                                >
                                  {nonDefaultSliceBadges.map((badge) => (
                                    <P.Badge
                                      key={badge.label}
                                      variant="outline"
                                      title={badge.title}
                                      className={`h-4 px-1.5 font-mono text-[10px] ${sliceBadgeToneClass(badge.tone)}`}
                                    >
                                      {badge.label}
                                    </P.Badge>
                                  ))}
                                  {sliceLedger.allocatedMilli > 0 && sliceLedger.totalMilli > 0 && (
                                    <span className="font-mono text-soft tabular-nums">
                                      {sliceLedger.allocatedMilli}/{sliceLedger.totalMilli}m
                                    </span>
                                  )}
                                </div>
                              )}
                            </div>

                            {/* Col 3: Wall & runtime */}
                            <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-3.5 font-mono text-[11.5px] text-quiet lg:col-span-1 lg:flex-col lg:items-stretch lg:gap-1 lg:pl-0">
                              <div
                                title={runtimeTooltip || undefined}
                                className="flex min-w-0 max-w-full items-center gap-1 text-foreground lg:-ml-1 lg:text-xs"
                              >
                                <span className="relative z-10 inline-flex shrink-0">
                                  <WallStatusPopover
                                    machine={m}
                                    onRefresh={view.reload}
                                    iconVariant="shield"
                                  />
                                </span>
                                <span className="truncate">{m.wallPlugin}</span>
                              </div>
                              {runtimeSubline && (
                                <>
                                  <span aria-hidden="true" className="lg:hidden">
                                    ·
                                  </span>
                                  <span
                                    title={runtimeTooltip || undefined}
                                    className="max-w-full truncate text-[11.5px] text-quiet"
                                  >
                                    {runtimeSubline}
                                  </span>
                                </>
                              )}
                              {isRunnerDrifted && (
                                <>
                                  <span aria-hidden="true" className="lg:hidden">
                                    ·
                                  </span>
                                  <span
                                    data-testid={`machine-runner-version-${m.machineId}`}
                                    className="inline-flex min-w-0 items-center gap-1.5 text-[11px] whitespace-nowrap"
                                  >
                                    <M.Status
                                      tone={runnerStatus === "incompatible" ? "wrong" : "needs"}
                                      className="font-sans text-[11px]"
                                    >
                                      {runnerStatus === "incompatible"
                                        ? "Incompatible"
                                        : "Outdated"}
                                    </M.Status>
                                    {runnerVersion && (
                                      <span className="truncate text-quiet">v{runnerVersion}</span>
                                    )}
                                  </span>
                                </>
                              )}
                            </div>

                            {/* Col 4: Storage + inline compute.machine.summary */}
                            {(() => {
                              const storageLabel = cacheSummary
                                ? `OCI ${cacheSummary}`
                                : m.runtimeCapabilities?.artifactStorage === "runner_host"
                                  ? "Host cache"
                                  : m.runtimeCapabilities?.artifactStorage === "container_volume"
                                    ? "Container volumes"
                                    : "";
                              return (
                                <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 overflow-hidden pl-3.5 font-mono text-[11.5px] tabular-nums lg:col-span-1 lg:flex-col lg:items-stretch lg:gap-1 lg:pl-0">
                                  {storageLabel ? (
                                    <div
                                      title={storageLabel}
                                      className="max-w-full truncate text-foreground lg:text-xs"
                                    >
                                      {storageLabel}
                                    </div>
                                  ) : (
                                    <div className="hidden truncate text-foreground lg:block lg:text-xs">
                                      —
                                    </div>
                                  )}
                                  {summarySlots.length > 0 ? (
                                    <>
                                      {storageLabel && (
                                        <span aria-hidden="true" className="text-quiet lg:hidden">
                                          ·
                                        </span>
                                      )}
                                      <div
                                        data-testid={`machine-plugin-summary-${m.machineId}`}
                                        className="min-w-0 max-w-full overflow-hidden font-mono text-[11.5px] text-quiet tabular-nums lg:w-full"
                                      >
                                        {summarySlots.map((slot) => (
                                          <div
                                            key={slot.id}
                                            className="min-w-0 max-w-full truncate"
                                          >
                                            <PluginErrorBoundary pluginName={slot.pluginName}>
                                              {slot.render({
                                                client,
                                                pluginId: slot.id,
                                                machine: m,
                                                navigate,
                                                onRefresh,
                                              })}
                                            </PluginErrorBoundary>
                                          </div>
                                        ))}
                                      </div>
                                    </>
                                  ) : (
                                    <>
                                      {storageLabel && (
                                        <span aria-hidden="true" className="text-quiet lg:hidden">
                                          ·
                                        </span>
                                      )}
                                      <div
                                        className="max-w-full truncate text-quiet"
                                        title={
                                          availableArtifacts.length > 0
                                            ? availableArtifacts.map((a) => a.name).join(", ")
                                            : undefined
                                        }
                                      >
                                        {availableArtifacts.length > 0
                                          ? `Artifacts (${availableArtifacts.length})`
                                          : "No artifacts"}
                                      </div>
                                    </>
                                  )}
                                </div>
                              );
                            })()}

                            {/* Col 5: Activity + single overflow M.Menu */}
                            <div className="col-start-2 row-start-1 flex shrink-0 items-center justify-end gap-2 lg:col-start-auto lg:row-start-auto">
                              {activeCount > 0 ? (
                                <span className="font-mono text-[11.5px] font-medium whitespace-nowrap text-working tabular-nums">
                                  {activeCount} active {activeCount === 1 ? "job" : "jobs"}
                                </span>
                              ) : (
                                <span className="font-mono text-[11.5px] whitespace-nowrap text-quiet tabular-nums">
                                  {heartbeatAge || "Pending"}
                                </span>
                              )}
                              <span className="relative z-10 inline-flex shrink-0">
                                <M.Menu lines={menuLines}>
                                  <P.Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-xs"
                                    data-testid={`machine-menu-${m.machineId}`}
                                    aria-label={`Actions for ${m.name}`}
                                    className="size-7 rounded-sm text-quiet hover:text-foreground"
                                  >
                                    <MoreHorizontalIcon className="size-3.5" aria-hidden="true" />
                                  </P.Button>
                                </M.Menu>
                              </span>
                            </div>
                          </div>

                          {noticeText && (
                            <div
                              role="status"
                              className="px-4 pb-2.5 pl-7 text-xs font-medium text-good md:px-5 md:pl-9"
                            >
                              {noticeText}
                            </div>
                          )}

                          {degraded && (
                            <div className="px-4 pb-3 pl-7 md:px-5 md:pl-9">
                              <MachineDegradedCallout
                                machine={m}
                                failingProbes={failingProbes}
                                busy={reverifyBusyId === m.machineId}
                                copied={copiedFixId === m.machineId}
                                onCopyFix={(cmd) => handleCopyFixCmd(m.machineId, cmd)}
                                onReverify={() => handleReverifyRecover(m.machineId)}
                                reverifyLabel="Reverify"
                                testId={`machine-degraded-alert-${m.machineId}`}
                                reverifyTestId={`reverify-recover-${m.machineId}`}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {localHost?.available && (
        <M.ResponsiveDialog
          open={localLimitsOpen}
          onOpenChange={setLocalLimitsOpen}
          title="Local machine device limits"
          description={
            localHost.host?.hostname
              ? `Optional device allowlist for ${localHost.host.hostname}.`
              : "Optional device allowlist for the local host runner."
          }
          className="sm:max-w-lg"
        >
          <LocalRunnerCard
            bare
            localHost={localHost}
            onRefresh={view.reload}
            onPendingChange={setLocalPending}
            onClose={() => setLocalLimitsOpen(false)}
          />
        </M.ResponsiveDialog>
      )}

      <M.ResponsiveDialog
        open={open}
        onOpenChange={setOpen}
        title="Add compute machine"
        description={
          canAttachLocalInModal
            ? "Attach this machine directly or enroll a Linux, macOS, or CLI runner with a one-time join token."
            : "Enroll a Linux, macOS, or CLI runner with a one-time join token."
        }
      >
        <div className="flex min-w-0 flex-col gap-4">
          {addModeOptions.length > 1 && (
            <M.Segmented
              small
              label="Enrollment mode"
              options={addModeOptions}
              chosen={modalMode}
              onChoose={(next) => setModalMode(next)}
            />
          )}

          {showLocalModalSlot && localHost ? (
            <LocalRunnerCard
              bare
              localHost={localHost}
              onRefresh={view.reload}
              onPendingChange={setLocalPending}
              onClose={() => setOpen(false)}
            />
          ) : showPluginSlot ? (
            <div className="flex min-w-0 flex-col gap-4">
              {addSlots.map((s) => (
                <div key={s.id} className="min-w-0">
                  {s.render(slotCtx(s.id))}
                </div>
              ))}
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-1">
                  <span className="text-xs font-semibold text-foreground">
                    Target host platform
                  </span>
                  <P.Popover>
                    <P.PopoverTrigger asChild>
                      <P.Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label="About target host platform options"
                        className="size-6 rounded-xs text-quiet hover:text-foreground"
                      >
                        <HelpCircleIcon className="size-3.5" aria-hidden="true" />
                      </P.Button>
                    </P.PopoverTrigger>
                    <P.PopoverContent
                      align="start"
                      className="w-80 space-y-2 p-3 text-xs leading-relaxed"
                    >
                      <p className="font-semibold text-foreground">How these 3 options differ</p>
                      <dl className="space-y-2 text-soft">
                        <div>
                          <dt className="font-medium text-foreground">Linux (systemd)</dt>
                          <dd>
                            Runs{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">join.sh</code>{" "}
                            via{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">
                              curl | sudo sh
                            </code>{" "}
                            — installs Thermite if missing (skips if installed), sets container or
                            host isolation, and configures the{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">systemd</code>{" "}
                            service.
                          </dd>
                        </div>
                        <div>
                          <dt className="font-medium text-foreground">macOS MLX (launchd)</dt>
                          <dd>
                            Runs{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">join.sh</code>{" "}
                            without{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">sudo</code>,
                            installs Thermite if missing (skips if installed), pins{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">
                              --wall host
                            </code>{" "}
                            for native Metal / MLX GPUs, and registers a{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">launchd</code>{" "}
                            agent.
                          </dd>
                        </div>
                        <div>
                          <dt className="font-medium text-foreground">CLI Join</dt>
                          <dd>
                            Direct{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">
                              thermite join
                            </code>{" "}
                            command when the Thermite CLI is already installed on the machine.
                            Append{" "}
                            <code className="font-mono text-[11px] whitespace-nowrap">
                              --skip-service
                            </code>{" "}
                            for foreground runs.
                          </dd>
                        </div>
                      </dl>
                      <p className="border-t pt-2 text-[11px] text-quiet">
                        All three mint the same one-time join token — this only changes the
                        generated command template.
                      </p>
                    </P.PopoverContent>
                  </P.Popover>
                </div>
                <M.Segmented
                  label="Target host platform"
                  options={PLATFORM_OPTIONS}
                  chosen={platform}
                  onChoose={setPlatform}
                />
              </div>

              {platform === "linux" && (
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={`${id}-wall`} className="text-xs font-semibold text-foreground">
                    Runner isolation wall
                  </label>
                  <M.Select
                    id={`${id}-wall`}
                    value={joinWall}
                    onChange={(e) => setJoinWall(e.target.value as JoinWall)}
                    className="max-w-none"
                  >
                    <P.NativeSelectOption value="container">
                      container (rootless Podman / Docker)
                    </P.NativeSelectOption>
                    <P.NativeSelectOption value="host">
                      host (unsandboxed — app-level only)
                    </P.NativeSelectOption>
                  </M.Select>
                </div>
              )}

              {!mint.token ? (
                <M.Form onSubmit={onMint}>
                  <FieldInput
                    f={form.bind(
                      "label",
                      "Machine label",
                      "Friendly name shown in Compute and run logs (for example v100-01).",
                    )}
                    req
                    ph={platform === "macos" ? "mac-studio-m4" : "gpu-node-01"}
                  />
                  <FieldInput
                    f={form.bind(
                      "ttl",
                      "Token TTL (seconds)",
                      "How long this one-time join token stays valid before expiring (60 to 86400 seconds; default 900s = 15 min). Does not affect the runner after it joins.",
                    )}
                    num
                  />
                  {mint.err && <M.FormError>{mint.err}</M.FormError>}
                  <M.Acts>
                    <M.Act type="button" onClick={() => setOpen(false)}>
                      Cancel
                    </M.Act>
                    <M.Act look="main" type="submit" disabled={mint.busy}>
                      {mint.busy ? "Minting..." : "Mint join token"}
                    </M.Act>
                  </M.Acts>
                </M.Form>
              ) : (
                <div className="flex min-w-0 flex-col gap-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-foreground">
                      One-time join token (copy-only)
                    </span>
                    {mint.expiresAt && (
                      <span className="font-mono text-quiet tabular-nums">
                        Expires {mint.expiresAt}
                      </span>
                    )}
                  </div>
                  <M.SecretValue
                    value={mint.token}
                    label="join token"
                    className="w-full justify-between py-1.5"
                  />
                  <div className="flex min-w-0 flex-col gap-1.5">
                    <span className="text-xs font-semibold text-foreground">
                      Run on the target machine
                    </span>
                    <code className="block max-w-full overflow-x-auto rounded-md border bg-sidebar px-3 py-2.5 font-mono text-xs leading-relaxed wrap-anywhere text-foreground">
                      {maskedJoinCmd}
                    </code>
                    <p className="text-xs text-quiet">
                      {platform === "linux"
                        ? "Installs the thin Thermite runner if missing (skips if installed), verifies hardware and isolation, and joins via systemd."
                        : platform === "macos"
                          ? "Installs the thin Thermite runner if missing (skips if installed), probes Apple Silicon Metal/MLX, and registers launchd."
                          : "Connects using an already-installed Thermite CLI. Append --skip-service for foreground runs."}
                    </p>
                  </div>
                  <M.Acts>
                    <M.Act
                      type="button"
                      icon={mint.copied ? CheckIcon : CopyIcon}
                      onClick={copyCmd}
                    >
                      {mint.copied ? "Command copied" : "Copy join command"}
                    </M.Act>
                    <M.Act look="main" type="button" onClick={() => setOpen(false)}>
                      Done
                    </M.Act>
                  </M.Acts>
                </div>
              )}
            </>
          )}
        </div>
      </M.ResponsiveDialog>

      <M.Confirm
        open={pendingAction !== null}
        onOpenChange={(next) => {
          if (!next) setPendingAction(null);
        }}
        title={confirmCopy?.title ?? ""}
        text={confirmCopy?.text ?? ""}
        keep={confirmCopy?.keep ?? "Cancel"}
        lose={confirmCopy?.lose ?? "Confirm"}
        onLose={() => {
          if (pendingAction) {
            executeAction(pendingAction.machine.machineId, pendingAction.action);
          }
        }}
      />
    </M.Workbench>
  );
}
