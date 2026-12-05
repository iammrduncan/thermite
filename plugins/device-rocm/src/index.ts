import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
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
type MSpec = Parameters<DevicePlugin["measure"]>[0];
type ExecRes = { ok: boolean; stdout: string; stderr: string; exitCode: number | null };
type G1 = { index: string; id: string; name: string; memoryBytes?: number };
type G2 = { memoryUsedBytes?: number; utilizationPct?: number; temperatureC?: number };
type O1 = {
  exec?: RocmExec;
  exists?: (p: string) => boolean;
  canRead?: (p: string) => boolean;
  kfdPath?: string;
  driPath?: string;
};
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

export type RocmExecResult = R<ExecRes>;
export type RocmExec = (a: readonly string[], o?: R<{ timeoutMs?: number }>) => Promise<R<ExecRes>>;
export type RocmParsedGpu = R<G1 & G2 & { driverVersion?: string }>;
export type RocmPidSummary = R<{ globalCount: number; perCard: ReadonlyMap<string, number> }>;
export type RocmDevicePlugin = DevicePlugin & { telemetry(): Promise<readonly DeviceTelemetry[]> };
export type RocmDeviceOptions = R<O1 & { drainMaxUtilPct?: number; killGraceMs?: number }>;

export const ROCM_DEVICE_MANIFEST: PluginManifest = parsePluginManifest(
  JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")),
);

const POSIX = process.platform !== "win32";
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const valErr = (m: string) => new ThermiteError("VALIDATION_ERROR", m);
const conflictErr = (m: string) => new ThermiteError("CONFLICT", m);
const dedupe = (ids: readonly string[]) => [...new Set(ids)];
const PROBE_BASE = ["rocm-smi", "--showproductname", "--showmeminfo", "vram", "--showuse"] as const;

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

