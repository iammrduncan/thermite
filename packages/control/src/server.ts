import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { DoorExecutor } from "@thermite/core/api";
import { runLiveSubject } from "@thermite/core/bus";
import { isThermiteError } from "@thermite/core/errors";
import {
  type ArtifactStorageTarget,
  type ControlState,
  type Effect,
  type ModelApplyMode,
  type RuntimePrepareArtifactProgress,
  type RuntimePrepareArtifactStage,
  type RuntimePrepareStage,
  type RuntimePrepareStatus,
  sanitizeJobError,
} from "@thermite/core/machine";
import type { PluginHost, PluginManifest, PluginSql } from "@thermite/core/plugin";
import { WebSocketServer } from "ws";
import { assertNotInternalCaller } from "./auth/index.ts";
import type * as B from "./bus/index.ts";
import {
  authorizePluginEndpoint,
  createControlDoor,
  createRestHandler,
  flatHeaders,
  type GetActiveCampaignRevision,
  type GetBootstrapLog,
  matchPath,
  type OnPluginInstall,
  type OnPluginSetEnabled,
  type OnPluginUninstall,
  type OnPruneMachineCache,
  type OnReverifyMachine,
  type OnRunCampaignUpdated,
  type OnSetMachineArtifactStorage,
  type OnTerminalInput,
  type ResolveProviderHost,
  type TestProviderInput,
  type TestProviderResult,
} from "./door/index.ts";
import { sanitizeJobStepResults } from "./engine/diagnostics.ts";
import { RunLiveBuffer } from "./engine/live-buffer.ts";
import { createGitHttpHandler, createJobTokenStore, type JobTokenStore } from "./git-http.ts";
import { createKnowledgeStore, type KnowledgeStore } from "./kb/index.ts";
import { createProviderModelCache, type ProviderModelCache } from "./providers/cache.ts";
import { createProviderStore, type ProviderStore } from "./providers/index.ts";
import { type ControlRecord, createControlRecord, migrateControlDb } from "./record/index.ts";
import { createSecretsStore, type SecretsStore } from "./secrets.ts";
import { attachNatsWsProxy } from "./ws-proxy.ts";

type S = string;
type NUC = Omit<B.SyncUsersConfigOptions, "runners">;
type O1 = { sql: PluginSql; bus?: B.ControlBus; record?: ControlRecord; secrets?: SecretsStore };
type O2 = { secretKeyPath?: S; pluginHost?: PluginHost; host?: S; port?: number; natsUrl?: S };
type O3 = { wsFallbackUrl?: S; busCaPem?: S; natsWsUpstreamUrl?: S; natsWsPath?: S; reposDir?: S };
type Fx = (e: Effect, state: ControlState) => void | Promise<void>;
type O4 = { natsUsersConfig?: NUC; jobTokens?: JobTokenStore; noAuthLoopback?: boolean };
type O5 = {
  skipMigrate?: boolean;
  now?: () => number;
  onEffect?: Fx;
  executeEffect?: Fx;
  normalizeJobResult?: (msg: B.JobResultMessage, state: ControlState) => B.JobResultMessage;
  devDemoTokens?: () => Record<string, unknown>;
  portalDistDir?: S;
  dataDir?: S;
  controlRequestsDir?: S;
  providerStore?: ProviderStore;
  providerModelCache?: ProviderModelCache;
  oauthFetch?: typeof fetch;
  testProvider?: (input: TestProviderInput) => Promise<TestProviderResult>;
  resolveProviderHost?: ResolveProviderHost;
  onRunConfigUpdated?: (runId: S, applyMode?: ModelApplyMode) => void;
  onRunCampaignUpdated?: OnRunCampaignUpdated;
  kb?: KnowledgeStore;
  pluginsDir?: S | null;
  bundledPluginManifests?: readonly PluginManifest[];
  onPluginInstall?: OnPluginInstall;
  onPluginUninstall?: OnPluginUninstall;
  onPluginSetEnabled?: OnPluginSetEnabled;
  onReverifyMachine?: OnReverifyMachine;
  onPruneMachineCache?: OnPruneMachineCache;
  onSetMachineArtifactStorage?: OnSetMachineArtifactStorage;
  onTerminalInput?: OnTerminalInput;
  getBootstrapLog?: GetBootstrapLog;
  getActiveCampaignRevision?: GetActiveCampaignRevision;
  liveBuffer?: RunLiveBuffer;
  installUrl?: S;
  appTarballUrl?: S;
};
export type ControlServerOptions = Readonly<O1 & O2 & O3 & O4 & O5>;
type S1 = { server: Server; url: S; port: number; natsUrl: S; wsFallbackUrl: S };
type S2 = { door: DoorExecutor; record: ControlRecord; sql: PluginSql; bus?: B.ControlBus };
type S3 = {
  kb: KnowledgeStore;
  secrets?: SecretsStore;
  providerStore?: ProviderStore;
  providerModelCache: ProviderModelCache;
  jobTokens: JobTokenStore;
  pluginHost?: PluginHost;
  machineTransports: ReadonlyMap<S, S>;
  liveBuffer: RunLiveBuffer;
};
export type ControlServer = Readonly<S1 & S2 & S3 & { close(): Promise<void> }>;

