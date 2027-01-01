import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { DeviceInfo, DeviceTelemetry, GpuIsolationMode } from "@thermite/core/machine";
import { MIN_GPU_MILLI_SHARE, WHOLE_GPU_MILLI_SHARE } from "@thermite/core/machine";
import type {
  DeviceAllocateOptions,
  DeviceRuntimeHints,
  DeviceSelfTestContext,
  DeviceSelfTestReport,
  WallBoundary,
} from "@thermite/core/plugin";
import {
  CONTAINER_MPS_PIPE_DIR,
  isSafeMpsHostPath,
  validateMpsHostPath,
} from "../wall/container.ts";
import type { DevicePluginWithTelemetry, ExecProbe } from "./device-cpu.ts";
import { defaultExecProbe, runDeviceMeasure } from "./device-cpu.ts";
import { createFractionalAllocationTracker } from "./tracker.ts";

export type CudaPathStat = Readonly<{
  isDirectory(): boolean;
  isFIFO(): boolean;
}>;

export type CudaDeviceOptions = Readonly<{
  execProbe?: ExecProbe;
  drainMaxUtilPct?: number;
  exists?: (p: string) => boolean;
  readFile?: (p: string) => string | null;
  cdiPaths?: readonly string[];
  mpsPipeDir?: string;
  statPath?: (p: string) => CudaPathStat | null;
  env?: Readonly<Record<string, string | undefined>>;
}>;

export type CdiSemverTuple = readonly [major: number, minor: number, patch: number];

export type ParsedCdiSpecVersion = Readonly<{
  version: string;
  semver: CdiSemverTuple;
  hasAdditionalGids: boolean;
}>;

export type PodmanCdiCompatibilityResult =
  | Readonly<{
      compatible: true;
      cdiVersion?: string;
      podmanVersion?: string;
    }>
  | Readonly<{
      compatible: false;
      cdiVersion: string;
      podmanVersion: string;
      hasAdditionalGids: boolean;
      probeValue: string;
      detail: string;
    }>;

export type ParsedMigInstance = Readonly<{
  id: string;
  gpuIndex: string;
  migIndex: string;
  parentDeviceId: string;
  profile: string;
  uuid: string;
  cdiDevice: string;
  memoryBytes?: number;
}>;

export const CUDA_MIG_ISOLATION_NOTICE =
  "Hardware MIG partition isolation (dedicated SMs, L2 cache, and VRAM)";
export const CUDA_MPS_SOFT_NOTICE =
  "SM % and VRAM capped via NVIDIA MPS; shared GPU fault domain and L2/PCIe bandwidth";
export const CUDA_UNISOLATED_TIME_SLICE_NOTICE =
  "UNISOLATED_GPU_SHARE: cooperative CUDA time-slicing only; zero hardware VRAM/SM enforcement";

/**
 * Inside CDI container walls (`--device nvidia.com/gpu=<hostIdx>`), the OCI runtime mounts
 * ONLY the allocated physical GPU(s), so CUDA re-indexes them inside the container as
 * ordinals `0..N-1`. Keeping host indices (e.g. `CUDA_VISIBLE_DEVICES=1` for `cuda-1`)
 * masks out the container's only GPU (`cuInit: CUDA_ERROR_NO_DEVICE`).
 *
 * Remaps numeric `CUDA_VISIBLE_DEVICES` lists to `0..N-1` strictly when running inside a
 * container wall with physical `nvidia.com/gpu=<idx>` CDI devices. Host walls and MIG UUIDs
 * (`MIG-...`) are preserved untouched.
 */
export function remapContainerCudaEnv(
  env: Readonly<Record<string, string>>,
  containerDevices: readonly string[],
  wallBoundary: WallBoundary,
): Readonly<Record<string, string>> {
  if (wallBoundary !== "container") return env;
  const rawVisible = env.CUDA_VISIBLE_DEVICES?.trim();
  if (!rawVisible) return env;
  const physicalCdiCount = containerDevices.filter((d) =>
    /^nvidia\.com\/gpu=\d+$/.test(d.trim()),
  ).length;
  if (physicalCdiCount === 0) return env;
  const parts = rawVisible
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0 || !parts.every((p) => /^\d+$/.test(p))) return env;
  const localOrdinals = Array.from({ length: physicalCdiCount }, (_, i) => String(i)).join(",");
  if (localOrdinals === rawVisible) return env;
  return { ...env, CUDA_VISIBLE_DEVICES: localOrdinals };
}