const defaultExec: RocmExec = async (argv, opts) => {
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
const checkSafeBytes = (n: number, allowZero: boolean): number | undefined =>
  Number.isSafeInteger(n) && (allowZero ? n >= 0 : n > 0) ? n : undefined;

const num = (raw: unknown): number | undefined => {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().replace(/%$/, "");
  return s && !/^(?:n\/a|unknown|none|-)$/i.test(s) && Number.isFinite(+s) ? +s : undefined;
};

export function parseBytes(raw: unknown, key = "", allowZero = false): number | undefined {
  const keyUnit = key.match(/\((TiB|TB|GiB|GB|MiB|MB|KiB|KB|Bytes|B)\)/i)?.[1]?.toLowerCase();
  const keyMult = keyUnit ? (UNIT_MULT[keyUnit] ?? 1) : 1;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return undefined;
    return checkSafeBytes(Math.round(raw * keyMult), allowZero);
  }
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s || s.startsWith("-") || /^(?:n\/a|unknown|none|-)$/i.test(s)) return undefined;
  const leadUnit = s.match(/^\+?(\d+(?:\.\d+)?)\s*(TiB|TB|GiB|GB|MiB|MB|KiB|KB|Bytes|B)\b/i);
  if (leadUnit?.[1] && leadUnit[2]) {
    const mult = UNIT_MULT[leadUnit[2].toLowerCase()] ?? 0;
    return checkSafeBytes(Math.round(Number(leadUnit[1]) * mult), allowZero);
  }
  if (/^\+?\d+$/.test(s) && keyMult === 1) {
    try {
      const big = BigInt(s.replace(/^\+/, ""));
      if (big > MAX_SAFE_BIG) return undefined;
      return allowZero ? Number(big) : big > 0n ? Number(big) : undefined;
    } catch {
      return undefined;
    }
  }
  if (/^\+?\d+(?:\.\d+)?$/.test(s)) {
    return checkSafeBytes(Math.round(Number(s) * keyMult), allowZero);
  }
  return undefined;
}

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let [cur, q] = ["", false];
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (q && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else q = !q;
    } else if (ch === "," && !q) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function gpuOf(
  idx: string,
  rows: readonly (readonly [string, unknown])[],
  drv?: string,
): RocmParsedGpu {
  let [name, fallback] = ["", ""];
  let [mem, used, util, temp]: (number | undefined)[] = [
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  for (const [k, v] of rows) {
    const [l, s] = [k.toLowerCase(), typeof v === "string" ? v.trim() : ""];
    if (!name && /(?:card series|product name)/.test(l)) name = s;
    else if (!fallback && /(?:device name|card model)/.test(l)) fallback = s;
    if (l.includes("vram") && l.includes("total") && l.includes("used")) {
      used ??= parseBytes(v, k, true);
    } else if (l.includes("vram") && l.includes("total")) {
      mem ??= parseBytes(v, k, false);
    } else if (/(?:gpu use|gpu activity|gfx activity)/.test(l)) util ??= num(v);
    else if (l.includes("temperature")) temp ??= num(v);
  }
  return {
    index: idx,
    id: `rocm-${idx}`,
    name: name || fallback || `AMD ROCm GPU ${idx}`,
    ...(mem !== undefined && mem > 0 ? { memoryBytes: mem } : {}),
    ...(used !== undefined ? { memoryUsedBytes: used } : {}),
    ...(util !== undefined ? { utilizationPct: util } : {}),
    ...(temp !== undefined ? { temperatureC: temp } : {}),
    ...(drv ? { driverVersion: drv } : {}),
  };
}

function parseJsonObject(stdout: string): Record<string, unknown> | null {
  const t = stdout.trim();
  const end = t.lastIndexOf("}");
  if (!t || end < 0) return null;
  for (let i = t.indexOf("{"); i >= 0 && i < end; i = t.indexOf("{", i + 1)) {
    try {
      const p: unknown = JSON.parse(t.slice(i, end + 1));
      if (typeof p === "object" && p && !Array.isArray(p)) return p as Record<string, unknown>;
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  return null;
}

export function parseRocmSmiOutput(stdout: string): readonly RocmParsedGpu[] {
  const t = stdout.trim();
  if (!t) return [];
  const root = parseJsonObject(t);
  if (root) {
    const sys =
      typeof root.system === "object" && root.system && !Array.isArray(root.system)
        ? root.system
        : null;
    const dv = sys
      ? Object.entries(sys).find(([k, v]) => /driver version/i.test(k) && typeof v === "string")
      : null;
    const drv = typeof dv?.[1] === "string" ? dv[1].trim() || undefined : undefined;
    const out = Object.entries(root).flatMap(([k, v]) => {
      const m = k.match(/^card(\d+)$/i);
      return m?.[1] && typeof v === "object" && v && !Array.isArray(v)
        ? [gpuOf(m[1], Object.entries(v), drv)]
        : [];
    });
    return out.sort((a, b) => Number(a.index) - Number(b.index));
  }
  const lines = t
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const hi = lines.findIndex((l) => l.includes(",") && /^(?:device|card)\b/i.test(l));
  if (hi < 0) return [];
  const hdr = splitCsv(lines[hi] ?? "");
  return lines
    .slice(hi + 1)
    .flatMap((line) => {
      const c = splitCsv(line);
      const m = (c[0] ?? "").match(/^(?:card)?(\d+)$/i);
      return m?.[1]
        ? [
            gpuOf(
              m[1],
              hdr.slice(1).map((h, i) => [h, c[i + 1] ?? ""] as const),
            ),
          ]
        : [];
    })
    .sort((a, b) => Number(a.index) - Number(b.index));
}

const activePid = (v: unknown) => {
  if (typeof v !== "string") return true;
  const rawCount = v.split(",")[1]?.trim();
  if (!rawCount) return true;
  const g = Number(rawCount);
  return !Number.isFinite(g) || g > 0;
};

export function parseRocmSmiPids(stdout: string): RocmPidSummary {
  const perCard = new Map<string, number>();
  let globalCount = 0;
  const t = stdout.trim();
  if (!t) return { globalCount, perCard };
  const root = parseJsonObject(t);
  if (root) {
    for (const [scope, val] of Object.entries(root)) {
      if (typeof val !== "object" || !val || Array.isArray(val)) continue;
      const cnt = Object.entries(val).filter(
        ([k, e]) => /^PID\d+$/i.test(k) && activePid(e),
      ).length;
      const cm = scope.match(/^card(\d+)$/i);
      if (cm?.[1]) perCard.set(`rocm-${cm[1]}`, cnt);
      else globalCount += cnt;
    }
    return { globalCount, perCard };
  }
  for (const line of t.split(/\r?\n/)) {
    if (/no\s+kfd\s+pids|no\s+running/i.test(line)) continue;
    const m = line.match(/^\s*(\d+)(?:,|\s+)[^\s,]+(?:,|\s+)(\d+)\b/);
    if (m?.[1] && Number(m[2]) > 0) globalCount += 1;
  }
  return { globalCount, perCard };
}

const rocmIdx = (raw: string) => {
  const idx = raw.startsWith("rocm-") ? raw.slice(5) : raw;
  if (!/^\d+$/.test(idx)) throw valErr(`Invalid ROCm device id: ${raw}`);
  return idx;
};
const toRocmId = (raw: string) => `rocm-${rocmIdx(raw)}`;
const buildEnv = (ids: readonly string[]) => {
  const idx = ids.map(rocmIdx).join(",");
  return {
    THERMITE_DEVICE_IDS: ids.join(","),
    ROCR_VISIBLE_DEVICES: idx,
    HIP_VISIBLE_DEVICES: idx,
  };
};

const ROCM_RUNTIME_HINTS: DeviceRuntimeHints = {
  baseImages: ["docker.io/rocm/pytorch:latest"],
  defaultTmpfsMb: 1024,
  defaultMaxProcs: 1024,
  notes: "AMD ROCm GPUs pass /dev/kfd and /dev/dri with video and render groups.",
};
const defaultCanRead = (p: string) => {
  try {
    accessSync(p, constants.R_OK);
    return true;
  } catch {
    return false;
  }
};

export function createRocmDevicePlugin(opts?: RocmDeviceOptions): RocmDevicePlugin {
  const [exec, exists] = [opts?.exec ?? defaultExec, opts?.exists ?? existsSync];
  const canRead = opts?.canRead ?? defaultCanRead;
  const [kfdPath, driPath, maxUtil] = [
    opts?.kfdPath ?? "/dev/kfd",
    opts?.driPath ?? "/dev/dri",
    opts?.drainMaxUtilPct ?? 15,
  ];
  if (!Number.isFinite(maxUtil) || maxUtil < 0 || maxUtil > 100) {
    throw valErr(`Invalid drainMaxUtilPct: ${String(opts?.drainMaxUtilPct)}`);
  }
  const allocations = new Map<string, { jobId: string; token: symbol }>();
  const hasKfd = () => {
    try {
      return exists(kfdPath);
    } catch {
      return false;
    }
  };
  async function probeGpus() {
    if (!hasKfd()) return [];
    const r = await exec([...PROBE_BASE, "--json"]);
    if (r.ok) {
      const parsed = parseRocmSmiOutput(r.stdout);
      if (parsed.length > 0 || parseJsonObject(r.stdout) !== null) return parsed;
    } else if (r.exitCode === null || /ENOENT/i.test(r.stderr)) {
      return [];
    }
    const csv = await exec([...PROBE_BASE, "--csv"]);
    return csv.ok ? parseRocmSmiOutput(csv.stdout) : [];
  }
  async function queryPids() {
    const r = await exec(["rocm-smi", "--showpids", "--json"]);
    if (r.ok) {
      if (parseJsonObject(r.stdout) !== null || /no\s+kfd\s+pids|no\s+running/i.test(r.stdout)) {
        return parseRocmSmiPids(r.stdout);
      }
      const parsed = parseRocmSmiPids(r.stdout);
      if (parsed.globalCount > 0 || parsed.perCard.size > 0) return parsed;
    } else if (r.exitCode === null || /ENOENT/i.test(r.stderr)) {
      return null;
    }
    const plain = await exec(["rocm-smi", "--showpids"]);
    return plain.ok ? parseRocmSmiPids(plain.stdout) : null;
  }
  const pidsFor = (p: RocmPidSummary, ids: readonly string[]) =>
    p.globalCount + ids.reduce((s, id) => s + (p.perCard.get(id) ?? 0), 0);

  return {
    id: "device-rocm",
    version: ROCM_DEVICE_MANIFEST.version,
    runtimeHints: ROCM_RUNTIME_HINTS,
    async probe(): Promise<readonly DeviceInfo[]> {
      return (await probeGpus()).map((g) => ({
        id: g.id,
        kind: "gpu",
        name: g.name,
        capabilities: g.driverVersion
          ? ["gpu", "rocm", "hip", `driver:${g.driverVersion}`]
          : ["gpu", "rocm", "hip"],
        ...(g.memoryBytes !== undefined ? { memoryBytes: g.memoryBytes } : {}),
      }));
    },
    async allocate(ids, jobId) {
      if (!jobId.trim()) throw valErr("jobId must not be empty");
      const gpus = await probeGpus();
      let target: string[];
      if (ids.length) {
        target = dedupe(ids.map(toRocmId));
      } else {
        if (!gpus.length) throw valErr("No ROCm devices available");
        const free = gpus.find((g) => !allocations.has(g.id));
        if (!free) throw conflictErr("All ROCm devices are currently allocated");
        target = [free.id];
      }
      const valid = new Set(gpus.map((g) => g.id));
      for (const id of target) if (!valid.has(id)) throw valErr(`Unknown ROCm device: ${id}`);
      for (const id of target) {
        const cur = allocations.get(id);
        if (cur) throw conflictErr(`ROCm device ${id} allocated to job ${cur.jobId}`);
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
      return {
        deviceIds: target,
        env: buildEnv(target),
        containerDevices: ["/dev/kfd", "/dev/dri"],
        containerGroups: ["video", "render"],
        release,
      };
    },
    async selfTest(_ctx: DeviceSelfTestContext) {
      const checkNode = (p: string) => {
        try {
          return exists(p) && canRead(p);
        } catch {
          return false;
        }
      };
      const kfdOk = checkNode(kfdPath);
      const driOk = checkNode(driPath);
      const probes = {
        kfd: kfdOk ? "ok" : `missing or unreadable: ${kfdPath}`,
        dri: driOk ? "ok" : `missing or unreadable: ${driPath}`,
      };
      return kfdOk && driOk
        ? {
            ok: true,
            devicePluginId: "device-rocm",
            probes,
            detail: "/dev/kfd + /dev/dri ready (video/render)",
          }
        : {
            ok: false,
            devicePluginId: "device-rocm",
            probes,
            detail:
              "ROCm device nodes unavailable or unreadable (/dev/kfd, /dev/dri). Ensure runner user is in video and render groups.",
          };
    },
    async checkDrained(ids) {
      let req: string[];
      try {
        req = dedupe(ids.map(toRocmId));
      } catch (e) {
        return { drained: false, detail: e instanceof Error ? e.message : String(e) };
      }
      const held = req.find((id) => allocations.has(id));
      if (held) {
        return { drained: false, detail: `${held} allocated to ${allocations.get(held)?.jobId}` };
      }
      if (!hasKfd()) return { drained: false, detail: `${kfdPath} unavailable` };
      const [gpus, pids] = await Promise.all([probeGpus(), queryPids()]);
      if (!gpus.length || pids === null) return { drained: false, detail: "rocm-smi unavailable" };
      const byId = new Map(gpus.map((g) => [g.id, g]));
      const sel: RocmParsedGpu[] = [];
      for (const id of req.length ? req : gpus.map((g) => g.id)) {
        const g = byId.get(id);
        if (!g) return { drained: false, detail: `Unknown ROCm device: ${id}` };
        const h = allocations.get(id);
        if (h) return { drained: false, detail: `${id} allocated to ${h.jobId}` };
        sel.push(g);
      }
      const active = pidsFor(
        pids,
        sel.map((g) => g.id),
      );
      if (active > 0) return { drained: false, detail: `${active} active compute process(es)` };
      const busy = sel.find((g) => (g.utilizationPct ?? 0) > maxUtil);
      return busy
        ? { drained: false, detail: `${busy.id} utilization ${busy.utilizationPct}% > ${maxUtil}%` }
        : { drained: true };
    },
    async measure(spec: MSpec, signal: AbortSignal) {
      if (!spec.command.length) throw valErr("Measurement command must not be empty");
      const target = spec.deviceIds.length ? dedupe(spec.deviceIds.map(toRocmId)) : [];
      const env = { ...process.env, ...(target.length ? buildEnv(target) : {}) };
      const o = {
        cwd: spec.workDir,
        env,
        timeoutMs: spec.timeoutMs,
        killGraceMs: opts?.killGraceMs,
      };
      const r = await runPgid(spec.command, { ...o, signal, tail: true });
      const ok = r.exitCode === 0 && !r.killed;
      const metrics = parseLastLineMetrics(r.stdout);
      return metrics ? { ok, metrics, exitCode: r.exitCode } : { ok, exitCode: r.exitCode };
    },
    async telemetry(): Promise<readonly DeviceTelemetry[]> {
      if (!hasKfd()) return [];
      const [gpus, pids] = await Promise.all([probeGpus(), queryPids()]);
      return gpus.map((g) => {
        const idle = (pids ? pidsFor(pids, [g.id]) : 1) === 0 && (g.utilizationPct ?? 0) <= maxUtil;
        const u = g.utilizationPct !== undefined ? { utilizationPct: g.utilizationPct } : {};
        const m = g.memoryUsedBytes !== undefined ? { memoryUsedBytes: g.memoryUsedBytes } : {};
        const c = g.temperatureC !== undefined ? { temperatureC: g.temperatureC } : {};
        return { id: g.id, drained: !allocations.has(g.id) && idle, ...u, ...m, ...c };
      });
    },
  };
}

export function createRocmPlugin(opts?: RocmDeviceOptions): {
  manifest: PluginManifest;
  setup: PluginSetup;
} {
  const setup: PluginSetup = (t: PluginApi) => {
    let drainMaxUtilPct = opts?.drainMaxUtilPct;
    if (drainMaxUtilPct === undefined && t.settings.drainMaxUtilPct !== undefined) {
      const raw = t.settings.drainMaxUtilPct.trim();
      if (!raw) throw valErr("Invalid drainMaxUtilPct: must not be blank");
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        throw valErr(`Invalid drainMaxUtilPct: ${t.settings.drainMaxUtilPct}`);
      }
      drainMaxUtilPct = n;
    }
    const device = createRocmDevicePlugin({
      ...opts,
      kfdPath: opts?.kfdPath ?? (t.settings.kfdPath || "/dev/kfd"),
      drainMaxUtilPct,
    });
    t.registerDevice(device);
    t.provide({ device });
  };
  return { manifest: ROCM_DEVICE_MANIFEST, setup };
}
