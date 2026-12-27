import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sanitizeHiddenFeedbackCategory } from "@thermite/core/api";
import type {
  CpuCoreGroup,
  CpuCpusetMethod,
  CpuTopology,
  DeviceTelemetry,
  GpuIsolationMode,
} from "@thermite/core/machine";
import { MAX_CPU_ID, MIN_GPU_MILLI_SHARE, WHOLE_GPU_MILLI_SHARE } from "@thermite/core/machine";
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
export type CpusetCapability = R<{
  enforceable: boolean;
  method: CpuCpusetMethod;
  detail?: string;
}>;
export type ProbeCpuTopologyOptions = R<{
  sysfsRoot?: string;
  platform?: NodeJS.Platform;
  fallbackLogicalCpus?: number;
  cpusetCapability?: CpusetCapability;
}>;
export type CpuDeviceOptions = R<
  C1 & {
    loadAvg?: () => readonly number[];
    sysfsRoot?: string;
    platform?: NodeJS.Platform;
    cpusetCapability?: CpusetCapability | (() => CpusetCapability | Promise<CpusetCapability>);
  }
>;

const CPU_DIR_RE = /^cpu(\d+)$/;
const NODE_DIR_RE = /^node(\d+)$/;
const NON_NEG_INT_RE = /^\d+$/;

function parseSysfsCpuList(raw: string | null): number[] {
  if (!raw) return [];
  const ids = new Set<number>();
  for (const part of raw.trim().split(",")) {
    const token = part.trim();
    if (!token) continue;
    const [aStr, bStr, extra] = token.split("-");
    if (extra !== undefined || !aStr || !NON_NEG_INT_RE.test(aStr)) continue;
    const start = Number(aStr);
    const end = bStr === undefined ? start : NON_NEG_INT_RE.test(bStr) ? Number(bStr) : -1;
    if (start < 0 || end < start || end > MAX_CPU_ID) continue;
    for (let i = start; i <= end; i += 1) ids.add(i);
  }
  return [...ids].sort((a, b) => a - b);
}

const readSysfsText = async (filePath: string): Promise<string | null> =>
  fs
    .readFile(filePath, "utf8")
    .then((v) => v.trim())
    .catch(() => null);

