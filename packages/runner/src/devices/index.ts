import type { DeviceInfo, DeviceTelemetry } from "@thermite/core/machine";
import { createCpuDevicePlugin, type DevicePluginWithTelemetry } from "./device-cpu.ts";
import { createCudaDevicePlugin } from "./device-cuda.ts";
import { createMetalDevicePlugin } from "./device-metal.ts";

export * from "./device-cpu.ts";
export * from "./device-cuda.ts";
export * from "./device-metal.ts";

type Devs = readonly DevicePluginWithTelemetry[];
type C = Parameters<typeof createCpuDevicePlugin>[0];
type G = Parameters<typeof createCudaDevicePlugin>[0];
type M = Parameters<typeof createMetalDevicePlugin>[0];
export type BuiltinDevicePluginsOptions = Readonly<{ cpu?: C; cuda?: G; metal?: M }>;
export const createBuiltinDevicePlugins = (o?: BuiltinDevicePluginsOptions): Devs => [
  createCpuDevicePlugin(o?.cpu),
  createCudaDevicePlugin(o?.cuda),
  createMetalDevicePlugin(o?.metal),
];
export const probeAllDevices = async (p: Devs): Promise<readonly DeviceInfo[]> =>
  (await Promise.all(p.map((d) => d.probe()))).flat();
export const collectDeviceTelemetry = async (p: Devs): Promise<readonly DeviceTelemetry[]> =>
  (await Promise.all(p.map((d) => d.telemetry()))).flat();
