import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  AckPolicy,
  type ConsumerConfig,
  type ConsumerInfo,
  type ConsumerMessages,
  type JetStreamAccountStats,
  JetStreamApiCodes,
  jetstream,
  jetstreamManager,
  type StreamConfig,
  type StreamInfo,
  type StreamUpdateConfig,
} from "@nats-io/jetstream";
import {
  headers as createNatsHeaders,
  type NatsConnection,
  nkeyAuthenticator,
  type Subscription,
} from "@nats-io/nats-core";
import { connect, type NodeConnectionOptions } from "@nats-io/transport-node";
import * as B from "@thermite/core/bus";
import { ThermiteError } from "@thermite/core/errors";
import type {
  CampaignRuntimeMount,
  DeviceInfo,
  DeviceTelemetry,
  JobOutcome,
  JobSpec,
  JobStepResult,
  JobStepSpec,
  MachineArtifactInfo,
  MachineDeviceProbe,
  MachineRuntimeCapabilities,
  MetricSamples,
} from "@thermite/core/machine";
import type { MachineArtifactOpSpec } from "@thermite/core/plugin";
import { type NatsUsersConfigOptions, renderNatsUsersConfig } from "./nats-config.ts";

type R<T> = Readonly<T>;
type Handler<T> = (msg: T) => void | Promise<void>;
export type JobDispatchLimits = R<{
  cpuCores?: number;
  memoryMb?: number;
  diskMb?: number;
  maxProcs?: number;
  gpuCount?: number;
  gpuMemoryMb?: number;
}>;
export type JobDispatchRuntimeMount = CampaignRuntimeMount;
export type JobDispatchRuntimeBuildCache = R<{
  enabled?: boolean;
  paths?: readonly string[];
  env?: R<Record<string, string>>;
  maxGb?: number;
}>;
export type JobDispatchRuntime = R<{
  image?: string;
  dockerfile?: string;
  dockerfileBytes?: string;
  context?: string;
  buildArgs?: R<Record<string, string>>;
  tmpfsMb?: number;
  tmpfsExec?: boolean;
  maxProcs?: number;
  prepareTimeoutMs?: number;
  mounts?: readonly JobDispatchRuntimeMount[];
  env?: R<Record<string, string>>;
  hostEnvAllowlist?: readonly string[];
  buildCache?: JobDispatchRuntimeBuildCache;
  artifactPrepToken?: string;
  controlUrl?: string;
}>;
export type JobDispatchPayload = JobSpec &
  R<{
    repoUrl?: string;
    jobToken?: string;
    command?: readonly string[];
    steps?: readonly JobStepSpec[];
    runtime?: JobDispatchRuntime;
    env?: R<Record<string, string>>;
    limits?: JobDispatchLimits;
    maxCacheGb?: number;
    pruneAll?: boolean;
    pruneScope?: "images" | "artifacts" | "build_cache" | "all";
    pruneRunId?: string;
    artifactOp?: MachineArtifactOpSpec;
    selfTestNonce?: string;
  }>;
export type JobResultMessage = R<{
  jobId: string;
  runId?: string;
  machineId: string;
  outcome: JobOutcome;
  errorHash?: string;
  error?: string;
  errorCode?: string;
  metrics?: MetricSamples;
  artifactsDigest?: string;
  exitCode?: number | null;
  runtimeImageDigest?: string;
  runtimeCacheHit?: boolean;
  stepResults?: readonly JobStepResult[];
  cacheReclaimedBytes?: number;
  devices?: readonly DeviceInfo[];
  deviceProbes?: readonly MachineDeviceProbe[];
  runtimeCapabilities?: MachineRuntimeCapabilities;
  artifacts?: readonly MachineArtifactInfo[];
  artifactOpData?: R<Record<string, unknown>>;
  selfTestNonce?: string;
  runnerVersion?: string;
}>;
export type MachineHeartbeatMessage = R<{
  machineId: string;
  devices: readonly DeviceTelemetry[];
  activeJobs: readonly string[];
  at: number;
  bootId?: string;
  runnerVersion?: string;
  transport?: string;
  runtimeCapabilities?: MachineRuntimeCapabilities;
  artifacts?: readonly MachineArtifactInfo[];
}>;
export type LiveMessage = R<{ subject: string; data: unknown; at: number }>;
export type PublishEventOptions = R<{ msgId?: string; headers?: R<Record<string, string>> }>;
export type SubscriptionHandle = { unsubscribe(): void };
export type SyncUsersConfigOptions = NatsUsersConfigOptions &
  R<{ configPath: string; fileMode?: number }>;
