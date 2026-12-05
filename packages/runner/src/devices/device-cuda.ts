import { existsSync } from "node:fs";
import type {
  DeviceRuntimeHints,
  DeviceSelfTestContext,
  DeviceSelfTestReport,
} from "@thermite/core/plugin";
import type { DevicePluginWithTelemetry, ExecProbe } from "./device-cpu.ts";
import { createAllocationTracker, defaultExecProbe, runDeviceMeasure } from "./device-cpu.ts";

export type CudaDeviceOptions = Readonly<{
  execProbe?: ExecProbe;
  drainMaxUtilPct?: number;
  exists?: (p: string) => boolean;
  cdiPaths?: readonly string[];
}>;
type R1 = { index: string; id: string; name: string; mem?: number; used?: number };
type Row = Readonly<R1 & { util?: number; temp?: number; driver?: string }>;
const DEFAULT_CDI_PATHS = ["/etc/cdi/nvidia.yaml", "/var/run/cdi/nvidia.yaml"] as const;
const CUDA_RUNTIME_HINTS: DeviceRuntimeHints = {
  baseImages: [
    "nvcr.io/nvidia/cuda:12.8.0-devel-ubuntu24.04",
    "docker.io/nvidia/cuda:12.6.3-devel-ubuntu24.04",
  ],
  defaultTmpfsMb: 1024,
  defaultMaxProcs: 1024,
  notes: "CUDA GPUs are passed into containers via NVIDIA CDI (nvidia.com/gpu=<idx>).",
};
const GPU_Q =
  "--query-gpu=index,name,memory.total,memory.used,utilization.gpu,temperature.gpu,driver_version";
const [APPS_Q, FMT] = ["--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"];
const num = (s?: string) => (s && !s.startsWith("[") && Number.isFinite(+s) ? +s : undefined);
const toB = (n?: number) => (n !== undefined ? Math.round(n * 1048576) : undefined);
const cudaIdx = (id: string) => {
  const idx = id.startsWith("cuda-") ? id.slice(5) : id;
  if (!/^\d+$/.test(idx)) throw new Error(`Invalid CUDA device id: ${id}`);
  return idx;
};
const toId = (id: string) => `cuda-${cudaIdx(id)}`;
const parseCsv = (stdout: string): Row[] =>
  stdout.split(/\r?\n/).flatMap((line) => {
    const c = line.split(",").map((v) => v.trim());
    const [index, name] = c;
    if (!index || !/^\d+$/.test(index) || !name) return [];
    const [mem, used, util, temp] = [toB(num(c[2])), toB(num(c[3])), num(c[4]), num(c[5])];
    const driver = c[6] && !c[6].startsWith("[") ? c[6] : undefined;
    return [{ index, id: `cuda-${index}`, name, mem, used, util, temp, driver }];
  });
