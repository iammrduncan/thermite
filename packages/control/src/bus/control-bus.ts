import { createHash, randomBytes } from "node:crypto";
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
  JobDispatchRuntime,
  JobDispatchRuntimeBuildCache,
  JobDispatchRuntimeMount,
  JobOutcome,
  JobSpec,
  JobStepResult,
  JobStepSpec,
  MachineArtifactInfo,
  MachineDeviceProbe,
  MachineRuntimeCapabilities,
  MetricSamples,
  UploadedAttemptArtifact,
} from "@thermite/core/machine";
import type { MachineArtifactOpSpec, WallBoundary } from "@thermite/core/plugin";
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
export type { JobDispatchRuntime, JobDispatchRuntimeBuildCache, JobDispatchRuntimeMount };
export type JobDispatchPayload = JobSpec &
  R<{
    repoUrl?: string;
    jobToken?: string;
    controlUrl?: string;
    artifactUploadUrl?: string;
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
  uploadedArtifacts?: readonly UploadedAttemptArtifact[];
  artifactWarnings?: readonly string[];
  hiddenFeedbackCategory?: string;
  exitCode?: number | null;
  runtimeImageDigest?: string;
  runtimeImageTag?: string;
  runtimeCacheHit?: boolean;
  stepResults?: readonly JobStepResult[];
  cacheReclaimedBytes?: number;
  devices?: readonly DeviceInfo[];
  deviceProbes?: readonly MachineDeviceProbe[];
  runtimeCapabilities?: MachineRuntimeCapabilities;
  artifacts?: readonly MachineArtifactInfo[];
  artifactOpData?: R<Record<string, unknown>>;
  selfTestNonce?: string;
  wallBoundary?: WallBoundary;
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
  liveCoalesceMs?: number;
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
export type NotebookCtrlErrorCode =
  | "RUNNER_BUSY"
  | "KERNEL_SPEC_MISSING"
  | "IMAGE_DENIED"
  | "EGRESS_DENIED"
  | "NOT_FOUND"
  | "WALL_FAILED"
  | "INVALID_REQUEST"
  | "TIMEOUT"
  | "INTERNAL";
export type NotebookRunnerSessionState =
  "starting" | "idle" | "busy" | "restarting" | "stopped" | "disconnected";
export type NotebookAttachRunSpec = R<{
  runId: string;
  repoId: string;
  repoUrl: string;
  commitRef: string;
  jobToken: string;
}>;
export type NotebookCtrlCommand =
  | R<{
      reqId: string;
      type: "session.start";
      sessionId: string;
      notebookId: string;
      kernelSpec?: string;
      deviceIds: readonly string[];
      milliShare: number;
      exclusive?: boolean;
      cpuCores?: number;
      memoryMb?: number;
      wallId?: string;
      image?: string;
      networkMode: "none" | "egress";
      workspaceMode: "persistent" | "ephemeral";
      workspaceVolume?: string;
      idleTimeoutSec: number;
      attachRun?: NotebookAttachRunSpec;
      mounts?: readonly CampaignRuntimeMount[];
      artifactPrepToken?: string;
      controlUrl?: string;
      env?: R<Record<string, string>>;
    }>
  | R<{
      reqId: string;
      type: "session.stop";
      sessionId: string;
      reason?: string;
    }>
  | R<{
      reqId: string;
      type: "session.restart";
      sessionId: string;
    }>
  | R<{
      reqId: string;
      type: "session.interrupt";
      sessionId: string;
    }>
  | R<{
      reqId: string;
      type: "session.files_list";
      sessionId: string;
      path?: string;
      maxDepth?: number;
      maxEntries?: number;
    }>
  | R<{
      reqId: string;
      type: "session.reset_workspace";
      notebookId: string;
      workspaceVolume?: string;
    }>
  | R<{
      reqId: string;
      type: "session.reconcile";
      sessionIds?: readonly string[];
    }>;
export type NotebookWorkspaceFileEntry = R<{
  path: string;
  name: string;
  kind: "file" | "dir";
  sizeBytes: number;
  modifiedAt?: string;
}>;
export type NotebookReconciledSession = R<{
  sessionId: string;
  notebookId: string;
  state: NotebookRunnerSessionState;
  bootId: string;
  lastActivityAt: number;
  deviceIds: readonly string[];
  milliShare: number;
}>;
export type NotebookKernelSpecInfo = R<{
  name: string;
  displayName: string;
  language?: string;
}>;
export type NotebookCtrlReply = R<{
  reqId: string;
  ok: boolean;
  machineId?: string;
  bootId?: string;
  sessionId?: string;
  errorCode?: NotebookCtrlErrorCode;
  error?: string;
  wallId?: string;
  wallProofDigest?: string;
  image?: string;
  imageDigest?: string;
  kernelSpec?: string;
  kernelSpecs?: readonly NotebookKernelSpecInfo[];
  state?: NotebookRunnerSessionState;
  files?: readonly NotebookWorkspaceFileEntry[];
  truncated?: boolean;
  sessions?: readonly NotebookReconciledSession[];
  removed?: boolean;
}>;
export type NotebookJupyterChannel = "shell" | "iopub" | "stdin" | "control" | "hb";
export type NotebookJupyterFrame = R<{
  v: 1;
  kind: "jupyter";
  sessionId: string;
  channel: NotebookJupyterChannel;
  header: R<Record<string, unknown>>;
  parent_header: R<Record<string, unknown>>;
  metadata: R<Record<string, unknown>>;
  content: R<Record<string, unknown>>;
  buffersB64?: readonly string[];
}>;
export type NotebookKernelTelemetryFrame = R<{
  v: 1;
  kind: "kernel.telemetry";
  sessionId: string;
  at: number;
  state: NotebookRunnerSessionState;
  rssBytes?: number;
  vramUsedBytes?: number;
  vramTotalBytes?: number;
  idleSec: number;
  lastActivityAt: number;
}>;
export type NotebookSessionStoppedFrame = R<{
  v: 1;
  kind: "session.stopped";
  sessionId: string;
  at: number;
  reason: "stopped" | "idle_timeout" | "kernel_exited" | "runner_shutdown" | "error";
  detail?: string;
  exitCode?: number | null;
}>;
export type NotebookIoEnvelope =
  NotebookJupyterFrame | NotebookKernelTelemetryFrame | NotebookSessionStoppedFrame;
export type NotebookWireChunk = R<{
  v: 1;
  kind: "chunk";
  transferId: string;
  index: number;
  total: number;
  sha256: string;
  dataB64: string;
}>;
export type NotebookCtrlSendOptions = R<{
  timeoutMs?: number;
  signal?: AbortSignal;
}>;
export type ControlNotebookBus = R<{
  sendCtrl(
    machineId: string,
    cmd: NotebookCtrlCommand,
    opts?: NotebookCtrlSendOptions,
  ): Promise<NotebookCtrlReply>;
  sendIn(machineId: string, sessionId: string, envelope: NotebookIoEnvelope): Promise<void>;
  subscribeOut(
    machineId: string,
    sessionId: string,
    handler: Handler<NotebookIoEnvelope>,
  ): Promise<SubscriptionHandle>;
}>;
export type ControlBus = {
  readonly natsAdmin?: NatsAdminBus;
  readonly notebookBus?: ControlNotebookBus;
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
export const NOTEBOOK_MAX_CTRL_BYTES = 128 * 1024;
export const NOTEBOOK_MAX_FRAME_BYTES = 512 * 1024;
export const NOTEBOOK_CHUNK_SLICE_BYTES = 380 * 1024;
export const NOTEBOOK_MAX_IN_BYTES = 2 * 1024 * 1024;
export const NOTEBOOK_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
export const NOTEBOOK_MAX_SESSION_BUFFER_BYTES = 32 * 1024 * 1024;
export const NOTEBOOK_STALE_TRANSFER_MS = 15_000;
export const NOTEBOOK_CTRL_DEFAULT_TIMEOUT_MS = 30_000;
const NOTEBOOK_MAX_CHUNKS_PER_TRANSFER = 512;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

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
    parsed = parseJobResultMessage(JSON.parse(dec.decode(msg.data)));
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
const LOCAL_THERMITE_RT_TAG_RE = /^localhost\/thermite-rt:[a-f0-9]{16}$/;

export const parseJobResultMessage = (raw: unknown): JobResultMessage => {
  const { runtimeImageTag: rawRuntimeImageTag, ...r } = (raw ?? {}) as Record<string, unknown>;
  const tag = typeof rawRuntimeImageTag === "string" ? rawRuntimeImageTag.trim() : "";
  return {
    ...r,
    ...(tag && LOCAL_THERMITE_RT_TAG_RE.test(tag) ? { runtimeImageTag: tag } : {}),
  } as JobResultMessage;
};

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

export type SplitNotebookWireOptions = R<{
  maxFrameBytes?: number;
  chunkSliceBytes?: number;
  maxMessageBytes?: number;
  transferId?: string;
}>;

export function splitNotebookWireFrames(
  payload: unknown,
  opts?: SplitNotebookWireOptions,
): Uint8Array[] {
  const maxFrameBytes = opts?.maxFrameBytes ?? NOTEBOOK_MAX_FRAME_BYTES;
  const chunkSliceBytes = Math.max(
    1,
    Math.min(opts?.chunkSliceBytes ?? NOTEBOOK_CHUNK_SLICE_BYTES, maxFrameBytes),
  );
  const maxMessageBytes = opts?.maxMessageBytes ?? NOTEBOOK_MAX_MESSAGE_BYTES;
  const raw = Buffer.from(JSON.stringify(payload), "utf8");
  if (raw.byteLength > maxMessageBytes) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Notebook wire payload (${raw.byteLength} bytes) exceeds ${maxMessageBytes} byte limit.`,
    );
  }
  if (raw.byteLength <= maxFrameBytes) {
    return [new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)];
  }
  const sha256 = createHash("sha256").update(raw).digest("hex");
  const transferId = opts?.transferId?.trim() || `nbx_${randomBytes(12).toString("hex")}`;
  const total = Math.ceil(raw.byteLength / chunkSliceBytes);
  if (total > NOTEBOOK_MAX_CHUNKS_PER_TRANSFER) {
    throw new ThermiteError(
      "VALIDATION_ERROR",
      `Notebook wire payload requires ${total} chunks (limit ${NOTEBOOK_MAX_CHUNKS_PER_TRANSFER}).`,
    );
  }
  const frames: Uint8Array[] = [];
  for (let index = 0; index < total; index += 1) {
    const start = index * chunkSliceBytes;
    const end = Math.min(raw.byteLength, start + chunkSliceBytes);
    const chunk: NotebookWireChunk = {
      v: 1,
      kind: "chunk",
      transferId,
      index,
      total,
      sha256,
      dataB64: raw.subarray(start, end).toString("base64"),
    };
    frames.push(enc.encode(JSON.stringify(chunk)));
  }
  return frames;
}

export type NotebookReassemblerOptions = R<{
  maxMessageBytes?: number;
  maxSessionBytes?: number;
  staleMs?: number;
  now?: () => number;
  onDrop?: (reason: string, transferId?: string) => void;
}>;

export type NotebookFrameReassembler<T = unknown> = R<{
  push(raw: Uint8Array): T | null;
  evictStale(nowMs?: number): number;
  clear(): void;
  bufferedBytes(): number;
  pendingTransfers(): number;
}>;

export function createNotebookFrameReassembler<T = unknown>(
  opts?: NotebookReassemblerOptions,
): NotebookFrameReassembler<T> {
  const maxMessageBytes = opts?.maxMessageBytes ?? NOTEBOOK_MAX_MESSAGE_BYTES;
  const maxSessionBytes = opts?.maxSessionBytes ?? NOTEBOOK_MAX_SESSION_BUFFER_BYTES;
  const staleMs = opts?.staleMs ?? NOTEBOOK_STALE_TRANSFER_MS;
  const now = opts?.now ?? Date.now;
  const onDrop = opts?.onDrop;

  type PendingTransfer = {
    transferId: string;
    total: number;
    sha256: string;
    createdAt: number;
    receivedCount: number;
    byteLength: number;
    chunks: (Buffer | undefined)[];
  };

  const transfers = new Map<string, PendingTransfer>();
  let totalBufferedBytes = 0;

  const deleteTransfer = (transferId: string): void => {
    const existing = transfers.get(transferId);
    if (!existing) return;
    totalBufferedBytes = Math.max(0, totalBufferedBytes - existing.byteLength);
    transfers.delete(transferId);
  };

  const evictStale = (ts = now()): number => {
    let evicted = 0;
    for (const [id, tr] of transfers) {
      if (ts - tr.createdAt > staleMs) {
        deleteTransfer(id);
        onDrop?.("stale_transfer", id);
        evicted += 1;
      }
    }
    return evicted;
  };

  return {
    evictStale,
    clear() {
      transfers.clear();
      totalBufferedBytes = 0;
    },
    bufferedBytes: () => totalBufferedBytes,
    pendingTransfers: () => transfers.size,
    push(raw: Uint8Array): T | null {
      const ts = now();
      evictStale(ts);
      if (raw.byteLength > maxMessageBytes) {
        onDrop?.("frame_too_large");
        return null;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(dec.decode(raw));
      } catch {
        onDrop?.("invalid_json");
        return null;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        onDrop?.("invalid_envelope");
        return null;
      }
      const rec = parsed as Record<string, unknown>;
      if (rec.kind !== "chunk") {
        return parsed as T;
      }
      if (
        rec.v !== 1 ||
        typeof rec.transferId !== "string" ||
        !rec.transferId.trim() ||
        typeof rec.index !== "number" ||
        typeof rec.total !== "number" ||
        !Number.isSafeInteger(rec.index) ||
        !Number.isSafeInteger(rec.total) ||
        rec.total < 1 ||
        rec.total > NOTEBOOK_MAX_CHUNKS_PER_TRANSFER ||
        rec.index < 0 ||
        rec.index >= rec.total ||
        typeof rec.sha256 !== "string" ||
        !SHA256_HEX_RE.test(rec.sha256) ||
        typeof rec.dataB64 !== "string"
      ) {
        onDrop?.("invalid_chunk", typeof rec.transferId === "string" ? rec.transferId : undefined);
        return null;
      }
      const transferId = rec.transferId;
      const sha256 = rec.sha256.toLowerCase();
      const chunkBytes = Buffer.from(rec.dataB64, "base64");
      let tr = transfers.get(transferId);
      if (!tr) {
        tr = {
          transferId,
          total: rec.total,
          sha256,
          createdAt: ts,
          receivedCount: 0,
          byteLength: 0,
          chunks: new Array<Buffer | undefined>(rec.total),
        };
        transfers.set(transferId, tr);
      } else if (tr.total !== rec.total || tr.sha256 !== sha256) {
        deleteTransfer(transferId);
        onDrop?.("chunk_metadata_mismatch", transferId);
        return null;
      }
      if (tr.chunks[rec.index] !== undefined) {
        return null;
      }
      if (tr.byteLength + chunkBytes.byteLength > maxMessageBytes) {
        deleteTransfer(transferId);
        onDrop?.("message_limit_exceeded", transferId);
        return null;
      }
      if (totalBufferedBytes + chunkBytes.byteLength > maxSessionBytes) {
        deleteTransfer(transferId);
        onDrop?.("session_buffer_limit_exceeded", transferId);
        return null;
      }
      tr.chunks[rec.index] = chunkBytes;
      tr.receivedCount += 1;
      tr.byteLength += chunkBytes.byteLength;
      totalBufferedBytes += chunkBytes.byteLength;
      if (tr.receivedCount < tr.total) {
        return null;
      }
      deleteTransfer(transferId);
      const assembled = Buffer.concat(tr.chunks as Buffer[]);
      if (assembled.byteLength > maxMessageBytes) {
        onDrop?.("message_limit_exceeded", transferId);
        return null;
      }
      const actualSha = createHash("sha256").update(assembled).digest("hex");
      if (actualSha !== tr.sha256) {
        onDrop?.("sha256_mismatch", transferId);
        return null;
      }
      try {
        return JSON.parse(assembled.toString("utf8")) as T;
      } catch {
        onDrop?.("invalid_reassembled_json", transferId);
        return null;
      }
    },
  };
}

export type InMemoryNotebookRunnerHandlers = R<{
  onCtrl?: (cmd: NotebookCtrlCommand) => Promise<NotebookCtrlReply> | NotebookCtrlReply;
  onIn?: (sessionId: string, env: NotebookIoEnvelope) => void | Promise<void>;
}>;

export type InMemoryNotebookBusOptions = R<{
  now?: () => number;
  onWireFrame?: (subject: string, raw: Uint8Array) => void;
  onDrop?: (reason: string, transferId?: string) => void;
}>;

export type InMemoryNotebookBusHandle = R<{
  bus: ControlNotebookBus;
  registerRunner(machineId: string, handlers: InMemoryNotebookRunnerHandlers): SubscriptionHandle;
  publishOut(machineId: string, sessionId: string, env: NotebookIoEnvelope): Promise<void>;
  publishRawOut(machineId: string, sessionId: string, raw: Uint8Array): Promise<void>;
  close(): void;
}>;

export function createInMemoryNotebookBus(
  opts?: InMemoryNotebookBusOptions,
): InMemoryNotebookBusHandle {
  const now = opts?.now ?? Date.now;
  const onWireFrame = opts?.onWireFrame;
  const onDrop = opts?.onDrop;
  const runners = new Map<string, InMemoryNotebookRunnerHandlers>();
  const runnerInReassemblers = new Map<string, NotebookFrameReassembler<NotebookIoEnvelope>>();
  const outSubs = new Map<
    string,
    Set<{
      sessionId: string;
      reassembler: NotebookFrameReassembler<NotebookIoEnvelope>;
      handler: Handler<NotebookIoEnvelope>;
    }>
  >();
  const ctrlReplyReassemblers = new Map<string, NotebookFrameReassembler<NotebookCtrlReply>>();
  const ctrlPending = new Map<
    string,
    {
      resolve: (reply: NotebookCtrlReply) => void;
      reject: (err: unknown) => void;
      cleanup: () => void;
    }
  >();

  const outKey = (machineId: string, sessionId: string) =>
    B.machineNotebookOutSubject(machineId, sessionId);

  const deliverCtrlReplyRaw = (machineId: string, raw: Uint8Array): void => {
    let reassembler = ctrlReplyReassemblers.get(machineId);
    if (!reassembler) {
      reassembler = createNotebookFrameReassembler<NotebookCtrlReply>({ now, onDrop });
      ctrlReplyReassemblers.set(machineId, reassembler);
    }
    const reply = reassembler.push(raw);
    if (!reply || typeof reply.reqId !== "string") return;
    const key = `${machineId}:${reply.reqId}`;
    const waiter = ctrlPending.get(key);
    if (!waiter) return;
    ctrlPending.delete(key);
    waiter.cleanup();
    waiter.resolve(reply);
  };

  const publishRawOut = async (
    machineId: string,
    sessionId: string,
    raw: Uint8Array,
  ): Promise<void> => {
    const subject = outKey(machineId, sessionId);
    onWireFrame?.(subject, raw);
    const set = outSubs.get(subject);
    if (!set || set.size === 0) return;
    for (const sub of [...set]) {
      const env = sub.reassembler.push(raw);
      if (!env || env.sessionId !== sub.sessionId) continue;
      await sub.handler(env);
    }
  };

  const bus: ControlNotebookBus = {
    async sendCtrl(machineId, cmd, sendOpts) {
      const subject = B.machineNotebookCtrlSubject(machineId);
      const replySubject = B.machineNotebookCtrlReplySubject(machineId);
      const frames = splitNotebookWireFrames(cmd, { maxMessageBytes: NOTEBOOK_MAX_CTRL_BYTES });
      if (sendOpts?.signal?.aborted) {
        throw new ThermiteError("SERVICE_UNAVAILABLE", "Notebook control command aborted.");
      }
      const timeoutMs = sendOpts?.timeoutMs ?? NOTEBOOK_CTRL_DEFAULT_TIMEOUT_MS;
      const pendingKey = `${machineId}:${cmd.reqId}`;
      const replyPromise = new Promise<NotebookCtrlReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          ctrlPending.delete(pendingKey);
          cleanup();
          reject(
            new ThermiteError(
              "SERVICE_UNAVAILABLE",
              `Notebook control command "${cmd.type}" timed out on "${machineId}".`,
              { code: "TIMEOUT" },
            ),
          );
        }, timeoutMs);
        timer.unref?.();
        const onAbort = () => {
          ctrlPending.delete(pendingKey);
          cleanup();
          reject(new ThermiteError("SERVICE_UNAVAILABLE", "Notebook control command aborted."));
        };
        const cleanup = () => {
          clearTimeout(timer);
          sendOpts?.signal?.removeEventListener("abort", onAbort);
        };
        sendOpts?.signal?.addEventListener("abort", onAbort, { once: true });
        ctrlPending.set(pendingKey, { resolve, reject, cleanup });
      });

      const runner = runners.get(machineId);
      for (const frame of frames) onWireFrame?.(subject, frame);
      if (runner?.onCtrl) {
        const runnerReassembler = createNotebookFrameReassembler<NotebookCtrlCommand>({
          maxMessageBytes: NOTEBOOK_MAX_CTRL_BYTES,
          now,
          onDrop,
        });
        let decoded: NotebookCtrlCommand | null = null;
        for (const frame of frames) {
          decoded = runnerReassembler.push(frame);
        }
        if (decoded) {
          void Promise.resolve(runner.onCtrl(decoded))
            .then((reply) => {
              const replyFrames = splitNotebookWireFrames(reply);
              for (const rf of replyFrames) {
                onWireFrame?.(replySubject, rf);
                deliverCtrlReplyRaw(machineId, rf);
              }
            })
            .catch((err) => {
              const errReply: NotebookCtrlReply = {
                reqId: decoded.reqId,
                ok: false,
                machineId,
                errorCode: "INTERNAL",
                error: err instanceof Error ? err.message : String(err),
              };
              const replyFrames = splitNotebookWireFrames(errReply);
              for (const rf of replyFrames) {
                onWireFrame?.(replySubject, rf);
                deliverCtrlReplyRaw(machineId, rf);
              }
            });
        }
      }
      return replyPromise;
    },
    async sendIn(machineId, sessionId, envelope) {
      const subject = B.machineNotebookInSubject(machineId, sessionId);
      const frames = splitNotebookWireFrames(envelope, { maxMessageBytes: NOTEBOOK_MAX_IN_BYTES });
      const runner = runners.get(machineId);
      const reassemblerKey = subject;
      let runnerReassembler = runnerInReassemblers.get(reassemblerKey);
      if (!runnerReassembler) {
        runnerReassembler = createNotebookFrameReassembler<NotebookIoEnvelope>({
          maxMessageBytes: NOTEBOOK_MAX_IN_BYTES,
          now,
          onDrop,
        });
        runnerInReassemblers.set(reassemblerKey, runnerReassembler);
      }
      for (const frame of frames) {
        onWireFrame?.(subject, frame);
        if (!runner?.onIn) continue;
        const decoded = runnerReassembler.push(frame);
        if (decoded) await runner.onIn(sessionId, decoded);
      }
    },
    async subscribeOut(machineId, sessionId, handler) {
      const subject = outKey(machineId, sessionId);
      const entry = {
        sessionId,
        reassembler: createNotebookFrameReassembler<NotebookIoEnvelope>({ now, onDrop }),
        handler,
      };
      let set = outSubs.get(subject);
      if (!set) {
        set = new Set();
        outSubs.set(subject, set);
      }
      set.add(entry);
      return {
        unsubscribe() {
          entry.reassembler.clear();
          const cur = outSubs.get(subject);
          if (!cur) return;
          cur.delete(entry);
          if (cur.size === 0) outSubs.delete(subject);
        },
      };
    },
  };

  return {
    bus,
    registerRunner(machineId, handlers) {
      const id = B.assertSubjectToken(machineId, "machineId");
      runners.set(id, handlers);
      return {
        unsubscribe() {
          if (runners.get(id) === handlers) runners.delete(id);
        },
      };
    },
    async publishOut(machineId, sessionId, env) {
      const frames = splitNotebookWireFrames(env, { maxMessageBytes: NOTEBOOK_MAX_MESSAGE_BYTES });
      for (const frame of frames) {
        await publishRawOut(machineId, sessionId, frame);
      }
    },
    publishRawOut,
    close() {
      for (const [key, waiter] of ctrlPending) {
        ctrlPending.delete(key);
        waiter.cleanup();
        waiter.reject(new ThermiteError("SERVICE_UNAVAILABLE", "Notebook bus closed."));
      }
      for (const set of outSubs.values()) {
        for (const sub of set) sub.reassembler.clear();
      }
      outSubs.clear();
      for (const r of runnerInReassemblers.values()) r.clear();
      runnerInReassemblers.clear();
      for (const r of ctrlReplyReassemblers.values()) r.clear();
      ctrlReplyReassemblers.clear();
      runners.clear();
    },
  };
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

export const DEFAULT_LIVE_COALESCE_MS = 35;
export const MAX_COALESCED_LIVE_BYTES = 32 * 1024;

export type LivePublishCoalescerOptions = R<{
  coalesceMs?: number;
  maxBufferedBytes?: number;
  onError?: (err: unknown) => void;
  shouldFlushOnClose?: () => boolean;
}>;

export type LivePublishCoalescer = R<{
  publish(subject: string, payload: unknown): Promise<void>;
  flush(subject?: string, sessionId?: string | null): Promise<void>;
  close(): Promise<void>;
  pendingCount(): number;
}>;

type CoalesceField = "delta" | "data" | "text" | "chunk";
type ClassifiedLiveDelta = R<{
  key: string;
  subject: string;
  sessionId: string | null;
  field: CoalesceField;
  text: string;
  payload: Record<string, unknown>;
}>;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function classifyCoalesceableLivePayload(
  subject: string,
  payload: unknown,
): ClassifiedLiveDelta | null {
  if (!isPlainRecord(payload)) return null;
  const sessionId =
    typeof payload.sessionId === "string" && payload.sessionId.length > 0
      ? payload.sessionId
      : null;
  if (
    (payload.type === "text_delta" || payload.type === "reasoning_delta") &&
    typeof payload.delta === "string"
  ) {
    return {
      key: `${subject}\0${sessionId ?? ""}\0${payload.type}`,
      subject,
      sessionId,
      field: "delta",
      text: payload.delta,
      payload,
    };
  }
  if (subject.endsWith(".live.job")) {
    const evType = typeof payload.type === "string" ? payload.type : "";
    if (evType.includes(".")) return null;
    const field: CoalesceField | null =
      typeof payload.data === "string"
        ? "data"
        : typeof payload.text === "string"
          ? "text"
          : typeof payload.chunk === "string"
            ? "chunk"
            : null;
    if (!field) return null;
    const jobId = typeof payload.jobId === "string" ? payload.jobId : "";
    const stream = typeof payload.stream === "string" ? payload.stream : "";
    const stepId = typeof payload.stepId === "string" ? payload.stepId : "";
    return {
      key: `${subject}\0job:${jobId}:${stream}:${stepId}`,
      subject,
      sessionId,
      field,
      text: payload[field] as string,
      payload,
    };
  }
  return null;
}

/**
 * Coalesces adjacent high-frequency agent delta (`text_delta`/`reasoning_delta`) and noisy `.live.job`
 * stdout/stderr chunks per `(subject, sessionId, type)` over a short cadence (~35 ms) while
 * flushing immediately on any non-delta event, turn boundary, size cap, or bus close.
 */
export function createLivePublishCoalescer(
  publishRaw: (subject: string, payload: unknown) => Promise<void>,
  opts?: LivePublishCoalescerOptions,
): LivePublishCoalescer {
  const coalesceMs = Math.max(0, Math.trunc(opts?.coalesceMs ?? DEFAULT_LIVE_COALESCE_MS));
  const maxBufferedBytes = Math.max(
    1024,
    Math.trunc(opts?.maxBufferedBytes ?? MAX_COALESCED_LIVE_BYTES),
  );
  const onError = opts?.onError;
  const shouldFlushOnClose = opts?.shouldFlushOnClose;

  type PendingEntry = {
    key: string;
    subject: string;
    sessionId: string | null;
    field: CoalesceField;
    payload: Record<string, unknown>;
    textBytes: number;
    timer: ReturnType<typeof setTimeout> | null;
  };

  const pending = new Map<string, PendingEntry>();
  const inFlightBySubject = new Map<string, Promise<void>>();
  const allInFlight = new Set<Promise<void>>();
  let closed = false;

  const enqueueRaw = (subject: string, payload: unknown): Promise<void> => {
    const prev = inFlightBySubject.get(subject) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => publishRaw(subject, payload));
    const tracked = run.then(
      () => {
        allInFlight.delete(tracked);
        if (inFlightBySubject.get(subject) === tracked) inFlightBySubject.delete(subject);
      },
      (err) => {
        allInFlight.delete(tracked);
        if (inFlightBySubject.get(subject) === tracked) inFlightBySubject.delete(subject);
        onError?.(err);
      },
    );
    inFlightBySubject.set(subject, tracked);
    allInFlight.add(tracked);
    return run;
  };

  const flushEntry = (entry: PendingEntry): Promise<void> => {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (pending.get(entry.key) === entry) {
      pending.delete(entry.key);
    }
    const p = enqueueRaw(entry.subject, entry.payload);
    // Swallow rejection on fire-and-forget callers; errors are already forwarded to `onError` via `tracked`.
    return p.catch(() => undefined);
  };

  const flushMatching = (
    subject?: string,
    sessionId?: string | null,
    excludeKey?: string,
  ): Promise<void>[] => {
    const flushed: Promise<void>[] = [];
    for (const entry of [...pending.values()]) {
      if (excludeKey && entry.key === excludeKey) continue;
      if (subject !== undefined && entry.subject !== subject) continue;
      if (
        sessionId !== undefined &&
        sessionId !== null &&
        entry.sessionId !== null &&
        entry.sessionId !== sessionId
      ) {
        continue;
      }
      flushed.push(flushEntry(entry));
    }
    return flushed;
  };

  return {
    publish(subject, payload) {
      if (closed) return publishRaw(subject, payload);
      if (coalesceMs <= 0) return enqueueRaw(subject, payload);

      const classified = classifyCoalesceableLivePayload(subject, payload);
      if (!classified) {
        const sessionId =
          isPlainRecord(payload) &&
          typeof payload.sessionId === "string" &&
          payload.sessionId.length > 0
            ? payload.sessionId
            : null;
        void Promise.all(flushMatching(subject, sessionId === null ? undefined : sessionId));
        return enqueueRaw(subject, payload);
      }

      // Preserve ordering within the same (subject, sessionId) when switching e.g. reasoning -> text.
      void Promise.all(
        flushMatching(
          subject,
          classified.sessionId === null ? undefined : classified.sessionId,
          classified.key,
        ),
      );

      const existing = pending.get(classified.key);
      if (existing) {
        const prevText = existing.payload[existing.field];
        const mergedText = `${typeof prevText === "string" ? prevText : ""}${classified.text}`;
        existing.payload = {
          ...existing.payload,
          ...classified.payload,
          [existing.field]: mergedText,
        };
        existing.textBytes += Buffer.byteLength(classified.text, "utf8");
        if (existing.textBytes >= maxBufferedBytes) {
          void flushEntry(existing);
        }
        return Promise.resolve();
      }

      const textBytes = Buffer.byteLength(classified.text, "utf8");
      if (textBytes >= maxBufferedBytes) {
        void enqueueRaw(subject, classified.payload).catch(() => undefined);
        return Promise.resolve();
      }

      const entry: PendingEntry = {
        key: classified.key,
        subject: classified.subject,
        sessionId: classified.sessionId,
        field: classified.field,
        payload: { ...classified.payload },
        textBytes,
        timer: null,
      };
      entry.timer = setTimeout(() => {
        void flushEntry(entry);
      }, coalesceMs);
      entry.timer.unref?.();
      pending.set(entry.key, entry);
      return Promise.resolve();
    },

    async flush(subject, sessionId) {
      const triggered = flushMatching(subject, sessionId);
      const waitList: Promise<unknown>[] = [...triggered];
      if (subject !== undefined) {
        const inflight = inFlightBySubject.get(subject);
        if (inflight) waitList.push(inflight);
      } else {
        waitList.push(...allInFlight);
      }
      await Promise.allSettled(waitList);
    },

    async close() {
      closed = true;
      const shouldFlush = shouldFlushOnClose ? shouldFlushOnClose() : true;
      if (shouldFlush) {
        await Promise.all(flushMatching());
      } else {
        for (const entry of pending.values()) {
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
            entry.timer = null;
          }
        }
        pending.clear();
      }
      if (allInFlight.size > 0) {
        await Promise.allSettled([...allInFlight]);
      }
    },

    pendingCount: () => pending.size,
  };
}

export async function createNatsControlBus(opts: NatsControlBusOptions): Promise<ControlBus> {
  const nc = await connect(buildConnOpts(opts, opts.controlSeed, "control"));
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  let sysNc: NatsConnection | null = null;
  const subs = new Set<Subscription>();
  const iters = new Set<ConsumerMessages>();
  const reportErr = (err: unknown) => opts.onError?.(err);
  const liveCoalescer = createLivePublishCoalescer(
    async (subject, payload) => {
      await js.publish(subject, enc.encode(JSON.stringify(payload)));
    },
    {
      coalesceMs: opts.liveCoalesceMs ?? DEFAULT_LIVE_COALESCE_MS,
      onError: reportErr,
      shouldFlushOnClose: () => !nc.isClosed(),
    },
  );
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

  const nbCtrlPending = new Map<
    string,
    {
      resolve: (reply: NotebookCtrlReply) => void;
      reject: (err: unknown) => void;
      cleanup: () => void;
    }
  >();
  const nbCtrlReplyReassemblers = new Map<string, NotebookFrameReassembler<NotebookCtrlReply>>();
  let nbCtrlReplySubReady: Promise<void> | null = null;

  const ensureNbCtrlReplySub = (): Promise<void> => {
    if (!nbCtrlReplySubReady) {
      nbCtrlReplySubReady = (async () => {
        trackSub(nc.subscribe("t.machine.*.nb.ctrl.reply"), async (subject, data) => {
          const parts = subject.split(".");
          const machineId = parts[2];
          if (!machineId) return;
          let reassembler = nbCtrlReplyReassemblers.get(machineId);
          if (!reassembler) {
            reassembler = createNotebookFrameReassembler<NotebookCtrlReply>({
              onDrop: (reason, transferId) =>
                reportErr(
                  new Error(
                    `Notebook ctrl.reply frame dropped for "${machineId}": ${reason}${transferId ? ` (${transferId})` : ""}`,
                  ),
                ),
            });
            nbCtrlReplyReassemblers.set(machineId, reassembler);
          }
          const reply = reassembler.push(data);
          if (!reply || typeof reply.reqId !== "string") return;
          const key = `${machineId}:${reply.reqId}`;
          const waiter = nbCtrlPending.get(key);
          if (!waiter) return;
          nbCtrlPending.delete(key);
          waiter.cleanup();
          waiter.resolve(reply);
        });
        await nc.flush();
      })().catch((err) => {
        nbCtrlReplySubReady = null;
        throw err;
      });
    }
    return nbCtrlReplySubReady;
  };

  const notebookBus: ControlNotebookBus = {
    async sendCtrl(machineId, cmd, sendOpts) {
      const subject = B.machineNotebookCtrlSubject(machineId);
      const frames = splitNotebookWireFrames(cmd, { maxMessageBytes: NOTEBOOK_MAX_CTRL_BYTES });
      if (sendOpts?.signal?.aborted) {
        throw new ThermiteError("SERVICE_UNAVAILABLE", "Notebook control command aborted.");
      }
      await ensureNbCtrlReplySub();
      const timeoutMs = sendOpts?.timeoutMs ?? NOTEBOOK_CTRL_DEFAULT_TIMEOUT_MS;
      const pendingKey = `${machineId}:${cmd.reqId}`;
      const replyPromise = new Promise<NotebookCtrlReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          nbCtrlPending.delete(pendingKey);
          cleanup();
          reject(
            new ThermiteError(
              "SERVICE_UNAVAILABLE",
              `Notebook control command "${cmd.type}" timed out on "${machineId}".`,
              { code: "TIMEOUT" },
            ),
          );
        }, timeoutMs);
        timer.unref?.();
        const onAbort = () => {
          nbCtrlPending.delete(pendingKey);
          cleanup();
          reject(new ThermiteError("SERVICE_UNAVAILABLE", "Notebook control command aborted."));
        };
        const cleanup = () => {
          clearTimeout(timer);
          sendOpts?.signal?.removeEventListener("abort", onAbort);
        };
        sendOpts?.signal?.addEventListener("abort", onAbort, { once: true });
        nbCtrlPending.set(pendingKey, { resolve, reject, cleanup });
      });
      for (const frame of frames) {
        nc.publish(subject, frame);
      }
      return replyPromise;
    },
    async sendIn(machineId, sessionId, envelope) {
      const subject = B.machineNotebookInSubject(machineId, sessionId);
      const frames = splitNotebookWireFrames(envelope, { maxMessageBytes: NOTEBOOK_MAX_IN_BYTES });
      for (const frame of frames) {
        nc.publish(subject, frame);
      }
    },
    async subscribeOut(machineId, sessionId, handler) {
      const subject = B.machineNotebookOutSubject(machineId, sessionId);
      const reassembler = createNotebookFrameReassembler<NotebookIoEnvelope>({
        onDrop: (reason, transferId) =>
          reportErr(
            new Error(
              `Notebook out frame dropped for "${machineId}/${sessionId}": ${reason}${transferId ? ` (${transferId})` : ""}`,
            ),
          ),
      });
      const handle = trackSub(nc.subscribe(subject), async (_subj, data) => {
        const env = reassembler.push(data);
        if (!env || env.sessionId !== sessionId) return;
        await handler(env);
      });
      return {
        unsubscribe() {
          reassembler.clear();
          handle.unsubscribe();
        },
      };
    },
  };

  const bus: ControlBus = {
    natsAdmin,
    notebookBus,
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
      await liveCoalescer.publish(subject, payload);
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
      await liveCoalescer.close();
      for (const [key, waiter] of nbCtrlPending) {
        nbCtrlPending.delete(key);
        waiter.cleanup();
        waiter.reject(new ThermiteError("SERVICE_UNAVAILABLE", "Control bus closed."));
      }
      for (const r of nbCtrlReplyReassemblers.values()) r.clear();
      nbCtrlReplyReassemblers.clear();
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
