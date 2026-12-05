import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  AckPolicy,
  type ConsumerMessages,
  jetstream,
  jetstreamManager,
  type StreamConfig,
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
    pruneScope?: "images" | "artifacts" | "all";
    artifactOp?: MachineArtifactOpSpec;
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
  deviceProbes?: readonly MachineDeviceProbe[];
  runtimeCapabilities?: MachineRuntimeCapabilities;
  artifacts?: readonly MachineArtifactInfo[];
  artifactOpData?: R<Record<string, unknown>>;
}>;
export type MachineHeartbeatMessage = R<{
  machineId: string;
  devices: readonly DeviceTelemetry[];
  activeJobs: readonly string[];
  at: number;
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
export type ControlBus = {
  provisionStreams(): Promise<void>;
  ensureRunnerConsumer(machineId: string): Promise<void>;
  publishEvent(subject: string, payload: unknown, opts?: PublishEventOptions): Promise<void>;
  dispatchJob(machineId: string, job: JobDispatchPayload): Promise<{ duplicate: boolean }>;
  cancelJob(machineId: string, jobId: string, reason: string): Promise<void>;
  publishLive(subject: string, payload: unknown): Promise<void>;
  subscribeJobResults(h: Handler<JobResultMessage>): Promise<SubscriptionHandle>;
  subscribeHeartbeats(h: Handler<MachineHeartbeatMessage>): Promise<SubscriptionHandle>;
  subscribeLive(pat: string, h: Handler<LiveMessage>): Promise<SubscriptionHandle>;
  reloadServer(): Promise<void>;
  syncUsersConfig(opts: SyncUsersConfigOptions): Promise<void>;
  close(): Promise<void>;
};

const enc = new TextEncoder();
const dec = new TextDecoder();
const toSeed = (s: string | Uint8Array) => (typeof s === "string" ? enc.encode(s.trim()) : s);
export const parseHeartbeatMessage = (raw: unknown): MachineHeartbeatMessage => {
  const { transport: tr, ...r } = (raw ?? {}) as Record<string, unknown>;
  const t = typeof tr === "string" ? tr.trim() : "";
  return (t && t.length <= 64 ? { ...r, transport: t } : r) as MachineHeartbeatMessage;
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

function buildConnOpts(
  opts: NatsControlBusOptions,
  seed: string | Uint8Array,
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
  const nc = await connect(buildConnOpts(opts, opts.controlSeed));
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  let sysNc: NatsConnection | null = null;
  const subs = new Set<Subscription>();
  const iters = new Set<ConsumerMessages>();
  const reportErr = (err: unknown) => opts.onError?.(err);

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
    async provisionStreams() {
      for (const spec of Object.values(B.JETSTREAM_STREAMS)) {
        const cfg = streamSpecToNatsConfig(spec);
        await jsm.streams.add(cfg).catch(() => jsm.streams.update(spec.name, cfg));
      }
    },
    async ensureRunnerConsumer(machineId) {
      const id = B.assertSubjectToken(machineId, "machineId");
      await jsm.consumers.addOrUpdate("JOBS", {
        durable_name: `runner-${id}`,
        ack_policy: AckPolicy.Explicit,
        filter_subject: B.jobDispatchSubject(id),
        max_deliver: 10,
      });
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
    async dispatchJob(machineId, job) {
      const ack = await js.publish(B.jobDispatchSubject(machineId), encodeJobPayload(job), {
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
        filter_subject: "t.machine.*.job.result",
      });
      const iter = await (await js.consumers.get("JOBS", "control-job-results")).consume();
      iters.add(iter);
      void (async () => {
        for await (const msg of iter) {
          try {
            await handler(JSON.parse(dec.decode(msg.data)) as JobResultMessage);
            msg.ack();
          } catch (err) {
            reportErr(err);
            msg.nak();
          }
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
      if (!sysNc || sysNc.isClosed()) {
        sysNc = await connect(buildConnOpts(opts, opts.systemSeed));
      }
      const serverId = sysNc.info?.server_id?.trim();
      const subj = serverId ? `$SYS.REQ.SERVER.${serverId}.RELOAD` : "$SYS.REQ.SERVER.PING.RELOAD";
      const reply = await sysNc.request(subj, undefined, {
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
