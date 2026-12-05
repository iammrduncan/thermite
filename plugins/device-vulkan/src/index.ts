import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { readdir as fsReaddir, readFile as fsReadFile } from "node:fs/promises";
import { ThermiteError } from "@thermite/core/errors";
import type { DeviceInfo, DeviceTelemetry } from "@thermite/core/machine";
import {
  type DevicePlugin,
  type DeviceRuntimeHints,
  type DeviceSelfTestContext,
  type PluginApi,
  type PluginManifest,
  type PluginSetup,
  parsePluginManifest,
} from "@thermite/core/plugin";

type R<T> = Readonly<T>;
type StrMap = R<Record<string, string>>;
type MSpec = Parameters<DevicePlugin["measure"]>[0];
type ExecRes = { ok: boolean; stdout: string; stderr: string; exitCode: number | null };
type B1 = { busy: boolean; utilizationPct?: number; memoryUsedBytes?: number };
type G1 = { index: string; id: string; name: string; deviceType?: string; driverVersion?: string };
type G2 = { driverName?: string; driverInfo?: string; driverId?: string; apiVersion?: string };
type G3 = { vendorHex?: string; deviceHex?: string; memoryBytes?: number; renderNode?: string };
type O1 = {
  exec?: VulkanExec;
  exists?: (p: string) => boolean;
  canRead?: (p: string) => boolean;
  probeBusy?: VulkanBusyProbe;
};
type O2 = {
  readdir?: (p: string) => Promise<readonly string[]>;
  driDir?: string;
  icdPaths?: readonly string[];
};
type O3 = { icdFilenames?: string; platform?: string; drainMaxUtilPct?: number };
type PgO = R<{
  cwd?: string;
  env?: R<Record<string, string | undefined>>;
  timeoutMs?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  tail?: boolean;
  maxOutputBytes?: number;
}>;
type PgR = R<{ exitCode: number | null; stdout: string; stderr: string; killed: boolean }>;

export type VulkanExecResult = R<ExecRes>;
export type VulkanExec = (
  a: readonly string[],
  o?: R<{ timeoutMs?: number }>,
) => Promise<R<ExecRes>>;
export type VulkanBusyStatus = R<B1 & { temperatureC?: number; detail?: string }>;
export type VulkanParsedGpu = R<G1 & G2 & G3>;
export type VulkanBusyProbe = (gpu: VulkanParsedGpu) => Promise<VulkanBusyStatus>;
export type VulkanDevicePlugin = DevicePlugin & {
  telemetry(): Promise<readonly DeviceTelemetry[]>;
};
export type VulkanDeviceOptions = R<O1 & O2 & O3 & { killGraceMs?: number }>;

export const VULKAN_DEVICE_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const POSIX = process.platform !== "win32";
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const valErr = (m: string) => new ThermiteError("VALIDATION_ERROR", m);
const conflictErr = (m: string) => new ThermiteError("CONFLICT", m);
const dedupe = (ids: readonly string[]) => [...new Set(ids)];

const sigGrp = (pid: number, sig: NodeJS.Signals | 0): boolean => {
  for (const t of POSIX ? [-pid, pid] : [pid])
    try {
      process.kill(t, sig);
      return true;
    } catch (e) {
      const c = e instanceof Error && "code" in e ? e.code : undefined;
      if (c === "ESRCH" || (c === "EPERM" && t > 0)) return false;
      if (c !== "EPERM") throw e;
    }
  return false;
};

const capHead = (s: NodeJS.ReadableStream, max: number) => {
  const parts: Buffer[] = [];
  let kept = 0;
  s.on("data", (b: Buffer) => {
    if (kept >= max) return;
    const sl = b.subarray(0, max - kept);
    kept += sl.byteLength;
    parts.push(sl);
  });
  return () => Buffer.concat(parts).toString("utf8");
};