export type NatsControlBusOptions = R<{
  servers: string | readonly string[];
  controlSeed: string | Uint8Array;
  systemSeed?: string | Uint8Array;
  tls?: R<{ caPem?: string; certPem?: string; keyPem?: string; rejectUnauthorized?: boolean }>;
  timeoutMs?: number;
  onError?: (err: unknown) => void;
}>;
export type NatsSysOp = "VARZ" | "JSZ" | "CONNZ" | "SUBSZ";
export type JetStreamAccountInfo = JetStreamAccountStats;
export type StreamSubjectsBoundedResult = R<{
  subjects: Record<string, number>;
  total: number;
  truncated: boolean;
}>;
export type NatsAdminBus = R<{
  readonly servers: readonly string[];
  getAccountInfo(): Promise<JetStreamAccountInfo>;
  getStreamInfo(name: B.JetStreamName): Promise<StreamInfo>;
  getStreamSubjectsBounded(
    name: B.JetStreamName,
    opts: { maxSubjects: number; filter?: string },
  ): Promise<StreamSubjectsBoundedResult>;
  listStreamConsumers(name: B.JetStreamName): Promise<readonly ConsumerInfo[]>;
  updateStreamConfig(
    name: B.JetStreamName,
    effective: B.NormalizedStreamConfig,
  ): Promise<StreamInfo>;
  sysRequest(
    op: NatsSysOp,
    payload?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
}>;
export type DispatchJobOptions = R<{ lane?: "job" | "ctrl" }>;
export type ControlBus = {
  readonly natsAdmin?: NatsAdminBus;
  provisionStreams(): Promise<void>;
  ensureRunnerConsumer(machineId: string): Promise<void>;
  deleteRunnerConsumer?(machineId: string): Promise<void>;
  publishEvent(subject: string, payload: unknown, opts?: PublishEventOptions): Promise<void>;
  dispatchJob(
    machineId: string,
    job: JobDispatchPayload,
    opts?: DispatchJobOptions,
  ): Promise<{ duplicate: boolean }>;
  cancelJob(machineId: string, jobId: string, reason: string): Promise<void>;
  publishLive(subject: string, payload: unknown): Promise<void>;
  subscribeJobResults(h: Handler<JobResultMessage>): Promise<SubscriptionHandle>;
  subscribeHeartbeats(h: Handler<MachineHeartbeatMessage>): Promise<SubscriptionHandle>;
  subscribeLive(pat: string, h: Handler<LiveMessage>): Promise<SubscriptionHandle>;
  reloadServer(): Promise<void>;
  syncUsersConfig(opts: SyncUsersConfigOptions): Promise<void>;
  close(): Promise<void>;
};

export const RUNNER_CONSUMER_ACK_WAIT_NS = 60_000_000_000;
export const RUNNER_CONSUMER_MAX_DELIVER = 5;
export const RUNNER_CONSUMER_MAX_ACK_PENDING = 16;
export const CONTROL_RESULTS_ACK_WAIT_NS = 30_000_000_000;
export const CONTROL_RESULTS_MAX_DELIVER = 5;

export function isControlLaneJob(job: Pick<JobDispatchPayload, "kind" | "env">): boolean {
  return (
    job.kind === "self_test" ||
    job.kind === "prune_cache" ||
    job.kind === "artifact_op" ||
    job.env?.THERMITE_JOB_ROLE === "prepare_runtime"
  );
}

export function buildRunnerConsumerConfigs(machineId: string): readonly Partial<ConsumerConfig>[] {
  const id = B.assertSubjectToken(machineId, "machineId");
  const common = {
    ack_policy: AckPolicy.Explicit,
    ack_wait: RUNNER_CONSUMER_ACK_WAIT_NS,
    max_deliver: RUNNER_CONSUMER_MAX_DELIVER,
    max_ack_pending: RUNNER_CONSUMER_MAX_ACK_PENDING,
  };
  return [
    {
      ...common,
      durable_name: B.runnerConsumerName(id),
      filter_subject: B.jobDispatchSubject(id),
    },
    {
      ...common,
      durable_name: B.runnerCtrlConsumerName(id),
      filter_subject: B.ctrlDispatchSubject(id),
    },
  ];
}

export function isNatsConsumerNotFound(err: unknown): boolean {
  if (isNatsStreamNotFound(err)) return true;
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  if (rec.name === "ConsumerNotFoundError") return true;
  if (typeof rec.apiError === "function") {
    try {
      const apiErr = (rec.apiError as () => Record<string, unknown> | undefined)();
      if (apiErr?.err_code === JetStreamApiCodes.ConsumerNotFound) return true;
    } catch {
      // ignore non-standard accessor failure
    }
  }
  const apiErr = rec.api_error as Record<string, unknown> | undefined;
  if (apiErr?.err_code === JetStreamApiCodes.ConsumerNotFound) return true;
  if (
    rec.err_code === JetStreamApiCodes.ConsumerNotFound ||
    rec.code === JetStreamApiCodes.ConsumerNotFound
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /consumer not found|stream not found/i.test(msg);
}

export type JobResultJsMsgLike = Readonly<{
  data: Uint8Array;
  info?: Readonly<{ deliveryCount?: number }>;
  ack(): void;
  nak(delayMs?: number): void;
  term(): void;
}>;

export async function handleJobResultMessage(
  msg: JobResultJsMsgLike,
  handler: Handler<JobResultMessage>,
  reportErr: (err: unknown) => void,
  maxDeliver = CONTROL_RESULTS_MAX_DELIVER,
): Promise<void> {
  let parsed: JobResultMessage;
  try {
    parsed = JSON.parse(dec.decode(msg.data)) as JobResultMessage;
  } catch (err) {
    reportErr(err);
    msg.term();
    return;
  }
  try {
    await handler(parsed);
    msg.ack();
  } catch (err) {
    reportErr(err);
    const deliveryCount = Math.max(1, msg.info?.deliveryCount ?? 1);
    if (deliveryCount >= maxDeliver) {
      reportErr(
        new Error(
          `Dead-lettering control-job-results message after ${deliveryCount} deliveries (jobId=${parsed?.jobId ?? "unknown"})`,
        ),
      );
      msg.term();
    } else {
      const delayMs = Math.min(8_000, 1_000 * 2 ** (deliveryCount - 1));
      msg.nak(delayMs);
    }
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const toSeed = (s: string | Uint8Array) => (typeof s === "string" ? enc.encode(s.trim()) : s);
export const parseHeartbeatMessage = (raw: unknown): MachineHeartbeatMessage => {
  const {
    transport: tr,
    bootId: rawBootId,
    runnerVersion: rawRunnerVersion,
    ...r
  } = (raw ?? {}) as Record<string, unknown>;
  const t = typeof tr === "string" ? tr.trim() : "";
  const bootId = typeof rawBootId === "string" ? rawBootId.trim().slice(0, 128) : "";
  const rv = typeof rawRunnerVersion === "string" ? rawRunnerVersion.trim() : "";
  return {
    ...r,
    ...(t && t.length <= 64 ? { transport: t } : {}),
    ...(bootId ? { bootId } : {}),
    ...(rv && rv.length <= 64 ? { runnerVersion: rv } : {}),
  } as MachineHeartbeatMessage;
};

export function encodeJobPayload(job: JobDispatchPayload): Uint8Array {
  const data = enc.encode(JSON.stringify(job));
  if (data.byteLength >= B.MAX_JOB_PAYLOAD_BYTES) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Job payload exceeds ${B.MAX_JOB_PAYLOAD_BYTES} bytes`,
    );
  }
  return data;
}

export function streamSpecToNatsConfig(
  s: B.JetStreamStreamSpec,
): Partial<StreamConfig> & { name: string } {
  return {
    name: s.name,
    subjects: [...s.subjects],
    retention: s.retention,
    storage: s.storage,
    discard: s.discard,
    max_age: s.maxAgeNs,
    ...(s.discardNewPerSubject !== undefined
      ? { discard_new_per_subject: s.discardNewPerSubject }
      : {}),
    ...(s.compression !== undefined ? { compression: s.compression } : {}),
    ...(s.maxBytes !== undefined ? { max_bytes: s.maxBytes } : {}),
    ...(s.maxMsgsPerSubject !== undefined ? { max_msgs_per_subject: s.maxMsgsPerSubject } : {}),
    ...(s.maxMsgSizeBytes !== undefined ? { max_msg_size: s.maxMsgSizeBytes } : {}),
    ...(s.duplicateWindowNs !== undefined ? { duplicate_window: s.duplicateWindowNs } : {}),
    ...(s.allowDirect !== undefined ? { allow_direct: s.allowDirect } : {}),
    ...(s.allowAtomic !== undefined ? { allow_atomic: s.allowAtomic } : {}),
  };
}

export function streamSpecToNatsUpdateConfig(
  s: B.NormalizedStreamConfig,
): Partial<StreamUpdateConfig> {
  return {
    subjects: [...s.subjects],
    discard: s.discard as StreamUpdateConfig["discard"],
    discard_new_per_subject: s.discardNewPerSubject,
    compression: s.compression as StreamUpdateConfig["compression"],
    max_age: s.maxAgeSec * 1_000_000_000,
    max_bytes: s.maxBytes,
    max_msgs_per_subject: s.maxMsgsPerSubject,
    max_msg_size: s.maxMsgSizeBytes,
    duplicate_window: s.duplicateWindowSec * 1_000_000_000,
  };
}

export function isNatsStreamNotFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as Record<string, unknown>;
  if (rec.name === "StreamNotFoundError") return true;
  if (typeof rec.apiError === "function") {
    try {
      const apiErr = (rec.apiError as () => Record<string, unknown> | undefined)();
      if (apiErr?.err_code === JetStreamApiCodes.StreamNotFound) return true;
    } catch {
      // ignore non-standard accessor failure
    }
  }
  const apiErr = rec.api_error as Record<string, unknown> | undefined;
  if (apiErr?.err_code === JetStreamApiCodes.StreamNotFound) return true;
  return (
    rec.err_code === JetStreamApiCodes.StreamNotFound ||
    rec.code === JetStreamApiCodes.StreamNotFound
  );
}

export async function provisionJetStreamStreams(streams: {
  info(name: string): Promise<StreamInfo>;
  add(cfg: Partial<StreamConfig> & { name: string }): Promise<unknown>;
  update(name: string, cfg: Partial<StreamUpdateConfig>): Promise<unknown>;
}): Promise<void> {
  for (const spec of Object.values(B.JETSTREAM_STREAMS)) {
    let existing: StreamInfo | null = null;
    try {
      existing = await streams.info(spec.name);
    } catch (err) {
      if (!isNatsStreamNotFound(err)) throw err;
    }
    if (!existing) {
      await streams.add(streamSpecToNatsConfig(spec));
      continue;
    }
    const liveSubjects = existing.config.subjects ?? [];
    const missing = spec.subjects.filter((s) => !liveSubjects.includes(s));
    if (missing.length > 0) {
      await streams.update(spec.name, { subjects: [...liveSubjects, ...missing] });
    }
  }
}

const MAX_SUBJECT_PAGES = 4;
const MAX_RAW_SUBJECTS = 1_000;

export async function fetchStreamSubjectsBounded(
  requestRaw: (subject: string, payload: Uint8Array) => Promise<Uint8Array>,
  name: B.JetStreamName,
  opts: { maxSubjects: number; filter?: string },
): Promise<StreamSubjectsBoundedResult> {
  const cap = Math.max(1, Math.min(200, Math.trunc(opts.maxSubjects)));
  const filter = opts.filter?.trim() || ">";
  const collected = new Map<string, number>();
  let offset = 0;
  let reportedTotal = 0;
  let hitCap = false;
  let exhausted = false;

  for (let page = 0; page < MAX_SUBJECT_PAGES; page += 1) {
    const body = enc.encode(
      JSON.stringify({ subjects_filter: filter, ...(offset > 0 ? { offset } : {}) }),
    );
    const raw = await requestRaw(`$JS.API.STREAM.INFO.${name}`, body);
    const parsed = JSON.parse(dec.decode(raw)) as {
      total?: number;
      limit?: number;
      state?: { subjects?: Record<string, number>; num_subjects?: number };
      error?: { code?: number; err_code?: number; description?: string };
    };
    if (parsed.error) {
      throw new ThermiteError(
        "INTERNAL",
        `JetStream stream info failed for ${name}: ${parsed.error.description ?? parsed.error.code ?? "error"}`,
      );
    }
    const pageSubjects = parsed.state?.subjects ?? {};
    const entries = Object.entries(pageSubjects);
    if (typeof parsed.total === "number" && parsed.total > reportedTotal) {
      reportedTotal = parsed.total;
    }
    if (
      filter === ">" &&
      typeof parsed.state?.num_subjects === "number" &&
      parsed.state.num_subjects > reportedTotal
    ) {
      reportedTotal = parsed.state.num_subjects;
    }
    for (const [subj, count] of entries) {
      if (!collected.has(subj) && collected.size >= MAX_RAW_SUBJECTS) {
        hitCap = true;
        break;
      }
      collected.set(subj, typeof count === "number" && count >= 0 ? Math.trunc(count) : 0);
    }
    const limit = typeof parsed.limit === "number" ? parsed.limit : 0;
    if (hitCap) break;
    if (entries.length === 0 || limit <= 0 || entries.length < limit) {
      exhausted = true;
      break;
    }
    if (reportedTotal > 0 && collected.size >= reportedTotal) {
      exhausted = true;
      break;
    }
    offset = limit * (page + 1);
  }

  const sorted = [...collected.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = Math.max(reportedTotal, sorted.length);
  const top = sorted.slice(0, cap);
  const subjects: Record<string, number> = {};
  for (const [subj, count] of top) subjects[subj] = count;
  const truncated = hitCap || !exhausted || sorted.length < total || sorted.length > cap;
  return { subjects, total, truncated };
}

export function unwrapSysReply(raw: Uint8Array, op: NatsSysOp): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(dec.decode(raw));
  } catch {
    throw new ThermiteError("SERVICE_UNAVAILABLE", `NATS $SYS ${op} returned invalid JSON.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ThermiteError("SERVICE_UNAVAILABLE", `NATS $SYS ${op} returned unexpected envelope.`);
  }
  const env = parsed as { server?: unknown; data?: unknown; error?: unknown };
  if (env.error) {
    const e = env.error;
    const desc =
      typeof e === "string"
        ? e
        : typeof e === "object" && e !== null
          ? String(
              (e as Record<string, unknown>).description ??
                (e as Record<string, unknown>).message ??
                (e as Record<string, unknown>).code ??
                "error",
            )
          : String(e);
    throw new ThermiteError("SERVICE_UNAVAILABLE", `NATS $SYS ${op} failed: ${desc}`);
  }
  return env.data !== undefined ? env.data : env;
}

function classifySysError(err: unknown, op: NatsSysOp): ThermiteError {
  if (err instanceof ThermiteError) return err;
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const code = typeof rec?.code === "string" ? rec.code : "";
  const msg = err instanceof Error ? err.message : String(err);
  if (code === "503" || code === "NO_RESPONDERS" || /\b503\b|no responders/i.test(msg)) {
    return new ThermiteError("SERVICE_UNAVAILABLE", `NATS $SYS ${op} unavailable (503).`, {
      natsCode: "503",
    });
  }
  if (code === "TIMEOUT" || /timeout/i.test(msg)) {
    return new ThermiteError("SERVICE_UNAVAILABLE", `NATS $SYS ${op} timed out.`, {
      natsCode: "TIMEOUT",
    });
  }
  if (
    code === "PERMISSIONS_VIOLATION" ||
    code === "AUTHORIZATION_VIOLATION" ||
    /permissions? violation|authorization violation/i.test(msg)
  ) {
    return new ThermiteError("FORBIDDEN", `NATS $SYS ${op} permissions violation.`, {
      natsCode: "PERMISSIONS_VIOLATION",
    });
  }
  return new ThermiteError("SERVICE_UNAVAILABLE", `NATS $SYS ${op} failed: ${msg}`);
}

function buildConnOpts(
  opts: NatsControlBusOptions,
  seed: string | Uint8Array,
  name: string,
): NodeConnectionOptions {
  const t = opts.tls;
  const tls = t
    ? {
        ...(t.caPem ? { ca: t.caPem } : {}),
        ...(t.certPem ? { cert: t.certPem } : {}),
        ...(t.keyPem ? { key: t.keyPem } : {}),
        ...(t.rejectUnauthorized !== undefined ? { rejectUnauthorized: t.rejectUnauthorized } : {}),
      }
    : undefined;
  return {
    name,
    servers: typeof opts.servers === "string" ? opts.servers : [...opts.servers],
    authenticator: nkeyAuthenticator(toSeed(seed)),
    timeout: opts.timeoutMs ?? 5_000,
    ...(tls ? { tls } : {}),
  };
}

export async function writeNatsConfigAtomic(
  configPath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const existing = await lstat(configPath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new ThermiteError(
      "FORBIDDEN",
      `Refusing to write NATS config through symlink: ${configPath}`,
    );
  }
  await mkdir(dirname(configPath), { recursive: true, mode: 0o755 });
  const tmp = `${configPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, content, { mode });
  await chmod(tmp, mode);
  await rename(tmp, configPath);
}

export async function createNatsControlBus(opts: NatsControlBusOptions): Promise<ControlBus> {
  const nc = await connect(buildConnOpts(opts, opts.controlSeed, "control"));
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  let sysNc: NatsConnection | null = null;
  const subs = new Set<Subscription>();
  const iters = new Set<ConsumerMessages>();
  const reportErr = (err: unknown) => opts.onError?.(err);
  const serverList = (typeof opts.servers === "string" ? opts.servers.split(",") : opts.servers)
    .map((s) => s.trim())
    .filter(Boolean);

  async function ensureSysConn(): Promise<NatsConnection> {
    if (!opts.systemSeed) {
      throw new ThermiteError("SERVICE_UNAVAILABLE", "NATS systemSeed not configured.");
    }
    if (!sysNc || sysNc.isClosed()) {
      sysNc = await connect(buildConnOpts(opts, opts.systemSeed, "system"));
    }
    return sysNc;
  }

  const natsAdmin: NatsAdminBus = {
    servers: serverList,
    getAccountInfo: () => jsm.getAccountInfo(),
    getStreamInfo: (name) => jsm.streams.info(name),
    getStreamSubjectsBounded: (name, reqOpts) =>
      fetchStreamSubjectsBounded(
        async (subject, payload) => {
          const reply = await nc.request(subject, payload, { timeout: opts.timeoutMs ?? 5_000 });
          return reply.data;
        },
        name,
        reqOpts,
      ),
    async listStreamConsumers(name) {
      const out: ConsumerInfo[] = [];
      for await (const c of jsm.consumers.list(name)) out.push(c);
      return out;
    },
    updateStreamConfig: (name, effective) =>
      jsm.streams.update(name, streamSpecToNatsUpdateConfig(effective)),
    async sysRequest(op, payload, signal) {
      if (signal?.aborted) {
        throw new ThermiteError("SERVICE_UNAVAILABLE", `NATS $SYS ${op} aborted.`);
      }
      let conn: NatsConnection;
      try {
        conn = await ensureSysConn();
      } catch (err) {
        throw classifySysError(err, op);
      }
      const serverId = conn.info?.server_id?.trim();
      if (!serverId) {
        throw new ThermiteError("SERVICE_UNAVAILABLE", "NATS server_id unavailable for $SYS.");
      }
      const subj = `$SYS.REQ.SERVER.${serverId}.${op}`;
      const data =
        payload && Object.keys(payload).length > 0
          ? enc.encode(JSON.stringify(payload))
          : undefined;
      let onAbort: (() => void) | undefined;
      try {
        const reqPromise = conn.request(subj, data, { timeout: opts.timeoutMs ?? 5_000 });
        const reply = signal
          ? await Promise.race([
              reqPromise,
              new Promise<never>((_, rej) => {
                onAbort = () =>
                  rej(new ThermiteError("SERVICE_UNAVAILABLE", `NATS $SYS ${op} aborted.`));
                if (signal.aborted) onAbort();
                else signal.addEventListener("abort", onAbort, { once: true });
              }),
            ])
          : await reqPromise;
        return unwrapSysReply(reply.data, op);
      } catch (err) {
        throw classifySysError(err, op);
      } finally {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      }
    },
  };

  function trackSub(
    sub: Subscription,
    onMsg: (s: string, raw: Uint8Array) => void | Promise<void>,
  ) {
    subs.add(sub);
    void (async () => {
      for await (const msg of sub) {
        try {
          await onMsg(msg.subject, msg.data);
        } catch (err) {
          reportErr(err);
        }
      }
    })().catch(reportErr);
    return {
      unsubscribe() {
        subs.delete(sub);
        sub.unsubscribe();
      },
    };
  }

  const bus: ControlBus = {
    natsAdmin,
    async provisionStreams() {
      await provisionJetStreamStreams(jsm.streams);
    },
    async ensureRunnerConsumer(machineId) {
      for (const cfg of buildRunnerConsumerConfigs(machineId)) {
        await jsm.consumers.addOrUpdate("JOBS", cfg);
      }
    },
    async deleteRunnerConsumer(machineId) {
      const id = B.assertSubjectToken(machineId, "machineId");
      for (const name of [B.runnerConsumerName(id), B.runnerCtrlConsumerName(id)]) {
        try {
          await jsm.consumers.delete("JOBS", name);
        } catch (err) {
          if (!isNatsConsumerNotFound(err)) throw err;
        }
      }
    },
    async publishEvent(subject, payload, pubOpts) {
      const hdrs =
        pubOpts?.headers && Object.keys(pubOpts.headers).length ? createNatsHeaders() : undefined;
      if (hdrs && pubOpts?.headers)
        for (const [k, v] of Object.entries(pubOpts.headers)) hdrs.set(k, v);
      await js.publish(subject, enc.encode(JSON.stringify(payload)), {
        ...(pubOpts?.msgId ? { msgID: pubOpts.msgId } : {}),
        ...(hdrs ? { headers: hdrs } : {}),
      });
    },
    async dispatchJob(machineId, job, dispatchOpts) {
      const subject =
        dispatchOpts?.lane === "ctrl"
          ? B.ctrlDispatchSubject(machineId)
          : B.jobDispatchSubject(machineId);
      const ack = await js.publish(subject, encodeJobPayload(job), {
        msgID: B.jobMsgId(machineId, job.jobId, "dispatch"),
      });
      return { duplicate: ack.duplicate };
    },
    async cancelJob(machineId, jobId, reason) {
      nc.publish(
        B.machineCancelSubject(machineId),
        enc.encode(JSON.stringify({ jobId, reason, at: Date.now() })),
      );
    },
    async publishLive(subject, payload) {
      await js.publish(subject, enc.encode(JSON.stringify(payload)));
    },
    async subscribeJobResults(handler) {
      await jsm.consumers.addOrUpdate("JOBS", {
        durable_name: "control-job-results",
        ack_policy: AckPolicy.Explicit,
        ack_wait: CONTROL_RESULTS_ACK_WAIT_NS,
        max_deliver: CONTROL_RESULTS_MAX_DELIVER,
        filter_subject: "t.machine.*.job.result",
      });
      const iter = await (await js.consumers.get("JOBS", "control-job-results")).consume();
      iters.add(iter);
      void (async () => {
        for await (const msg of iter) {
          await handleJobResultMessage(msg, handler, reportErr, CONTROL_RESULTS_MAX_DELIVER);
        }
      })().catch(reportErr);
      return {
        unsubscribe() {
          iters.delete(iter);
          iter.stop();
        },
      };
    },
    async subscribeHeartbeats(handler) {
      return trackSub(nc.subscribe(B.CORE_NATS_SUBJECTS.heartbeat), async (_s, data) => {
        await handler(parseHeartbeatMessage(JSON.parse(dec.decode(data))));
      });
    },
    async subscribeLive(pat, handler) {
      return trackSub(nc.subscribe(pat), async (subject, data) => {
        await handler({ subject, data: JSON.parse(dec.decode(data)), at: Date.now() });
      });
    },
    async reloadServer() {
      if (!opts.systemSeed)
        throw new ThermiteError("INTERNAL", "NATS systemSeed required for reload");
      const conn = await ensureSysConn();
      const serverId = conn.info?.server_id?.trim();
      const subj = serverId ? `$SYS.REQ.SERVER.${serverId}.RELOAD` : "$SYS.REQ.SERVER.PING.RELOAD";
      const reply = await conn.request(subj, undefined, {
        timeout: opts.timeoutMs ?? 5_000,
      });
      if (reply.data.byteLength > 0) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(dec.decode(reply.data));
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error) {
          const errVal = (parsed as { error: unknown }).error;
          let desc: string;
          if (typeof errVal === "string") {
            desc = errVal;
          } else if (typeof errVal === "object" && errVal !== null) {
            const rec = errVal as Record<string, unknown>;
            if (typeof rec.description === "string" && rec.description) desc = rec.description;
            else if (typeof rec.message === "string" && rec.message) desc = rec.message;
            else desc = JSON.stringify(errVal);
          } else {
            desc = String(errVal);
          }
          throw new ThermiteError("INTERNAL", `NATS server reload failed: ${desc}`);
        }
      }
    },
    async syncUsersConfig(syncOpts) {
      await writeNatsConfigAtomic(
        syncOpts.configPath,
        renderNatsUsersConfig(syncOpts),
        syncOpts.fileMode ?? 0o600,
      );
      await bus.reloadServer();
    },
    async close() {
      for (const iter of iters) iter.stop();
      iters.clear();
      for (const sub of subs) sub.unsubscribe();
      subs.clear();
      await nc.close();
      if (sysNc) await sysNc.close();
    },
  };
  return bus;
}