async function readSysfsNonNegInt(filePath: string): Promise<number | null> {
  const raw = await readSysfsText(filePath);
  if (raw === null || !NON_NEG_INT_RE.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function buildUniformFallbackTopology(logicalCount: number, cap: CpusetCapability): CpuTopology {
  const count = Math.max(1, Math.floor(logicalCount));
  const logicalCpus = Array.from({ length: count }, (_, i) => i);
  return {
    physicalCores: count,
    logicalCpus: count,
    smtEnabled: false,
    hybrid: false,
    numaNodes: 1,
    groups: [
      {
        kind: "standard",
        label: "CPU cores",
        physicalCores: count,
        logicalCpus,
        primaryLogicalCpus: logicalCpus,
      },
    ],
    cpusetEnforceable: cap.enforceable,
    cpusetMethod: cap.method,
    ...(cap.detail ? { cpusetDetail: cap.detail } : {}),
  };
}

type PhysicalCoreCluster = R<{ cpus: readonly number[]; capacity: number | null }>;

function buildCoreGroup(
  kind: CpuCoreGroup["kind"],
  label: string,
  cores: readonly PhysicalCoreCluster[],
): CpuCoreGroup {
  const sorted = [...cores].sort((a, b) => (a.cpus[0] ?? 0) - (b.cpus[0] ?? 0));
  const logicalCpus = sorted.flatMap((c) => c.cpus).sort((a, b) => a - b);
  const primaryLogicalCpus = sorted.map((c) => c.cpus[0] as number);
  const smtSiblings = sorted.filter((c) => c.cpus.length > 1).map((c) => [...c.cpus]);
  return {
    kind,
    label,
    physicalCores: sorted.length,
    logicalCpus,
    primaryLogicalCpus,
    ...(smtSiblings.length > 0 ? { smtSiblings } : {}),
  };
}

/**
 * Pure read-only Linux sysfs CPU topology probe (zero shell-outs, zero root privileges).
 * Inject `sysfsRoot` (default `/sys/devices`) for deterministic fixture-based tests.
 */
export async function probeCpuTopology(opts?: ProbeCpuTopologyOptions): Promise<CpuTopology> {
  const platform = opts?.platform ?? process.platform;
  const fallbackLogical = Math.max(
    1,
    Math.floor(opts?.fallbackLogicalCpus ?? Math.max(1, os.cpus().length)),
  );
  const cap: CpusetCapability = opts?.cpusetCapability ?? {
    enforceable: false,
    method: "none",
    ...(platform !== "linux"
      ? { detail: `CPU pinning (--cpuset-cpus / taskset) is not supported on ${platform}` }
      : {}),
  };
  if (platform !== "linux") return buildUniformFallbackTopology(fallbackLogical, cap);

  const sysfsRoot = opts?.sysfsRoot ?? "/sys/devices";
  const cpuRoot = path.join(sysfsRoot, "system", "cpu");
  let onlineCpus = parseSysfsCpuList(await readSysfsText(path.join(cpuRoot, "online")));
  if (onlineCpus.length === 0) {
    const dirents = await fs.readdir(cpuRoot, { withFileTypes: true }).catch(() => []);
    const candidates = dirents
      .filter((d) => d.isDirectory() || d.isSymbolicLink())
      .map((d) => CPU_DIR_RE.exec(d.name)?.[1])
      .filter((s): s is string => s !== undefined)
      .map(Number)
      .filter((id) => id >= 0 && id <= MAX_CPU_ID);
    const checked = await Promise.all(
      candidates.map(async (id) =>
        (await readSysfsText(path.join(cpuRoot, `cpu${id}`, "online"))) === "0" ? null : id,
      ),
    );
    onlineCpus = checked.filter((id): id is number => id !== null).sort((a, b) => a - b);
  }
  if (onlineCpus.length === 0) return buildUniformFallbackTopology(fallbackLogical, cap);

  const onlineSet = new Set(onlineCpus);
  const perCpu = await Promise.all(
    onlineCpus.map(async (id) => {
      const cpuDir = path.join(cpuRoot, `cpu${id}`);
      const topoDir = path.join(cpuDir, "topology");
      const [coreId, packageId, dieId, siblingsRaw, coreCpusRaw, capacity, entries] =
        await Promise.all([
          readSysfsNonNegInt(path.join(topoDir, "core_id")),
          readSysfsNonNegInt(path.join(topoDir, "physical_package_id")),
          readSysfsNonNegInt(path.join(topoDir, "die_id")),
          readSysfsText(path.join(topoDir, "thread_siblings_list")),
          readSysfsText(path.join(topoDir, "core_cpus_list")),
          readSysfsNonNegInt(path.join(cpuDir, "cpu_capacity")),
          fs.readdir(cpuDir).catch(() => [] as string[]),
        ]);
      const siblings = parseSysfsCpuList(siblingsRaw ?? coreCpusRaw).filter((s) =>
        onlineSet.has(s),
      );
      const numaNodes = entries
        .map((name) => NODE_DIR_RE.exec(name)?.[1])
        .filter((s): s is string => s !== undefined)
        .map(Number);
      return { id, coreId, packageId, dieId, siblings, capacity, numaNodes };
    }),
  );

  const numaSet = new Set<number>(perCpu.flatMap((c) => c.numaNodes));
  if (numaSet.size === 0) {
    const nodeRoot = path.join(sysfsRoot, "system", "node");
    for (const nid of parseSysfsCpuList(await readSysfsText(path.join(nodeRoot, "online")))) {
      numaSet.add(nid);
    }
    if (numaSet.size === 0) {
      for (const name of await fs.readdir(nodeRoot).catch(() => [] as string[])) {
        const m = NODE_DIR_RE.exec(name)?.[1];
        if (m) numaSet.add(Number(m));
      }
    }
  }
  const numaNodes = Math.max(1, numaSet.size);

  // Union-find logical CPUs into physical cores (prefer thread_siblings_list, fallback to core_id).
  const parent = new Map<number, number>(onlineCpus.map((id) => [id, id]));
  const find = (x: number): number => {
    let r = x;
    while ((parent.get(r) ?? r) !== r) r = parent.get(r) ?? r;
    for (let p = x; p !== r; ) {
      const next = parent.get(p) ?? r;
      parent.set(p, r);
      p = next;
    }
    return r;
  };
  const union = (a: number, b: number) => {
    const [ra, rb] = [find(a), find(b)];
    if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb));
  };
  const byCoreKey = new Map<string, number>();
  for (const cpu of perCpu) {
    if (cpu.siblings.length > 0) {
      for (const sib of cpu.siblings) union(cpu.id, sib);
    } else if (cpu.coreId !== null) {
      const key = `${cpu.packageId ?? 0}:${cpu.dieId ?? 0}:${cpu.coreId}`;
      const existing = byCoreKey.get(key);
      if (existing !== undefined) union(existing, cpu.id);
      else byCoreKey.set(key, cpu.id);
    }
  }

  const capByCpu = new Map(perCpu.map((c) => [c.id, c.capacity]));
  const clusterMap = new Map<number, number[]>();
  for (const id of onlineCpus) {
    const root = find(id);
    const list = clusterMap.get(root);
    if (list) list.push(id);
    else clusterMap.set(root, [id]);
  }
  const clusters: PhysicalCoreCluster[] = [...clusterMap.values()]
    .map((cpus) => {
      const sorted = [...cpus].sort((a, b) => a - b);
      const caps = sorted
        .map((id) => capByCpu.get(id) ?? null)
        .filter((v): v is number => v !== null && v > 0);
      return { cpus: sorted, capacity: caps.length > 0 ? Math.max(...caps) : null };
    })
    .sort((a, b) => (a.cpus[0] ?? 0) - (b.cpus[0] ?? 0));

  const [pRaw, eRaw] = await Promise.all([
    readSysfsText(path.join(sysfsRoot, "cpu_core", "cpus")),
    readSysfsText(path.join(sysfsRoot, "cpu_atom", "cpus")),
  ]);
  const pMask = new Set(parseSysfsCpuList(pRaw).filter((id) => onlineSet.has(id)));
  const eMask = new Set(
    parseSysfsCpuList(eRaw).filter((id) => onlineSet.has(id) && !pMask.has(id)),
  );

  let hybrid = false;
  let groups: CpuCoreGroup[] = [];
  if (pMask.size > 0 && eMask.size > 0) {
    const pCores = clusters.filter((c) => c.cpus.some((id) => pMask.has(id)));
    const eCores = clusters.filter(
      (c) => !c.cpus.some((id) => pMask.has(id)) && c.cpus.some((id) => eMask.has(id)),
    );
    const otherCores = clusters.filter((c) => !c.cpus.some((id) => pMask.has(id) || eMask.has(id)));
    if (pCores.length > 0 && eCores.length > 0) {
      hybrid = true;
      groups = [
        buildCoreGroup("p_core", "P-cores", pCores),
        buildCoreGroup("e_core", "E-cores", eCores),
        ...(otherCores.length > 0 ? [buildCoreGroup("standard", "Other cores", otherCores)] : []),
      ];
    }
  }
  if (!hybrid && clusters.every((c) => c.capacity !== null && c.capacity > 0)) {
    const distinct = new Set(clusters.map((c) => c.capacity as number));
    if (distinct.size >= 2) {
      const mid = (Math.min(...distinct) + Math.max(...distinct)) / 2;
      const pCores = clusters.filter((c) => (c.capacity ?? 0) >= mid);
      const eCores = clusters.filter((c) => (c.capacity ?? 0) < mid);
      if (pCores.length > 0 && eCores.length > 0) {
        hybrid = true;
        groups = [
          buildCoreGroup("p_core", "P-cores", pCores),
          buildCoreGroup("e_core", "E-cores", eCores),
        ];
      }
    }
  }
  if (!hybrid) groups = [buildCoreGroup("standard", "CPU cores", clusters)];

  return {
    physicalCores: clusters.length,
    logicalCpus: onlineCpus.length,
    smtEnabled: clusters.some((c) => c.cpus.length > 1),
    hybrid,
    numaNodes,
    groups,
    cpusetEnforceable: cap.enforceable,
    cpusetMethod: cap.method,
    ...(cap.detail ? { cpusetDetail: cap.detail } : {}),
  };
}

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
      const hostLogical = Math.max(1, c.length);
      const resolvedCap =
        typeof opts?.cpusetCapability === "function"
          ? await opts.cpusetCapability()
          : opts?.cpusetCapability;
      const cpuTopology = await probeCpuTopology({
        ...(opts?.sysfsRoot ? { sysfsRoot: opts.sysfsRoot } : {}),
        ...(opts?.platform ? { platform: opts.platform } : {}),
        fallbackLogicalCpus: hostLogical,
        ...(resolvedCap ? { cpusetCapability: resolvedCap } : {}),
      });
      const cpuCores = opts?.sysfsRoot ? cpuTopology.logicalCpus : hostLogical;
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
          cpuTopology,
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