type R1 = { index: string; id: string; name: string; mem?: number; used?: number };
type Row = Readonly<R1 & { util?: number; temp?: number; driver?: string }>;
type ParsedCudaId =
  | Readonly<{ kind: "physical"; gpuIndex: string; id: string }>
  | Readonly<{
      kind: "mig";
      gpuIndex: string;
      migIndex: string;
      id: string;
      parentDeviceId: string;
    }>;

const DEFAULT_CDI_PATHS = ["/etc/cdi/nvidia.yaml", "/var/run/cdi/nvidia.yaml"] as const;
const MAX_CDI_SPEC_BYTES = 1024 * 1024; // 1 MiB mechanical bound for CDI spec inspection
const DEFAULT_MPS_PIPE_DIR = "/tmp/nvidia-mps";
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
const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

const num = (s?: string) => (s && !s.startsWith("[") && Number.isFinite(+s) ? +s : undefined);
const toB = (n?: number) => (n !== undefined ? Math.round(n * MIB) : undefined);

function parseCudaDeviceId(raw: string): ParsedCudaId {
  const s = raw.trim();
  const migMatch = /^cuda-(\d+):mig-(\d+)$/.exec(s);
  if (migMatch?.[1] && migMatch[2]) {
    return {
      kind: "mig",
      gpuIndex: migMatch[1],
      migIndex: migMatch[2],
      id: `cuda-${migMatch[1]}:mig-${migMatch[2]}`,
      parentDeviceId: `cuda-${migMatch[1]}`,
    };
  }
  const idx = s.startsWith("cuda-") ? s.slice(5) : s;
  if (!/^\d+$/.test(idx)) throw new Error(`Invalid CUDA device id: ${raw}`);
  return { kind: "physical", gpuIndex: idx, id: `cuda-${idx}` };
}

function parseMigProfileMemoryBytes(profile: string): number | undefined {
  const m = /(\d+(?:\.\d+)?)\s*(gib|gb|mib|mb)/i.exec(profile);
  if (!m?.[1] || !m[2]) return undefined;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return undefined;
  const unit = m[2].toLowerCase();
  return unit.startsWith("g") ? Math.round(val * GIB) : Math.round(val * MIB);
}

/**
 * Parses `nvidia-smi -L` output to discover hardware MIG instances (A100/H100/H200/B200).
 */
export function parseNvidiaSmiMigList(stdout: string): readonly ParsedMigInstance[] {
  const out: ParsedMigInstance[] = [];
  let curGpuIndex: string | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    const gpuMatch = /^\s*GPU\s+(\d+):\s+.+?\(UUID:\s*[^)]+\)\s*$/i.exec(line);
    if (gpuMatch?.[1]) {
      curGpuIndex = gpuMatch[1];
      continue;
    }
    if (curGpuIndex === null) continue;
    const migMatch = /^\s*MIG\s+([^\s]+)\s+Device\s+(\d+):\s*\(UUID:\s*([^)]+)\)\s*$/i.exec(line);
    if (!migMatch?.[1] || !migMatch[2] || !migMatch[3]) continue;
    const profile = migMatch[1].trim();
    const migIndex = migMatch[2].trim();
    const uuid = migMatch[3].trim();
    if (!uuid) continue;
    const memoryBytes = parseMigProfileMemoryBytes(profile);
    out.push({
      id: `cuda-${curGpuIndex}:mig-${migIndex}`,
      gpuIndex: curGpuIndex,
      migIndex,
      parentDeviceId: `cuda-${curGpuIndex}`,
      profile,
      uuid,
      cdiDevice: `nvidia.com/gpu=${curGpuIndex}:${migIndex}`,
      ...(memoryBytes !== undefined ? { memoryBytes } : {}),
    });
  }
  return out;
}

const parseCsv = (stdout: string): Row[] =>
  stdout.split(/\r?\n/).flatMap((line) => {
    const c = line.split(",").map((v) => v.trim());
    const [index, name] = c;
    if (!index || !/^\d+$/.test(index) || !name) return [];
    const [mem, used, util, temp] = [toB(num(c[2])), toB(num(c[3])), num(c[4]), num(c[5])];
    const driver = c[6] && !c[6].startsWith("[") ? c[6] : undefined;
    return [{ index, id: `cuda-${index}`, name, mem, used, util, temp, driver }];
  });

function compareSemver(a: CdiSemverTuple, b: CdiSemverTuple): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

const formatSemver = (v: CdiSemverTuple): string => `${v[0]}.${v[1]}.${v[2]}`;

function parseSemverString(raw: string): { version: string; semver: CdiSemverTuple } | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)((?:[-+][A-Za-z0-9.+-]+)?)$/.exec(raw.trim());
  if (!m?.[1] || !m[2] || !m[3]) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const suffix = m[4] ?? "";
  return {
    version: `${major}.${minor}.${patch}${suffix}`,
    semver: [major, minor, patch],
  };
}

