import type { GpuIsolationMode } from "@thermite/core/machine";
import { MIN_GPU_MILLI_SHARE, WHOLE_GPU_MILLI_SHARE } from "@thermite/core/machine";
import type {
  DeviceAllocateOptions,
  DeviceRuntimeHints,
  DeviceSelfTestContext,
  DeviceSelfTestReport,
} from "@thermite/core/plugin";
import type { DevicePluginWithTelemetry, ExecProbe } from "./device-cpu.ts";
import { defaultExecProbe, runDeviceMeasure } from "./device-cpu.ts";
import { createFractionalAllocationTracker } from "./tracker.ts";

export type MetalDeviceOptions = Readonly<{ platform?: string; execProbe?: ExecProbe }>;
export const METAL_UNISOLATED_TIME_SLICE_NOTICE =
  "UNISOLATED_GPU_SHARE: Apple Metal GPU sharing is cooperative time-slicing only; zero hardware VRAM/compute partitioning";

const METAL_RUNTIME_HINTS: DeviceRuntimeHints = {
  defaultTmpfsMb: 512,
  defaultMaxProcs: 1024,
  notes: "Apple Metal / MLX requires macOS native host execution (--wall host).",
};
const parseDisplays = (stdout: string) => {
  try {
    const p: unknown = stdout.trim() ? JSON.parse(stdout) : null;
    const list = typeof p === "object" && p && "SPDisplaysDataType" in p ? p.SPDisplaysDataType : 0;
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item !== "object" || !item) continue;
      const g = (k: string) => {
        const v: unknown = Reflect.get(item, k);
        return typeof v === "string" ? v.trim() : "";
      };
      const [model, cores] = [g("sppci_model"), g("sppci_cores")];
      if (g("spdisplays_mtlgpufamilysupport") || model.toLowerCase().includes("apple"))
        return { model, cores, hasMetal: true };
    }
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
  return { hasMetal: false };
};
export function createMetalDevicePlugin(opts?: MetalDeviceOptions): DevicePluginWithTelemetry {
  const [plat, exec] = [opts?.platform ?? process.platform, opts?.execProbe ?? defaultExecProbe];
  const tr = createFractionalAllocationTracker({
    maxMilliPerDevice: WHOLE_GPU_MILLI_SHARE,
    minMilliShare: MIN_GPU_MILLI_SHARE,
  });
  const idsOr = (ids: readonly string[]) => (ids.length ? ids : ["metal-0"]);
  let lastMemBytes: number | undefined;

  const probe = async () => {
    if (plat !== "darwin") return [];
    const [b, m, d, mlx] = await Promise.all([
      exec(["sysctl", "-n", "machdep.cpu.brand_string"]),
      exec(["sysctl", "-n", "hw.memsize"]),
      exec(["system_profiler", "SPDisplaysDataType", "-json"]),
      exec(["python3", "-c", "import mlx.core; print('ok')"]),
    ]);
    const brand = b.ok ? b.stdout.trim() : "";
    const disp = d.ok ? parseDisplays(d.stdout) : { hasMetal: false };
    if (!brand.toLowerCase().includes("apple") && !disp.hasMetal) return [];
    const base = disp.model || brand || "Apple Silicon GPU";
    const name = disp.cores ? `${base} (${disp.cores}-core GPU)` : base;
    const mem = m.ok ? Number(m.stdout.trim()) : Number.NaN;
    const memoryBytes = Number.isFinite(mem) && mem > 0 ? mem : undefined;
    if (memoryBytes !== undefined) lastMemBytes = memoryBytes;
    const caps = mlx.ok && mlx.stdout.trim() === "ok" ? ["metal", "gpu", "mlx"] : ["metal", "gpu"];
    const dev = {
      id: "metal-0",
      kind: "metal",
      name,
      capabilities: caps,
      fractionalCapabilities: {
        supported: true,
        modes: ["exclusive", "unisolated_time_slice"] as readonly GpuIsolationMode[],
        minMilliShare: MIN_GPU_MILLI_SHARE,
        notice: METAL_UNISOLATED_TIME_SLICE_NOTICE,
      },
    };
    return memoryBytes !== undefined ? [{ ...dev, memoryBytes }] : [dev];
  };
  return {
    id: "device-metal",
    version: "1.0.0",
    runtimeHints: METAL_RUNTIME_HINTS,
    probe,
    async allocate(ids, jobId, allocOpts?: DeviceAllocateOptions) {
      if (plat !== "darwin") throw new Error("Metal devices require darwin");
      const target = idsOr(ids);
      if (target.some((id) => id !== "metal-0")) {
        throw new Error(`Unknown Metal device: ${target.join(",")}`);
      }
      const pref = allocOpts?.isolationPreference ?? "auto";
      if (pref === "mig" || pref === "mps") {
        throw new Error(
          `Metal GPU does not support ${pref} isolation; only whole-GPU exclusive or unisolated_time_slice is available`,
        );
      }
      const rawMilli = allocOpts?.milliShare ?? WHOLE_GPU_MILLI_SHARE;
      const wantExclusive =
        allocOpts?.exclusive === true || pref === "exclusive" || rawMilli >= WHOLE_GPU_MILLI_SHARE;
      const isolationMode: GpuIsolationMode = wantExclusive ? "exclusive" : "unisolated_time_slice";
      const env: Record<string, string> = {
        THERMITE_DEVICE_IDS: target.join(","),
        MLX_METAL_DEVICE: "0",
      };
      if (!wantExclusive && rawMilli < WHOLE_GPU_MILLI_SHARE) {
        const share = rawMilli / WHOLE_GPU_MILLI_SHARE;
        env.THERMITE_GPU_SHARE = String(share);
        env.THERMITE_GPU_ISOLATION_MODE = "unisolated_time_slice";
        env.THERMITE_GPU_ISOLATION_NOTICE = METAL_UNISOLATED_TIME_SLICE_NOTICE;
        const memLimitMb =
          allocOpts?.memoryLimitMb !== undefined && allocOpts.memoryLimitMb > 0
            ? Math.round(allocOpts.memoryLimitMb)
            : lastMemBytes !== undefined
              ? Math.max(1, Math.floor((lastMemBytes / (1024 * 1024)) * share))
              : undefined;
        if (memLimitMb !== undefined) {
          env.THERMITE_GPU_MEMORY_LIMIT_MB = String(memLimitMb);
        }
      }
      const base = tr.acquire(target, jobId, env, {
        milliShare: wantExclusive ? WHOLE_GPU_MILLI_SHARE : rawMilli,
        exclusive: wantExclusive,
        isolationMode,
      });
      return {
        deviceIds: base.deviceIds,
        env: base.env,
        isolationMode,
        ...(isolationMode === "unisolated_time_slice"
          ? { isolationNotice: METAL_UNISOLATED_TIME_SLICE_NOTICE }
          : {}),
        release: base.release,
      };
    },
    async checkDrained(ids, allocOpts?: DeviceAllocateOptions) {
      if (plat !== "darwin") return { drained: false, detail: "metal requires darwin" };
      const target = idsOr(ids);
      if (allocOpts?.exclusive === false) {
        const check = tr.canAcquire(target, "__drain_check__", {
          milliShare: allocOpts.milliShare ?? MIN_GPU_MILLI_SHARE,
          exclusive: false,
        });
        return check.ok
          ? { drained: true }
          : { drained: false, detail: check.reason ?? "device allocated" };
      }
      const busy = tr.busy(target);
      return busy ? { drained: false, detail: "device allocated" } : { drained: true };
    },
    measure: (s, sig) =>
      runDeviceMeasure(s, sig, {
        THERMITE_DEVICE_IDS: idsOr(s.deviceIds).join(","),
        MLX_METAL_DEVICE: "0",
      }),
    async selfTest(ctx: DeviceSelfTestContext): Promise<DeviceSelfTestReport> {
      if (ctx.wallBoundary === "container") {
        return {
          ok: false,
          devicePluginId: "device-metal",
          probes: { metal: "unsupported_in_container" },
          detail:
            "Metal GPU unavailable inside Linux container walls; join macOS runners with --wall host.",
        };
      }
      if (plat !== "darwin") {
        return {
          ok: false,
          devicePluginId: "device-metal",
          probes: { metal: "requires_darwin" },
          detail: "Metal devices require macOS (darwin).",
        };
      }
      const devs = await probe();
      if (!devs.length) {
        return {
          ok: false,
          devicePluginId: "device-metal",
          probes: { metal: "not_detected" },
          detail: "No Apple Metal GPU detected.",
        };
      }
      return {
        ok: true,
        devicePluginId: "device-metal",
        probes: {
          metal: "ok",
          fractional_isolation: `unisolated_time_slice: ${METAL_UNISOLATED_TIME_SLICE_NOTICE}`,
        },
        detail: devs[0]?.name ?? "Apple Metal ready",
      };
    },
    telemetry: async () =>
      (await probe()).map((d) => {
        const snap = tr.snapshot(d.id);
        return {
          id: d.id,
          drained: !tr.busy([d.id]),
          allocatedMilliShare: snap.allocatedMilli,
          activeSlots: snap.activeSlots,
          isolationMode: snap.isolationMode ?? "exclusive",
        };
      }),
  };
}
