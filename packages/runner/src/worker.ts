import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, posix as posixPath } from "node:path";
import {
  DYNAMIC_HIDDEN_MOUNT_AT,
  inferAttemptArtifactMime,
  isValidAttemptArtifactName,
  isValidSafeVolumeName,
  MAX_ATTEMPT_ARTIFACT_FILE_BYTES,
  MAX_ATTEMPT_ARTIFACT_FILES,
  MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES,
  MAX_DYNAMIC_HIDDEN_FILES_BYTES,
} from "@thermite/core/api";
import { jobMsgId } from "@thermite/core/bus";
import * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import {
  type CpusetCapability,
  createBuiltinDevicePlugins,
  normalizeDeviceAllocateOptions,
  parseLastLineHiddenFeedbackCategory,
  parseLastLineMetrics,
  remapContainerCudaEnv,
} from "./devices/index.ts";
import { fetchCommitFromControl } from "./git-fetch.ts";
import type * as N from "./nats.ts";
import { createNotebookSupervisor, type NotebookSupervisor } from "./notebooks/supervisor.ts";
import {
  assertHiddenArtifactMountsAllowed,
  createRuntimeProvisioner,
  LOCAL_THERMITE_RT_TAG_RE,
  type PreparedBuildCache,
  type PreparedRuntime,
  type RunnerRuntimePolicy,
  type RuntimeProvisioner,
  RuntimeProvisionerError,
} from "./runtime-provisioner.ts";
import { normalizeRunnerVersion, RUNNER_VERSION } from "./version.ts";
import {
  type ContainerEngine,
  type ContainerExecOptions,
  type ContainerStepSession,
  type ContainerWallPlugin,
  type ContainerZone,
  countCpusetCpus,
  createWallContainerPlugin,
  DEFAULT_MAX_PROCS,
  extractBuildCacheVolumeDomain,
  formatGitProbeResult,
  type GitProbeFn,
  probeGitBinary,
  resolveBuildCacheDomainForRole,
  validateCpusetCpus,
} from "./wall/index.ts";

type R<T> = Readonly<T>;
type TelFn = () => Promise<readonly M.DeviceTelemetry[]>;
export type RunnerDevicePlugin = P.DevicePlugin & { telemetry?: TelFn };
type WP = {
  passed: boolean;
  proofDigest: string;
  detail: string;
  report: P.WallSelfTestReport;
  runnerVersion?: string;
  devices?: readonly M.DeviceInfo[];
  deviceProbes?: readonly M.MachineDeviceProbe[];
};
export type WallCheckProof = R<WP>;
type W1 = {
  machineId: string;
  bootId?: string;
  runnerVersion?: string;
  controlUrl?: string;
  forceControlGitProxy?: boolean;
  bus: N.RunnerBus;
  wall?: P.WallPlugin;
  workRoot: string;
};
type W2 = {
  devicePlugins?: readonly RunnerDevicePlugin[];
  dedupStatePath?: string;
  runtimePolicy?: RunnerRuntimePolicy;
  runtimeProvisioner?: RuntimeProvisioner;
  artifactProviders?: readonly P.RuntimeArtifactProvider[];
  availableArtifactProviders?: readonly string[] | (() => readonly string[]);
  loadArtifactProvider?: (
    slug: string,
    policy: RunnerRuntimePolicy,
  ) => Promise<P.RuntimeArtifactProvider | undefined>;
  persistRuntimePolicy?: (nextPolicy: RunnerRuntimePolicy) => Promise<void>;
};
type W3 = {
  selfTestTargets?: P.WallSelfTestTargets;
  heartbeatIntervalMs?: number;
  gitProbe?: GitProbeFn;
  workingLeaseIntervalMs?: number;
  ctrlConcurrency?: number;
  maxConcurrency?: number;
  deviceAcquireWaitMs?: number;
  deviceAcquirePollMs?: number;
};
type W4 = {
  pollTimeoutMs?: number;
  now?: () => number;
  fetch?: typeof globalThis.fetch;
  onError?: (e: unknown, c: string) => void;
};
type W5 = { onWallChecked?: (p: WallCheckProof) => void | Promise<void> };
export type RunnerWorkerOptions = R<W1 & W2 & W3 & W4 & W5>;
export type RunnerWorker = {
  readonly bootId: string;
  readonly runnerVersion: string;
  start(): Promise<WallCheckProof>;
  stop(): Promise<void>;
  emitHeartbeat(): Promise<N.RunnerHeartbeat>;
  processOne(pulled: N.PulledJob): Promise<N.RunnerJobResult>;
  completedCount(): number;
};

type StreamExec = (argv: string[], opts?: ContainerExecOptions) => Promise<P.ZoneExecResult>;
export const DEFAULT_WORKING_LEASE_MS = 10_000;
export const DEFAULT_DEVICE_ACQUIRE_WAIT_MS = 30_000;
export const DEFAULT_DEVICE_ACQUIRE_POLL_MS = 50;
export const MAX_STEP_ERROR_BYTES = 4 * 1024;
export const MAX_JOB_STEP_ERRORS_BYTES = 16 * 1024;
const MAX_JOB_ERROR_LINE_LEN = 240;
const DEFAULT_CTRL_CONCURRENCY = 2;

const PERMANENT_ALLOC_ERR_RE =
  /unknown\b|not allowed|invalid\b|no (?:allowed |cuda |rocm |vulkan )?devices available|cannot mix|requested .* but no|does not support|require(?:s)? darwin|has mig enabled/i;
const TRANSIENT_BUSY_ERR_RE =
  /\bbusy\b|currently allocated|allocated to job|exclusive lease|exceeds remaining|milli-?share|max concurrent slots/i;

export function isTransientDeviceBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (!msg || PERMANENT_ALLOC_ERR_RE.test(msg)) return false;
  return TRANSIENT_BUSY_ERR_RE.test(msg);
}

export function computeRunnerMaxSlots(devices: readonly M.DeviceInfo[]): number {
  if (devices.length === 0) return 1;
  let total = 0;
  for (const d of devices) {
    const caps = d.fractionalCapabilities;
    if (caps?.supported === true) {
      if (caps.migInstance) {
        total += 1;
      } else {
        const minMilli = Math.max(
          M.MIN_GPU_MILLI_SHARE,
          caps.minMilliShare ?? M.MIN_GPU_MILLI_SHARE,
        );
        const shareSlots = Math.max(1, Math.floor(M.WHOLE_GPU_MILLI_SHARE / minMilli));
        if (d.kind === "cpu" && typeof d.cpuCores === "number" && d.cpuCores > 0) {
          total += Math.min(Math.max(1, Math.floor(d.cpuCores)), shareSlots);
        } else {
          total += shareSlots;
        }
      }
    } else {
      total += 1;
    }
  }
  return Math.max(1, Math.min(total, M.RUNNER_CONSUMER_MAX_ACK_PENDING));
}

class DeviceAcquireTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeviceAcquireTimeoutError";
  }
}

export async function withWorkingLease<T>(
  msg: Pick<N.PulledJob, "working">,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
  intervalMs = DEFAULT_WORKING_LEASE_MS,
): Promise<T> {
  const working = msg.working;
  if (typeof working !== "function" || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    return fn();
  }
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    signal?.removeEventListener("abort", stop);
  };
  if (!signal?.aborted) {
    signal?.addEventListener("abort", stop, { once: true });
    timer = setInterval(
      () => {
        if (stopped || signal?.aborted) {
          stop();
          return;
        }
        void Promise.resolve(working()).catch(() => {});
      },
      Math.max(1, Math.round(intervalMs)),
    );
    timer.unref?.();
  }
  try {
    return await fn();
  } finally {
    stop();
  }
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const normalizeHost = (h: string): string =>
  h
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
const isWildcardHost = (h: string): boolean => h === "0.0.0.0" || h === "::";
const isLoopbackHost = (h: string): boolean =>
  h === "127.0.0.1" ||
  h.startsWith("127.") ||
  h === "localhost" ||
  h.endsWith(".localhost") ||
  h === "::1";
const isSingleLabelHost = (h: string): boolean =>
  h.length > 0 && !h.includes(".") && !h.includes(":");

export function resolveJobRepoUrl(repoUrl: string, controlUrl?: string, force = false): string {
  const trimmedCtrl = controlUrl?.trim();
  if (!trimmedCtrl) return repoUrl;
  const repo = URL.parse(repoUrl.trim());
  const ctrl = URL.parse(trimmedCtrl);
  if (
    !repo ||
    !ctrl ||
    (repo.protocol !== "http:" && repo.protocol !== "https:") ||
    (ctrl.protocol !== "http:" && ctrl.protocol !== "https:")
  ) {
    return repoUrl;
  }
  if (!repo.pathname.startsWith("/git/")) return repoUrl;
  const repoHost = normalizeHost(repo.hostname);
  const ctrlHost = normalizeHost(ctrl.hostname);
  const isInternalRepoHost =
    isWildcardHost(repoHost) || isLoopbackHost(repoHost) || isSingleLabelHost(repoHost);
  if ((!force && !isInternalRepoHost) || isWildcardHost(ctrlHost)) return repoUrl;

  const ctrlBase = ctrl.pathname.replace(/\/+$/, "");
  if (repo.origin === ctrl.origin && !ctrlBase) return repoUrl;
  return `${ctrl.origin}${ctrlBase}${repo.pathname}${repo.search}`;
}

export function resolveControlApiUrl(rawUrl: string, controlUrl?: string, force = false): string {
  const trimmedCtrl = controlUrl?.trim();
  if (!trimmedCtrl) return rawUrl;
  const target = URL.parse(rawUrl.trim());
  const ctrl = URL.parse(trimmedCtrl);
  if (
    !target ||
    !ctrl ||
    (target.protocol !== "http:" && target.protocol !== "https:") ||
    (ctrl.protocol !== "http:" && ctrl.protocol !== "https:")
  ) {
    return rawUrl;
  }
  const targetHost = normalizeHost(target.hostname);
  const ctrlHost = normalizeHost(ctrl.hostname);
  const isInternalHost =
    isWildcardHost(targetHost) || isLoopbackHost(targetHost) || isSingleLabelHost(targetHost);
  if ((!force && !isInternalHost) || isWildcardHost(ctrlHost)) return rawUrl;
  const ctrlBase = ctrl.pathname.replace(/\/+$/, "");
  if (target.origin === ctrl.origin && !ctrlBase) return rawUrl;
  return `${ctrl.origin}${ctrlBase}${target.pathname}${target.search}`;
}

function resolveArtifactUploadBaseUrl(
  job: N.RunnerJobDispatch,
  runnerControlUrl?: string,
  force = false,
): string | null {
  if (job.artifactUploadUrl?.trim()) {
    return resolveControlApiUrl(job.artifactUploadUrl.trim(), runnerControlUrl, force).replace(
      /\/+$/,
      "",
    );
  }
  const rawBase =
    runnerControlUrl?.trim() || job.controlUrl?.trim() || job.runtime?.controlUrl?.trim();
  if (rawBase) {
    const resolved = resolveControlApiUrl(rawBase, runnerControlUrl, force).replace(/\/+$/, "");
    return `${resolved}/v1/jobs/${encodeURIComponent(job.jobId)}/artifacts`;
  }
  if (job.repoUrl?.trim()) {
    const resolvedRepo = resolveJobRepoUrl(job.repoUrl.trim(), runnerControlUrl, force);
    const parsed = URL.parse(resolvedRepo);
    if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
      const gitIdx = parsed.pathname.indexOf("/git/");
      const basePath = gitIdx > 0 ? parsed.pathname.slice(0, gitIdx) : "";
      return `${parsed.origin}${basePath}/v1/jobs/${encodeURIComponent(job.jobId)}/artifacts`;
    }
  }
  return null;
}