function objectHasKey(value: unknown, key: string, depth = 0): boolean {
  if (depth > 16 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => objectHasKey(item, key, depth + 1));
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === key) return true;
    if (objectHasKey(v, key, depth + 1)) return true;
  }
  return false;
}

/**
 * Extracts `cdiVersion` and detects `additionalGids:` entries from a YAML or JSON CDI spec.
 */
export function parseCdiSpecVersion(yamlText: string): ParsedCdiSpecVersion | null {
  const trimmed = yamlText.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rawVer = (parsed as Record<string, unknown>).cdiVersion;
        if (typeof rawVer === "string") {
          const semver = parseSemverString(rawVer);
          if (semver) {
            return {
              version: semver.version,
              semver: semver.semver,
              hasAdditionalGids: objectHasKey(parsed, "additionalGids"),
            };
          }
        }
      }
    } catch {
      // Fall through to line-by-line YAML parsing when input is not valid JSON.
    }
  }

  let parsedVersion: { version: string; semver: CdiSemverTuple } | null = null;
  let hasAdditionalGids = false;

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (parsedVersion === null) {
      const verMatch =
        /^(?:"cdiVersion"|'cdiVersion'|cdiVersion)\s*:\s*["']?([^"'\s,#]+)["']?(?:\s*,)?\s*(?:#.*)?$/.exec(
          line,
        );
      if (verMatch?.[1]) {
        parsedVersion = parseSemverString(verMatch[1]);
      }
    }
    if (/^(?:"additionalGids"|'additionalGids'|additionalGids)\s*:/.test(line)) {
      hasAdditionalGids = true;
    }
  }

  if (!parsedVersion) return null;
  return {
    version: parsedVersion.version,
    semver: parsedVersion.semver,
    hasAdditionalGids,
  };
}

/**
 * Parses `podman --version` output into a `[major, minor, patch]` semver tuple.
 */
