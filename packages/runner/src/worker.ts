import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { jobMsgId } from "@thermite/core/bus";
import type * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import { createBuiltinDevicePlugins, parseLastLineMetrics } from "./devices/index.ts";
import { fetchCommitFromControl } from "./git-fetch.ts";
import type * as N from "./nats.ts";
import {
  createRuntimeProvisioner,
  type PreparedRuntime,
  type RunnerRuntimePolicy,
  type RuntimeProvisioner,
} from "./runtime-provisioner.ts";
import {
  type ContainerEngine,
  type ContainerExecOptions,
  type ContainerWallPlugin,
  createWallContainerPlugin,
  DEFAULT_MAX_PROCS,
  formatGitProbeResult,
  type GitProbeFn,
  probeGitBinary,
} from "./wall/index.ts";

type R<T> = Readonly<T>;
type TelFn = () => Promise<readonly M.DeviceTelemetry[]>;
export type RunnerDevicePlugin = P.DevicePlugin & { telemetry?: TelFn };
type WP = {
  passed: boolean;
  proofDigest: string;
  detail: string;
  report: P.WallSelfTestReport;
  deviceProbes?: readonly M.MachineDeviceProbe[];
};
export type WallCheckProof = R<WP>;
type W1 = {
  machineId: string;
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
  persistRuntimePolicy?: (nextPolicy: RunnerRuntimePolicy) => Promise<void>;
};
type W3 = {
  selfTestTargets?: P.WallSelfTestTargets;
  heartbeatIntervalMs?: number;
  gitProbe?: GitProbeFn;
  workingLeaseIntervalMs?: number;
  ctrlConcurrency?: number;
};
type W4 = { pollTimeoutMs?: number; now?: () => number; onError?: (e: unknown, c: string) => void };
type W5 = { onWallChecked?: (p: WallCheckProof) => void | Promise<void> };
export type RunnerWorkerOptions = R<W1 & W2 & W3 & W4 & W5>;
export type RunnerWorker = {
  start(): Promise<WallCheckProof>;
  stop(): Promise<void>;
  emitHeartbeat(): Promise<N.RunnerHeartbeat>;
  processOne(pulled: N.PulledJob): Promise<N.RunnerJobResult>;
  completedCount(): number;
};

type StreamExec = (argv: string[], opts?: ContainerExecOptions) => Promise<P.ZoneExecResult>;
export const DEFAULT_WORKING_LEASE_MS = 10_000;
const DEFAULT_CTRL_CONCURRENCY = 2;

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

