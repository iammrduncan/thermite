import os from "node:os";
import type { DeviceInfo, DeviceTelemetry } from "@thermite/core/machine";
import type { DevicePlugin } from "@thermite/core/plugin";
import {
  createCpuDevicePlugin,
  type DevicePluginWithTelemetry,
  defaultExecProbe,
  type ExecProbe,
} from "./device-cpu.ts";
import { createCudaDevicePlugin } from "./device-cuda.ts";
import { createMetalDevicePlugin } from "./device-metal.ts";
import { normalizeDeviceAllocateOptions } from "./tracker.ts";

export * from "./device-cpu.ts";
export * from "./device-cuda.ts";
export * from "./device-metal.ts";
export * from "./tracker.ts";

type Devs = readonly DevicePluginWithTelemetry[];
type FilterableDevicePlugin = DevicePlugin & {
  telemetry?: () => Promise<readonly DeviceTelemetry[]>;
};
type C = Parameters<typeof createCpuDevicePlugin>[0];
type G = Parameters<typeof createCudaDevicePlugin>[0];
type M = Parameters<typeof createMetalDevicePlugin>[0];
const DEFAULT_ENGINE_PROBE_TIMEOUT_MS = 3_000;
export type HostContainerEngine = "docker" | "podman";
export type HostWallMode = "host" | "container";
export type BuiltinDevicePluginsOptions = Readonly<{ cpu?: C; cuda?: G; metal?: M }>;
export type ProbeHostContainerEngineOptions = Readonly<{
  platform?: NodeJS.Platform;
  execProbe?: ExecProbe;
  env?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
}>;
export type DetectHostHardwareOptions = BuiltinDevicePluginsOptions &
  Readonly<{
    platform?: NodeJS.Platform;
    execProbe?: ExecProbe;
    env?: Readonly<Record<string, string | undefined>>;
    probeTimeoutMs?: number;
  }>;
export type HostHardwareInfo = Readonly<{
  hostname: string;
  platform: NodeJS.Platform;
  arch: string;
  detectedAt: string;
  wallMode: HostWallMode;
  containerEngine?: HostContainerEngine | null;
  devices: readonly DeviceInfo[];
}>;
export const createBuiltinDevicePlugins = (o?: BuiltinDevicePluginsOptions): Devs => [
  createCpuDevicePlugin(o?.cpu),
  createCudaDevicePlugin(o?.cuda),
  createMetalDevicePlugin(o?.metal),
];
export const probeAllDevices = async (p: Devs): Promise<readonly DeviceInfo[]> =>
  (await Promise.all(p.map((d) => d.probe()))).flat();
export const collectDeviceTelemetry = async (p: Devs): Promise<readonly DeviceTelemetry[]> =>
  (await Promise.all(p.map((d) => d.telemetry()))).flat();

function parentDeviceIdOf(id: string): string | undefined {
  const idx = id.indexOf(":mig-");
  return idx > 0 ? id.slice(0, idx) : undefined;
}

