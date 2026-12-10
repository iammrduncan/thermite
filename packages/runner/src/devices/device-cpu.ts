import os from "node:os";
import { sanitizeHiddenFeedbackCategory } from "@thermite/core/api";
import type { DeviceTelemetry, GpuIsolationMode } from "@thermite/core/machine";
import { MIN_GPU_MILLI_SHARE, WHOLE_GPU_MILLI_SHARE } from "@thermite/core/machine";
import type { DeviceAllocateOptions, DevicePlugin } from "@thermite/core/plugin";
import { spawnInProcessGroup } from "../pgid.ts";
import { createFractionalAllocationTracker, type FractionalAllocationTracker } from "./tracker.ts";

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

export const CPU_FRACTIONAL_NOTICE =
  "CPU core-share slicing via milli-share accounting (enforced by OCI --cpus cgroups in container walls)";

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

export const parseLastLineHiddenFeedbackCategory = (stdout: string): string | undefined => {
  const last = stdout.trim().split(/\r?\n/).pop()?.trim();
  if (!last?.startsWith("{") || !last.endsWith("}")) return undefined;
  try {
    const p: unknown = JSON.parse(last);
    if (typeof p !== "object" || !p || Array.isArray(p)) return undefined;
    const rec = p as Record<string, unknown>;
    return sanitizeHiddenFeedbackCategory(rec.hidden_feedback_category ?? rec.feedback_category);
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
};

/** Backwards-compatible wrapper over `createFractionalAllocationTracker`. */
export const createAllocationTracker = (max = 1) => {
  const defaultMilli =
    Number.isFinite(max) && max > 1 ? Math.max(1, Math.floor(WHOLE_GPU_MILLI_SHARE / max)) : 1;
  const tr = createFractionalAllocationTracker({
    maxMilliPerDevice: WHOLE_GPU_MILLI_SHARE,
    minMilliShare: 1,
    maxConcurrentPerDevice: max,
    defaultFractionalMilli: max === 1 ? WHOLE_GPU_MILLI_SHARE : defaultMilli,
    allowFractional: max !== 1,
  });
  return {
    busy: (ids: readonly string[]) => tr.busy(ids),
    acquire(ids: readonly string[], jobId: string, env: StrMap) {
      const a = tr.acquire(
        ids,
        jobId,
        env,
        max === 1
          ? { milliShare: WHOLE_GPU_MILLI_SHARE, exclusive: true }
          : { milliShare: defaultMilli, exclusive: false },
      );
      return { deviceIds: a.deviceIds, env: a.env, release: a.release };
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

export const singleDev = (
  devId: string,
  label: string,
  max = 1,
  extra: StrMap = {},
  trackerOpts?: R<{
    allowFractional?: boolean;
    defaultExclusive?: boolean;
    minMilliShare?: number;
  }>,
) => {
  const defaultExclusive = trackerOpts?.defaultExclusive ?? max === 1;
  const defaultFractionalMilli =
    Number.isFinite(max) && max > 1 ? Math.max(1, Math.floor(WHOLE_GPU_MILLI_SHARE / max)) : 1;
  const tr: FractionalAllocationTracker = createFractionalAllocationTracker({
    maxMilliPerDevice: WHOLE_GPU_MILLI_SHARE,
    minMilliShare: trackerOpts?.minMilliShare ?? 1,
    maxConcurrentPerDevice: defaultExclusive && max === 1 ? Number.POSITIVE_INFINITY : max,
    defaultFractionalMilli,
    allowFractional: trackerOpts?.allowFractional ?? true,
  });
  const idsOr = (ids: readonly string[]) => (ids.length ? ids : [devId]);
  const env = (t: readonly string[], more?: StrMap) => ({
    THERMITE_DEVICE_IDS: t.join(","),
    ...extra,
    ...more,
  });
  return {
    tr,
    idsOr,
    allocate: async (ids: readonly string[], jobId: string, allocOpts?: DeviceAllocateOptions) => {
      const t = idsOr(ids);
      if (t.some((id) => id !== devId)) throw new Error(`Unknown ${label} device: ${t.join(",")}`);
      const wantExclusive =
        allocOpts?.exclusive ??
        (allocOpts?.milliShare !== undefined
          ? allocOpts.milliShare >= WHOLE_GPU_MILLI_SHARE
          : defaultExclusive);
      const reqMilli =
        allocOpts?.milliShare ?? (wantExclusive ? WHOLE_GPU_MILLI_SHARE : defaultFractionalMilli);
      const isolationMode: GpuIsolationMode = wantExclusive ? "exclusive" : "unisolated_time_slice";
      const base = tr.acquire(t, jobId, env(t), {
        milliShare: reqMilli,
        exclusive: wantExclusive,
        isolationMode,
      });
      return { deviceIds: base.deviceIds, env: base.env, isolationMode, release: base.release };
    },
    measure: (s: MSpec, sig: AbortSignal) => runDeviceMeasure(s, sig, env(idsOr(s.deviceIds))),
  };
};

export function createCpuDevicePlugin(opts?: CpuDeviceOptions): DevicePluginWithTelemetry {
  const defaultExclusive = opts?.exclusive !== false && opts?.maxConcurrent === undefined;
  const allowFractional = opts?.exclusive !== true;
  const lim = opts?.maxConcurrent ?? Number.POSITIVE_INFINITY;
  const [maxLoad, loadAvg] = [opts?.maxLoadPerCore ?? 1.0, opts?.loadAvg ?? (() => os.loadavg())];
  const defaultFracMilli =
    opts?.maxConcurrent !== undefined &&
    Number.isFinite(opts.maxConcurrent) &&
    opts.maxConcurrent > 1
      ? Math.max(1, Math.floor(WHOLE_GPU_MILLI_SHARE / opts.maxConcurrent))
      : opts?.exclusive === false
        ? 1
        : WHOLE_GPU_MILLI_SHARE;
  const tr = createFractionalAllocationTracker({
    maxMilliPerDevice: WHOLE_GPU_MILLI_SHARE,
    minMilliShare: 1,
    maxConcurrentPerDevice: opts?.maxConcurrent ?? Number.POSITIVE_INFINITY,
    defaultFractionalMilli: defaultFracMilli,
    allowFractional,
  });
  const idsOr = (ids: readonly string[]) => (ids.length ? ids : ["cpu-0"]);
  const drain = (ids: readonly string[], allocOpts?: DeviceAllocateOptions) => {
    const target = idsOr(ids);
    if (allocOpts?.exclusive === false && allowFractional) {
      const check = tr.canAcquire(target, "__drain_check__", {
        milliShare: allocOpts.milliShare ?? MIN_GPU_MILLI_SHARE,
        exclusive: false,
      });
      if (!check.ok) return { drained: false, detail: check.reason ?? "device allocated" };
      return { drained: true };
    }
    if (tr.busy(target)) return { drained: false, detail: "device allocated" };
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
        {
          id: "cpu-0",
          kind: "cpu",
          name,
          cpuCores,
          memoryBytes: os.totalmem(),
          capabilities,
          fractionalCapabilities: {
            supported: allowFractional,
            modes: allowFractional ? ["exclusive", "unisolated_time_slice"] : ["exclusive"],
            minMilliShare: MIN_GPU_MILLI_SHARE,
            notice: CPU_FRACTIONAL_NOTICE,
          },
        },
      ];
    },
    async allocate(ids, jobId, allocOpts) {
      const target = idsOr(ids);
      if (target.some((id) => id !== "cpu-0")) {
        throw new Error(`Unknown CPU device: ${target.join(",")}`);
      }
      const wantExclusive =
        allocOpts?.exclusive ??
        (allocOpts?.milliShare !== undefined
          ? allocOpts.milliShare >= WHOLE_GPU_MILLI_SHARE
          : defaultExclusive && lim === Number.POSITIVE_INFINITY);
      const reqMilli =
        allocOpts?.milliShare ?? (wantExclusive ? WHOLE_GPU_MILLI_SHARE : defaultFracMilli);
      const isolationMode: GpuIsolationMode = wantExclusive ? "exclusive" : "unisolated_time_slice";
      const cpuCores = Math.max(1, os.cpus().length);
      const extraEnv: Record<string, string> = {
        THERMITE_DEVICE_IDS: target.join(","),
      };
      if (!wantExclusive && reqMilli < WHOLE_GPU_MILLI_SHARE) {
        const share = reqMilli / WHOLE_GPU_MILLI_SHARE;
        const coreShare = Math.max(0.1, Number((cpuCores * share).toFixed(2)));
        extraEnv.THERMITE_CPU_SHARE = String(share);
        extraEnv.THERMITE_CPU_CORES_SHARE = String(coreShare);
      }
      const base = tr.acquire(target, jobId, extraEnv, {
        milliShare: reqMilli,
        exclusive: wantExclusive,
        isolationMode,
      });
      return {
        deviceIds: base.deviceIds,
        env: base.env,
        isolationMode,
        ...(isolationMode === "unisolated_time_slice"
          ? { isolationNotice: CPU_FRACTIONAL_NOTICE }
          : {}),
        release: base.release,
      };
    },
    checkDrained: async (ids, allocOpts) => drain(ids, allocOpts),
    measure: (s, sig) =>
      runDeviceMeasure(s, sig, { THERMITE_DEVICE_IDS: idsOr(s.deviceIds).join(",") }),
    async selfTest() {
      return { ok: true, devicePluginId: "device-cpu", probes: { cpu: "ok" } };
    },
    async telemetry() {
      const load = (loadAvg()[0] ?? 0) / Math.max(1, os.cpus().length);
      const utilizationPct = Math.min(100, Math.max(0, Math.round(load * 100)));
      const totalMem = os.totalmem();
      const freeMem = Math.max(0, os.freemem());
      const memoryUsedBytes = Math.max(0, totalMem - freeMem);
      const snap = tr.snapshot("cpu-0");
      return [
        {
          id: "cpu-0",
          utilizationPct,
          memoryUsedBytes,
          memoryFreeBytes: freeMem,
          drained: drain(["cpu-0"]).drained,
          allocatedMilliShare: snap.allocatedMilli,
          activeSlots: snap.activeSlots,
          isolationMode: snap.isolationMode ?? "exclusive",
        },
      ];
    },
  };
}