export function parsePodmanVersion(stdout: string): CdiSemverTuple | null {
  const podmanMatch = /\bpodman(?:-remote)?\s+version\s+v?(\d+)\.(\d+)\.(\d+)/i.exec(stdout);
  const rawMatch = podmanMatch ?? /^\s*v?(\d+)\.(\d+)\.(\d+)(?:[-+][^\s]*)?\s*$/.exec(stdout);
  if (!rawMatch?.[1] || !rawMatch[2] || !rawMatch[3]) return null;
  const major = Number(rawMatch[1]);
  const minor = Number(rawMatch[2]);
  const patch = Number(rawMatch[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return [major, minor, patch];
}

/**
 * Checks whether an NVIDIA CDI spec is compatible with the detected Podman version.
 * Podman < 5.0.0 (such as 4.9.x on Ubuntu 24.04) rejects CDI >= 0.7.0 specs and
 * `additionalGids` entries even when `nvidia-ctk cdi list` succeeds.
 */
export function checkPodmanCdiCompatibility(
  cdiText: string,
  podmanStdout: string,
  cdiPath = "/etc/cdi/nvidia.yaml",
): PodmanCdiCompatibilityResult {
  const cdi = parseCdiSpecVersion(cdiText);
  const podman = parsePodmanVersion(podmanStdout);
  if (!cdi) {
    return {
      compatible: true,
      ...(podman ? { podmanVersion: formatSemver(podman) } : {}),
    };
  }
  if (!podman) {
    return {
      compatible: true,
      cdiVersion: cdi.version,
    };
  }

  const podmanVersion = formatSemver(podman);
  const podmanPre5 = compareSemver(podman, [5, 0, 0]) < 0;
  const cdiAtLeast070 = compareSemver(cdi.semver, [0, 7, 0]) >= 0;

  if (podmanPre5 && (cdiAtLeast070 || cdi.hasAdditionalGids)) {
    const reason = cdiAtLeast070
      ? `CDI spec version ${cdi.version} requires Podman >= 5.0`
      : `CDI spec version ${cdi.version} includes additionalGids (unsupported by Podman < 5.0)`;
    return {
      compatible: false,
      cdiVersion: cdi.version,
      podmanVersion,
      hasAdditionalGids: cdi.hasAdditionalGids,
      probeValue: `incompatible (${cdi.version} with podman ${podmanVersion})`,
      detail: `CUDA CDI spec incompatible with Podman ${podmanVersion}: ${reason}. Set cdiVersion to 0.5.0 and remove any additionalGids entries in ${cdiPath}, upgrade Podman >= 5.0, or use Docker on a host where Podman is not active for the runner user.`,
    };
  }

  return {
    compatible: true,
    cdiVersion: cdi.version,
    podmanVersion,
  };
}

const defaultStatPath = (p: string): CudaPathStat | null => {
  try {
    return statSync(p);
  } catch {
    return null;
  }
};

const defaultReadFile = (p: string): string | null => {
  try {
    const st = statSync(p);
    if (!st.isFile() || st.size > MAX_CDI_SPEC_BYTES) return null;
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

export function createCudaDevicePlugin(opts?: CudaDeviceOptions): DevicePluginWithTelemetry {
  const [exec, maxUtil] = [opts?.execProbe ?? defaultExecProbe, opts?.drainMaxUtilPct ?? 15];
  const exists = opts?.exists ?? existsSync;
  const readFile = opts?.readFile ?? defaultReadFile;
  const statPath = opts?.statPath ?? defaultStatPath;
  const hostEnv = opts?.env ?? process.env;
  const cdiPaths = opts?.cdiPaths ?? DEFAULT_CDI_PATHS;
  const tr = createFractionalAllocationTracker({
    maxMilliPerDevice: WHOLE_GPU_MILLI_SHARE,
    minMilliShare: MIN_GPU_MILLI_SHARE,
  });

  const gpus = () => exec(["nvidia-smi", GPU_Q, FMT]).then((r) => (r.ok ? parseCsv(r.stdout) : []));
  const migList = () =>
    exec(["nvidia-smi", "-L"]).then((r) => (r.ok ? parseNvidiaSmiMigList(r.stdout) : []));
  const apps = async (selectors: readonly string[]) => {
    const r = await exec([
      "nvidia-smi",
      ...(selectors.length ? ["-i", selectors.join(",")] : []),
      APPS_Q,
      FMT,
    ]);
    if (!r.ok) return null;
    return r.stdout.split(/\r?\n/).filter((l) => l.trim() && !/no running/i.test(l)).length;
  };

  const detectLiveMpsPipeDir = (): string | null => {
    const candidate =
      opts?.mpsPipeDir?.trim() || hostEnv.CUDA_MPS_PIPE_DIRECTORY?.trim() || DEFAULT_MPS_PIPE_DIR;
    if (!candidate || !isSafeMpsHostPath(candidate)) return null;
    const normalized = candidate.replace(/\/+$/, "");
    const dirStat = statPath(normalized);
    if (!dirStat?.isDirectory()) return null;
    const controlStat = statPath(path.posix.join(normalized, "control"));
    if (!controlStat?.isFIFO()) return null;
    try {
      return validateMpsHostPath(normalized);
    } catch {
      return null;
    }
  };

  const migsByParentMap = (migs: readonly ParsedMigInstance[]) => {
    const map = new Map<string, ParsedMigInstance[]>();
    for (const mig of migs) {
      const list = map.get(mig.parentDeviceId) ?? [];
      list.push(mig);
      map.set(mig.parentDeviceId, list);
    }
    return map;
  };

  return {
    id: "device-cuda",
    version: "1.0.0",
    runtimeHints: CUDA_RUNTIME_HINTS,
    async probe(): Promise<readonly DeviceInfo[]> {
      const [rows, migs] = await Promise.all([gpus(), migList()]);
      if (!rows.length) return [];
      const byParent = migsByParentMap(migs);
      const liveMpsDir = detectLiveMpsPipeDir();
      const out: DeviceInfo[] = [];
      for (const r of rows) {
        const childMigs = byParent.get(r.id);
        if (childMigs && childMigs.length > 0) {
          for (const mig of childMigs) {
            const mem =
              mig.memoryBytes ??
              (r.mem !== undefined ? Math.floor(r.mem / childMigs.length) : undefined);
            const capabilities = [
              "cuda",
              "gpu",
              "mig",
              `mig:${mig.profile}`,
              ...(r.driver ? [`driver:${r.driver}`] : []),
            ];
            out.push({
              id: mig.id,
              kind: "cuda",
              name: `${r.name} [MIG ${mig.profile}]`,
              parentDeviceId: mig.parentDeviceId,
              capabilities,
              ...(mem !== undefined ? { memoryBytes: mem } : {}),
              fractionalCapabilities: {
                supported: true,
                modes: ["mig", "exclusive"],
                migInstance: true,
                parentDeviceId: mig.parentDeviceId,
                notice: CUDA_MIG_ISOLATION_NOTICE,
              },
            });
          }
          continue;
        }
        const capabilities = r.driver ? ["cuda", "gpu", `driver:${r.driver}`] : ["cuda", "gpu"];
        const fractionalCapabilities = liveMpsDir
          ? {
              supported: true,
              modes: [
                "exclusive",
                "mps_soft",
                "unisolated_time_slice",
              ] as readonly GpuIsolationMode[],
              minMilliShare: MIN_GPU_MILLI_SHARE,
              mpsPipeDir: liveMpsDir,
              notice: CUDA_MPS_SOFT_NOTICE,
            }
          : {
              supported: true,
              modes: ["exclusive", "unisolated_time_slice"] as readonly GpuIsolationMode[],
              minMilliShare: MIN_GPU_MILLI_SHARE,
              notice: CUDA_UNISOLATED_TIME_SLICE_NOTICE,
            };
        out.push({
          id: r.id,
          kind: "cuda",
          name: r.name,
          capabilities,
          ...(r.mem !== undefined ? { memoryBytes: r.mem } : {}),
          fractionalCapabilities,
        });
      }
      return out;
    },

    async allocate(ids, jobId, allocOpts?: DeviceAllocateOptions) {
      const [rows, migs] = await Promise.all([gpus(), migList()]);
      const migById = new Map(migs.map((m) => [m.id, m]));
      const byParent = migsByParentMap(migs);
      const rowById = new Map(rows.map((r) => [r.id, r]));

      let parsedTargets: ParsedCudaId[];
      if (ids.length > 0) {
        parsedTargets = ids.map(parseCudaDeviceId);
      } else {
        const firstRow = rows[0];
        if (!firstRow) throw new Error("No CUDA devices available");
        const firstMig = byParent.get(firstRow.id)?.[0];
        parsedTargets = firstMig
          ? [parseCudaDeviceId(firstMig.id)]
          : [parseCudaDeviceId(firstRow.id)];
      }
      if (!parsedTargets.length) throw new Error("No CUDA devices available");

      const hasMigTarget = parsedTargets.some((t) => t.kind === "mig");
      const hasPhysTarget = parsedTargets.some((t) => t.kind === "physical");
      if (hasMigTarget && hasPhysTarget) {
        throw new Error("Cannot mix MIG instances and physical CUDA GPUs in a single allocation");
      }

      // Tier 2: Hardware MIG partition
      if (hasMigTarget) {
        const matchedMigs: ParsedMigInstance[] = [];
        for (const t of parsedTargets) {
          const found = migById.get(t.id);
          if (!found) throw new Error(`Unknown CUDA MIG device: ${t.id}`);
          matchedMigs.push(found);
        }
        const pref = allocOpts?.isolationPreference ?? "auto";
        if (pref === "mps" || pref === "time_slice") {
          throw new Error(
            `MIG device ${matchedMigs.map((m) => m.id).join(",")} uses hardware MIG isolation and cannot run in ${pref} mode`,
          );
        }
        const targetIds = matchedMigs.map((m) => m.id);
        const env: Record<string, string> = {
          CUDA_VISIBLE_DEVICES: matchedMigs.map((m) => m.uuid).join(","),
          THERMITE_DEVICE_IDS: targetIds.join(","),
          THERMITE_GPU_ISOLATION_MODE: "mig",
        };
        const base = tr.acquire(targetIds, jobId, env, {
          milliShare: WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
          isolationMode: "mig",
        });
        return {
          deviceIds: base.deviceIds,
          env: base.env,
          containerDevices: matchedMigs.map((m) => m.cdiDevice),
          containerGroups: [],
          isolationMode: "mig",
          isolationNotice: CUDA_MIG_ISOLATION_NOTICE,
          release: base.release,
        };
      }

      // Physical CUDA devices
      const targetIds = parsedTargets.map((t) => t.id);
      if (rows.length && targetIds.some((id) => !rowById.has(id))) {
        throw new Error("Unknown CUDA device");
      }
      for (const id of targetIds) {
        if (byParent.has(id)) {
          throw new Error(
            `Physical CUDA device ${id} has MIG enabled; allocate a MIG instance (e.g. ${byParent.get(id)?.[0]?.id}) instead`,
          );
        }
      }

      const rawMilli = allocOpts?.milliShare ?? WHOLE_GPU_MILLI_SHARE;
      if (
        !Number.isFinite(rawMilli) ||
        !Number.isInteger(rawMilli) ||
        rawMilli < MIN_GPU_MILLI_SHARE ||
        rawMilli > WHOLE_GPU_MILLI_SHARE
      ) {
        throw new Error(
          `Invalid CUDA milliShare ${String(rawMilli)} (expected integer ${MIN_GPU_MILLI_SHARE}..${WHOLE_GPU_MILLI_SHARE})`,
        );
      }
      const pref = allocOpts?.isolationPreference ?? "auto";
      if (pref === "mig") {
        throw new Error(
          `MIG isolation requested for ${targetIds.join(",")} but no MIG instances are configured`,
        );
      }

      const indices = parsedTargets.map((t) => t.gpuIndex);
      const containerDevices = indices.map((idx) => `nvidia.com/gpu=${idx}`);
      const wantExclusive =
        allocOpts?.exclusive === true || pref === "exclusive" || rawMilli >= WHOLE_GPU_MILLI_SHARE;

      // Tier 1: Whole-GPU exclusive
      if (wantExclusive) {
        const env: Record<string, string> = {
          CUDA_VISIBLE_DEVICES: indices.join(","),
          THERMITE_DEVICE_IDS: targetIds.join(","),
        };
        const base = tr.acquire(targetIds, jobId, env, {
          milliShare: WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
          isolationMode: "exclusive",
        });
        return {
          deviceIds: base.deviceIds,
          env: base.env,
          containerDevices,
          containerGroups: [],
          isolationMode: "exclusive",
          release: base.release,
        };
      }

      const share = rawMilli / WHOLE_GPU_MILLI_SHARE;
      const computeMemLimitMb = (id: string): number | undefined => {
        if (allocOpts?.memoryLimitMb !== undefined && allocOpts.memoryLimitMb > 0) {
          return Math.max(1, Math.round(allocOpts.memoryLimitMb));
        }
        const row = rowById.get(id);
        if (row?.mem === undefined) return undefined;
        return Math.max(1, Math.floor((row.mem / MIB) * share));
      };
      const perDevMemMb = targetIds.map(computeMemLimitMb);
      const primaryMemMb = perDevMemMb[0];
      const liveMpsDir = detectLiveMpsPipeDir();

      // Tier 3: NVIDIA MPS soft isolation (live host FIFO pipe detected)
      if (pref !== "time_slice" && liveMpsDir) {
        const threadPct = Math.max(1, Math.min(100, Math.round(rawMilli / 10)));
        const pinnedPairs = perDevMemMb.flatMap((mb, idx) =>
          mb !== undefined ? [`${idx}=${mb}M`] : [],
        );
        const env: Record<string, string> = {
          CUDA_VISIBLE_DEVICES: indices.join(","),
          THERMITE_DEVICE_IDS: targetIds.join(","),
          CUDA_MPS_PIPE_DIRECTORY: CONTAINER_MPS_PIPE_DIR,
          CUDA_MPS_ACTIVE_THREAD_PERCENTAGE: String(threadPct),
          ...(pinnedPairs.length
            ? { CUDA_MPS_PINNED_DEVICE_MEM_LIMIT: pinnedPairs.join(",") }
            : {}),
          THERMITE_GPU_SHARE: String(share),
          ...(primaryMemMb !== undefined
            ? { THERMITE_GPU_MEMORY_LIMIT_MB: String(primaryMemMb) }
            : {}),
          THERMITE_GPU_ISOLATION_MODE: "mps_soft",
          THERMITE_GPU_ISOLATION_NOTICE: CUDA_MPS_SOFT_NOTICE,
        };
        const base = tr.acquire(targetIds, jobId, env, {
          milliShare: rawMilli,
          exclusive: false,
          isolationMode: "mps_soft",
        });
        return {
          deviceIds: base.deviceIds,
          env: base.env,
          containerDevices,
          containerGroups: [],
          deviceSocketMounts: [
            { hostPath: liveMpsDir, containerPath: CONTAINER_MPS_PIPE_DIR, readOnly: false },
          ],
          isolationMode: "mps_soft",
          isolationNotice: CUDA_MPS_SOFT_NOTICE,
          release: base.release,
        };
      }

      if (pref === "mps") {
        throw new Error(
          `NVIDIA MPS isolation requested for ${targetIds.join(",")} but no live host MPS daemon FIFO was detected`,
        );
      }

      // Tier 4: Honest unisolated cooperative CUDA time-slicing fallback
      const env: Record<string, string> = {
        CUDA_VISIBLE_DEVICES: indices.join(","),
        THERMITE_DEVICE_IDS: targetIds.join(","),
        THERMITE_GPU_SHARE: String(share),
        ...(primaryMemMb !== undefined
          ? { THERMITE_GPU_MEMORY_LIMIT_MB: String(primaryMemMb) }
          : {}),
        THERMITE_GPU_ISOLATION_MODE: "unisolated_time_slice",
        THERMITE_GPU_ISOLATION_NOTICE: CUDA_UNISOLATED_TIME_SLICE_NOTICE,
      };
      const base = tr.acquire(targetIds, jobId, env, {
        milliShare: rawMilli,
        exclusive: false,
        isolationMode: "unisolated_time_slice",
      });
      return {
        deviceIds: base.deviceIds,
        env: base.env,
        containerDevices,
        containerGroups: [],
        isolationMode: "unisolated_time_slice",
        isolationNotice: CUDA_UNISOLATED_TIME_SLICE_NOTICE,
        release: base.release,
      };
    },

    async checkDrained(ids, allocOpts?: DeviceAllocateOptions) {
      const parsed = ids.map(parseCudaDeviceId);
      const targetIds = parsed.map((p) => p.id);
      const hasMig = parsed.some((p) => p.kind === "mig");

      // Hardware MIG instances always keep strict per-MIG-UUID drain checks.
      if (hasMig) {
        if (targetIds.length && tr.busy(targetIds)) {
          return { drained: false, detail: "device allocated" };
        }
        const migs = await migList();
        const migById = new Map(migs.map((m) => [m.id, m]));
        const uuids: string[] = [];
        for (const t of parsed) {
          const found = migById.get(t.id);
          if (!found) return { drained: false, detail: `Unknown CUDA MIG device: ${t.id}` };
          uuids.push(found.uuid);
        }
        const n = await apps(uuids);
        if (n === null) return { drained: false, detail: "nvidia-smi unavailable" };
        if (n > 0) return { drained: false, detail: `${n} active compute app(s)` };
        return { drained: true };
      }

      // Non-exclusive fractional checks admit siblings within milli-share capacity without
      // deadlocking on active compute apps or GPU utilization from co-resident fractional jobs.
      if (allocOpts?.exclusive === false) {
        if (targetIds.length) {
          const check = tr.canAcquire(targetIds, "__drain_check__", {
            milliShare: allocOpts.milliShare ?? MIN_GPU_MILLI_SHARE,
            exclusive: false,
          });
          if (!check.ok) {
            return { drained: false, detail: check.reason ?? "device allocated" };
          }
        }
        const rows = await gpus();
        if (!rows.length) return { drained: false, detail: "nvidia-smi unavailable" };
        return { drained: true };
      }

      // Strict exclusive drain: allocatedMilli === 0 && computeApps === 0 && util <= maxUtil.
      if (targetIds.length && tr.busy(targetIds)) {
        return { drained: false, detail: "device allocated" };
      }
      const indices = parsed.map((p) => p.gpuIndex);
      const [rows, n] = await Promise.all([gpus(), apps(indices)]);
      if (n === null || !rows.length) return { drained: false, detail: "nvidia-smi unavailable" };
      if (n > 0) return { drained: false, detail: `${n} active compute app(s)` };
      const sel = targetIds.length ? rows.filter((r) => targetIds.includes(r.id)) : rows;
      const busy = sel.find((r) => (r.util ?? 0) > maxUtil);
      return busy
        ? { drained: false, detail: `${busy.id} utilization ${busy.util}% > ${maxUtil}%` }
        : { drained: true };
    },

    async measure(s, sig) {
      const env: Record<string, string> = { THERMITE_DEVICE_IDS: s.deviceIds.join(",") };
      if (s.deviceIds.length) {
        const parsed = s.deviceIds.map(parseCudaDeviceId);
        if (parsed.some((p) => p.kind === "mig")) {
          const migs = await migList();
          const byId = new Map(migs.map((m) => [m.id, m]));
          env.CUDA_VISIBLE_DEVICES = parsed
            .map((p) => (p.kind === "mig" ? (byId.get(p.id)?.uuid ?? p.id) : p.gpuIndex))
            .join(",");
        } else {
          env.CUDA_VISIBLE_DEVICES = parsed.map((p) => p.gpuIndex).join(",");
        }
      }
      return runDeviceMeasure(s, sig, env);
    },

    async selfTest(ctx: DeviceSelfTestContext): Promise<DeviceSelfTestReport> {
      const [rows, migs] = await Promise.all([gpus(), migList()]);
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
      const liveMpsDir = detectLiveMpsPipeDir();
      const fractionalProbe =
        migs.length > 0
          ? `mig (${migs.length} instance${migs.length === 1 ? "" : "s"}): ${CUDA_MIG_ISOLATION_NOTICE}`
          : liveMpsDir
            ? `mps_soft (${liveMpsDir}): ${CUDA_MPS_SOFT_NOTICE}`
            : `unisolated_time_slice: ${CUDA_UNISOLATED_TIME_SLICE_NOTICE}`;

      if (ctx.wallBoundary !== "container") {
        return {
          ok: true,
          devicePluginId: "device-cuda",
          probes: { nvidia_smi: smiVal, fractional_isolation: fractionalProbe },
          detail: driver ? `Host CUDA ready · driver ${driver}` : "Host CUDA ready",
        };
      }
      const existingCdiPaths = cdiPaths.filter((p) => {
        try {
          return exists(p);
        } catch {
          return false;
        }
      });
      const foundCdi = existingCdiPaths[0];
      if (!foundCdi) {
        return {
          ok: false,
          devicePluginId: "device-cuda",
          probes: {
            nvidia_smi: smiVal,
            cdi_spec: "missing: /etc/cdi/nvidia.yaml",
            fractional_isolation: fractionalProbe,
          },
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
          probes: {
            nvidia_smi: smiVal,
            cdi_spec: foundCdi,
            cdi_list: `failed: ${why}`,
            fractional_isolation: fractionalProbe,
          },
          detail:
            "CUDA CDI spec invalid or incomplete. Run 'sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml' and reverify.",
        };
      }
      const readableSpecs: Array<{
        path: string;
        text: string;
        parsed: NonNullable<ReturnType<typeof parseCdiSpecVersion>>;
      }> = [];
      for (const specPath of existingCdiPaths) {
        let txt: string | null = null;
        try {
          txt = readFile(specPath);
        } catch {
          txt = null;
        }
        if (txt === null) continue;
        const parsed = parseCdiSpecVersion(txt);
        if (parsed !== null) readableSpecs.push({ path: specPath, text: txt, parsed });
      }
      const primaryParsedCdi = readableSpecs[0]?.parsed ?? null;

      if (ctx.containerEngine === "podman" && readableSpecs.length > 0) {
        const podmanRes = await exec(["podman", "--version"]).catch(() => null);
        if (podmanRes?.ok) {
          for (const spec of readableSpecs) {
            const compat = checkPodmanCdiCompatibility(spec.text, podmanRes.stdout, spec.path);
            if (!compat.compatible) {
              return {
                ok: false,
                devicePluginId: "device-cuda",
                probes: {
                  nvidia_smi: smiVal,
                  cdi_spec: spec.path,
                  cdi_list: "ok",
                  cdi_version: compat.probeValue,
                  fractional_isolation: fractionalProbe,
                },
                detail: compat.detail,
              };
            }
          }
        }
      }

      return {
        ok: true,
        devicePluginId: "device-cuda",
        probes: {
          nvidia_smi: smiVal,
          cdi_spec: foundCdi,
          cdi_list: "ok",
          ...(primaryParsedCdi ? { cdi_version: primaryParsedCdi.version } : {}),
          fractional_isolation: fractionalProbe,
        },
        detail: driver ? `CDI ready · driver ${driver}` : "CDI ready",
      };
    },

    telemetry: async (): Promise<readonly DeviceTelemetry[]> => {
      const [rows, migs] = await Promise.all([gpus(), migList()]);
      const byParent = migsByParentMap(migs);
      const out: DeviceTelemetry[] = [];
      for (const r of rows) {
        const childMigs = byParent.get(r.id);
        if (childMigs && childMigs.length > 0) {
          for (const mig of childMigs) {
            const appCount = await apps([mig.uuid]);
            const snap = tr.snapshot(mig.id);
            const sliceMem =
              mig.memoryBytes ??
              (r.mem !== undefined ? Math.floor(r.mem / childMigs.length) : undefined);
            out.push({
              id: mig.id,
              drained: !tr.busy([mig.id]) && appCount === 0,
              allocatedMilliShare: snap.allocatedMilli,
              activeSlots: snap.activeSlots,
              isolationMode: "mig",
              ...(sliceMem !== undefined && appCount === 0 ? { memoryFreeBytes: sliceMem } : {}),
            });
          }
          continue;
        }
        const ok = (await apps([r.index])) === 0 && (r.util ?? 0) <= maxUtil;
        const snap = tr.snapshot(r.id);
        const freeBytes =
          r.mem !== undefined && r.used !== undefined ? Math.max(0, r.mem - r.used) : undefined;
        out.push({
          id: r.id,
          drained: !tr.busy([r.id]) && ok,
          ...(r.util !== undefined ? { utilizationPct: r.util } : {}),
          ...(r.used !== undefined ? { memoryUsedBytes: r.used } : {}),
          ...(freeBytes !== undefined ? { memoryFreeBytes: freeBytes } : {}),
          ...(r.temp !== undefined ? { temperatureC: r.temp } : {}),
          allocatedMilliShare: snap.allocatedMilli,
          activeSlots: snap.activeSlots,
          isolationMode: snap.isolationMode ?? "exclusive",
        });
      }
      return out;
    },
  };
}