async function stageHiddenDynamicFiles(
  jobDir: string,
  files: readonly M.JobHiddenFileSpec[],
): Promise<string> {
  const seen = new Set<string>();
  const decoded: Array<{ name: string; data: Buffer }> = [];
  let totalBytes = 0;
  for (const item of files) {
    if (!item || typeof item.name !== "string" || !isValidAttemptArtifactName(item.name)) {
      throw new Error(`Invalid hiddenFiles filename "${String(item?.name ?? "")}"`);
    }
    if (seen.has(item.name)) {
      throw new Error(`Duplicate hiddenFiles filename "${item.name}"`);
    }
    if (typeof item.contentBase64 !== "string") {
      throw new Error(`Invalid hiddenFiles contentBase64 for "${item.name}"`);
    }
    const buf = Buffer.from(item.contentBase64, "base64");
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_DYNAMIC_HIDDEN_FILES_BYTES) {
      throw new Error(
        `hiddenFiles decoded payload exceeds ${MAX_DYNAMIC_HIDDEN_FILES_BYTES} byte cap (${totalBytes} bytes)`,
      );
    }
    seen.add(item.name);
    decoded.push({ name: item.name, data: buf });
  }
  const hiddenDynamicDir = join(jobDir, "hidden-dynamic");
  await mkdir(hiddenDynamicDir, { recursive: true, mode: 0o755 });
  for (const item of decoded) {
    const filePath = join(hiddenDynamicDir, item.name);
    await writeFile(filePath, item.data, { mode: 0o444 });
    await chmod(filePath, 0o444);
  }
  await chmod(hiddenDynamicDir, 0o555);
  return hiddenDynamicDir;
}

export function deriveCpusetCapabilityFromWallReport(
  report: Pick<P.WallSelfTestReport, "boundary" | "probes">,
): CpusetCapability | undefined {
  const raw = report.probes.cpuset?.trim();
  if (!raw) return undefined;
  if (raw === "enforced") {
    return { enforceable: true, method: "cgroup_cpuset" };
  }
  if (raw === "taskset") {
    return { enforceable: true, method: "taskset" };
  }
  if (/^unavailable\b/i.test(raw)) {
    const detail = raw.replace(/^unavailable(?::\s*)?/i, "").trim();
    return {
      enforceable: false,
      method: "none",
      ...(detail ? { detail } : {}),
    };
  }
  return {
    enforceable: false,
    method: "none",
    detail: raw,
  };
}

export function applyCpusetCapabilityToDevices(
  devices: readonly M.DeviceInfo[],
  cap: CpusetCapability | undefined,
): M.DeviceInfo[] {
  if (!cap) return [...devices];
  return devices.map((d) => {
    if (d.kind !== "cpu" || !d.cpuTopology) return d;
    const { cpusetDetail: _prevDetail, ...restTopo } = d.cpuTopology;
    return {
      ...d,
      cpuTopology: {
        ...restTopo,
        cpusetEnforceable: cap.enforceable,
        cpusetMethod: cap.method,
        ...(cap.detail ? { cpusetDetail: cap.detail } : {}),
      },
    };
  });
}

export async function runActiveWallSelfTest(
  wall: P.WallPlugin,
  override?: P.WallSelfTestTargets,
  gitProbe?: GitProbeFn,
  extra?: R<{
    devicePlugins?: readonly RunnerDevicePlugin[];
    containerEngine?: ContainerEngine;
    runnerVersion?: string;
  }>,
): Promise<WallCheckProof> {
  let report: P.WallSelfTestReport;
  if (override) report = await wall.selfTest(override);
  else {
    const dir = await mkdtemp(join(tmpdir(), "thermite-selftest-"));
    const [secretFile, stateDir, siblingDir] = [join(dir, "s"), join(dir, "st"), join(dir, "sib")];
    await mkdir(stateDir, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await writeFile(secretFile, `s-${randomBytes(8).toString("hex")}`, { mode: 0o600 });
    await writeFile(join(siblingDir, "p"), "sentinel", "utf8");
    const srv = createServer((s) => s.destroy());
    const port = await new Promise<number>((res, rej) =>
      srv.once("error", rej).listen(0, "127.0.0.1", () => res((srv.address() as AddressInfo).port)),
    );
    try {
      const blockedTcp = [{ host: "127.0.0.1", port }];
      report = await wall.selfTest({ secretFile, stateDir, siblingDir, blockedTcp });
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    }
  }
  if (gitProbe || report.probes.git === undefined) {
    const gitRes = await (gitProbe ?? probeGitBinary)();
    report = {
      ...report,
      ok: report.ok && gitRes.ok,
      probes: { ...report.probes, git: formatGitProbeResult(gitRes) },
    };
  }
  const rawDevices: M.DeviceInfo[] = [];
  const deviceProbes: M.MachineDeviceProbe[] = [];
  if (extra?.devicePlugins?.length) {
    const ctx: P.DeviceSelfTestContext = {
      wallId: wall.id,
      wallBoundary: wall.capabilities.boundary,
      ...(extra.containerEngine ? { containerEngine: extra.containerEngine } : {}),
    };
    for (const p of extra.devicePlugins) {
      const detected = await p.probe().catch(() => []);
      if (!detected.length) continue;
      rawDevices.push(...detected);
      if (typeof p.selfTest !== "function") continue;
      const rep = await p.selfTest(ctx);
      deviceProbes.push({
        ok: rep.ok,
        devicePluginId: rep.devicePluginId,
        probes: rep.probes,
        ...(rep.detail ? { detail: rep.detail } : {}),
      });
    }
  }
  const devices = applyCpusetCapabilityToDevices(
    rawDevices,
    deriveCpusetCapabilityFromWallReport(report),
  );
  const devicesOk = deviceProbes.every((d) => d.ok);
  const ok = report.ok && devicesOk;
  if (!devicesOk) report = { ...report, ok };
  const pairs = Object.entries(report.probes).sort(([a], [b]) => a.localeCompare(b));
  const { wallId, boundary } = report;
  const probes = Object.fromEntries(pairs);
  const skipped = [...report.skipped].sort();
  const digestBody = deviceProbes.length
    ? { wallId, boundary, ok, probes, skipped, deviceProbes }
    : { wallId, boundary, ok, probes, skipped };
  const proofDigest = sha256(JSON.stringify(digestBody));
  const detailParts = pairs.map(([k, v]) => `${k}=${v}`);
  for (const d of deviceProbes) {
    if (!d.ok) detailParts.push(`device:${d.devicePluginId}=${d.detail ?? "failed"}`);
  }
  const runnerVersion = normalizeRunnerVersion(extra?.runnerVersion) ?? RUNNER_VERSION;
  return {
    passed: ok,
    proofDigest,
    detail: detailParts.join(", "),
    report,
    runnerVersion,
    ...(extra?.devicePlugins?.length ? { devices } : {}),
    ...(deviceProbes.length ? { deviceProbes } : {}),
  };
}

const toMetrics = (stdout: string, preferredMetric?: string): M.MetricSamples | undefined => {
  const extra = parseLastLineMetrics(stdout);
  if (!extra) return undefined;
  const preferred = preferredMetric ? extra[preferredMetric] : undefined;
  const primary = preferred ?? extra.primary ?? Object.values(extra)[0];
  return primary !== undefined ? { primary, extra } : undefined;
};
function positiveFinite(v: number | undefined): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}
export function buildResourceEnv(
  limits: { memoryMb: number; cpuCores?: number; cpusetCpus?: string },
  raw?: N.RunnerJobDispatch["limits"],
): Record<string, string> {
  const env: Record<string, string> = {
    THERMITE_MEMORY_LIMIT_MB: String(limits.memoryMb),
    THERMITE_MEMORY_LIMIT_BYTES: String(Math.round(limits.memoryMb * 1024 * 1024)),
  };
  if (limits.cpusetCpus !== undefined) {
    const validCpuset = validateCpusetCpus(limits.cpusetCpus);
    const pinnedCount = Math.max(1, countCpusetCpus(validCpuset));
    const threads = String(pinnedCount);
    env.THERMITE_CPUSET_CPUS = validCpuset;
    env.THERMITE_CPU_PINNED = "1";
    env.THERMITE_CPU_CORES = String(limits.cpuCores ?? pinnedCount);
    env.OMP_NUM_THREADS = threads;
    env.OPENBLAS_NUM_THREADS = threads;
    env.MKL_NUM_THREADS = threads;
    env.NUMEXPR_NUM_THREADS = threads;
    env.RAYON_NUM_THREADS = threads;
  } else if (limits.cpuCores !== undefined) {
    const threads = String(Math.max(1, Math.round(limits.cpuCores)));
    env.THERMITE_CPU_CORES = String(limits.cpuCores);
    env.OMP_NUM_THREADS = threads;
    env.OPENBLAS_NUM_THREADS = threads;
    env.MKL_NUM_THREADS = threads;
    env.NUMEXPR_NUM_THREADS = threads;
    env.RAYON_NUM_THREADS = threads;
  }
  if (typeof raw?.gpuCount === "number" && Number.isFinite(raw.gpuCount) && raw.gpuCount >= 0) {
    env.THERMITE_GPU_COUNT = String(raw.gpuCount);
  }
  const gpuMemMb = positiveFinite(raw?.gpuMemoryMb);
  if (gpuMemMb !== undefined) {
    env.THERMITE_GPU_MEMORY_LIMIT_MB = String(gpuMemMb);
  }
  return env;
}
type JobPathScrub = R<{
  workspaceDir: string;
  scratchDir: string;
  jobDir: string;
  hiddenDir?: string;
  hiddenDynamicDir?: string;
}>;
type RawStepDiag = R<{ stdout: string; stderr: string; fallback: string }>;

const DEFAULT_HIDDEN_MOUNT_AT = "/judge-hidden";

function validateHiddenMountTarget(raw: string, label = "hidden mount"): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes(":") || !trimmed.startsWith("/")) {
    throw new Error(`Invalid ${label} target path: ${raw}`);
  }
  if (trimmed.split("/").some((seg) => seg === "..")) {
    throw new Error(`Invalid ${label} target path: ${raw}`);
  }
  const normalized = posixPath.normalize(trimmed).replace(/\/+$/, "") || "/";
  if (normalized === "/" || normalized === "/workspace" || normalized.startsWith("/workspace/")) {
    throw new Error(`Forbidden ${label} target path '${raw}' (cannot target / or /workspace)`);
  }
  return normalized;
}

const GENERIC_SUMMARY_LINE_RE =
  /^(?:ninja:\s*build\s+stopped:|make(?:\[\d+\])?:\s*\*\*\*|scons:\s*building\s+terminated|error:\s*could\s+not\s+compile|command\s+failed\s+with\s+exit\s+code|exit\s+status\s+\d+|…\s*\d+\s+bytes?\s+omitted\s*…|\[(?:stderr|stdout)\])$/i;
const SPECIFIC_ERROR_LINE_RE =
  /(?:\b(?:fatal\s+error|error|ptxas\s+(?:fatal|error)|nvcc\s+fatal|cmake\s+error|undefined\s+reference|unresolved\s+(?:extern(?:al)?|symbol)|multiple\s+definition|assertion(?:error)?|exception|traceback|panic|segmentation\s+fault|sigsegv|sigabrt|syntaxerror|typeerror|referenceerror|importerror|modulenotfounderror|cannot\s+find|no\s+such\s+file|permission\s+denied|out\s+of\s+memory|failed|fail)\b(?:\s*[:([\]]|\s+)|error\[[A-Za-z0-9]+\]:|\bTS\d{4,5}:|\bld:\s|\bcollect2:\s|^not\s+ok\s+\d+)/i;

function trimBlankEdges(text: string): string {
  return text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "");
}