const PREPARE_RUNTIME_RE = /^\[prepare_runtime\]\s+stage=([a-z_]+)(?:\s+(.*))?$/i;
export const PREPARE_EVENT_THROTTLE_MS = 2_000;

const VALID_ARTIFACT_STAGES = new Set<RuntimePrepareArtifactStage>([
  "pending",
  "downloading",
  "verifying",
  "cached",
  "failed",
]);
const VALID_STORAGE_TARGETS = new Set<ArtifactStorageTarget>(["container_volume", "runner_host"]);
const VALID_FAILED_FROM_STAGES = new Set<RuntimePrepareStage>([
  "prepare_artifacts",
  "prepare_image",
  "allocate_device",
  "verify_wall",
]);

export type ParsedPrepareRuntimeUpdate = Readonly<{
  status: RuntimePrepareStatus;
  stage: RuntimePrepareStage;
  image?: string;
  imageDigest?: string;
  cacheHit?: boolean;
  detail?: string;
  artifact?: RuntimePrepareArtifactProgress;
  storageTarget?: ArtifactStorageTarget;
}>;

function parseNonNegInt(raw: string): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

function parseNonNegNum(raw: string): number | undefined {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

export function parsePrepareRuntimeLine(
  rawLine: string,
  opts?: Readonly<{ isPrepareRuntimeJob?: boolean }>,
): ParsedPrepareRuntimeUpdate | null {
  const m = PREPARE_RUNTIME_RE.exec(rawLine.trim());
  if (!m) return null;
  const rawStage = (m[1] ?? "").toLowerCase();
  const holdReadyForWallVerify = Boolean(opts?.isPrepareRuntimeJob);
  let status: RuntimePrepareStatus;
  let stage: RuntimePrepareStage;
  let cacheHit: boolean | undefined;
  if (rawStage === "prepare_artifacts") {
    status = "preparing";
    stage = "prepare_artifacts";
  } else if (rawStage === "preparing" || rawStage === "building" || rawStage === "pulling") {
    status = "preparing";
    stage = "prepare_image";
  } else if (rawStage === "allocate_device") {
    status = "preparing";
    stage = "allocate_device";
  } else if (rawStage === "verify_wall") {
    status = "preparing";
    stage = "verify_wall";
  } else if (rawStage === "cached") {
    status = holdReadyForWallVerify ? "preparing" : "ready";
    stage = holdReadyForWallVerify ? "verify_wall" : "ready";
    cacheHit = true;
  } else if (rawStage === "ready") {
    status = holdReadyForWallVerify ? "preparing" : "ready";
    stage = holdReadyForWallVerify ? "verify_wall" : "ready";
  } else if (rawStage === "failed") {
    status = "failed";
    stage = "prepare_image";
  } else {
    return null;
  }
  const rest = (m[2] ?? "").trim();
  let image: string | undefined;
  let imageDigest: string | undefined;
  let artifactSlug: string | undefined;
  let artifactProvider: string | undefined;
  let artifactStage: RuntimePrepareArtifactStage | undefined;
  let artifactDigest: string | undefined;
  let bytesDone: number | undefined;
  let bytesTotal: number | undefined;
  let rateBps: number | undefined;
  let storageTarget: ArtifactStorageTarget | undefined;
  const detailParts: string[] = [];
  if (rest) {
    const tokens = rest.split(/\s+/);
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? "";
      if (tok.startsWith("image=")) {
        const v = tok.slice(6).trim();
        if (v) image = v;
      } else if (tok.startsWith("imageDigest=")) {
        const v = tok.slice(12).trim();
        if (v) imageDigest = v;
      } else if (tok.startsWith("digest=")) {
        const v = tok.slice(7).trim();
        if (v) {
          if (rawStage === "prepare_artifacts" || artifactSlug) artifactDigest = v;
          else imageDigest = v;
        }
      } else if (tok.startsWith("artifact=")) {
        const v = tok.slice(9).trim();
        if (v) artifactSlug = v;
      } else if (tok.startsWith("provider=")) {
        const v = tok.slice(9).trim();
        if (v) artifactProvider = v;
      } else if (tok.startsWith("artifactStage=")) {
        const v = tok.slice(14).trim().toLowerCase() as RuntimePrepareArtifactStage;
        if (VALID_ARTIFACT_STAGES.has(v)) artifactStage = v;
      } else if (tok.startsWith("storageTarget=")) {
        const v = tok.slice(14).trim().toLowerCase() as ArtifactStorageTarget;
        if (VALID_STORAGE_TARGETS.has(v)) storageTarget = v;
      } else if (tok.startsWith("bytesDone=")) {
        bytesDone = parseNonNegInt(tok.slice(10).trim());
      } else if (tok.startsWith("bytesTotal=")) {
        bytesTotal = parseNonNegInt(tok.slice(11).trim());
      } else if (tok.startsWith("rateBps=")) {
        rateBps = parseNonNegNum(tok.slice(8).trim());
      } else if (tok.startsWith("fromStage=")) {
        const fromStage = tok.slice(10).trim().toLowerCase() as RuntimePrepareStage;
        if (rawStage === "failed" && VALID_FAILED_FROM_STAGES.has(fromStage)) {
          stage = fromStage;
        }
      } else if (tok.startsWith("cached=") || tok.startsWith("cacheHit=")) {
        const v = tok
          .slice(tok.indexOf("=") + 1)
          .trim()
          .toLowerCase();
        if (v === "true" || v === "1") cacheHit = true;
        else if (v === "false" || v === "0") cacheHit = false;
      } else if (tok.startsWith("detail=")) {
        const tail = [tok.slice(7), ...tokens.slice(i + 1)].join(" ").trim();
        if (tail) detailParts.push(tail);
        break;
      } else {
        detailParts.push(tok);
      }
    }
  }
  if (rawStage === "failed" && artifactSlug) {
    stage = "prepare_artifacts";
  }
  const detail = sanitizeJobError(detailParts.join(" "), 240);
  let artifact: RuntimePrepareArtifactProgress | undefined;
  if (artifactSlug) {
    const resolvedArtStage: RuntimePrepareArtifactStage =
      rawStage === "failed"
        ? "failed"
        : (artifactStage ??
          (cacheHit === true
            ? "cached"
            : bytesDone !== undefined || bytesTotal !== undefined || rateBps !== undefined
              ? "downloading"
              : "pending"));
    artifact = {
      artifact: artifactSlug,
      ...(artifactProvider ? { provider: artifactProvider } : {}),
      stage: resolvedArtStage,
      ...(bytesDone !== undefined ? { bytesDone } : {}),
      ...(bytesTotal !== undefined ? { bytesTotal } : {}),
      ...(rateBps !== undefined ? { rateBps } : {}),
      ...(artifactDigest ? { digest: artifactDigest } : {}),
      ...(detail ? { detail } : {}),
    };
  }
  return {
    status,
    stage,
    ...(image ? { image } : {}),
    ...(imageDigest ? { imageDigest } : {}),
    ...(cacheHit !== undefined ? { cacheHit } : {}),
    ...(detail ? { detail } : {}),
    ...(artifact ? { artifact } : {}),
    ...(storageTarget ? { storageTarget } : {}),
  };
}