export function filterDevicePlugins<T extends FilterableDevicePlugin>(
  plugins: readonly T[],
  allowedDeviceIds?: readonly string[],
): readonly T[] {
  const normalized = allowedDeviceIds?.map((id) => id.trim()).filter(Boolean) ?? [];
  if (normalized.length === 0) return plugins;
  const allow = new Set(normalized);
  const isDeviceAllowed = (d: DeviceInfo) =>
    allow.has(d.id) || (d.parentDeviceId !== undefined && allow.has(d.parentDeviceId));
  const isIdAllowed = (id: string, probedById: ReadonlyMap<string, DeviceInfo>) => {
    if (allow.has(id)) return true;
    const info = probedById.get(id);
    if (info?.parentDeviceId && allow.has(info.parentDeviceId)) return true;
    const parent = parentDeviceIdOf(id);
    return parent !== undefined && allow.has(parent);
  };
  return plugins.map((plugin) => {
    const tel = plugin.telemetry;
    const allowedProbed = async () => (await plugin.probe()).filter(isDeviceAllowed);
    const st = plugin.selfTest;
    const wrapped: FilterableDevicePlugin = {
      id: plugin.id,
      version: plugin.version,
      ...(plugin.runtimeHints ? { runtimeHints: plugin.runtimeHints } : {}),
      async probe() {
        return allowedProbed();
      },
      async allocate(ids, jobId, opts) {
        const probed = await plugin.probe();
        const probedById = new Map(probed.map((d) => [d.id, d]));
        let target: readonly string[];
        if (ids.length > 0) {
          const disallowed = ids.filter((id) => !isIdAllowed(id, probedById));
          if (disallowed.length > 0) {
            throw new Error(`Device(s) not allowed by runner constraint: ${disallowed.join(",")}`);
          }
          target = ids;
        } else {
          const allowed = probed.filter(isDeviceAllowed).map((d) => d.id);
          if (allowed.length === 0) {
            throw new Error(`No allowed devices available in plugin ${plugin.id}`);
          }
          target = allowed;
        }
        const { opts: effectiveOpts, forcedExclusive } = normalizeDeviceAllocateOptions(
          probed,
          target,
          opts,
        );
        const alloc =
          effectiveOpts !== undefined
            ? await plugin.allocate(target, jobId, effectiveOpts)
            : await plugin.allocate(target, jobId);
        if (forcedExclusive && alloc.isolationMode === undefined) {
          return { ...alloc, isolationMode: "exclusive" };
        }
        return alloc;
      },
      async checkDrained(ids, opts) {
        const probed = await plugin.probe();
        if (ids.length > 0) {
          const { opts: effectiveOpts } = normalizeDeviceAllocateOptions(probed, ids, opts);
          return effectiveOpts !== undefined
            ? plugin.checkDrained(ids, effectiveOpts)
            : plugin.checkDrained(ids);
        }
        const allowed = probed.filter(isDeviceAllowed).map((d) => d.id);
        if (allowed.length === 0) return { drained: true };
        const { opts: effectiveOpts } = normalizeDeviceAllocateOptions(probed, allowed, opts);
        return effectiveOpts !== undefined
          ? plugin.checkDrained(allowed, effectiveOpts)
          : plugin.checkDrained(allowed);
      },
      measure: (spec, signal) => plugin.measure(spec, signal),
      ...(st ? { selfTest: (ctx) => st(ctx) } : {}),
      ...(tel
        ? {
            async telemetry() {
              const allowed = new Set((await allowedProbed()).map((d) => d.id));
              return (await tel()).filter((t) => allow.has(t.id) || allowed.has(t.id));
            },
          }
        : {}),
    };
    return wrapped as T;
  });
}

export async function probeHostContainerEngine(
  opts?: ProbeHostContainerEngineOptions,
): Promise<HostContainerEngine | null> {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "linux") return null;
  const exec = opts?.execProbe ?? defaultExecProbe;
  const env = opts?.env ?? process.env;
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.min(opts.timeoutMs, 10_000)
      : DEFAULT_ENGINE_PROBE_TIMEOUT_MS;
  const preferred = env.THERMITE_ENGINE?.trim().toLowerCase();
  const candidates: readonly HostContainerEngine[] =
    preferred === "docker" ? ["docker", "podman"] : ["podman", "docker"];
  for (const engine of candidates) {
    try {
      const res = await exec([engine, "info"], { timeoutMs });
      if (res.ok) return engine;
    } catch {
      // Ignore unavailable or failing container engine probes and continue to the next candidate.
    }
  }
  return null;
}

export async function detectHostHardware(
  opts?: DetectHostHardwareOptions,
): Promise<HostHardwareInfo> {
  const platform = opts?.platform ?? process.platform;
  const [devices, containerEngine] = await Promise.all([
    probeAllDevices(createBuiltinDevicePlugins(opts)),
    probeHostContainerEngine({
      platform,
      ...(opts?.execProbe ? { execProbe: opts.execProbe } : {}),
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.probeTimeoutMs !== undefined ? { timeoutMs: opts.probeTimeoutMs } : {}),
    }),
  ]);
  const wallMode: HostWallMode =
    platform === "linux" && containerEngine !== null ? "container" : "host";
  return {
    hostname: os.hostname(),
    platform,
    arch: process.arch,
    detectedAt: new Date().toISOString(),
    wallMode,
    containerEngine,
    devices,
  };
}