const capTail = (s: NodeJS.ReadableStream, max: number) => {
  const parts: Buffer[] = [];
  let total = 0;
  s.on("data", (b: Buffer) => {
    if (b.byteLength >= max) {
      parts.length = 0;
      parts.push(b.subarray(b.byteLength - max));
      total = max;
      return;
    }
    parts.push(b);
    total += b.byteLength;
    while (total > max && parts.length > 0) {
      const excess = total - max;
      const head = parts[0];
      if (!head) break;
      if (head.byteLength <= excess) {
        parts.shift();
        total -= head.byteLength;
      } else {
        parts[0] = head.subarray(excess);
        total -= excess;
      }
    }
  });
  return () => Buffer.concat(parts).toString("utf8");
};

function runPgid(argv: readonly string[], opts: PgO): Promise<PgR> {
  const [cmd, ...args] = argv;
  if (!cmd) return Promise.reject(valErr("Measurement command must not be empty"));
  if (opts.signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "", killed: true });
  }
  const grace = opts.killGraceMs ?? 250;
  const max = opts.maxOutputBytes ?? 256 * 1024;
  const cap = opts.tail ? capTail : capHead;
  return new Promise((resolve, reject) => {
    const so = { cwd: opts.cwd, env: opts.env, detached: POSIX };
    const child = spawn(cmd, args, { ...so, stdio: ["ignore", "pipe", "pipe"] });
    const [out, err] = [cap(child.stdout, max), cap(child.stderr, max)];
    let [done, killed, until] = [false, false, 0];
    let [tmr, gTmr]: (ReturnType<typeof setTimeout> | undefined)[] = [undefined, undefined];
    const stop = () => {
      if (killed) return;
      [killed, until] = [true, Date.now() + grace];
      if (child.pid && sigGrp(child.pid, "SIGTERM"))
        gTmr = setTimeout(() => child.pid && sigGrp(child.pid, "SIGKILL"), grace);
    };
    opts.signal?.addEventListener("abort", stop, { once: true });
    if ((opts.timeoutMs ?? 0) > 0) tmr = setTimeout(stop, opts.timeoutMs);
    const claim = () => {
      if (done) return false;
      done = true;
      clearTimeout(tmr);
      opts.signal?.removeEventListener("abort", stop);
      return true;
    };
    child.on("error", (e) => {
      if (claim()) {
        clearTimeout(gTmr);
        reject(e);
      }
    });
    child.on("close", (exitCode) => {
      if (!claim()) return;
      void (async () => {
        if (killed && child.pid && POSIX) {
          while (Date.now() < until && sigGrp(child.pid, 0)) await wait(15);
          if (sigGrp(child.pid, 0)) sigGrp(child.pid, "SIGKILL");
          for (const e = Date.now() + 250; Date.now() < e && sigGrp(child.pid, 0); ) await wait(10);
        }
        clearTimeout(gTmr);
        return { exitCode, stdout: out(), stderr: err(), killed };
      })().then(resolve, reject);
    });
  });
}

const defaultExec: VulkanExec = async (argv, opts) => {
  try {
    const r = await runPgid(argv, {
      timeoutMs: opts?.timeoutMs ?? 5_000,
      maxOutputBytes: 1024 ** 2,
    });
    return {
      ok: r.exitCode === 0 && !r.killed,
      stdout: r.stdout,
      stderr: r.stderr,
      exitCode: r.exitCode,
    };
  } catch (e) {
    const stderr = e instanceof Error ? e.message : String(e);
    return { ok: false, stdout: "", stderr, exitCode: null };
  }
};

export function parseLastLineMetrics(stdout: string): R<Record<string, number>> | undefined {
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
}

const hexId = (raw?: string) => {
  const m = raw?.trim().match(/^(?:0x)?([0-9a-fA-F]{1,8})\b/);
  return m?.[1] ? m[1].toLowerCase().padStart(4, "0") : undefined;
};
const UNIT_MULT: Readonly<Record<string, number>> = {
  b: 1,
  bytes: 1,
  kb: 1000,
  kib: 1024,
  mb: 1000 ** 2,
  mib: 1024 ** 2,
  gb: 1000 ** 3,
  gib: 1024 ** 3,
  tb: 1000 ** 4,
  tib: 1024 ** 4,
};
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);
const safePosInt = (n: number): number | undefined =>
  Number.isSafeInteger(n) && n > 0 ? n : undefined;