const writeErr = (res: ServerResponse, status: number, code: S, message: S) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { code, message, status } }));
};
const endWs = (s: Duplex, st: S) => {
  if (!s.destroyed) s.end(`HTTP/1.1 ${st}\r\n\r\n`);
};
function isAllowedWsOrigin(req: IncomingMessage): boolean {
  const raw = req.headers.origin;
  const origin = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!origin) return true;
  if (origin === "null") return false;
  const host = (Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host)
    ?.trim()
    .toLowerCase();
  if (!host) return false;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}
function attachPluginWs(
  server: Server,
  host: PluginHost | undefined,
  wsPath: S,
  proxied: boolean,
  authCtx: { sql: PluginSql; noAuthLoopback: boolean; now: () => number },
) {
  const wss = new WebSocketServer({ noServer: true });
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.startsWith("/\\"))
      return endWs(socket, "400 Bad Request");
    let p: S;
    try {
      p = new URL(rawUrl, "http://localhost").pathname;
    } catch {
      return endWs(socket, "400 Bad Request");
    }
    if (proxied && p === wsPath) return;
    if (!host || !p.startsWith("/v1/plugins/")) return endWs(socket, "404 Not Found");
    try {
      assertNotInternalCaller(req);
    } catch {
      return endWs(socket, "403 Forbidden");
    }
    let ep: ReturnType<PluginHost["sockets"]["values"]> extends Iterable<infer V>
      ? V | undefined
      : never;
    try {
      ep = [...host.sockets.values()].find((e) => matchPath(e.fullPath, p));
    } catch {
      return endWs(socket, "400 Bad Request");
    }
    if (!ep) return endWs(socket, "404 Not Found");
    if (!ep.auth) return endWs(socket, "403 Forbidden");
    if (ep.auth !== "public" && !isAllowedWsOrigin(req)) return endWs(socket, "403 Forbidden");
    void (async () => {
      try {
        await authorizePluginEndpoint(
          req,
          authCtx.sql,
          { noAuthLoopback: authCtx.noAuthLoopback, nowMs: authCtx.now() },
          ep.auth,
          ep.pluginName,
        );
      } catch (err) {
        if (isThermiteError(err) && err.code === "UNAUTHORIZED")
          return endWs(socket, "401 Unauthorized");
        return endWs(socket, "403 Forbidden");
      }
      if (socket.destroyed) return;
      wss.handleUpgrade(req, socket, head, (ws) => {
        const ac = new AbortController();
        ws.on("close", () => ac.abort());
        const sock = {
          send: (d: S | Uint8Array) => ws.send(d),
          close: (c?: number, r?: S) => ws.close(c, r),
          onMessage: (cb: (d: S | Uint8Array) => void) =>
            ws.on("message", (raw, bin) => cb(bin ? (raw as Buffer) : String(raw))),
          onClose: (cb: () => void) => ws.on("close", cb),
        };
        const out = ep.handler(sock, { path: p, headers: flatHeaders(req), signal: ac.signal });
        void Promise.resolve(out).catch(() => ws.close(1011));
      });
    })();
  };
  server.on("upgrade", onUpgrade);
  return async () => {
    server.off("upgrade", onUpgrade);
    await new Promise<void>((r) => wss.close(() => r()));
  };
}
export async function createControlServer(opts: ControlServerOptions): Promise<ControlServer> {
  const { sql, bus, pluginHost, busCaPem, reposDir } = opts;
  const now = opts.now ?? Date.now;
  if (!opts.skipMigrate) await migrateControlDb(sql);
  const kp = opts.secretKeyPath;
  const secrets = opts.secrets ?? (kp ? await createSecretsStore(sql, kp) : undefined);
  const providerStore =
    opts.providerStore ?? (secrets ? createProviderStore(sql, secrets) : undefined);
  const providerModelCache =
    opts.providerModelCache ??
    createProviderModelCache({
      now,
      ...(opts.resolveProviderHost ? { resolveHost: opts.resolveProviderHost } : {}),
    });
  const record =
    opts.record ??
    (await createControlRecord({
      sql,
      bus,
      now,
      onEffect: opts.onEffect,
      executeEffect: opts.executeEffect,
    }));
  const kb = opts.kb ?? createKnowledgeStore({ sql, pluginHost, bus });
  const gitSigningKey = secrets?.deriveSubkey?.("wire-git-token-v1");
  const jobTokens =
    opts.jobTokens ??
    createJobTokenStore({
      now,
      ...(gitSigningKey ? { signingKey: gitSigningKey } : {}),
      isJobFinished: (jobId) => record.getState().jobs[jobId]?.status === "finished",
    });
  const git = reposDir && createGitHttpHandler({ reposDir, validateToken: jobTokens.validate });
  const natsUrl = opts.natsUrl ?? "nats://127.0.0.1:4222";
  const [wsPath, host] = [opts.natsWsPath ?? "/nats", opts.host ?? "127.0.0.1"];
  const mt = new Map<S, S>();
  const noAuthLoopback = opts.noAuthLoopback ?? process.env.THERMITE_NO_AUTH_LOOPBACK === "1";
  let rest: ReturnType<typeof createRestHandler> | null = null;
  const server = createServer((req, res) => {
    void (async () => {
      if ((git && (await git(req, res))) || (rest && (await rest(req, res)))) return;
      writeErr(res, 404, "NOT_FOUND", "Route not found.");
    })().catch((e) => {
      if (!res.headersSent)
        writeErr(res, 500, "INTERNAL", e instanceof Error ? e.message : "Error");
    });
  });
  const up = opts.natsWsUpstreamUrl;
  const wOpts = up ? { upstreamUrl: up, path: wsPath, upstreamCaPem: busCaPem } : null;
  const wsProxy = wOpts ? attachNatsWsProxy(server, wOpts) : null;
  const closePluginWs = attachPluginWs(server, pluginHost, wsPath, wsProxy !== null, {
    sql,
    noAuthLoopback,
    now,
  });
  const liveBuffer = opts.liveBuffer ?? new RunLiveBuffer();
  const doorBus: B.ControlBus | undefined =
    bus && !opts.liveBuffer
      ? {
          ...bus,
          ...(bus.natsAdmin ? { natsAdmin: bus.natsAdmin } : {}),
          publishLive: (subject, payload) => {
            const seq = liveBuffer.recordSubject(subject, payload, now());
            const wirePayload =
              seq !== undefined && payload && typeof payload === "object" && !Array.isArray(payload)
                ? { ...(payload as Record<string, unknown>), liveSeq: seq }
                : payload;
            return bus.publishLive(subject, wirePayload);
          },
        }
      : bus;
  const subs: B.SubscriptionHandle[] = [];
  type PrepareThrottleEntry = {
    jobId?: S;
    lastEmitAt?: number;
    lastStage?: RuntimePrepareStage;
    lastStatus?: RuntimePrepareStatus;
    storageTarget?: ArtifactStorageTarget;
    artifacts: Map<S, RuntimePrepareArtifactProgress>;
    partialByStream: Map<S, S>;
  };
  const MAX_PREPARE_PARTIAL_BYTES = 16_384;
  const prepareThrottle = new Map<S, PrepareThrottleEntry>();
  const seenControlLaneJobs = new Set<S>();
  if (bus) {
    const onJob = async (rawMsg: B.JobResultMessage) => {
      const normalized = opts.normalizeJobResult
        ? opts.normalizeJobResult(rawMsg, record.getState())
        : rawMsg;
      const {
        exitCode: _e,
        cacheReclaimedBytes: _cr,
        deviceProbes: _dp,
        runtimeCapabilities: _rc,
        artifacts: _art,
        artifactOpData: _aod,
        errorCode: _ec,
        error: rawError,
        ...m
      } = normalized;
      const finishedJob = record.getState().jobs[m.jobId];
      const isPrepJob = m.jobId.includes(":prep_") || finishedJob?.laneId === "prepare-runtime";
      if (isPrepJob && m.outcome === "ok") {
        const finishedRunId = finishedJob?.runId ?? /^job:([^:]+):/.exec(m.jobId)?.[1];
        if (finishedRunId) {
          prepareThrottle.delete(`${finishedRunId}:${m.machineId}`);
          prepareThrottle.delete(finishedRunId);
        }
      }
      const error = sanitizeJobError(rawError);
      const stepResults = sanitizeJobStepResults(m.stepResults);
      const { stepResults: _dropStepResults, ...mRest } = m;
      const ev = {
        type: "job.finished" as const,
        ...mRest,
        ...(error !== undefined ? { error } : {}),
        ...(stepResults !== undefined ? { stepResults } : {}),
      };
      const res = await record.dispatch(ev);
      const persisted = res.effects.some((ef) => ef.kind === "persist_pg");
      const isUntrackedControlJob =
        finishedJob === undefined &&
        (m.jobId.startsWith("self_test:") ||
          m.jobId.startsWith("prune_cache:") ||
          m.jobId.startsWith("artifact_op:"));
      const shouldEmitUntracked = isUntrackedControlJob && !seenControlLaneJobs.has(m.jobId);
      if (shouldEmitUntracked) {
        seenControlLaneJobs.add(m.jobId);
        if (seenControlLaneJobs.size > 512) {
          const oldest = seenControlLaneJobs.values().next().value;
          if (oldest !== undefined) seenControlLaneJobs.delete(oldest);
        }
      }
      if (pluginHost && ((persisted && !opts.executeEffect) || shouldEmitUntracked)) {
        await Promise.resolve()
          .then(() => pluginHost.emitEvent(ev))
          .catch(() => {});
      }
    };
    const onHb = async ({ at: _a, transport, ...m }: B.MachineHeartbeatMessage) => {
      const t = typeof transport === "string" ? transport.trim() : "";
      if (t && t.length <= 64) mt.set(m.machineId, t);
      else mt.delete(m.machineId);
      const ev = { type: "machine.heartbeat" as const, ...m };
      await record.dispatch(ev);
      if (pluginHost) {
        await Promise.resolve()
          .then(() => pluginHost.emitEvent(ev))
          .catch(() => {});
      }
    };
    const onJobLive = async (liveMsg: B.LiveMessage) => {
      const d = liveMsg.data;
      if (!d || typeof d !== "object" || Array.isArray(d)) return;
      const recObj = d as Record<string, unknown>;
      const jobId = typeof recObj.jobId === "string" ? recObj.jobId : "";
      const text = typeof recObj.data === "string" ? recObj.data : "";
      if (!jobId || !text) return;
      const job = record.getState().jobs[jobId];
      const runId =
        job?.runId ??
        (() => {
          const m = /^job:([^:]+):/.exec(jobId);
          const candidate = m?.[1];
          return candidate && record.getState().runs[candidate] ? candidate : undefined;
        })();
      if (!runId) return;
      const machineId =
        typeof recObj.machineId === "string" && recObj.machineId
          ? recObj.machineId
          : job?.machineId;
      void doorBus
        ?.publishLive(runLiveSubject(runId, "job"), {
          jobId,
          ...(machineId ? { machineId } : {}),
          ...(typeof recObj.stream === "string" ? { stream: recObj.stream } : {}),
          data: text,
          at: liveMsg.at,
        })
        .catch(() => {});
      const isPrepareRuntimeJob = jobId.includes(":prep_") || job?.laneId === "prepare-runtime";
      const prepEpochMatch = /:prep_(\d+)_/.exec(jobId);
      const curStateNow = record.getState();
      const jobAttemptEpoch = job?.attemptId
        ? curStateNow.attempts[job.attemptId]?.judgeEpoch
        : undefined;
      const prepJudgeEpoch = prepEpochMatch?.[1]
        ? Number.parseInt(prepEpochMatch[1], 10)
        : (jobAttemptEpoch ?? curStateNow.runs[runId]?.judgeEpoch);
      const throttleKey = machineId ? `${runId}:${machineId}` : runId;
      const streamKey = typeof recObj.stream === "string" && recObj.stream ? recObj.stream : "out";
      let entry = prepareThrottle.get(throttleKey);
      if (!entry) {
        entry = { jobId, artifacts: new Map(), partialByStream: new Map() };
        prepareThrottle.set(throttleKey, entry);
      } else if (entry.jobId && entry.jobId !== jobId) {
        entry.jobId = jobId;
        entry.lastEmitAt = undefined;
        entry.lastStage = undefined;
        entry.lastStatus = undefined;
        entry.storageTarget = undefined;
        entry.artifacts.clear();
        entry.partialByStream.clear();
      }
      const prevPartial = entry.partialByStream.get(streamKey) ?? "";
      const combined = prevPartial + text;
      const parts = combined.split(/\r?\n/);
      const tail = parts.pop() ?? "";
      if (tail.length === 0) {
        entry.partialByStream.delete(streamKey);
      } else if (Buffer.byteLength(tail, "utf8") > MAX_PREPARE_PARTIAL_BYTES) {
        entry.partialByStream.delete(streamKey);
      } else {
        entry.partialByStream.set(streamKey, tail);
      }
      for (const line of parts) {
        const parsed = parsePrepareRuntimeLine(line, { isPrepareRuntimeJob });
        if (!parsed) continue;
        if (
          parsed.status === "preparing" &&
          (entry.lastStatus === "ready" || entry.lastStatus === "failed")
        ) {
          entry.artifacts.clear();
          entry.storageTarget = undefined;
        }
        if (parsed.storageTarget) entry.storageTarget = parsed.storageTarget;
        if (parsed.artifact) {
          const prevArt = entry.artifacts.get(parsed.artifact.artifact);
          entry.artifacts.set(parsed.artifact.artifact, {
            ...(prevArt ?? {}),
            ...parsed.artifact,
          });
        }
        const curNow = now();
        const isTransition =
          entry.lastEmitAt === undefined ||
          entry.lastStatus !== parsed.status ||
          entry.lastStage !== parsed.stage;
        const intervalElapsed =
          entry.lastEmitAt === undefined || curNow - entry.lastEmitAt >= PREPARE_EVENT_THROTTLE_MS;
        if (!isTransition && !intervalElapsed) continue;
        entry.lastEmitAt = curNow;
        entry.lastStatus = parsed.status;
        entry.lastStage = parsed.stage;
        const { artifact: _dropArt, ...evBase } = parsed;
        const mergedArtifacts =
          entry.artifacts.size > 0 ? [...entry.artifacts.values()] : undefined;
        await record
          .dispatch({
            type: "run.runtime_prepare_updated",
            runId,
            ...(machineId ? { machineId } : {}),
            ...(prepJudgeEpoch !== undefined && Number.isFinite(prepJudgeEpoch)
              ? { judgeEpoch: prepJudgeEpoch }
              : {}),
            clearPendingArtifactSync: false,
            ...evBase,
            ...(entry.storageTarget ? { storageTarget: entry.storageTarget } : {}),
            ...(mergedArtifacts ? { artifacts: mergedArtifacts } : {}),
          })
          .catch(() => {});
        if (!isPrepareRuntimeJob && (parsed.status === "ready" || parsed.status === "failed")) {
          entry.artifacts.clear();
        }
      }
    };
    subs.push(
      await bus.subscribeJobResults(onJob),
      await bus.subscribeHeartbeats(onHb),
      await bus.subscribeLive("t.machine.*.job.*.live", onJobLive),
    );
  }
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(opts.port ?? 8800, host, () => {
      server.off("error", rej);
      res();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${urlHost}:${port}`;
  const wsHost =
    host === "0.0.0.0" ? "127.0.0.1" : host === "::" || host === "[::]" ? "[::1]" : urlHost;
  const wsFallbackUrl = opts.wsFallbackUrl?.trim() || `ws://${wsHost}:${port}${wsPath}`;
  const d1 = { record, sql, bus: doorBus, kb, pluginHost, natsUrl, machineTransports: mt };
  const door = createControlDoor({
    ...d1,
    wsFallbackUrl,
    busCaPem,
    dataDir: opts.dataDir,
    reposDir,
    controlRequestsDir: opts.controlRequestsDir,
    natsUsersConfig: opts.natsUsersConfig,
    providerStore,
    providerModelCache,
    resolveProviderHost: opts.resolveProviderHost,
    onRunConfigUpdated: opts.onRunConfigUpdated,
    onRunCampaignUpdated: opts.onRunCampaignUpdated,
    pluginsDir: opts.pluginsDir,
    bundledPluginManifests: opts.bundledPluginManifests,
    onPluginInstall: opts.onPluginInstall,
    onPluginUninstall: opts.onPluginUninstall,
    onPluginSetEnabled: opts.onPluginSetEnabled,
    onReverifyMachine: opts.onReverifyMachine,
    onPruneMachineCache: opts.onPruneMachineCache,
    onSetMachineArtifactStorage: opts.onSetMachineArtifactStorage,
    onTerminalInput: opts.onTerminalInput,
    getBootstrapLog: opts.getBootstrapLog,
    getActiveCampaignRevision: opts.getActiveCampaignRevision,
    now,
    installUrl: opts.installUrl,
    appTarballUrl: opts.appTarballUrl,
  });
  const r1 = {
    door,
    sql,
    bus: doorBus,
    pluginHost,
    providerStore,
    providerModelCache,
    natsUrl,
    wsFallbackUrl,
    busCaPem,
    liveBuffer,
  };
  rest = createRestHandler({
    ...r1,
    noAuthLoopback,
    now,
    devDemoTokens: opts.devDemoTokens,
    portalDistDir: opts.portalDistDir,
    oauthFetch: opts.oauthFetch,
    testProvider: opts.testProvider,
    resolveProviderHost: opts.resolveProviderHost,
  });
  const c1 = { server, url, port, natsUrl, wsFallbackUrl, door, record };
  const c2 = {
    sql,
    bus,
    kb,
    secrets,
    providerStore,
    providerModelCache,
    jobTokens,
    pluginHost,
    machineTransports: mt,
    liveBuffer,
  };
  const close = async () => {
    for (const s of subs) s.unsubscribe();
    await wsProxy?.close();
    await closePluginWs();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return { ...c1, ...c2, close };
}
