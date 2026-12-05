import os from "node:os";
import type { DeviceTelemetry } from "@thermite/core/machine";
import type { DevicePlugin } from "@thermite/core/plugin";
import { spawnInProcessGroup } from "../pgid.ts";

type R<T> = Readonly<T>;
type StrMap = R<Record<string, string>>;
type Tel = readonly DeviceTelemetry[];
type PR = { ok: boolean; stdout: string; stderr: string; exitCode: number | null };
type C1 = { exclusive?: boolean; maxConcurrent?: number; maxLoadPerCore?: number };
type MSpec = Parameters<DevicePlugin["measure"]>[0];
export type DevicePluginWithTelemetry = DevicePlugin & { telemetry(): Promise<Tel> };
export type ExecProbeResult = R<PR>;
export type ExecProbe = (a: readonly string[], o?: R<{ timeoutMs?: number }>) => Promise<R<PR>>;
export type CpuDeviceOptions = R<C1 & { loadAvg?: () => readonly number[] }>;
export const defaultExecProbe: ExecProbe = async (argv, opts) => {
  try {
    const r = await spawnInProcessGroup(argv, { timeoutMs: opts?.timeoutMs ?? 5_000 });
    const ok = r.exitCode === 0 && !r.timedOut && !r.cancelled;
    return { ok, stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
  } catch (e) {
    const stderr = e instanceof Error ? e.message : String(e);
    return { ok: false, stdout: "", stderr, exitCode: null };
  }
};
export const parseLastLineMetrics = (stdout: string): R<Record<string, number>> | undefined => {
  const last = stdout.trim().split(/\r?\n/).pop()?.trim();
  if (!last?.startsWith("{") || !last.endsWith("}")) return undefined;
  try {
    const p: unknown = JSON.parse(last);
    if (typeof p !== "object" || !p || Array.isArray(p)) return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(p))
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    return Object.keys(out).length ? out : undefined;
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
};
export const createAllocationTracker = (max = 1) => {
  const h = new Map<string, Set<string>>();
  const cnt = (id: string) => h.get(id)?.size ?? 0;
  return {
    busy: (ids: readonly string[]) => ids.some((id) => cnt(id) > 0),
    acquire(ids: readonly string[], jobId: string, env: StrMap) {
      if (ids.some((id) => cnt(id) >= max && !h.get(id)?.has(jobId)))
        throw new Error(`Device ${ids.join(",")} busy`);
      for (const id of ids) h.set(id, (h.get(id) ?? new Set<string>()).add(jobId));
      const release = async () => {
        for (const id of ids) if (h.get(id)?.delete(jobId) && !cnt(id)) h.delete(id);
      };
      return { deviceIds: [...ids], env, release };
    },
  };
};
export const runDeviceMeasure = async (s: MSpec, signal: AbortSignal, x: StrMap) => {
  const o = { cwd: s.workDir, timeoutMs: s.timeoutMs, signal, env: { ...process.env, ...x } };
  const r = await spawnInProcessGroup(s.command, o);
  const ok = r.exitCode === 0 && !r.timedOut && !r.cancelled;
  const metrics = parseLastLineMetrics(r.stdout);
  return metrics ? { ok, metrics, exitCode: r.exitCode } : { ok, exitCode: r.exitCode };
};
export const singleDev = (devId: string, label: string, max = 1, extra: StrMap = {}) => {
  const tr = createAllocationTracker(max);
  const idsOr = (ids: readonly string[]) => (ids.length ? ids : [devId]);
  const env = (t: readonly string[]) => ({ THERMITE_DEVICE_IDS: t.join(","), ...extra });
  return {
    tr,
    idsOr,
    allocate: async (ids: readonly string[], jobId: string) => {
      const t = idsOr(ids);
      if (t.some((id) => id !== devId)) throw new Error(`Unknown ${label} device: ${t.join(",")}`);
      return tr.acquire(t, jobId, env(t));
    },
    measure: (s: MSpec, sig: AbortSignal) => runDeviceMeasure(s, sig, env(idsOr(s.deviceIds))),
  };
};
export function createCpuDevicePlugin(opts?: CpuDeviceOptions): DevicePluginWithTelemetry {
  const lim = opts?.maxConcurrent ?? (opts?.exclusive === false ? Number.POSITIVE_INFINITY : 1);
  const [maxLoad, loadAvg] = [opts?.maxLoadPerCore ?? 1.0, opts?.loadAvg ?? (() => os.loadavg())];
  const { tr, idsOr, allocate, measure } = singleDev("cpu-0", "CPU", lim);
  const drain = (ids: readonly string[]) => {
    if (tr.busy(idsOr(ids))) return { drained: false, detail: "device allocated" };
    const [cores, l1] = [Math.max(1, os.cpus().length), loadAvg()[0] ?? 0];
    const detail = `cpu load ${l1.toFixed(2)}/${cores}`;
    return l1 / cores > maxLoad ? { drained: false, detail } : { drained: true };
  };
  return {
    id: "device-cpu",
    version: "1.0.0",
    async probe() {
      const c = os.cpus();
      const cpuCores = Math.max(1, c.length);
      const name = `${c[0]?.model.trim() || "CPU"} (${cpuCores} cores)`;
      const capabilities = ["cpu", os.arch()];
      return [
        { id: "cpu-0", kind: "cpu", name, cpuCores, memoryBytes: os.totalmem(), capabilities },
      ];
    },
    allocate,
    checkDrained: async (ids) => drain(ids),
    measure,
    async selfTest() {
      return { ok: true, devicePluginId: "device-cpu", probes: { cpu: "ok" } };
    },
    async telemetry() {
      const load = (loadAvg()[0] ?? 0) / Math.max(1, os.cpus().length);
      const utilizationPct = Math.min(100, Math.max(0, Math.round(load * 100)));
      const memoryUsedBytes = Math.max(0, os.totalmem() - os.freemem());
      return [{ id: "cpu-0", utilizationPct, memoryUsedBytes, drained: drain(["cpu-0"]).drained }];
    },
  };
}