export function parseBytes(raw: string): number | undefined {
  const s = raw.trim();
  if (!s || s.startsWith("-")) return undefined;
  const leadUnit = s.match(/^\+?(\d+(?:\.\d+)?)\s*(TiB|TB|GiB|GB|MiB|MB|KiB|KB|Bytes|B)\b/i);
  if (leadUnit?.[1] && leadUnit[2]) {
    const mult = UNIT_MULT[leadUnit[2].toLowerCase()] ?? 0;
    return safePosInt(Math.round(Number(leadUnit[1]) * mult));
  }
  const leadInt = s.match(/^\+?(\d+)(?=\s*(?:\(|$))/);
  if (leadInt?.[1]) {
    try {
      const big = BigInt(leadInt[1]);
      return big > 0n && big <= MAX_SAFE_BIG ? Number(big) : undefined;
    } catch {
      return undefined;
    }
  }
  const anyUnit = s.match(
    /(?:^|[\s(])(-)?(\d+(?:\.\d+)?)\s*(TiB|TB|GiB|GB|MiB|MB|KiB|KB|Bytes|B)\b/i,
  );
  if (anyUnit?.[2] && anyUnit[3]) {
    if (anyUnit[1]) return undefined;
    const mult = UNIT_MULT[anyUnit[3].toLowerCase()] ?? 0;
    return safePosInt(Math.round(Number(anyUnit[2]) * mult));
  }
  return undefined;
}
const HEAP_KEY = /^(?:memoryHeaps\[\d+\]\.size|heapSize|memorySize|deviceLocalMemoryBytes|size)$/i;

export function parseVulkanSummary(stdout: string): readonly VulkanParsedGpu[] {
  const blocks: { index: string; f: Record<string, string>; heap?: number }[] = [];
  let cur: { index: string; f: Record<string, string>; heap?: number } | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const gm = line.match(/^\s*GPU(\d+):\s*$/i);
    if (gm?.[1]) {
      cur = { index: gm[1], f: {} };
      blocks.push(cur);
      continue;
    }
    const kv = cur ? line.match(/^\s*([A-Za-z0-9_.[\]]+)\s*=\s*(.+?)\s*$/) : null;
    if (!cur || !kv?.[1] || !kv[2]) continue;
    const [k, v] = [kv[1], kv[2].trim()];
    if (HEAP_KEY.test(k)) {
      const b = parseBytes(v);
      if (b && (!cur.heap || b > cur.heap)) cur.heap = b;
    } else if (!(k in cur.f)) cur.f[k] = v;
  }
  return blocks.flatMap((b) => {
    const [name, deviceType] = [b.f.deviceName?.trim(), b.f.deviceType?.trim()];
    if (!name || deviceType === "PHYSICAL_DEVICE_TYPE_CPU") return [];
    const driverVersion = b.f.driverVersion?.split(/\s+/)[0]?.trim() || undefined;
    const [vendorHex, deviceHex] = [hexId(b.f.vendorID), hexId(b.f.deviceID)];
    const opt = {
      ...(deviceType ? { deviceType } : {}),
      ...(driverVersion ? { driverVersion } : {}),
      ...(b.f.driverName ? { driverName: b.f.driverName } : {}),
      ...(b.f.driverInfo ? { driverInfo: b.f.driverInfo } : {}),
      ...(b.f.driverID ? { driverId: b.f.driverID } : {}),
      ...(b.f.apiVersion ? { apiVersion: b.f.apiVersion } : {}),
      ...(vendorHex ? { vendorHex } : {}),
      ...(deviceHex ? { deviceHex } : {}),
      ...(b.heap ? { memoryBytes: b.heap } : {}),
    };
    return [{ index: b.index, id: `vulkan-${b.index}`, name, ...opt }];
  });
}

const drvMeta = (g: VulkanParsedGpu) =>
  `${g.driverName ?? ""} ${g.driverInfo ?? ""} ${g.driverId ?? ""}`;
const isMoltenVk = (g: VulkanParsedGpu) => /moltenvk/i.test(drvMeta(g));
const vulkanIdx = (raw: string) => {
  const idx = raw.startsWith("vulkan-") ? raw.slice(7) : raw;
  if (!/^\d+$/.test(idx)) throw valErr(`Invalid Vulkan device id: ${raw}`);
  return idx;
};
const toVkId = (raw: string) => `vulkan-${vulkanIdx(raw)}`;

function buildCaps(g: VulkanParsedGpu): readonly string[] {
  const caps = ["gpu", "vulkan"];
  if (g.deviceType === "PHYSICAL_DEVICE_TYPE_DISCRETE_GPU") caps.push("discrete");
  else if (g.deviceType === "PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU") caps.push("integrated");
  else if (g.deviceType === "PHYSICAL_DEVICE_TYPE_VIRTUAL_GPU") caps.push("virtual");
  if (isMoltenVk(g)) caps.push("moltenvk");
  if (/mesa|radv|anv/i.test(drvMeta(g))) caps.push("mesa");
  if (g.vendorHex) caps.push(`vendor:${g.vendorHex}`);
  if (g.deviceHex) caps.push(`device:${g.deviceHex}`);
  if (g.driverVersion) caps.push(`driver:${g.driverVersion}`);
  if (g.renderNode) caps.push(`dri:${g.renderNode}`);
  return caps;
}

const VULKAN_RUNTIME_HINTS: DeviceRuntimeHints = {
  baseImages: ["docker.io/library/ubuntu:24.04"],
  defaultTmpfsMb: 512,
  defaultMaxProcs: 1024,
  notes: "Vulkan GPUs pass DRI render nodes (/dev/dri/renderD*) with video and render groups.",
};
const DEFAULT_ICD_DIRS = ["/usr/share/vulkan/icd.d", "/etc/vulkan/icd.d"] as const;
const defaultCanRead = (p: string) => {
  try {
    accessSync(p, constants.R_OK);
    return true;
  } catch {
    return false;
  }
};

export function createVulkanDevicePlugin(opts?: VulkanDeviceOptions): VulkanDevicePlugin {
  const [exec, exists] = [opts?.exec ?? defaultExec, opts?.exists ?? existsSync];
  const canRead = opts?.canRead ?? defaultCanRead;
  const readdir = opts?.readdir ?? ((d: string) => fsReaddir(d));
  const [driDir, plat] = [opts?.driDir ?? "/dev/dri", opts?.platform ?? process.platform];
  const icdPaths = opts?.icdPaths ?? DEFAULT_ICD_DIRS;
  const [maxUtil, icd] = [opts?.drainMaxUtilPct ?? 15, opts?.icdFilenames?.trim() || undefined];
  if (!Number.isFinite(maxUtil) || maxUtil < 0 || maxUtil > 100) {
    throw valErr(`Invalid drainMaxUtilPct: ${String(opts?.drainMaxUtilPct)}`);
  }
  if (icd && /[\0\r\n]/.test(icd)) throw valErr("Invalid VK_ICD_FILENAMES setting");
  const allocations = new Map<string, { jobId: string; token: symbol }>();
  const known = new Map<string, VulkanParsedGpu>();

  const readNodes = async () => {
    try {
      if (!exists(driDir)) return [];
      return (await readdir(driDir))
        .filter((n) => /^renderD\d+$/.test(n))
        .sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)));
    } catch {
      return [];
    }
  };
  async function probeGpus() {
    const [nodes, res] = await Promise.all([readNodes(), exec(["vulkaninfo", "--summary"])]);
    if (!res.ok) return [];
    const usable = parseVulkanSummary(res.stdout).filter(
      (g) => isMoltenVk(g) || plat === "darwin" || nodes.length > 0,
    );
    const out = usable.map((g, i) =>
      nodes[i] && !isMoltenVk(g) ? { ...g, renderNode: nodes[i] } : g,
    );
    known.clear();
    for (const g of out) known.set(g.id, g);
    return out;
  }
  async function inspectBusy(g: VulkanParsedGpu): Promise<VulkanBusyStatus> {
    if (opts?.probeBusy) return opts.probeBusy(g);
    if (plat === "linux" && g.renderNode) {
      try {
        const p = `/sys/class/drm/${g.renderNode}/device/gpu_busy_percent`;
        const pct = Number((await fsReadFile(p, "utf8")).trim());
        if (Number.isFinite(pct)) {
          const detail = pct > maxUtil ? `${g.id} utilization ${pct}% > ${maxUtil}%` : undefined;
          return { busy: pct > maxUtil, utilizationPct: pct, ...(detail ? { detail } : {}) };
        }
      } catch {
        // Sysfs metric unavailable on this driver/host.
      }
    }
    return { busy: false };
  }
  const buildEnv = (ids: readonly string[], gpus?: readonly VulkanParsedGpu[]): StrMap => {
    const byId = new Map<string, VulkanParsedGpu>(known);
    for (const g of gpus ?? []) byId.set(g.id, g);
    const idx = ids.map(vulkanIdx);
    const firstId = ids[0];
    const firstGpu = firstId ? byId.get(firstId) : undefined;
    const primarySel =
      firstGpu?.vendorHex && firstGpu?.deviceHex
        ? `${firstGpu.vendorHex}:${firstGpu.deviceHex}`
        : (idx[0] ?? "0");
    return {
      THERMITE_DEVICE_IDS: ids.join(","),
      THERMITE_VULKAN_DEVICE: idx.join(","),
      MESA_VK_DEVICE_SELECT: primarySel,
      ...(icd ? { VK_ICD_FILENAMES: icd } : {}),
    };
  };

  return {
    id: "device-vulkan",
    version: VULKAN_DEVICE_MANIFEST.version,
    runtimeHints: VULKAN_RUNTIME_HINTS,
    async probe(): Promise<readonly DeviceInfo[]> {
      return (await probeGpus()).map((g) => ({
        id: g.id,
        kind: "gpu",
        name: g.name,
        capabilities: buildCaps(g),
        ...(g.memoryBytes !== undefined ? { memoryBytes: g.memoryBytes } : {}),
      }));
    },
    async allocate(ids, jobId) {
      if (!jobId.trim()) throw valErr("jobId must not be empty");
      const gpus = await probeGpus();
      let target: string[];
      if (ids.length) {
        target = dedupe(ids.map(toVkId));
      } else {
        if (!gpus.length) throw valErr("No Vulkan devices available");
        const free = gpus.find((g) => !allocations.has(g.id));
        if (!free) throw conflictErr("All Vulkan devices are currently allocated");
        target = [free.id];
      }
      const valid = new Set(gpus.map((g) => g.id));
      for (const id of target) if (!valid.has(id)) throw valErr(`Unknown Vulkan device: ${id}`);
      for (const id of target) {
        const cur = allocations.get(id);
        if (cur) throw conflictErr(`Vulkan device ${id} allocated to job ${cur.jobId}`);
      }
      const token = Symbol(jobId);
      for (const id of target) allocations.set(id, { jobId, token });
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        for (const id of target) {
          if (allocations.get(id)?.token === token) allocations.delete(id);
        }
      };
      const renderNodes = [
        ...new Set(
          target
            .map((id) => gpus.find((g) => g.id === id)?.renderNode)
            .filter((n): n is string => Boolean(n)),
        ),
      ];
      const containerDevices = renderNodes.length
        ? renderNodes.map((n) => `/dev/dri/${n}`)
        : ["/dev/dri"];
      return {
        deviceIds: target,
        env: buildEnv(target, gpus),
        containerDevices,
        containerGroups: ["video", "render"],
        release,
      };
    },
    async selfTest(_ctx: DeviceSelfTestContext) {
      const checkReadable = (p: string) => {
        try {
          return exists(p) && canRead(p);
        } catch {
          return false;
        }
      };
      const nodes = await readNodes();
      const readableNodes = nodes.filter((n) => {
        try {
          return canRead(`${driDir}/${n}`);
        } catch {
          return false;
        }
      });
      const driOk = readableNodes.length > 0;
      let icdOk = false;
      let icdStatus = "missing: Vulkan ICD";
      if (icd) {
        const files = icd.split(":").filter(Boolean);
        icdOk = files.length > 0 && files.every(checkReadable);
        icdStatus = icdOk ? "ok" : `missing or unreadable: ${icd}`;
      } else {
        const found = icdPaths.find(checkReadable);
        if (found) {
          icdOk = true;
          icdStatus = `ok (${found})`;
        }
      }
      const probes = {
        dri: driOk
          ? `ok (${readableNodes.join(",")})`
          : `missing or unreadable render node in ${driDir}`,
        icd: icdStatus,
      };
      return driOk && icdOk
        ? {
            ok: true,
            devicePluginId: "device-vulkan",
            probes,
            detail: `/dev/dri/${readableNodes[0]} + ICD ready (video/render)`,
          }
        : {
            ok: false,
            devicePluginId: "device-vulkan",
            probes,
            detail: !driOk
              ? "Vulkan DRI render node unavailable or unreadable under /dev/dri. Ensure runner user is in video and render groups."
              : "Vulkan ICD manifest directory unavailable or unreadable.",
          };
    },
    async checkDrained(ids) {
      let req: string[];
      try {
        req = dedupe(ids.map(toVkId));
      } catch (e) {
        return { drained: false, detail: e instanceof Error ? e.message : String(e) };
      }
      const held = req.find((id) => allocations.has(id));
      if (held) {
        return { drained: false, detail: `${held} allocated to ${allocations.get(held)?.jobId}` };
      }
      const gpus = await probeGpus();
      if (!gpus.length) return { drained: false, detail: "vulkan unavailable" };
      const byId = new Map(gpus.map((g) => [g.id, g]));
      for (const id of req.length ? req : gpus.map((g) => g.id)) {
        const g = byId.get(id);
        if (!g) return { drained: false, detail: `Unknown Vulkan device: ${id}` };
        const h = allocations.get(id);
        if (h) return { drained: false, detail: `${id} allocated to ${h.jobId}` };
        const st = await inspectBusy(g);
        if (st.busy || (st.utilizationPct ?? 0) > maxUtil) {
          const u = st.utilizationPct;
          const fb = u !== undefined ? `${g.id} utilization ${u}% > ${maxUtil}%` : `${g.id} busy`;
          return { drained: false, detail: st.detail ?? fb };
        }
      }
      return { drained: true };
    },
    async measure(spec: MSpec, signal: AbortSignal) {
      if (!spec.command.length) throw valErr("Measurement command must not be empty");
      const target = spec.deviceIds.length ? dedupe(spec.deviceIds.map(toVkId)) : [];
      if (target.length && target.some((id) => !known.has(id))) await probeGpus();
      const x = target.length ? buildEnv(target) : icd ? { VK_ICD_FILENAMES: icd } : {};
      const o = { cwd: spec.workDir, env: { ...process.env, ...x }, timeoutMs: spec.timeoutMs };
      const r = await runPgid(spec.command, {
        ...o,
        killGraceMs: opts?.killGraceMs,
        signal,
        tail: true,
      });
      const ok = r.exitCode === 0 && !r.killed;
      const metrics = parseLastLineMetrics(r.stdout);
      return metrics ? { ok, metrics, exitCode: r.exitCode } : { ok, exitCode: r.exitCode };
    },
    telemetry: async (): Promise<readonly DeviceTelemetry[]> =>
      Promise.all(
        (await probeGpus()).map(async (g) => {
          const st = await inspectBusy(g);
          const busy = st.busy || (st.utilizationPct ?? 0) > maxUtil;
          const u = st.utilizationPct !== undefined ? { utilizationPct: st.utilizationPct } : {};
          const m = st.memoryUsedBytes !== undefined ? { memoryUsedBytes: st.memoryUsedBytes } : {};
          const c = st.temperatureC !== undefined ? { temperatureC: st.temperatureC } : {};
          return { id: g.id, drained: !allocations.has(g.id) && !busy, ...u, ...m, ...c };
        }),
      ),
  };
}

export function createVulkanPlugin(opts?: VulkanDeviceOptions): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = (t: PluginApi) => {
    const device = createVulkanDevicePlugin({
      ...opts,
      driDir: opts?.driDir ?? (t.settings.driDir || "/dev/dri"),
      icdFilenames: opts?.icdFilenames ?? (t.settings.icdFilenames || undefined),
    });
    t.registerDevice(device);
    t.provide({ device });
  };
  return { manifest: VULKAN_DEVICE_MANIFEST, setup };
}