function combineRawDiagnostic(stdout: string, stderr: string, fallback: string): string {
  const err = trimBlankEdges(stderr);
  const out = trimBlankEdges(stdout);
  const hasErr = err.trim().length > 0;
  const hasOut = out.trim().length > 0;
  if (hasErr && hasOut) return `[stderr]\n${err}\n[stdout]\n${out}`;
  if (hasErr) return err;
  if (hasOut) return out;
  return fallback;
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let end = maxBytes;
  const minIdx = Math.max(0, end - 4);
  let i = end - 1;
  while (i > minIdx && ((buf[i] ?? 0) & 0xc0) === 0x80) i -= 1;
  const lead = buf[i] ?? 0;
  const seqLen =
    lead < 0x80
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  if (end - i < seqLen) end = i;
  return buf.subarray(0, end).toString("utf8");
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  let start = buf.byteLength - maxBytes;
  const lim = Math.min(buf.byteLength, start + 3);
  while (start < lim && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

function fitSanitizedExcerptToBytes(raw: string, maxBytes: number): string {
  const cap = Math.max(0, Math.floor(maxBytes));
  if (cap === 0) return "";
  if (cap < 16) return sliceUtf8Head(M.sanitizeJobExcerpt(raw, 64), cap);
  let res = M.sanitizeJobExcerpt(raw, cap);
  while (Buffer.byteLength(res, "utf8") > cap && res.length > 16) {
    const excess = Buffer.byteLength(res, "utf8") - cap;
    const nextLen = Math.max(16, res.length - Math.max(1, Math.ceil(excess / 2)));
    res = M.sanitizeJobExcerpt(raw, nextLen);
  }
  return Buffer.byteLength(res, "utf8") <= cap ? res : sliceUtf8Head(res, cap);
}

function takeTailLines(
  lines: readonly string[],
  budget: number,
  reservePrefix: boolean,
): { lines: string[]; dropped: number } {
  const selected: string[] = [];
  let used = 0;
  const prefixBytes = reservePrefix ? Buffer.byteLength("…\n", "utf8") : 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    const lineBytes = Buffer.byteLength(line, "utf8");
    const sepBytes = selected.length > 0 ? 1 : 0;
    const leadCost = i > 0 ? prefixBytes : 0;
    if (used + sepBytes + lineBytes + leadCost <= budget) {
      selected.push(line);
      used += sepBytes + lineBytes;
      continue;
    }
    if (selected.length === 0) {
      const ellBytes = Buffer.byteLength("…", "utf8");
      const clipped =
        budget > ellBytes
          ? `…${sliceUtf8Tail(line, budget - ellBytes)}`
          : sliceUtf8Tail(line, budget);
      return { lines: [clipped], dropped: i };
    }
    break;
  }
  selected.reverse();
  return { lines: selected, dropped: lines.length - selected.length };
}

function isSpecificErrorLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length > 0 &&
    !GENERIC_SUMMARY_LINE_RE.test(trimmed) &&
    SPECIFIC_ERROR_LINE_RE.test(trimmed)
  );
}

function extractStreamExcerptFromClean(clean: string, maxBytes: number): string {
  const cap = Math.max(0, Math.floor(maxBytes));
  if (!clean || cap === 0) return "";
  if (Buffer.byteLength(clean, "utf8") <= cap) return clean;

  const lines = clean.split("\n");
  const tail = takeTailLines(lines, cap, true);
  if (tail.dropped === 0 || cap < 128 || tail.lines.some((l) => isSpecificErrorLine(l))) {
    const body = tail.lines.join("\n");
    const out = tail.dropped > 0 && !body.startsWith("…") ? `…\n${body}` : body;
    return Buffer.byteLength(out, "utf8") <= cap ? out : fitSanitizedExcerptToBytes(out, cap);
  }

  // Tail contained only teardown/wrapper noise; surface the last specific error cluster alongside the tail.
  let errIdx = -1;
  for (let i = tail.dropped - 1; i >= 0; i -= 1) {
    if (isSpecificErrorLine(lines[i] ?? "")) {
      errIdx = i;
      break;
    }
  }
  if (errIdx < 0) {
    const body = tail.lines.join("\n");
    const out = !body.startsWith("…") ? `…\n${body}` : body;
    return Buffer.byteLength(out, "utf8") <= cap ? out : fitSanitizedExcerptToBytes(out, cap);
  }

  const start = Math.max(0, errIdx - 2);
  const sepBytes = Buffer.byteLength("\n…\n", "utf8");
  const leadBytes = start > 0 ? Buffer.byteLength("…\n", "utf8") : 0;
  const usable = Math.max(32, cap - sepBytes - leadBytes);
  const errBudget = Math.floor(usable * 0.6);
  const tailBudget = Math.max(16, usable - errBudget);
  const errLines: string[] = [];
  let errUsed = 0;
  for (let i = start; i < tail.dropped; i += 1) {
    const line = lines[i] ?? "";
    const lb = Buffer.byteLength(line, "utf8");
    const sb = errLines.length > 0 ? 1 : 0;
    if (errUsed + sb + lb <= errBudget) {
      errLines.push(line);
      errUsed += sb + lb;
    } else if (errLines.length === 0) {
      errLines.push(sliceUtf8Head(line, errBudget));
      break;
    } else {
      break;
    }
  }
  const shortTail = takeTailLines(lines, tailBudget, false);
  const assembled = `${start > 0 ? "…\n" : ""}${errLines.join("\n")}\n…\n${shortTail.lines.join("\n")}`;
  return Buffer.byteLength(assembled, "utf8") <= cap
    ? assembled
    : fitSanitizedExcerptToBytes(assembled, cap);
}

function extractBoundedDiagnosticExcerpt(
  stdout: string,
  stderr: string,
  fallback: string,
  maxBytes: number,
): string {
  const cap = Math.max(0, Math.floor(maxBytes));
  if (cap === 0) return "";
  const errClean = stderr ? M.sanitizeJobExcerpt(stderr, Math.max(stderr.length * 2, 4096)) : "";
  const outClean = stdout ? M.sanitizeJobExcerpt(stdout, Math.max(stdout.length * 2, 4096)) : "";
  if (errClean && outClean) {
    const headerBytes = Buffer.byteLength("[stderr]\n\n[stdout]\n", "utf8");
    const avail = cap - headerBytes;
    if (avail < 32) {
      return extractStreamExcerptFromClean(`[stderr]\n${errClean}\n[stdout]\n${outClean}`, cap);
    }
    const errBytes = Buffer.byteLength(errClean, "utf8");
    const outBytes = Buffer.byteLength(outClean, "utf8");
    let errBudget: number;
    let outBudget: number;
    if (errBytes + outBytes <= avail) {
      errBudget = errBytes;
      outBudget = outBytes;
    } else {
      const halfErr = Math.floor(avail / 2);
      const halfOut = avail - halfErr;
      if (errBytes <= halfErr) {
        errBudget = errBytes;
        outBudget = avail - errBytes;
      } else if (outBytes <= halfOut) {
        outBudget = outBytes;
        errBudget = avail - outBytes;
      } else {
        errBudget = halfErr;
        outBudget = halfOut;
      }
    }
    const errPart = extractStreamExcerptFromClean(errClean, errBudget);
    const outPart = extractStreamExcerptFromClean(outClean, outBudget);
    return fitSanitizedExcerptToBytes(`[stderr]\n${errPart}\n[stdout]\n${outPart}`, cap);
  }
  if (errClean) return extractStreamExcerptFromClean(errClean, cap);
  if (outClean) return extractStreamExcerptFromClean(outClean, cap);
  return fitSanitizedExcerptToBytes(fallback, cap);
}

function summarizeErrorLine(combinedDiag: string, maxLen = MAX_JOB_ERROR_LINE_LEN): string {
  const scrubbed = M.sanitizeJobExcerpt(combinedDiag, Math.max(combinedDiag.length * 2, 4096));
  const lines = scrubbed
    .split("\n")
    .map((l) => l.trim())
    .filter(
      (l) =>
        l.length > 0 &&
        !/^\[(?:stderr|stdout)\]$/i.test(l) &&
        !/^…\s*\d+\s+bytes?\s+omitted\s*…$/i.test(l),
    );
  let chosen: string | undefined;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (isSpecificErrorLine(line)) {
      chosen = line;
      break;
    }
  }
  if (!chosen) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i] ?? "";
      if (!GENERIC_SUMMARY_LINE_RE.test(line)) {
        chosen = line;
        break;
      }
    }
  }
  const rawSummary = chosen ?? lines[lines.length - 1] ?? combinedDiag;
  return (
    M.sanitizeJobError(rawSummary, maxLen) ??
    rawSummary.replace(/\s+/g, " ").trim().slice(0, maxLen)
  );
}

function scrubJobPathsForHash(text: string, paths: JobPathScrub): string {
  let out = text;
  if (paths.hiddenDynamicDir) {
    out = out.replaceAll(paths.hiddenDynamicDir, DYNAMIC_HIDDEN_MOUNT_AT);
  }
  if (paths.hiddenDir) out = out.replaceAll(paths.hiddenDir, DEFAULT_HIDDEN_MOUNT_AT);
  return out
    .replaceAll(paths.workspaceDir, "/workspace")
    .replaceAll(paths.scratchDir, "/scratch")
    .replaceAll(paths.jobDir, "/job");
}

function normalizeForErrorHash(text: string, paths: JobPathScrub): string {
  return M.normalizeDiagnosticForHash(scrubJobPathsForHash(text, paths));
}

