import os from "node:os";
import type { DeviceInfo, DeviceTelemetry } from "@thermite/core/machine";
import type { DevicePlugin } from "@thermite/core/plugin";
import { createCpuDevicePlugin, type DevicePluginWithTelemetry } from "./device-cpu.ts";
import { createCudaDevicePlugin } from "./device-cuda.ts";
import { createMetalDevicePlugin } from "./device-metal.ts";

export * from "./device-cpu.ts";
export * from "./device-cuda.ts";
export * from "./device-metal.ts";

type Devs = readonly DevicePluginWithTelemetry[];
type FilterableDevicePlugin = DevicePlugin & {
  telemetry?: () => Promise<readonly DeviceTelemetry[]>;
};
type C = Parameters<typeof createCpuDevicePlugin>[0];
type G = Parameters<typeof createCudaDevicePlugin>[0];
type M = Parameters<typeof createMetalDevicePlugin>[0];
export type BuiltinDevicePluginsOptions = Readonly<{ cpu?: C; cuda?: G; metal?: M }>;
export type HostHardwareInfo = Readonly<{
  hostname: string;
  platform: NodeJS.Platform;
  arch: string;
  detectedAt: string;
  wallMode: "host";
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

export function filterDevicePlugins<T extends FilterableDevicePlugin>(
  plugins: readonly T[],
  allowedDeviceIds?: readonly string[],
): readonly T[] {
  const normalized = allowedDeviceIds?.map((id) => id.trim()).filter(Boolean) ?? [];
  if (normalized.length === 0) return plugins;
  const allow = new Set(normalized);
  return plugins.map((plugin) => {
    const tel = plugin.telemetry;
    const allowedProbedIds = async () =>
      (await plugin.probe()).filter((d) => allow.has(d.id)).map((d) => d.id);
    const st = plugin.selfTest;
    const wrapped: FilterableDevicePlugin = {
      id: plugin.id,
      version: plugin.version,
      ...(plugin.runtimeHints ? { runtimeHints: plugin.runtimeHints } : {}),
      async probe() {
        return (await plugin.probe()).filter((d) => allow.has(d.id));
      },
      async allocate(ids, jobId) {
        if (ids.length > 0) {
          const disallowed = ids.filter((id) => !allow.has(id));
          if (disallowed.length > 0) {
            throw new Error(`Device(s) not allowed by runner constraint: ${disallowed.join(",")}`);
          }
          return plugin.allocate(ids, jobId);
        }
        const allowed = await allowedProbedIds();
        if (allowed.length === 0) {
          throw new Error(`No allowed devices available in plugin ${plugin.id}`);
        }
        return plugin.allocate(allowed, jobId);
      },
      async checkDrained(ids) {
        if (ids.length > 0) {
          return plugin.checkDrained(ids);
        }
        const allowed = await allowedProbedIds();
        if (allowed.length === 0) return { drained: true };
        return plugin.checkDrained(allowed);
      },
      measure: (spec, signal) => plugin.measure(spec, signal),
      ...(st ? { selfTest: (ctx) => st(ctx) } : {}),
      ...(tel
        ? {
            async telemetry() {
              return (await tel()).filter((t) => allow.has(t.id));
            },
          }
        : {}),
    };
    return wrapped as T;
  });
}

export async function detectHostHardware(
  opts?: BuiltinDevicePluginsOptions,
): Promise<HostHardwareInfo> {
  return {
    hostname: os.hostname(),
    platform: process.platform,
    arch: process.arch,
    detectedAt: new Date().toISOString(),
    wallMode: "host",
    devices: await probeAllDevices(createBuiltinDevicePlugins(opts)),
  };
}