export function createCudaDevicePlugin(opts?: CudaDeviceOptions): DevicePluginWithTelemetry {
  const [exec, maxUtil] = [opts?.execProbe ?? defaultExecProbe, opts?.drainMaxUtilPct ?? 15];
  const exists = opts?.exists ?? existsSync;
  const cdiPaths = opts?.cdiPaths ?? DEFAULT_CDI_PATHS;
  const tr = createAllocationTracker(1);
  const gpus = () => exec(["nvidia-smi", GPU_Q, FMT]).then((r) => (r.ok ? parseCsv(r.stdout) : []));
  const apps = async (idx: readonly string[]) => {
    const r = await exec(["nvidia-smi", ...(idx.length ? ["-i", idx.join(",")] : []), APPS_Q, FMT]);
    if (!r.ok) return null;
    return r.stdout.split(/\r?\n/).filter((l) => l.trim() && !/no running/i.test(l)).length;
  };
  return {
    id: "device-cuda",
    version: "1.0.0",
    runtimeHints: CUDA_RUNTIME_HINTS,
    async probe() {
      return (await gpus()).map((r) => {
        const capabilities = r.driver ? ["cuda", "gpu", `driver:${r.driver}`] : ["cuda", "gpu"];
        const base = { id: r.id, kind: "cuda", name: r.name, capabilities };
        return r.mem !== undefined ? { ...base, memoryBytes: r.mem } : base;
      });
    },
    async allocate(ids, jobId) {
      const rows = await gpus();
      const target = ids.length ? ids.map(toId) : rows.slice(0, 1).map((r) => r.id);
      if (!target.length) throw new Error("No CUDA devices available");
      if (rows.length && target.some((id) => !rows.some((r) => r.id === id)))
        throw new Error("Unknown CUDA device");
      const [v, t] = [target.map(cudaIdx).join(","), target.join(",")];
      const base = tr.acquire(target, jobId, { CUDA_VISIBLE_DEVICES: v, THERMITE_DEVICE_IDS: t });
      return {
        ...base,
        containerDevices: target.map((id) => `nvidia.com/gpu=${cudaIdx(id)}`),
        containerGroups: [],
      };
    },
    async checkDrained(ids) {
      const target = ids.map(toId);
      if (target.length && tr.busy(target)) return { drained: false, detail: "device allocated" };
      const [rows, n] = await Promise.all([gpus(), apps(target.map(cudaIdx))]);
      if (n === null || !rows.length) return { drained: false, detail: "nvidia-smi unavailable" };
      if (n > 0) return { drained: false, detail: `${n} active compute app(s)` };
      const sel = target.length ? rows.filter((r) => target.includes(r.id)) : rows;
      const busy = sel.find((r) => (r.util ?? 0) > maxUtil);
      return busy
        ? { drained: false, detail: `${busy.id} utilization ${busy.util}% > ${maxUtil}%` }
        : { drained: true };
    },
    measure(s, sig) {
      const env: Record<string, string> = { THERMITE_DEVICE_IDS: s.deviceIds.join(",") };
      if (s.deviceIds.length) env.CUDA_VISIBLE_DEVICES = s.deviceIds.map(cudaIdx).join(",");
      return runDeviceMeasure(s, sig, env);
    },
    async selfTest(ctx: DeviceSelfTestContext): Promise<DeviceSelfTestReport> {
      const rows = await gpus();
      if (!rows.length) {
        return {
          ok: false,
          devicePluginId: "device-cuda",
          probes: { nvidia_smi: "unavailable" },
          detail: "nvidia-smi unavailable or no CUDA GPUs detected.",
        };
      }
      const driver = rows[0]?.driver;
      const smiVal = driver ? `ok (driver ${driver})` : "ok";
      if (ctx.wallBoundary !== "container") {
        return {
          ok: true,
          devicePluginId: "device-cuda",
          probes: { nvidia_smi: smiVal },
          detail: driver ? `Host CUDA ready · driver ${driver}` : "Host CUDA ready",
        };
      }
      const foundCdi = cdiPaths.find((p) => {
        try {
          return exists(p);
        } catch {
          return false;
        }
      });
      if (!foundCdi) {
        return {
          ok: false,
          devicePluginId: "device-cuda",
          probes: { nvidia_smi: smiVal, cdi_spec: "missing: /etc/cdi/nvidia.yaml" },
          detail:
            "CUDA container passthrough unavailable: /etc/cdi/nvidia.yaml not found. Run 'sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml' and reverify.",
        };
      }
      const listed = await exec(["nvidia-ctk", "cdi", "list"]);
      if (!listed.ok || !listed.stdout.includes("nvidia.com/gpu=")) {
        const why = listed.stderr.trim() || "no nvidia.com/gpu= entries listed";
        return {
          ok: false,
          devicePluginId: "device-cuda",
          probes: { nvidia_smi: smiVal, cdi_spec: foundCdi, cdi_list: `failed: ${why}` },
          detail:
            "CUDA CDI spec invalid or incomplete. Run 'sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml' and reverify.",
        };
      }
      return {
        ok: true,
        devicePluginId: "device-cuda",
        probes: { nvidia_smi: smiVal, cdi_spec: foundCdi, cdi_list: "ok" },
        detail: driver ? `CDI ready · driver ${driver}` : "CDI ready",
      };
    },
    telemetry: async () =>
      Promise.all(
        (await gpus()).map(async (r) => {
          const ok = (await apps([r.index])) === 0 && (r.util ?? 0) <= maxUtil;
          const u = r.util !== undefined ? { utilizationPct: r.util } : {};
          const m = r.used !== undefined ? { memoryUsedBytes: r.used } : {};
          const c = r.temp !== undefined ? { temperatureC: r.temp } : {};
          return { id: r.id, drained: !tr.busy([r.id]) && ok, ...u, ...m, ...c };
        }),
      ),
  };
}
