import type { DeviceRuntimeHints, DeviceSelfTestContext } from "@thermite/core/plugin";
import type { DevicePluginWithTelemetry, ExecProbe } from "./device-cpu.ts";
import { defaultExecProbe, singleDev } from "./device-cpu.ts";

export type MetalDeviceOptions = Readonly<{ platform?: string; execProbe?: ExecProbe }>;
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
  const { tr, idsOr, allocate, measure } = singleDev("metal-0", "Metal", 1, {
    MLX_METAL_DEVICE: "0",
  });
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
    const caps = mlx.ok && mlx.stdout.trim() === "ok" ? ["metal", "gpu", "mlx"] : ["metal", "gpu"];
    const dev = { id: "metal-0", kind: "metal", name, capabilities: caps };
    return Number.isFinite(mem) && mem > 0 ? [{ ...dev, memoryBytes: mem }] : [dev];
  };
  return {
    id: "device-metal",
    version: "1.0.0",
    runtimeHints: METAL_RUNTIME_HINTS,
    probe,
    async allocate(ids, jobId) {
      if (plat !== "darwin") throw new Error("Metal devices require darwin");
      return allocate(ids, jobId);
    },
    async checkDrained(ids) {
      if (plat !== "darwin") return { drained: false, detail: "metal requires darwin" };
      const busy = tr.busy(idsOr(ids));
      return busy ? { drained: false, detail: "device allocated" } : { drained: true };
    },
    measure,
    async selfTest(ctx: DeviceSelfTestContext) {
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
        probes: { metal: "ok" },
        detail: devs[0]?.name ?? "Apple Metal ready",
      };
    },
    telemetry: async () => (await probe()).map((d) => ({ id: d.id, drained: !tr.busy([d.id]) })),
  };
}