export async function runActiveWallSelfTest(
  wall: P.WallPlugin,
  override?: P.WallSelfTestTargets,
  gitProbe?: GitProbeFn,
  extra?: R<{
    devicePlugins?: readonly RunnerDevicePlugin[];
    containerEngine?: ContainerEngine;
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
  const deviceProbes: M.MachineDeviceProbe[] = [];
  if (extra?.devicePlugins?.length) {
    const ctx: P.DeviceSelfTestContext = {
      wallId: wall.id,
      wallBoundary: wall.capabilities.boundary,
      ...(extra.containerEngine ? { containerEngine: extra.containerEngine } : {}),
    };
    for (const p of extra.devicePlugins) {
      if (typeof p.selfTest !== "function") continue;
      const detected = await p.probe().catch(() => []);
      if (!detected.length) continue;
      const rep = await p.selfTest(ctx);
      deviceProbes.push({
        ok: rep.ok,
        devicePluginId: rep.devicePluginId,
        probes: rep.probes,
        ...(rep.detail ? { detail: rep.detail } : {}),
      });
    }
  }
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
  return {
    passed: ok,
    proofDigest,
    detail: detailParts.join(", "),
    report,
    ...(deviceProbes.length ? { deviceProbes } : {}),
  };
}

const toMetrics = (stdout: string): M.MetricSamples | undefined => {
  const extra = parseLastLineMetrics(stdout);
  const primary = extra ? (extra.primary ?? Object.values(extra)[0]) : undefined;
  return extra && primary !== undefined ? { primary, extra } : undefined;
};
function positiveFinite(v: number | undefined): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}
function buildResourceEnv(
  limits: { memoryMb: number; cpuCores?: number },
  raw?: N.RunnerJobDispatch["limits"],
): Record<string, string> {
  const env: Record<string, string> = {
    THERMITE_MEMORY_LIMIT_MB: String(limits.memoryMb),
    THERMITE_MEMORY_LIMIT_BYTES: String(Math.round(limits.memoryMb * 1024 * 1024)),
  };
  if (limits.cpuCores !== undefined) {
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
const tailLine = (text: string): string => {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return (lines[lines.length - 1] ?? text.trim()).slice(0, 240);
};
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
  await writeFile(tmp, JSON.stringify(Object.fromEntries([...map].slice(-1_000))), { mode: 0o600 });
  await rename(tmp, path);
}

export function createRunnerWorker(opts: RunnerWorkerOptions): RunnerWorker {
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
      wallBoundary: wall.capabilities.boundary,
      ...(opts.controlUrl ? { controlUrl: opts.controlUrl } : {}),
      ...(opts.persistRuntimePolicy ? { persistPolicy: opts.persistRuntimePolicy } : {}),
      machineId: opts.machineId,
      now,
    });
  const completed = new Map<string, N.RunnerJobResult>();
  const active = new Map<string, AbortController>();
  const onErr = (ctx: string) => (e: unknown) => opts.onError?.(e, ctx);
  let lastDeviceProbes: readonly M.MachineDeviceProbe[] = [];
  let running = false;
  let hbTimer: NodeJS.Timeout | null = null;
  let unsub: N.RunnerUnsubscribe | null = null;
  let loop: Promise<void> | null = null;
  let ctrlLoop: Promise<void> | null = null;
  const ctrlInFlight = new Set<Promise<void>>();
  let hbBusy: Promise<unknown> | null = null;
  let cancelBackoff: (() => void) | null = null;
  let cancelCtrlBackoff: (() => void) | null = null;
  const leaseIntervalMs = opts.workingLeaseIntervalMs ?? DEFAULT_WORKING_LEASE_MS;
  const ctrlConcurrency = Math.max(1, Math.round(opts.ctrlConcurrency ?? DEFAULT_CTRL_CONCURRENCY));
  const hasCtrlLane = typeof opts.bus.pullCtrlJob === "function";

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
    const runtimeCapabilities: M.MachineRuntimeCapabilities = hasCtrlLane
      ? { ...rawCaps, ctrlLane: true }
      : rawCaps;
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

  async function allocDevices(ids: readonly string[], jobId: string) {
    const env: Record<string, string> = {};
    const containerDevices: string[] = [];
    const containerGroups: string[] = [];
    const readOnlyMounts: P.ReadOnlyMount[] = [];
    const rels: Array<() => Promise<void>> = [];
    const release = () => Promise.all([...rels].reverse().map((fn) => fn())).then(() => {});
    try {
      for (const p of ids.length ? plugins : []) {
        const known = new Set((await p.probe()).map((d) => d.id));
        const hit = ids.filter((id) => known.has(id));
        if (!hit.length) continue;
        const a = await p.allocate(hit, jobId);
        Object.assign(env, a.env);
        for (const d of a.containerDevices ?? []) {
          if (!containerDevices.includes(d)) containerDevices.push(d);
        }
        for (const g of a.containerGroups ?? []) {
          if (!containerGroups.includes(g)) containerGroups.push(g);
        }
        for (const m of a.readOnlyMounts ?? []) readOnlyMounts.push(m);
        rels.push(() => a.release());
      }
    } catch (err) {
      await release().catch(onErr("device_release"));
      throw err;
    }
    return { env, containerDevices, containerGroups, readOnlyMounts, release };
  }

  async function executeJob(
    job: N.RunnerJobDispatch,
    ac: AbortController,
  ): Promise<N.RunnerJobResult> {
    const { jobId, runId, deadlineAt, repoUrl, commitRef, jobToken } = job;
    const machineId = opts.machineId;
    const slug = `${jobId.replace(/[^a-zA-Z0-9._-]/g, "_")}-${randomBytes(3).toString("hex")}`;
    const jobDir = join(opts.workRoot, slug);
    const [workspaceDir, scratchDir] = [join(jobDir, "workspace"), join(jobDir, "scratch")];
    let alloc: Awaited<ReturnType<typeof allocDevices>> | null = null;
    let prepared: PreparedRuntime | null = null;
    let zone: P.Zone | null = null;
    let seq = 0;
    let live: Promise<void> = Promise.resolve();
    const emit = (stream: "stdout" | "stderr", data: string, atMs: number) => {
      if (!data) return;
      const c = { jobId, machineId, stream, data, atMs, seq: ++seq };
      live = live.then(() => opts.bus.publishLive(jobId, c)).catch(onErr("live"));
    };
    try {
      if (job.kind === "self_test") {
        const containerEngine = await detectWallEngine();
        const proof = await runActiveWallSelfTest(wall, opts.selfTestTargets, opts.gitProbe, {
          devicePlugins: plugins,
          ...(containerEngine ? { containerEngine } : {}),
        });
        lastDeviceProbes = proof.deviceProbes ?? [];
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
          ...(nonce ? { selfTestNonce: nonce } : {}),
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
          rawScope === "images" || rawScope === "artifacts" || rawScope === "all"
            ? rawScope
            : undefined;
        const pruned = await provisioner.pruneCache({
          ...(maxCacheGb !== undefined ? { maxCacheGb } : {}),
          ...(all ? { all: true } : {}),
          ...(scope ? { scope } : {}),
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
          ...(meta.artifacts.length ? { artifacts: meta.artifacts } : {}),
          finishedAt: now(),
        };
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
      if (job.runtime) {
        const prepRemainingMs = Math.max(1, deadlineAt - now());
        const clampedRuntime =
          job.runtime.prepareTimeoutMs !== undefined
            ? {
                ...job.runtime,
                prepareTimeoutMs: Math.min(job.runtime.prepareTimeoutMs, prepRemainingMs),
              }
            : job.runtime;
        prepared = await provisioner.prepare({
          jobId,
          runtime: clampedRuntime,
          workspaceDir,
          skipImage: wall.capabilities.boundary !== "container",
          timeoutMs: prepRemainingMs,
          signal: ac.signal,
          onLine: (stream, line) => emit(stream, line.endsWith("\n") ? line : `${line}\n`, now()),
        });
      }
      alloc = await allocDevices(job.deviceIds, jobId);
      const timeoutMs = Math.max(1, deadlineAt - now());
      const l = job.limits;
      const cpuCores = positiveFinite(l?.cpuCores);
      const lim = {
        memoryMb: l?.memoryMb ?? 1024,
        diskMb: l?.diskMb ?? 1024,
        ...(cpuCores !== undefined ? { cpuCores } : {}),
      };
      const maxProcs = job.runtime?.maxProcs ?? l?.maxProcs ?? DEFAULT_MAX_PROCS;
      const limits = { ...lim, maxProcs, timeoutMs };
      const laneId = job.laneId ?? "default";
      const readOnlyMounts = [...alloc.readOnlyMounts, ...(prepared?.mounts ?? [])];
      const envAllowlist = prepared?.hostEnvAllowlist ?? job.runtime?.hostEnvAllowlist;
      zone = await wall.createZone({
        runId,
        laneId,
        workspaceDir,
        scratchDir,
        ...(prepared?.image ? { image: prepared.image } : {}),
        ...(alloc.containerDevices.length ? { devices: alloc.containerDevices } : {}),
        ...(alloc.containerGroups.length ? { groups: alloc.containerGroups } : {}),
        ...(job.runtime?.tmpfsMb !== undefined
          ? { tmpfsMb: prepared?.tmpfsMb ?? job.runtime.tmpfsMb }
          : {}),
        ...(job.runtime?.tmpfsExec !== undefined
          ? { tmpfsExec: prepared?.tmpfsExec ?? job.runtime.tmpfsExec }
          : {}),
        ...(readOnlyMounts.length ? { readOnlyMounts } : {}),
        ...(envAllowlist?.length ? { envAllowlist } : {}),
        limits,
      });
      if (!zone.exec) throw new Error(`Wall ${wall.id} does not support exec`);
      const resourceEnv = buildResourceEnv(limits, l);
      const artifactsEnvPath =
        wall.capabilities.boundary === "container"
          ? "/workspace/.thermite-artifacts"
          : attemptArtifactsDir;
      const env = {
        ...resourceEnv,
        THERMITE_ATTEMPT_ARTIFACTS: artifactsEnvPath,
        ...alloc.env,
        ...(prepared?.env ?? {}),
        ...job.env,
      };
      const runtimeMeta = {
        ...(prepared?.imageDigest ? { runtimeImageDigest: prepared.imageDigest } : {}),
        ...(prepared ? { runtimeCacheHit: prepared.cacheHit } : {}),
      };

      if (job.steps && job.steps.length > 0) {
        const stepResults: M.JobStepResult[] = [];
        let abortedOutcome: M.JobOutcome | null = null;
        let lastMetrics: M.MetricSamples | undefined;
        let lastExitCode: number | null = 0;
        let firstErrTxt: string | undefined;
        let combinedStdout = "";

        for (let i = 0; i < job.steps.length; i += 1) {
          const step = job.steps[i];
          if (!step) continue;
          if (ac.signal.aborted) {
            abortedOutcome = "cancelled";
            break;
          }
          const remMs = Math.max(1, deadlineAt - now());
          const stepTimeoutMs =
            step.timeoutMs !== undefined ? Math.max(1, Math.min(step.timeoutMs, remMs)) : remMs;
          const stepStart = now();
          emit("stdout", `[step:${step.id}] kind=${step.kind} started\n`, stepStart);
          const seqBefore = seq;
          const onChunk: ContainerExecOptions["onChunk"] = (c) =>
            emit(c.stream, `[step:${step.id}] ${c.data}`, c.atMs);
          const ex = await (zone.exec as StreamExec)([...step.command], {
            timeoutMs: stepTimeoutMs,
            env,
            signal: ac.signal,
            onChunk,
          });
          if (seq === seqBefore) {
            if (ex.stdout) emit("stdout", `[step:${step.id}] ${ex.stdout}`, now());
            if (ex.stderr) emit("stderr", `[step:${step.id}] ${ex.stderr}`, now());
          }
          const stepEnd = now();
          const stepOutcome = outcomeOf(ex, ac.signal.aborted);
          const stepMetrics = stepOutcome === "ok" ? toMetrics(ex.stdout) : undefined;
          const errTxt = ex.stderr || ex.stdout || `exit:${ex.exitCode ?? ex.signal}`;
          combinedStdout += ex.stdout;
          if (stepMetrics) lastMetrics = stepMetrics;
          stepResults.push({
            id: step.id,
            kind: step.kind,
            outcome: stepOutcome,
            exitCode: ex.exitCode,
            durationMs: Math.max(0, stepEnd - stepStart),
            ...(stepMetrics ? { metrics: stepMetrics } : {}),
            ...(stepOutcome !== "ok" ? { errorHash: sha256(errTxt), error: tailLine(errTxt) } : {}),
          });
          if (
            stepOutcome === "timeout" ||
            stepOutcome === "cancelled" ||
            stepOutcome === "crash_infra"
          ) {
            abortedOutcome = stepOutcome;
            lastExitCode = ex.exitCode;
            firstErrTxt ??= errTxt;
            break;
          }
          if (stepOutcome === "invalid") {
            lastExitCode = ex.exitCode;
            firstErrTxt ??= errTxt;
            if (step.kind === "build" || step.kind === "check") {
              for (let j = i + 1; j < job.steps.length; j += 1) {
                const rem = job.steps[j];
                if (!rem) continue;
                stepResults.push({
                  id: rem.id,
                  kind: rem.kind,
                  outcome: "skipped",
                  detail: "Skipped: build/check failed",
                });
              }
              break;
            }
          }
        }

        await live;
        const outcome: M.JobOutcome =
          abortedOutcome ?? (stepResults.some((s) => s.outcome === "invalid") ? "invalid" : "ok");
        const artifactsDigest = sha256(`${sha ?? ""}:${combinedStdout}`);
        return {
          jobId,
          runId,
          machineId,
          outcome,
          exitCode: lastExitCode,
          ...(outcome !== "ok" && firstErrTxt
            ? { errorHash: sha256(firstErrTxt), error: tailLine(firstErrTxt) }
            : {}),
          ...(lastMetrics ? { metrics: lastMetrics } : {}),
          ...runtimeMeta,
          stepResults,
          artifactsDigest,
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
      const errTxt = ex.stderr || ex.stdout || `exit:${ex.exitCode ?? ex.signal}`;
      const base = { jobId, runId, machineId, outcome, exitCode: ex.exitCode, signal: ex.signal };
      const artifactsDigest = sha256(`${sha ?? ""}:${ex.stdout}`);
      const err =
        outcome === "invalid" ? { errorHash: sha256(errTxt), error: tailLine(errTxt) } : {};
      const m = metrics ? { metrics } : {};
      return { ...base, ...err, ...m, ...runtimeMeta, artifactsDigest, finishedAt: now() };
    } catch (err) {
      await live;
      const error = err instanceof Error ? err.message : String(err);
      const outcome: M.JobOutcome = ac.signal.aborted ? "cancelled" : "crash_infra";
      const [errorHash, finishedAt] = [sha256(error), now()];
      return { jobId, runId, machineId, outcome, errorHash, error, finishedAt };
    } finally {
      if (zone) await zone.destroy().catch(onErr("zone_destroy"));
      if (alloc) await alloc.release().catch(onErr("device_release"));
      if (prepared) await prepared.release().catch(onErr("runtime_release"));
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
    const ac = new AbortController();
    active.set(job.jobId, ac);
    const result = await withWorkingLease(
      pulled,
      ac.signal,
      async () => {
        const res = await executeJob(job, ac).finally(() => active.delete(job.jobId));
        completed.set(job.jobId, res);
        await saveDedup(opts.dedupStatePath, completed);
        await opts.bus.publishJobResult(res, msgId);
        return res;
      },
      leaseIntervalMs,
    );
    await pulled.ack();
    return result;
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
      try {
        const pulled = await opts.bus.pullJob(opts.pollTimeoutMs ?? 250);
        pullErrStreak = 0;
        if (!running) {
          await pulled?.nak?.();
          break;
        }
        if (pulled && !active.has(pulled.job.jobId)) await processOne(pulled);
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
        if (pulled && !active.has(pulled.job.jobId)) {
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
    async start() {
      await mkdir(opts.workRoot, { recursive: true });
      for (const [id, res] of await loadDedup(opts.dedupStatePath)) completed.set(id, res);
      const containerEngine = await detectWallEngine();
      const proof = await runActiveWallSelfTest(wall, opts.selfTestTargets, opts.gitProbe, {
        devicePlugins: plugins,
        ...(containerEngine ? { containerEngine } : {}),
      });
      lastDeviceProbes = proof.deviceProbes ?? [];
      await opts.onWallChecked?.(proof);
      if (!proof.passed) throw new Error(`Wall ${wall.id} self-test failed: ${proof.detail}`);
      running = true;
      unsub = await opts.bus.subscribeCancel((m) =>
        active.get(m.jobId)?.abort(m.reason ?? "cancelled"),
      );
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
      for (const ac of active.values()) ac.abort("worker_stopped");
      if (unsub) await (typeof unsub === "function" ? unsub() : unsub.unsubscribe());
      unsub = null;
      await Promise.all([loop, ctrlLoop, hbBusy]);
      if (ctrlInFlight.size > 0) await Promise.allSettled([...ctrlInFlight]);
      loop = null;
      ctrlLoop = null;
    },
    emitHeartbeat,
    processOne,
    completedCount: () => completed.size,
  };
}
