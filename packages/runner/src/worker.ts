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
import { type ContainerExecOptions, createWallContainerPlugin } from "./wall/index.ts";

type R<T> = Readonly<T>;
type TelFn = () => Promise<readonly M.DeviceTelemetry[]>;
export type RunnerDevicePlugin = P.DevicePlugin & { telemetry?: TelFn };
type WP = { passed: boolean; proofDigest: string; detail: string; report: P.WallSelfTestReport };
export type WallCheckProof = R<WP>;
type W1 = {
  machineId: string;
  controlUrl?: string;
  forceControlGitProxy?: boolean;
  bus: N.RunnerBus;
  wall?: P.WallPlugin;
  workRoot: string;
};
type W2 = { devicePlugins?: readonly RunnerDevicePlugin[]; dedupStatePath?: string };
type W3 = { selfTestTargets?: P.WallSelfTestTargets; heartbeatIntervalMs?: number };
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
  const pairs = Object.entries(report.probes).sort(([a], [b]) => a.localeCompare(b));
  const { wallId, boundary, ok } = report;
  const probes = Object.fromEntries(pairs);
  const skipped = [...report.skipped].sort();
  const proofDigest = sha256(JSON.stringify({ wallId, boundary, ok, probes, skipped }));
  return { passed: ok, proofDigest, detail: pairs.map(([k, v]) => `${k}=${v}`).join(", "), report };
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
  const plugins = opts.devicePlugins ?? createBuiltinDevicePlugins();
  const completed = new Map<string, N.RunnerJobResult>();
  const active = new Map<string, AbortController>();
  const onErr = (ctx: string) => (e: unknown) => opts.onError?.(e, ctx);
  let running = false;
  let hbTimer: NodeJS.Timeout | null = null;
  let unsub: N.RunnerUnsubscribe | null = null;
  let loop: Promise<void> | null = null;
  let hbBusy: Promise<unknown> | null = null;
  let cancelBackoff: (() => void) | null = null;

  async function emitHeartbeat(): Promise<N.RunnerHeartbeat> {
    const lists = await Promise.all(
      plugins.map(async (p) => {
        if (p.telemetry) return [...(await p.telemetry())];
        const infos = await p.probe();
        const dr = infos.length ? await p.checkDrained(infos.map((d) => d.id)) : { drained: true };
        return infos.map((d): M.DeviceTelemetry => ({ id: d.id, drained: dr.drained }));
      }),
    );
    const devices = lists.flat();
    const hb = { machineId: opts.machineId, devices, activeJobs: [...active.keys()], at: now() };
    await opts.bus.publishHeartbeat(hb);
    return hb;
  }

  async function allocDevices(ids: readonly string[], jobId: string) {
    const env: Record<string, string> = {};
    const rels: Array<() => Promise<void>> = [];
    const release = () => Promise.all([...rels].reverse().map((fn) => fn())).then(() => {});
    try {
      for (const p of ids.length ? plugins : []) {
        const known = new Set((await p.probe()).map((d) => d.id));
        const hit = ids.filter((id) => known.has(id));
        if (!hit.length) continue;
        const a = await p.allocate(hit, jobId);
        Object.assign(env, a.env);
        rels.push(() => a.release());
      }
    } catch (err) {
      await release().catch(onErr("device_release"));
      throw err;
    }
    return { env, release };
  }

  async function executeJob(job: N.RunnerJobDispatch, ac: AbortController) {
    const { jobId, runId, deadlineAt, repoUrl, commitRef, jobToken } = job;
    const machineId = opts.machineId;
    const slug = `${jobId.replace(/[^a-zA-Z0-9._-]/g, "_")}-${randomBytes(3).toString("hex")}`;
    const jobDir = join(opts.workRoot, slug);
    const [workspaceDir, scratchDir] = [join(jobDir, "workspace"), join(jobDir, "scratch")];
    let alloc: Awaited<ReturnType<typeof allocDevices>> | null = null;
    let zone: P.Zone | null = null;
    try {
      if (job.kind === "self_test") {
        const proof = await runActiveWallSelfTest(wall, opts.selfTestTargets);
        await opts.onWallChecked?.(proof);
        const nonce = job.env?.THERMITE_SELF_TEST_NONCE?.trim() ?? "";
        const artifactsDigest = nonce ? sha256(`${proof.proofDigest}:${nonce}`) : proof.proofDigest;
        const outcome: M.JobOutcome = proof.passed ? "ok" : "invalid";
        const err = proof.passed ? {} : { errorHash: sha256(proof.detail), error: proof.detail };
        return { jobId, runId, machineId, outcome, ...err, artifactsDigest, finishedAt: now() };
      }
      await mkdir(workspaceDir, { recursive: true });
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
      alloc = await allocDevices(job.deviceIds, jobId);
      const timeoutMs = Math.max(1, deadlineAt - now());
      const l = job.limits;
      const cpuCores = positiveFinite(l?.cpuCores);
      const lim = {
        memoryMb: l?.memoryMb ?? 1024,
        diskMb: l?.diskMb ?? 1024,
        ...(cpuCores !== undefined ? { cpuCores } : {}),
      };
      const limits = { ...lim, maxProcs: l?.maxProcs ?? 64, timeoutMs };
      const laneId = job.laneId ?? "default";
      zone = await wall.createZone({ runId, laneId, workspaceDir, scratchDir, limits });
      if (!zone.exec) throw new Error(`Wall ${wall.id} does not support exec`);
      let seq = 0;
      let live: Promise<void> = Promise.resolve();
      const emit = (stream: "stdout" | "stderr", data: string, atMs: number) => {
        if (!data) return;
        const c = { jobId, machineId, stream, data, atMs, seq: ++seq };
        live = live.then(() => opts.bus.publishLive(jobId, c)).catch(onErr("live"));
      };
      const resourceEnv = buildResourceEnv(limits, l);
      const env = { ...resourceEnv, ...alloc.env, ...job.env };
      const onChunk: ContainerExecOptions["onChunk"] = (c) => emit(c.stream, c.data, c.atMs);
      const exOpts = { timeoutMs, env, signal: ac.signal, onChunk };
      const ex = await (zone.exec as StreamExec)([...(job.command ?? ["true"])], exOpts);
      if (seq === 0) {
        if (ex.stdout) emit("stdout", ex.stdout, now());
        if (ex.stderr) emit("stderr", ex.stderr, now());
      }
      await live;
      const outcome = outcomeOf(ex, ac.signal.aborted);
      const metrics = outcome === "ok" ? toMetrics(ex.stdout) : undefined;
      const errTxt = ex.stderr || ex.stdout || `exit:${ex.exitCode ?? ex.signal}`;
      const base = { jobId, runId, machineId, outcome, exitCode: ex.exitCode, signal: ex.signal };
      const artifactsDigest = sha256(`${sha ?? ""}:${ex.stdout}`);
      const err = outcome === "invalid" ? { errorHash: sha256(errTxt) } : {};
      const m = metrics ? { metrics } : {};
      return { ...base, ...err, ...m, artifactsDigest, finishedAt: now() };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const outcome: M.JobOutcome = ac.signal.aborted ? "cancelled" : "crash_infra";
      const [errorHash, finishedAt] = [sha256(error), now()];
      return { jobId, runId, machineId, outcome, errorHash, error, finishedAt };
    } finally {
      if (zone) await zone.destroy().catch(onErr("zone_destroy"));
      if (alloc) await alloc.release().catch(onErr("device_release"));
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
    const result = await executeJob(job, ac).finally(() => active.delete(job.jobId));
    completed.set(job.jobId, result);
    await saveDedup(opts.dedupStatePath, completed);
    await opts.bus.publishJobResult(result, msgId);
    await pulled.ack();
    return result;
  }

  const waitBackoff = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (!running) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        if (cancelBackoff === finish) cancelBackoff = null;
        resolve();
      };
      const timer = setTimeout(finish, ms);
      cancelBackoff = finish;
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
        await waitBackoff(delayMs);
      }
    }
  };

  return {
    async start() {
      await mkdir(opts.workRoot, { recursive: true });
      for (const [id, res] of await loadDedup(opts.dedupStatePath)) completed.set(id, res);
      const proof = await runActiveWallSelfTest(wall, opts.selfTestTargets);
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
      return proof;
    },
    async stop() {
      running = false;
      cancelBackoff?.();
      if (hbTimer) clearInterval(hbTimer);
      hbTimer = null;
      for (const ac of active.values()) ac.abort("worker_stopped");
      if (unsub) await (typeof unsub === "function" ? unsub() : unsub.unsubscribe());
      unsub = null;
      await Promise.all([loop, hbBusy]);
      loop = null;
    },
    emitHeartbeat,
    processOne,
    completedCount: () => completed.size,
  };
}