function capStepResultsDiagnostics(
  stepResults: M.JobStepResult[],
  rawByIndex: ReadonlyMap<number, RawStepDiag>,
  maxTotalBytes = MAX_JOB_STEP_ERRORS_BYTES,
): M.JobStepResult[] {
  let detailBytes = 0;
  let errorBytes = 0;
  const failed: Array<{ idx: number; bytes: number }> = [];
  for (let i = 0; i < stepResults.length; i += 1) {
    const sr = stepResults[i];
    if (!sr) continue;
    if (sr.detail) detailBytes += Buffer.byteLength(sr.detail, "utf8");
    if (sr.error) {
      const b = Buffer.byteLength(sr.error, "utf8");
      errorBytes += b;
      failed.push({ idx: i, bytes: b });
    }
  }
  if (errorBytes + detailBytes <= maxTotalBytes || failed.length === 0) return stepResults;

  const next = [...stepResults];
  let remBudget = Math.max(0, maxTotalBytes - detailBytes);
  let remCount = failed.length;
  failed.sort((a, b) => a.bytes - b.bytes);

  for (const item of failed) {
    const share = Math.floor(remBudget / remCount);
    const cur = next[item.idx];
    if (!cur?.error) {
      remCount -= 1;
      continue;
    }
    if (item.bytes <= share) {
      remBudget -= item.bytes;
      remCount -= 1;
      continue;
    }
    const raw = rawByIndex.get(item.idx);
    const budget = Math.min(MAX_STEP_ERROR_BYTES, share);
    const trimmed = raw
      ? extractBoundedDiagnosticExcerpt(raw.stdout, raw.stderr, raw.fallback, budget)
      : fitSanitizedExcerptToBytes(cur.error, budget);
    next[item.idx] = trimmed
      ? { ...cur, error: trimmed }
      : { ...cur, error: sliceUtf8Head(cur.error, budget) };
    remBudget -= Buffer.byteLength(next[item.idx]?.error ?? "", "utf8");
    remCount -= 1;
  }
  return next;
}
function outcomeOf(ex: P.ZoneExecResult, aborted: boolean): M.JobOutcome {
  if (ex.killedFor === "timeout") return "timeout";
  if (ex.killedFor === "cancelled" || aborted) return "cancelled";
  return ex.exitCode === 0 ? "ok" : "invalid";
}
async function loadDedup(path?: string): Promise<Map<string, N.RunnerJobResult>> {
  if (!path) return new Map();
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as Record<string, N.RunnerJobResult>;
    return new Map(Object.entries(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw err;
  }
}
async function saveDedup(path: string | undefined, map: Map<string, N.RunnerJobResult>) {
  if (!path) return;
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(Object.fromEntries([...map].slice(-1_000))), {
      mode: 0o600,
    });
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

function buildDeviceAllocateOptions(job: N.RunnerJobDispatch): P.DeviceAllocateOptions | undefined {
  const lease = job.resourceLease;
  if (!lease) return undefined;
  const isCpuPinnedLease =
    lease.gpuMilliShare === 0 && lease.cpusetCpus !== undefined && lease.cpusetCpus !== "";
  const gpuPerDeviceMilli =
    lease.gpuMilliShare > M.WHOLE_GPU_MILLI_SHARE
      ? M.WHOLE_GPU_MILLI_SHARE
      : lease.gpuMilliShare > 0
        ? lease.gpuMilliShare
        : undefined;
  const exclusive =
    lease.exclusive !== undefined
      ? lease.exclusive
      : isCpuPinnedLease
        ? false
        : gpuPerDeviceMilli !== undefined
          ? gpuPerDeviceMilli >= M.WHOLE_GPU_MILLI_SHARE
          : true;
  // Control's Sans-I/O scheduler already enforces exact disjoint physical core allocation via
  // cpusetCpus; reserve 1 milli-share on cpu-0 so up to 1000 disjoint pinned jobs can co-execute.
  const perDeviceMilli = gpuPerDeviceMilli ?? (isCpuPinnedLease && !exclusive ? 1 : undefined);
  const isolationPreference: P.PoolIsolationPreference | undefined =
    lease.isolationMode === "exclusive"
      ? "exclusive"
      : lease.isolationMode === "mig"
        ? "mig"
        : lease.isolationMode === "mps_soft"
          ? "mps"
          : lease.isolationMode === "unisolated_time_slice"
            ? "time_slice"
            : undefined;
  const memoryLimitMb = positiveFinite(job.limits?.gpuMemoryMb);
  return {
    ...(perDeviceMilli !== undefined ? { milliShare: perDeviceMilli } : {}),
    ...(memoryLimitMb !== undefined ? { memoryLimitMb } : {}),
    ...(isolationPreference ? { isolationPreference } : {}),
    jobKind: job.kind,
    exclusive,
  };
}

export function createRunnerWorker(opts: RunnerWorkerOptions): RunnerWorker {
  const bootId = opts.bootId?.trim() || randomUUID();
  const runnerVersion = normalizeRunnerVersion(opts.runnerVersion) ?? RUNNER_VERSION;
  const now = opts.now ?? Date.now;
  const wall = opts.wall ?? createWallContainerPlugin();
  const wallWithMeta = wall as ContainerWallPlugin;
  const plugins = opts.devicePlugins ?? createBuiltinDevicePlugins();
  const provisioner =
    opts.runtimeProvisioner ??
    createRuntimeProvisioner({
      workRoot: opts.workRoot,
      policy: opts.runtimePolicy,
      ...(wallWithMeta.defaultImage ? { defaultImage: wallWithMeta.defaultImage } : {}),
      ...(opts.artifactProviders ? { artifactProviders: opts.artifactProviders } : {}),
      ...(opts.availableArtifactProviders !== undefined
        ? { availableArtifactProviders: opts.availableArtifactProviders }
        : {}),
      ...(opts.loadArtifactProvider ? { loadArtifactProvider: opts.loadArtifactProvider } : {}),
      wallBoundary: wall.capabilities.boundary,
      ...(opts.controlUrl ? { controlUrl: opts.controlUrl } : {}),
      ...(opts.persistRuntimePolicy ? { persistPolicy: opts.persistRuntimePolicy } : {}),
      machineId: opts.machineId,
      now,
    });
  const completed = new Map<string, N.RunnerJobResult>();
  const active = new Map<string, { ac: AbortController; done: Promise<N.RunnerJobResult> }>();
  const onErr = (ctx: string) => (e: unknown) => opts.onError?.(e, ctx);
  let lastDeviceProbes: readonly M.MachineDeviceProbe[] = [];
  let running = false;
  let hbTimer: NodeJS.Timeout | null = null;
  let unsub: N.RunnerUnsubscribe | null = null;
  let notebookSupervisor: NotebookSupervisor | null = null;
  let loop: Promise<void> | null = null;
  let ctrlLoop: Promise<void> | null = null;
  const workInFlight = new Set<Promise<void>>();
  const ctrlInFlight = new Set<Promise<void>>();
  const deviceReleaseWaiters = new Set<() => void>();
  let tearingDownAllocs = 0;
  let dedupSaveQueue: Promise<void> = Promise.resolve();
  let hbBusy: Promise<unknown> | null = null;
  let cancelBackoff: (() => void) | null = null;
  let cancelCtrlBackoff: (() => void) | null = null;
  const leaseIntervalMs = opts.workingLeaseIntervalMs ?? DEFAULT_WORKING_LEASE_MS;
  const deviceAcquireWaitMs = Math.max(
    0,
    Math.round(opts.deviceAcquireWaitMs ?? DEFAULT_DEVICE_ACQUIRE_WAIT_MS),
  );
  const deviceAcquirePollMs = Math.max(
    5,
    Math.round(opts.deviceAcquirePollMs ?? DEFAULT_DEVICE_ACQUIRE_POLL_MS),
  );
  const explicitMaxConcurrency =
    opts.maxConcurrency !== undefined
      ? Math.max(1, Math.min(Math.round(opts.maxConcurrency), M.RUNNER_CONSUMER_MAX_ACK_PENDING))
      : undefined;
  let maxWorkConcurrency = explicitMaxConcurrency ?? 1;
  const ctrlConcurrency = Math.max(1, Math.round(opts.ctrlConcurrency ?? DEFAULT_CTRL_CONCURRENCY));
  const hasCtrlLane = typeof opts.bus.pullCtrlJob === "function";

  const enqueueSaveDedup = (): Promise<void> => {
    if (!opts.dedupStatePath) return Promise.resolve();
    const next = dedupSaveQueue
      .catch(() => {})
      .then(() => saveDedup(opts.dedupStatePath, completed));
    dedupSaveQueue = next;
    return next;
  };

  const notifyDeviceReleased = () => {
    for (const wake of [...deviceReleaseWaiters]) {
      deviceReleaseWaiters.delete(wake);
      wake();
    }
  };

  const waitForDeviceRelease = (timeoutMs: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal.aborted || timeoutMs <= 0) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        deviceReleaseWaiters.delete(finish);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      deviceReleaseWaiters.add(finish);
      signal.addEventListener("abort", finish, { once: true });
    });

  const refreshWorkConcurrency = (devices: readonly M.DeviceInfo[] | undefined) => {
    if (explicitMaxConcurrency !== undefined) {
      maxWorkConcurrency = explicitMaxConcurrency;
      return;
    }
    maxWorkConcurrency = computeRunnerMaxSlots(devices ?? []);
  };

  async function detectWallEngine(): Promise<ContainerEngine | undefined> {
    if (wall.capabilities.boundary !== "container") return undefined;
    const eng = wallWithMeta.detectEngine
      ? await wallWithMeta.detectEngine().catch(() => null)
      : await provisioner.detectEngine().catch(() => null);
    return eng ?? undefined;
  }

  async function collectRuntimeMeta(deviceProbes: readonly M.MachineDeviceProbe[]) {
    const cudaProbe = deviceProbes.find((d) => d.devicePluginId === "device-cuda");
    const cdiReady =
      cudaProbe !== undefined ? cudaProbe.ok && cudaProbe.probes.cdi_list === "ok" : undefined;
    const [rawCaps, artifacts] = await Promise.all([
      provisioner.getCapabilities({
        ...(cdiReady !== undefined ? { cdiReady } : {}),
        wallBoundary: wall.capabilities.boundary,
      }),
      provisioner.listArtifacts(),
    ]);
    const runtimeCapabilities: M.MachineRuntimeCapabilities = {
      ...rawCaps,
      ...(hasCtrlLane ? { ctrlLane: true } : {}),
      notebooksSupported: true,
      allowNotebookEgress: Boolean(opts.runtimePolicy?.allowNotebookEgress),
      allowHostHiddenInputs:
        opts.runtimePolicy?.allowHostHiddenInputs === true ||
        rawCaps.allowHostHiddenInputs === true,
    };
    return { runtimeCapabilities, artifacts };
  }

  async function emitHeartbeat(): Promise<N.RunnerHeartbeat> {
    const [lists, meta] = await Promise.all([
      Promise.all(
        plugins.map(async (p) => {
          if (p.telemetry) return [...(await p.telemetry())];
          const infos = await p.probe();
          const dr = infos.length
            ? await p.checkDrained(infos.map((d) => d.id))
            : { drained: true };
          return infos.map((d): M.DeviceTelemetry => ({ id: d.id, drained: dr.drained }));
        }),
      ),
      collectRuntimeMeta(lastDeviceProbes),
    ]);
    const devices = lists.flat();
    const hb: N.RunnerHeartbeat = {
      machineId: opts.machineId,
      bootId,
      runnerVersion,
      devices,
      activeJobs: [...active.keys()],
      at: now(),
      ...(lastDeviceProbes.length ? { deviceProbes: lastDeviceProbes } : {}),
      runtimeCapabilities: meta.runtimeCapabilities,
      ...(meta.artifacts.length ? { artifacts: meta.artifacts } : {}),
    };
    await opts.bus.publishHeartbeat(hb);
    return hb;
  }

  async function allocDevices(
    ids: readonly string[],
    jobId: string,
    allocOpts?: P.DeviceAllocateOptions,
  ) {
    const env: Record<string, string> = {};
    const containerDevices: string[] = [];
    const containerGroups: string[] = [];
    const readOnlyMounts: P.ReadOnlyMount[] = [];
    const deviceSocketMounts: P.DeviceSocketMount[] = [];
    const seenSocketTargets = new Set<string>();
    const rels: Array<() => Promise<void>> = [];
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      tearingDownAllocs += 1;
      try {
        await Promise.all([...rels].reverse().map((fn) => fn()));
      } finally {
        tearingDownAllocs -= 1;
        notifyDeviceReleased();
      }
    };
    try {
      for (const p of ids.length ? plugins : []) {
        const probed = await p.probe();
        const known = new Set(probed.map((d) => d.id));
        const hit = ids.filter((id) => known.has(id));
        if (!hit.length) continue;
        const { opts: effectiveOpts } = normalizeDeviceAllocateOptions(probed, hit, allocOpts);
        const a =
          effectiveOpts !== undefined
            ? await p.allocate(hit, jobId, effectiveOpts)
            : await p.allocate(hit, jobId);
        Object.assign(env, a.env);
        for (const d of a.containerDevices ?? []) {
          if (!containerDevices.includes(d)) containerDevices.push(d);
        }
        for (const g of a.containerGroups ?? []) {
          if (!containerGroups.includes(g)) containerGroups.push(g);
        }
        for (const m of a.readOnlyMounts ?? []) readOnlyMounts.push(m);
        for (const sm of a.deviceSocketMounts ?? []) {
          if (!seenSocketTargets.has(sm.containerPath)) {
            seenSocketTargets.add(sm.containerPath);
            deviceSocketMounts.push(sm);
          }
        }
        rels.push(() => a.release());
      }
    } catch (err) {
      await release().catch(onErr("device_release"));
      throw err;
    }
    return { env, containerDevices, containerGroups, readOnlyMounts, deviceSocketMounts, release };
  }

  async function allocDevicesWithWait(
    ids: readonly string[],
    jobId: string,
    allocOpts: P.DeviceAllocateOptions | undefined,
    signal: AbortSignal,
    deadlineAt: number,
    allowLocalRaceWait: boolean,
  ) {
    const startMs = now();
    const waitUntil = Math.min(deadlineAt, startMs + deviceAcquireWaitMs);
    let lastErr: unknown;
    while (true) {
      try {
        return await allocDevices(ids, jobId, allocOpts);
      } catch (err) {
        if (!isTransientDeviceBusyError(err)) throw err;
        const canWait =
          allowLocalRaceWait ||
          active.size > 1 ||
          tearingDownAllocs > 0 ||
          opts.deviceAcquireWaitMs !== undefined;
        if (!canWait) throw err;
        lastErr = err;
      }
      if (signal.aborted) {
        throw new Error("Job cancelled while waiting for device slot");
      }
      const remWaitMs = waitUntil - now();
      if (remWaitMs <= 0) {
        if (now() >= deadlineAt) {
          throw new DeviceAcquireTimeoutError(
            lastErr instanceof Error ? lastErr.message : "Timed out waiting for device slot",
          );
        }
        throw lastErr;
      }
      await waitForDeviceRelease(Math.min(deviceAcquirePollMs, remWaitMs), signal);
    }
  }

  async function executeJob(
    job: N.RunnerJobDispatch,
    ac: AbortController,
    hasWorkingLease = false,
  ): Promise<N.RunnerJobResult> {
    const { jobId, runId, deadlineAt, repoUrl, commitRef, jobToken } = job;
    const machineId = opts.machineId;
    const slug = `${jobId.replace(/[^a-zA-Z0-9._-]/g, "_")}-${randomBytes(3).toString("hex")}`;
    const jobDir = join(opts.workRoot, slug);
    const [workspaceDir, scratchDir] = [join(jobDir, "workspace"), join(jobDir, "scratch")];
    let alloc: Awaited<ReturnType<typeof allocDevices>> | null = null;
    let prepared: PreparedRuntime | null = null;
    let preparedBuildCache: PreparedBuildCache | null = null;
    let hiddenRepoDir: string | null = null;
    let hiddenDynamicDir: string | null = null;
    let zone: P.Zone | null = null;
    let seq = 0;
    let live: Promise<void> = Promise.resolve();
    const emit = (stream: "stdout" | "stderr", data: string, atMs: number, stepId?: string) => {
      if (!data) return;
      const c: N.RunnerLiveChunk = {
        jobId,
        machineId,
        stream,
        data,
        atMs,
        seq: ++seq,
        ...(stepId ? { stepId } : {}),
        ...(job.executionRole ? { executionRole: job.executionRole } : {}),
      };
      live = live.then(() => opts.bus.publishLive(jobId, c)).catch(onErr("live"));
    };
    try {
      if (job.kind === "self_test") {
        const containerEngine = await detectWallEngine();
        const proof = await runActiveWallSelfTest(wall, opts.selfTestTargets, opts.gitProbe, {
          devicePlugins: plugins,
          ...(containerEngine ? { containerEngine } : {}),
          runnerVersion,
        });
        lastDeviceProbes = proof.deviceProbes ?? [];
        if (proof.devices !== undefined) {
          refreshWorkConcurrency(proof.devices);
        }
        const meta = await collectRuntimeMeta(lastDeviceProbes);
        await opts.onWallChecked?.(proof);
        const nonce = job.selfTestNonce?.trim() || job.env?.THERMITE_SELF_TEST_NONCE?.trim() || "";
        const artifactsDigest = nonce ? sha256(`${proof.proofDigest}:${nonce}`) : proof.proofDigest;
        const outcome: M.JobOutcome = proof.passed ? "ok" : "invalid";
        const err = proof.passed ? {} : { errorHash: sha256(proof.detail), error: proof.detail };
        return {
          jobId,
          runId,
          machineId,
          outcome,
          ...err,
          artifactsDigest,
          wallBoundary: proof.report.boundary,
          runnerVersion,
          ...(nonce ? { selfTestNonce: nonce } : {}),
          ...(proof.devices !== undefined ? { devices: proof.devices } : {}),
          ...(lastDeviceProbes.length ? { deviceProbes: lastDeviceProbes } : {}),
          runtimeCapabilities: meta.runtimeCapabilities,
          ...(meta.artifacts.length ? { artifacts: meta.artifacts } : {}),
          finishedAt: now(),
        };
      }
      if (job.kind === "prune_cache") {
        const rawGb =
          job.maxCacheGb ??
          (job.env?.THERMITE_PRUNE_MAX_CACHE_GB !== undefined
            ? Number(job.env.THERMITE_PRUNE_MAX_CACHE_GB)
            : undefined);
        const maxCacheGb =
          typeof rawGb === "number" && Number.isFinite(rawGb) && rawGb >= 0 ? rawGb : undefined;
        const all =
          job.pruneAll === true ||
          job.env?.THERMITE_PRUNE_ALL === "1" ||
          job.env?.THERMITE_PRUNE_ALL === "true";
        const rawScope = job.pruneScope ?? job.env?.THERMITE_PRUNE_SCOPE;
        const scope =
          rawScope === "images" ||
          rawScope === "artifacts" ||
          rawScope === "build_cache" ||
          rawScope === "all"
            ? rawScope
            : undefined;
        const pruneRunId =
          job.pruneRunId?.trim() ||
          job.env?.THERMITE_PRUNE_RUN_ID?.trim() ||
          (scope === "build_cache" && runId && runId !== "system" ? runId : undefined);
        const pruned = await provisioner.pruneCache({
          ...(maxCacheGb !== undefined ? { maxCacheGb } : {}),
          ...(all ? { all: true } : {}),
          ...(scope ? { scope } : {}),
          ...(pruneRunId ? { runId: pruneRunId } : {}),
        });
        const meta = await collectRuntimeMeta(lastDeviceProbes);
        return {
          jobId,
          runId,
          machineId,
          outcome: "ok",
          cacheReclaimedBytes: pruned.reclaimedBytes,
          runtimeCapabilities: meta.runtimeCapabilities,
          ...(meta.artifacts.length ? { artifacts: meta.artifacts } : {}),
          finishedAt: now(),
        };
      }
      if (job.kind === "artifact_op") {
        const opSpec = job.artifactOp;
        if (!opSpec) {
          const detail = "artifact_op job missing artifactOp payload";
          return {
            jobId,
            runId,
            machineId,
            outcome: "invalid",
            errorCode: "INVALID_INPUT",
            errorHash: sha256(detail),
            error: detail,
            finishedAt: now(),
          };
        }
        const opTimeoutMs = Math.max(1, deadlineAt - now());
        const opRes = await provisioner.runArtifactOp({
          jobId,
          providerId: opSpec.providerId,
          op: opSpec.op,
          params: opSpec.params,
          prepToken: opSpec.prepToken,
          timeoutMs: opTimeoutMs,
          signal: ac.signal,
          onLine: (stream, line) => emit(stream, line.endsWith("\n") ? line : `${line}\n`, now()),
        });
        await live;
        const meta = await collectRuntimeMeta(lastDeviceProbes);
        if (!opRes.ok) {
          const detail = opRes.detail ?? `artifact_op ${opSpec.op} failed`;
          return {
            jobId,
            runId,
            machineId,
            outcome: "invalid",
            ...(opRes.code ? { errorCode: opRes.code } : {}),
            errorHash: sha256(detail),
            error: detail,
            ...(opRes.data ? { artifactOpData: opRes.data } : {}),
            runtimeCapabilities: meta.runtimeCapabilities,
            ...(meta.artifacts.length ? { artifacts: meta.artifacts } : {}),
            finishedAt: now(),
          };
        }
        if (opSpec.op === "set_artifact_plugins") {
          await emitHeartbeat().catch(onErr("hb"));
        }
        const resolvedArtifacts =
          opSpec.op === "set_artifact_plugins" ? (opRes.artifacts ?? meta.artifacts) : undefined;
        return {
          jobId,
          runId,
          machineId,
          outcome: "ok",
          ...(opRes.reclaimedBytes !== undefined
            ? { cacheReclaimedBytes: opRes.reclaimedBytes }
            : {}),
          ...(opRes.data ? { artifactOpData: opRes.data } : {}),
          runtimeCapabilities: meta.runtimeCapabilities,
          ...(resolvedArtifacts !== undefined
            ? { artifacts: resolvedArtifacts }
            : meta.artifacts.length
              ? { artifacts: meta.artifacts }
              : {}),
          finishedAt: now(),
        };
      }
      const hasHiddenArtifactMounts = Boolean(job.runtime?.hiddenArtifactMounts?.length);
      const hasHiddenInputs =
        job.hiddenRepo !== undefined ||
        (job.hiddenMounts !== undefined && job.hiddenMounts.length > 0) ||
        (job.hiddenFiles !== undefined && job.hiddenFiles.length > 0) ||
        hasHiddenArtifactMounts;
      const isHiddenAllowedRole =
        job.executionRole === "judge" || job.executionRole === "clean_room";
      const forbiddenResult = (detail: string): N.RunnerJobResult => ({
        jobId,
        runId,
        machineId,
        outcome: "invalid",
        errorCode: "FORBIDDEN",
        errorHash: sha256(detail),
        error: detail,
        finishedAt: now(),
      });
      if (hasHiddenInputs && (job.kind === "worker_preview" || !isHiddenAllowedRole)) {
        return forbiddenResult(
          `FORBIDDEN: hiddenRepo and hiddenMounts (and hiddenFiles/hiddenArtifactMounts) are restricted to judge/clean_room jobs (got kind=${job.kind}, executionRole=${job.executionRole ?? "unset"})`,
        );
      }
      if (
        hasHiddenInputs &&
        wall.capabilities.boundary === "app" &&
        opts.runtimePolicy?.allowHostHiddenInputs !== true
      ) {
        return forbiddenResult(
          `FORBIDDEN: hiddenRepo, hiddenMounts, hiddenArtifactMounts, and hiddenFiles are refused on unisolated host wall (${wall.id}, boundary="app") unless runtimePolicy.allowHostHiddenInputs is enabled in runner.json`,
        );
      }
      const hiddenMountAt = job.hiddenRepo
        ? validateHiddenMountTarget(
            job.hiddenRepo.mountAt ?? DEFAULT_HIDDEN_MOUNT_AT,
            "hidden repo",
          )
        : undefined;
      const validatedHiddenMounts: P.ReadOnlyMount[] = [];
      for (const hm of job.hiddenMounts ?? []) {
        if (typeof hm === "string" || hm.kind !== "volume") {
          return forbiddenResult(
            "FORBIDDEN: raw host bind hiddenMounts are disallowed; stage judge.hidden.mounts via runtime.hiddenArtifactMounts logical artifacts",
          );
        }
        if (!isValidSafeVolumeName(hm.source) || hm.source.includes("..")) {
          return forbiddenResult(`FORBIDDEN: invalid hidden volume name '${hm.source}'`);
        }
        validateHiddenMountTarget(hm.target, "hidden mount");
        validatedHiddenMounts.push(hm);
      }
      if (hasHiddenArtifactMounts) {
        assertHiddenArtifactMountsAllowed(
          job.executionRole,
          job.runtime?.mounts ?? [],
          job.runtime?.hiddenArtifactMounts ?? [],
          validatedHiddenMounts.map((m) => (typeof m === "string" ? m : m.target)),
        );
      }

      const attemptArtifactsDir = join(workspaceDir, ".thermite-artifacts");
      await mkdir(attemptArtifactsDir, { recursive: true });
      await mkdir(scratchDir, { recursive: true });
      let sha = commitRef;
      if (repoUrl && commitRef && jobToken) {
        const resolved = resolveJobRepoUrl(repoUrl, opts.controlUrl, opts.forceControlGitProxy);
        const f = {
          repoUrl: resolved,
          commitRef,
          jobToken,
          targetDir: workspaceDir,
          signal: ac.signal,
        };
        sha = (await fetchCommitFromControl(f)).commitSha;
      }
      if (job.hiddenRepo) {
        hiddenRepoDir = join(jobDir, "hidden-repo");
        const resolvedHidden = resolveJobRepoUrl(
          job.hiddenRepo.repoUrl,
          opts.controlUrl,
          opts.forceControlGitProxy,
        );
        await fetchCommitFromControl({
          repoUrl: resolvedHidden,
          commitRef: job.hiddenRepo.commitRef,
          jobToken: job.hiddenRepo.jobToken,
          targetDir: hiddenRepoDir,
          signal: ac.signal,
        });
      }
      if (job.hiddenFiles && job.hiddenFiles.length > 0) {
        try {
          hiddenDynamicDir = await stageHiddenDynamicFiles(jobDir, job.hiddenFiles);
        } catch (stageErr) {
          const detail = stageErr instanceof Error ? stageErr.message : String(stageErr);
          return {
            jobId,
            runId,
            machineId,
            outcome: "invalid",
            errorCode: "VALIDATION_ERROR",
            errorHash: sha256(detail),
            error: detail,
            finishedAt: now(),
          };
        }
        if (hiddenRepoDir && hiddenMountAt === DEFAULT_HIDDEN_MOUNT_AT) {
          // Ensure /judge-hidden/dynamic mountpoint exists inside the :ro hiddenRepo bind mount.
          await mkdir(join(hiddenRepoDir, "dynamic"), { recursive: true });
        }
      }
      if (job.runtime) {
        const prepRemainingMs = Math.max(1, deadlineAt - now());
        const clampedRuntime =
          job.runtime.prepareTimeoutMs !== undefined
            ? {
                ...job.runtime,
                prepareTimeoutMs: Math.min(job.runtime.prepareTimeoutMs, prepRemainingMs),
              }
            : job.runtime;
        const isPrepareRole = job.executionRole === "prepare";
        prepared = await provisioner.prepare({
          jobId,
          runtime: clampedRuntime,
          ...(job.executionRole ? { executionRole: job.executionRole } : {}),
          allowDockerfileBuild: isPrepareRole,
          ...(isPrepareRole ? { workspaceDir } : {}),
          skipImage: wall.capabilities.boundary !== "container",
          timeoutMs: prepRemainingMs,
          signal: ac.signal,
          onLine: (stream, line) => emit(stream, line.endsWith("\n") ? line : `${line}\n`, now()),
        });
      }
      const skipDeviceAlloc = job.executionRole === "prepare" && job.deviceIds.length === 0;
      if (!skipDeviceAlloc) {
        const allocOpts = buildDeviceAllocateOptions(job);
        const allowLocalRaceWait = hasWorkingLease || job.resourceLease !== undefined;
        alloc = await allocDevicesWithWait(
          job.deviceIds,
          jobId,
          allocOpts,
          ac.signal,
          deadlineAt,
          allowLocalRaceWait,
        );
      }
      const timeoutMs = Math.max(1, deadlineAt - now());
      const l = job.limits;
      const cpuCores = positiveFinite(l?.cpuCores ?? job.resourceLease?.cpuCores);
      const rawCpuset = job.resourceLease?.cpusetCpus ?? l?.cpusetCpus;
      const cpusetCpus =
        rawCpuset !== undefined && rawCpuset !== "" ? validateCpusetCpus(rawCpuset) : undefined;
      const lim = {
        memoryMb: positiveFinite(l?.memoryMb ?? job.resourceLease?.memoryMb) ?? 1024,
        diskMb: positiveFinite(l?.diskMb ?? job.resourceLease?.diskMb) ?? 1024,
        ...(cpuCores !== undefined ? { cpuCores } : {}),
        ...(cpusetCpus !== undefined ? { cpusetCpus } : {}),
      };
      const maxProcs = job.runtime?.maxProcs ?? l?.maxProcs ?? DEFAULT_MAX_PROCS;
      const limits = { ...lim, maxProcs, timeoutMs };
      const laneId = job.laneId ?? "default";
      const readOnlyMounts: P.ReadOnlyMount[] = [
        ...(alloc?.readOnlyMounts ?? []),
        ...(prepared?.mounts ?? []),
        ...(hiddenRepoDir && hiddenMountAt
          ? [{ kind: "bind" as const, source: hiddenRepoDir, target: hiddenMountAt }]
          : []),
        ...(hiddenDynamicDir
          ? [{ kind: "bind" as const, source: hiddenDynamicDir, target: DYNAMIC_HIDDEN_MOUNT_AT }]
          : []),
        ...validatedHiddenMounts,
      ];
      // Clean-room and hidden-input jobs MUST NEVER attach :rw build-cache mounts or buildCache env.
      const isCleanRoom = job.cleanRoom === true || job.executionRole === "clean_room";
      const stripCache = isCleanRoom || hasHiddenInputs;
      if (job.executionRole === "prepare" && (job.cacheMounts?.length ?? 0) > 0) {
        return forbiddenResult(
          "FORBIDDEN: build-cache mounts are not permitted on executionRole='prepare' jobs",
        );
      }
      const requestedCacheMounts = stripCache ? [] : (job.cacheMounts ?? []);
      const cacheDomain =
        requestedCacheMounts.length > 0
          ? resolveBuildCacheDomainForRole(job.executionRole, job.kind)
          : null;
      if (requestedCacheMounts.length > 0 && !cacheDomain) {
        return forbiddenResult(
          `FORBIDDEN: build-cache mounts require worker_preview, judge, or baseline executionRole (got ${job.executionRole ?? "unset"})`,
        );
      }
      for (const cm of requestedCacheMounts) {
        const labeledRunId = cm.labels?.["thermite.run_id"]?.trim();
        if (labeledRunId && labeledRunId !== runId) {
          throw new Error(
            `Cross-run build-cache mount rejected: expected run_id '${runId}', got '${labeledRunId}'`,
          );
        }
        const labeledDomain = cm.labels?.["thermite.cache_domain"]?.trim();
        if (
          cacheDomain &&
          (extractBuildCacheVolumeDomain(cm.volumeName) !== cacheDomain ||
            (labeledDomain && labeledDomain !== cacheDomain))
        ) {
          throw new RuntimeProvisionerError(
            "FORBIDDEN",
            `FORBIDDEN: build-cache volume '${cm.volumeName}' domain mismatch for executionRole='${job.executionRole ?? job.kind}' (expected '${cacheDomain}')`,
          );
        }
      }
      let effectiveCacheMounts: readonly P.WallCacheMount[] = requestedCacheMounts;
      if (requestedCacheMounts.length > 0 && typeof provisioner.prepareBuildCache === "function") {
        const blockedCacheTargets = new Set<string>([
          "/workspace",
          DEFAULT_HIDDEN_MOUNT_AT,
          DYNAMIC_HIDDEN_MOUNT_AT,
        ]);
        for (const ro of readOnlyMounts) {
          const tgt = typeof ro === "string" ? ro : ro.target;
          if (tgt.startsWith("/")) {
            blockedCacheTargets.add(posixPath.normalize(tgt).replace(/\/+$/, ""));
          }
        }
        for (const sm of alloc?.deviceSocketMounts ?? []) {
          blockedCacheTargets.add(posixPath.normalize(sm.containerPath).replace(/\/+$/, ""));
        }
        preparedBuildCache = await provisioner.prepareBuildCache({
          runId,
          laneId,
          ...(job.executionRole ? { executionRole: job.executionRole } : {}),
          ...(cacheDomain ? { cacheDomain } : {}),
          cacheMounts: requestedCacheMounts,
          blockedTargets: blockedCacheTargets,
          skipContainerVolumes: wall.capabilities.boundary !== "container",
          ...(job.runtime?.buildCache?.maxGb !== undefined
            ? { maxBuildCacheGb: job.runtime.buildCache.maxGb }
            : {}),
          signal: ac.signal,
        });
        effectiveCacheMounts = preparedBuildCache.mounts;
      }
      const envAllowlist = prepared?.hostEnvAllowlist ?? job.runtime?.hostEnvAllowlist;
      zone = await wall.createZone({
        runId,
        laneId,
        workspaceDir,
        scratchDir,
        ...(prepared?.image ? { image: prepared.image } : {}),
        ...(alloc?.containerDevices.length ? { devices: alloc.containerDevices } : {}),
        ...(alloc?.containerGroups.length ? { groups: alloc.containerGroups } : {}),
        ...(job.runtime?.tmpfsMb !== undefined
          ? { tmpfsMb: prepared?.tmpfsMb ?? job.runtime.tmpfsMb }
          : {}),
        ...(job.runtime?.tmpfsExec !== undefined
          ? { tmpfsExec: prepared?.tmpfsExec ?? job.runtime.tmpfsExec }
          : {}),
        ...(readOnlyMounts.length ? { readOnlyMounts } : {}),
        ...(effectiveCacheMounts.length ? { cacheMounts: effectiveCacheMounts } : {}),
        ...(alloc?.deviceSocketMounts.length
          ? { deviceSocketMounts: alloc.deviceSocketMounts }
          : {}),
        ...(envAllowlist?.length ? { envAllowlist } : {}),
        limits,
      });
      if (!zone.exec) throw new Error(`Wall ${wall.id} does not support exec`);
      const resourceEnv = buildResourceEnv(limits, l);
      const artifactsEnvPath =
        wall.capabilities.boundary === "container"
          ? "/workspace/.thermite-artifacts"
          : attemptArtifactsDir;
      const hiddenEnv: Record<string, string> = {
        ...(hiddenRepoDir && hiddenMountAt
          ? {
              THERMITE_HIDDEN_DIR:
                wall.capabilities.boundary === "container" ? hiddenMountAt : hiddenRepoDir,
            }
          : {}),
        ...(hiddenDynamicDir
          ? {
              THERMITE_HIDDEN_DYNAMIC_DIR:
                wall.capabilities.boundary === "container"
                  ? DYNAMIC_HIDDEN_MOUNT_AT
                  : hiddenDynamicDir,
            }
          : {}),
      };
      const hasContainerBuildCache =
        !stripCache &&
        wall.capabilities.boundary === "container" &&
        effectiveCacheMounts.length > 0 &&
        job.runtime?.buildCache?.enabled !== false;
      const defaultBuildCacheEnv = hasContainerBuildCache
        ? M.buildDefaultBuildCacheEnv(effectiveCacheMounts[0]?.mountPath)
        : {};
      const explicitBuildCacheEnv =
        !stripCache &&
        wall.capabilities.boundary === "container" &&
        effectiveCacheMounts.length > 0 &&
        job.runtime?.buildCache?.env
          ? job.runtime.buildCache.env
          : {};
      const effectiveAllocEnv = remapContainerCudaEnv(
        alloc?.env ?? {},
        alloc?.containerDevices ?? [],
        wall.capabilities.boundary,
      );
      const env: Record<string, string> = {
        ...resourceEnv,
        THERMITE_ATTEMPT_ARTIFACTS: artifactsEnvPath,
        ...hiddenEnv,
        ...effectiveAllocEnv,
        ...defaultBuildCacheEnv,
        ...(prepared?.env ?? {}),
        ...explicitBuildCacheEnv,
        ...job.env,
      };
      const runtimeMeta = {
        ...(prepared?.imageDigest ? { runtimeImageDigest: prepared.imageDigest } : {}),
        ...(job.executionRole === "prepare" &&
        prepared?.image &&
        LOCAL_THERMITE_RT_TAG_RE.test(prepared.image)
          ? { runtimeImageTag: prepared.image }
          : {}),
        ...(prepared ? { runtimeCacheHit: prepared.cacheHit } : {}),
      };

      const jobPaths: JobPathScrub = {
        workspaceDir,
        scratchDir,
        jobDir,
        ...(hiddenRepoDir ? { hiddenDir: hiddenRepoDir } : {}),
        ...(hiddenDynamicDir ? { hiddenDynamicDir } : {}),
      };

      const uploadAttemptArtifacts = async (): Promise<{
        uploadedArtifacts: M.UploadedAttemptArtifact[];
        artifactWarnings: string[];
      }> => {
        const uploadedArtifacts: M.UploadedAttemptArtifact[] = [];
        const artifactWarnings: string[] = [];
        if (!isHiddenAllowedRole || job.kind === "worker_preview" || !job.attemptId || !jobToken) {
          return { uploadedArtifacts, artifactWarnings };
        }
        const uploadBaseUrl = resolveArtifactUploadBaseUrl(
          job,
          opts.controlUrl,
          opts.forceControlGitProxy,
        );
        if (!uploadBaseUrl) return { uploadedArtifacts, artifactWarnings };
        let names: string[];
        try {
          names = (await readdir(attemptArtifactsDir)).sort((a, b) => a.localeCompare(b));
        } catch {
          return { uploadedArtifacts, artifactWarnings };
        }
        if (names.length === 0) return { uploadedArtifacts, artifactWarnings };
        const fetchImpl = opts.fetch ?? globalThis.fetch;
        let totalBytes = 0;
        for (const name of names) {
          if (!isValidAttemptArtifactName(name)) {
            artifactWarnings.push(`Skipped attempt artifact "${name}": invalid flat filename.`);
            continue;
          }
          const fullPath = join(attemptArtifactsDir, name);
          let st: Awaited<ReturnType<typeof lstat>>;
          try {
            st = await lstat(fullPath);
          } catch {
            artifactWarnings.push(`Skipped attempt artifact "${name}": could not stat entry.`);
            continue;
          }
          if (st.isSymbolicLink() || !st.isFile()) {
            artifactWarnings.push(
              `Skipped attempt artifact "${name}": only regular non-symlink files are allowed.`,
            );
            continue;
          }
          if (st.size > MAX_ATTEMPT_ARTIFACT_FILE_BYTES) {
            artifactWarnings.push(
              `Skipped attempt artifact "${name}": exceeds ${MAX_ATTEMPT_ARTIFACT_FILE_BYTES} byte per-file cap (${st.size} bytes).`,
            );
            continue;
          }
          if (uploadedArtifacts.length >= MAX_ATTEMPT_ARTIFACT_FILES) {
            artifactWarnings.push(
              `Skipped attempt artifact "${name}": exceeds max ${MAX_ATTEMPT_ARTIFACT_FILES} files per job.`,
            );
            continue;
          }
          if (totalBytes + st.size > MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES) {
            artifactWarnings.push(
              `Skipped attempt artifact "${name}": exceeds ${MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES} byte total attempt cap.`,
            );
            continue;
          }
          let data: Buffer;
          try {
            data = await readFile(fullPath);
          } catch {
            artifactWarnings.push(`Skipped attempt artifact "${name}": failed to read file.`);
            continue;
          }
          if (
            data.byteLength > MAX_ATTEMPT_ARTIFACT_FILE_BYTES ||
            totalBytes + data.byteLength > MAX_ATTEMPT_ARTIFACT_TOTAL_BYTES
          ) {
            artifactWarnings.push(
              `Skipped attempt artifact "${name}": size exceeded upload limits after read.`,
            );
            continue;
          }
          const shaHex = createHash("sha256").update(data).digest("hex");
          const mime = inferAttemptArtifactMime(name);
          const putUrl = `${uploadBaseUrl}/${encodeURIComponent(name)}`;
          try {
            const putRes = await fetchImpl(putUrl, {
              method: "PUT",
              headers: {
                authorization: `Bearer ${jobToken}`,
                "content-type": mime,
                "x-thermite-sha256": shaHex,
              },
              body: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
              signal: ac.signal,
            });
            if (!putRes.ok) {
              const errBody = (await putRes.text().catch(() => "")).slice(0, 160);
              artifactWarnings.push(
                `Failed to upload attempt artifact "${name}" (HTTP ${putRes.status}${errBody ? `: ${errBody}` : ""}).`,
              );
              continue;
            }
            totalBytes += data.byteLength;
            uploadedArtifacts.push({
              name,
              sha256: shaHex,
              bytes: data.byteLength,
              mime,
            });
          } catch (uploadErr) {
            const msg = uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
            artifactWarnings.push(`Failed to upload attempt artifact "${name}": ${msg}`);
          }
        }
        return { uploadedArtifacts, artifactWarnings };
      };

      if (job.steps && job.steps.length > 0) {
        const stepResults: M.JobStepResult[] = [];
        const rawDiagByStepIndex = new Map<number, RawStepDiag>();
        const failedNormalized: string[] = [];
        let abortedOutcome: M.JobOutcome | null = null;
        let lastMetrics: M.MetricSamples | undefined;
        let mergedExtra: Record<string, number> = {};
        let lastExitCode: number | null = 0;
        let firstErrDiag: string | undefined;
        let combinedStdout = "";

        const containerZone = zone as ContainerZone;
        let stepSession: ContainerStepSession | null = null;
        try {
          if (typeof containerZone.openStepContainer === "function") {
            stepSession = await containerZone.openStepContainer({ env, signal: ac.signal });
          }

          for (let i = 0; i < job.steps.length; i += 1) {
            const step = job.steps[i];
            if (!step) continue;
            if (ac.signal.aborted) {
              abortedOutcome = "cancelled";
              break;
            }
            const remMs = Math.max(1, deadlineAt - now());
            const stepTimeoutOverride = positiveFinite(step.timeoutMs);
            const stepTimeoutMs =
              stepTimeoutOverride !== undefined
                ? Math.max(1, Math.min(Math.round(stepTimeoutOverride), remMs))
                : remMs;
            const stepStart = now();
            emit("stdout", `[step:${step.id}] kind=${step.kind} started\n`, stepStart, step.id);
            const seqBefore = seq;
            const onChunk: ContainerExecOptions["onChunk"] = (c) =>
              emit(c.stream, `[step:${step.id}] ${c.data}`, c.atMs, step.id);
            const activeSession = stepSession;
            const runStepExec: StreamExec = activeSession
              ? (argv, o) => activeSession.exec(argv, o)
              : (zone.exec as StreamExec);
            const ex = await runStepExec([...step.command], {
              timeoutMs: stepTimeoutMs,
              env,
              signal: ac.signal,
              onChunk,
            });
            if (seq === seqBefore) {
              if (ex.stdout) emit("stdout", `[step:${step.id}] ${ex.stdout}`, now(), step.id);
              if (ex.stderr) emit("stderr", `[step:${step.id}] ${ex.stderr}`, now(), step.id);
            }
            const stepEnd = now();
            const stepOutcome = outcomeOf(ex, ac.signal.aborted);
            const stepMetrics =
              stepOutcome === "ok" ? toMetrics(ex.stdout, step.metric) : undefined;
            const fallback =
              stepOutcome === "timeout"
                ? `step ${step.id} timed out after ${stepTimeoutMs}ms`
                : `exit:${ex.exitCode ?? ex.signal ?? "unknown"}`;
            const rawDiag = combineRawDiagnostic(ex.stdout, ex.stderr, fallback);
            combinedStdout += ex.stdout;
            if (stepMetrics) {
              mergedExtra = { ...mergedExtra, ...(stepMetrics.extra ?? {}) };
              lastMetrics = {
                ...stepMetrics,
                ...(Object.keys(mergedExtra).length > 0 ? { extra: mergedExtra } : {}),
              };
            }
            let stepErrorHash: string | undefined;
            let stepErrorExcerpt: string | undefined;
            if (stepOutcome !== "ok") {
              const norm = normalizeForErrorHash(rawDiag, jobPaths) || fallback;
              stepErrorHash = sha256(norm);
              stepErrorExcerpt = extractBoundedDiagnosticExcerpt(
                ex.stdout,
                ex.stderr,
                fallback,
                MAX_STEP_ERROR_BYTES,
              );
              failedNormalized.push(norm);
              rawDiagByStepIndex.set(stepResults.length, {
                stdout: ex.stdout,
                stderr: ex.stderr,
                fallback,
              });
            }
            stepResults.push({
              id: step.id,
              kind: step.kind,
              outcome: stepOutcome,
              exitCode: ex.exitCode,
              durationMs: Math.max(0, stepEnd - stepStart),
              ...(stepMetrics ? { metrics: stepMetrics } : {}),
              ...(stepOutcome !== "ok"
                ? { errorHash: stepErrorHash, error: stepErrorExcerpt }
                : {}),
            });
            if (stepOutcome === "cancelled" || stepOutcome === "crash_infra") {
              abortedOutcome = stepOutcome;
              lastExitCode = ex.exitCode;
              firstErrDiag ??= rawDiag;
              break;
            }
            if (stepOutcome === "timeout") {
              lastExitCode = ex.exitCode;
              firstErrDiag ??= rawDiag;
              const canContinueAfterStepTimeout =
                step.continueOnFail === true && !ac.signal.aborted && now() < deadlineAt;
              if (!canContinueAfterStepTimeout) {
                abortedOutcome = "timeout";
                break;
              }
              if (stepSession) {
                await stepSession.close().catch(onErr("step_container_close"));
                stepSession = null;
                if (
                  i + 1 < job.steps.length &&
                  typeof containerZone.openStepContainer === "function"
                ) {
                  stepSession = await containerZone.openStepContainer({ env, signal: ac.signal });
                }
              }
              continue;
            }
            if (stepOutcome === "invalid") {
              lastExitCode = ex.exitCode;
              firstErrDiag ??= rawDiag;
              const shouldStop =
                step.continueOnFail === false ||
                (step.continueOnFail === undefined &&
                  (step.kind === "build" || step.kind === "check"));
              if (shouldStop) {
                const skipDetail =
                  step.kind === "build" || step.kind === "check"
                    ? "Skipped: build/check failed"
                    : `Skipped: ${step.id} failed`;
                for (let j = i + 1; j < job.steps.length; j += 1) {
                  const rem = job.steps[j];
                  if (!rem) continue;
                  stepResults.push({
                    id: rem.id,
                    kind: rem.kind,
                    outcome: "skipped",
                    detail: skipDetail,
                  });
                }
                break;
              }
            }
          }
        } finally {
          if (stepSession) await stepSession.close().catch(onErr("step_container_close"));
        }

        await live;
        const boundedStepResults = capStepResultsDiagnostics(stepResults, rawDiagByStepIndex);
        const outcome: M.JobOutcome =
          abortedOutcome ??
          (boundedStepResults.some((s) => s.outcome === "invalid" || s.outcome === "timeout")
            ? "invalid"
            : "ok");
        const artifactsDigest = sha256(`${sha ?? ""}:${combinedStdout}`);
        const jobErrorHash =
          outcome !== "ok" && failedNormalized.length > 0
            ? sha256(
                failedNormalized.length === 1
                  ? (failedNormalized[0] ?? "")
                  : failedNormalized.join("\n"),
              )
            : undefined;
        const artUpload = await uploadAttemptArtifacts();
        const hiddenFeedbackCategory = isHiddenAllowedRole
          ? parseLastLineHiddenFeedbackCategory(combinedStdout)
          : undefined;
        return {
          jobId,
          runId,
          machineId,
          outcome,
          exitCode: lastExitCode,
          ...(outcome !== "ok" && firstErrDiag
            ? { errorHash: jobErrorHash, error: summarizeErrorLine(firstErrDiag) }
            : {}),
          ...(lastMetrics ? { metrics: lastMetrics } : {}),
          ...runtimeMeta,
          stepResults: boundedStepResults,
          artifactsDigest,
          ...(artUpload.uploadedArtifacts.length
            ? { uploadedArtifacts: artUpload.uploadedArtifacts }
            : {}),
          ...(artUpload.artifactWarnings.length
            ? { artifactWarnings: artUpload.artifactWarnings }
            : {}),
          ...(hiddenFeedbackCategory ? { hiddenFeedbackCategory } : {}),
          finishedAt: now(),
        };
      }

      const seqBefore = seq;
      const onChunk: ContainerExecOptions["onChunk"] = (c) => emit(c.stream, c.data, c.atMs);
      const exOpts = { timeoutMs, env, signal: ac.signal, onChunk };
      const ex = await (zone.exec as StreamExec)([...(job.command ?? ["true"])], exOpts);
      if (seq === seqBefore) {
        if (ex.stdout) emit("stdout", ex.stdout, now());
        if (ex.stderr) emit("stderr", ex.stderr, now());
      }
      await live;
      const outcome = outcomeOf(ex, ac.signal.aborted);
      const metrics = outcome === "ok" ? toMetrics(ex.stdout) : undefined;
      const fallback = `exit:${ex.exitCode ?? ex.signal ?? "unknown"}`;
      const rawDiag = combineRawDiagnostic(ex.stdout, ex.stderr, fallback);
      const base = { jobId, runId, machineId, outcome, exitCode: ex.exitCode, signal: ex.signal };
      const artifactsDigest = sha256(`${sha ?? ""}:${ex.stdout}`);
      const err =
        outcome === "invalid"
          ? {
              errorHash: sha256(normalizeForErrorHash(rawDiag, jobPaths) || fallback),
              error: summarizeErrorLine(rawDiag),
            }
          : {};
      const m = metrics ? { metrics } : {};
      const artUpload = await uploadAttemptArtifacts();
      const hiddenFeedbackCategory = isHiddenAllowedRole
        ? parseLastLineHiddenFeedbackCategory(ex.stdout)
        : undefined;
      return {
        ...base,
        ...err,
        ...m,
        ...runtimeMeta,
        artifactsDigest,
        ...(artUpload.uploadedArtifacts.length
          ? { uploadedArtifacts: artUpload.uploadedArtifacts }
          : {}),
        ...(artUpload.artifactWarnings.length
          ? { artifactWarnings: artUpload.artifactWarnings }
          : {}),
        ...(hiddenFeedbackCategory ? { hiddenFeedbackCategory } : {}),
        finishedAt: now(),
      };
    } catch (err) {
      await live;
      const error = err instanceof Error ? err.message : String(err);
      const errorCode = err instanceof RuntimeProvisionerError ? err.code : undefined;
      const outcome: M.JobOutcome = ac.signal.aborted
        ? "cancelled"
        : err instanceof DeviceAcquireTimeoutError
          ? "timeout"
          : errorCode === "FORBIDDEN"
            ? "invalid"
            : "crash_infra";
      const [errorHash, finishedAt] = [sha256(error), now()];
      return {
        jobId,
        runId,
        machineId,
        outcome,
        ...(errorCode ? { errorCode } : {}),
        errorHash,
        error,
        finishedAt,
      };
    } finally {
      if (zone) await zone.destroy().catch(onErr("zone_destroy"));
      if (alloc) await alloc.release().catch(onErr("device_release"));
      if (preparedBuildCache)
        await preparedBuildCache.release().catch(onErr("build_cache_release"));
      if (prepared) await prepared.release().catch(onErr("runtime_release"));
      if (hiddenDynamicDir) {
        await chmod(hiddenDynamicDir, 0o755).catch(() => {});
        await rm(hiddenDynamicDir, { recursive: true, force: true }).catch(
          onErr("hidden_dynamic_cleanup"),
        );
      }
      if (hiddenRepoDir) {
        await rm(hiddenRepoDir, { recursive: true, force: true }).catch(onErr("hidden_cleanup"));
      }
      await rm(jobDir, { recursive: true, force: true }).catch(onErr("cleanup"));
    }
  }

  async function processOne(pulled: N.PulledJob): Promise<N.RunnerJobResult> {
    const { job } = pulled;
    const msgId = jobMsgId(opts.machineId, job.jobId, "result");
    const cached = completed.get(job.jobId);
    if (cached) {
      await opts.bus.publishJobResult(cached, msgId);
      await pulled.ack();
      return cached;
    }
    const existing = active.get(job.jobId);
    if (existing) {
      // Duplicate redelivery for a jobId already executing locally: keep the duplicate lease
      // alive while the primary execution finishes, then ack cleanly without double-running.
      const res = await withWorkingLease(
        pulled,
        existing.ac.signal,
        () => existing.done,
        leaseIntervalMs,
      );
      await pulled.ack();
      return res;
    }
    const ac = new AbortController();
    let resolveDone!: (res: N.RunnerJobResult) => void;
    let rejectDone!: (err: unknown) => void;
    const done = new Promise<N.RunnerJobResult>((res, rej) => {
      resolveDone = res;
      rejectDone = rej;
    });
    // Prevent unhandled rejection warnings if no duplicate waiter attaches.
    done.catch(() => {});
    // Reserve active slot synchronously before yielding so concurrent pullJob cannot double-start.
    active.set(job.jobId, { ac, done });
    const hasWorkingLease = typeof pulled.working === "function";
    try {
      const result = await withWorkingLease(
        pulled,
        ac.signal,
        async () => {
          const res = await executeJob(job, ac, hasWorkingLease);
          completed.set(job.jobId, res);
          active.delete(job.jobId);
          await enqueueSaveDedup();
          await opts.bus.publishJobResult(res, msgId);
          return res;
        },
        leaseIntervalMs,
      );
      resolveDone(result);
      await pulled.ack();
      return result;
    } catch (err) {
      active.delete(job.jobId);
      rejectDone(err);
      throw err;
    }
  }

  const waitBackoff = (ms: number, isCtrl = false): Promise<void> =>
    new Promise((resolve) => {
      if (!running) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        if (isCtrl) {
          if (cancelCtrlBackoff === finish) cancelCtrlBackoff = null;
        } else if (cancelBackoff === finish) {
          cancelBackoff = null;
        }
        resolve();
      };
      const timer = setTimeout(finish, ms);
      if (isCtrl) cancelCtrlBackoff = finish;
      else cancelBackoff = finish;
    });

  const runLoop = async () => {
    let pullErrStreak = 0;
    while (running) {
      if (workInFlight.size >= maxWorkConcurrency) {
        await Promise.race(workInFlight).catch(() => {});
        continue;
      }
      try {
        const pulled = await opts.bus.pullJob(opts.pollTimeoutMs ?? 250);
        pullErrStreak = 0;
        if (!running) {
          await pulled?.nak?.();
          break;
        }
        if (pulled) {
          const task = processOne(pulled)
            .catch(onErr("work_job"))
            .then(() => {})
            .finally(() => {
              workInFlight.delete(task);
            });
          workInFlight.add(task);
        }
      } catch (err) {
        if (!running) break;
        onErr("pull_loop")(err);
        pullErrStreak += 1;
        const delayMs = Math.min(5_000, 250 * 2 ** Math.min(pullErrStreak - 1, 4));
        await waitBackoff(delayMs, false);
      }
    }
  };

  const runCtrlLoop = async () => {
    const pullCtrl = opts.bus.pullCtrlJob;
    if (typeof pullCtrl !== "function") return;
    let pullErrStreak = 0;
    while (running) {
      if (ctrlInFlight.size >= ctrlConcurrency) {
        await Promise.race(ctrlInFlight).catch(() => {});
        continue;
      }
      try {
        const pulled = await pullCtrl.call(opts.bus, opts.pollTimeoutMs ?? 250);
        pullErrStreak = 0;
        if (!running) {
          await pulled?.nak?.();
          break;
        }
        if (pulled) {
          const task = processOne(pulled)
            .catch(onErr("ctrl_job"))
            .then(() => {})
            .finally(() => {
              ctrlInFlight.delete(task);
            });
          ctrlInFlight.add(task);
        }
      } catch (err) {
        if (!running) break;
        onErr("ctrl_pull_loop")(err);
        pullErrStreak += 1;
        const delayMs = Math.min(5_000, 250 * 2 ** Math.min(pullErrStreak - 1, 4));
        await waitBackoff(delayMs, true);
      }
    }
  };

  return {
    bootId,
    runnerVersion,
    async start() {
      await mkdir(opts.workRoot, { recursive: true });
      for (const [id, res] of await loadDedup(opts.dedupStatePath)) completed.set(id, res);
      const containerEngine = await detectWallEngine();
      const proof = await runActiveWallSelfTest(wall, opts.selfTestTargets, opts.gitProbe, {
        devicePlugins: plugins,
        ...(containerEngine ? { containerEngine } : {}),
        runnerVersion,
      });
      lastDeviceProbes = proof.deviceProbes ?? [];
      refreshWorkConcurrency(proof.devices);
      await opts.onWallChecked?.(proof);
      if (!proof.passed) throw new Error(`Wall ${wall.id} self-test failed: ${proof.detail}`);
      running = true;
      unsub = await opts.bus.subscribeCancel((m) =>
        active.get(m.jobId)?.ac.abort(m.reason ?? "cancelled"),
      );
      if (opts.bus.notebookBus) {
        notebookSupervisor = createNotebookSupervisor({
          machineId: opts.machineId,
          bootId,
          wall,
          workRoot: opts.workRoot,
          devicePlugins: plugins,
          provisioner,
          notebookBus: opts.bus.notebookBus,
          ...(opts.runtimePolicy ? { runtimePolicy: opts.runtimePolicy } : {}),
          ...(opts.controlUrl ? { controlUrl: opts.controlUrl } : {}),
          ...(opts.forceControlGitProxy ? { forceControlGitProxy: true } : {}),
          now,
          onError: opts.onError,
          onSessionChanged: () => {
            if (!running || hbBusy) return;
            hbBusy = emitHeartbeat()
              .catch(onErr("hb"))
              .finally(() => {
                hbBusy = null;
              });
          },
        });
        await notebookSupervisor.start();
      }
      await emitHeartbeat();
      const tick = () => {
        if (!running || hbBusy) return;
        hbBusy = emitHeartbeat()
          .catch(onErr("hb"))
          .finally(() => {
            hbBusy = null;
          });
      };
      hbTimer = setInterval(tick, opts.heartbeatIntervalMs ?? 5_000);
      loop = runLoop();
      ctrlLoop = hasCtrlLane ? runCtrlLoop() : null;
      return proof;
    },
    async stop() {
      running = false;
      cancelBackoff?.();
      cancelCtrlBackoff?.();
      if (hbTimer) clearInterval(hbTimer);
      hbTimer = null;
      for (const entry of active.values()) entry.ac.abort("worker_stopped");
      notifyDeviceReleased();
      if (unsub) await (typeof unsub === "function" ? unsub() : unsub.unsubscribe());
      unsub = null;
      if (notebookSupervisor) {
        const sup = notebookSupervisor;
        notebookSupervisor = null;
        await sup.stop().catch(onErr("nb_stop"));
      }
      await Promise.all([loop, ctrlLoop, hbBusy]);
      if (workInFlight.size > 0) await Promise.allSettled([...workInFlight]);
      if (ctrlInFlight.size > 0) await Promise.allSettled([...ctrlInFlight]);
      await dedupSaveQueue.catch(() => {});
      loop = null;
      ctrlLoop = null;
    },
    emitHeartbeat,
    processOne,
    completedCount: () => completed.size,
  };
}
