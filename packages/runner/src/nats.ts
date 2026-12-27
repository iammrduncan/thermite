import { type Consumer, type ConsumerMessages, jetstream } from "@nats-io/jetstream";
import type * as NC from "@nats-io/nats-core";
import { nkeyAuthenticator, wsconnect } from "@nats-io/nats-core";
import { fromSeed } from "@nats-io/nkeys";
import { connect, type NodeConnectionOptions } from "@nats-io/transport-node";
import * as Bus from "@thermite/core/bus";
import type * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import WsWebSocket from "ws";
import {
  createNotebookChunkReassembler,
  encodeNotebookFrames,
  NOTEBOOK_MAX_MESSAGE_BYTES,
  NOTEBOOK_MAX_NATS_FRAME_BYTES,
} from "./notebooks/chunker.ts";
import type {
  NotebookCtrlCommand,
  NotebookCtrlReply,
  NotebookIoEnvelope,
} from "./notebooks/types.ts";
import { normalizeRunnerVersion, RUNNER_VERSION } from "./version.ts";

export const DEFAULT_RUNNER_PING_INTERVAL_MS = 10_000;
export const DEFAULT_RUNNER_MAX_PING_OUT = 2;
export const DEFAULT_RUNNER_RECONNECT_WAIT_MS = 1_000;
export const DEFAULT_RUNNER_MAX_RECONNECT_DELAY_MS = 10_000;
export const DEFAULT_RUNNER_MAX_RECONNECT_ATTEMPTS = -1;

type R<T> = Readonly<T>;
type Limits = R<{
  cpuCores?: number;
  cpusetCpus?: string;
  memoryMb?: number;
  diskMb?: number;
  maxProcs?: number;
  gpuCount?: number;
  gpuMemoryMb?: number;
}>;
export type RunnerTransport = "tls" | "wss" | "memory";
type Unsub = (() => void | Promise<void>) | { unsubscribe(): void | Promise<void> };
export type RunnerUnsubscribe = Unsub;
export type RunnerJobRuntimeMount = R<{
  artifact: string;
  target: string;
  env?: string;
  optional?: boolean;
  provider?: string;
  source?: string;
  revision?: string;
  files?: readonly string[];
  digest?: string;
}>;
export type RunnerJobRuntimeBuildCache = R<{
  enabled?: boolean;
  paths?: readonly string[];
  env?: R<Record<string, string>>;
  maxGb?: number;
}>;
export type RunnerJobRuntimeSpec = R<{
  image?: string;
  dockerfile?: string;
  dockerfileBytes?: string;
  context?: string;
  buildArgs?: R<Record<string, string>>;
  tmpfsMb?: number;
  tmpfsExec?: boolean;
  maxProcs?: number;
  prepareTimeoutMs?: number;
  mounts?: readonly RunnerJobRuntimeMount[];
  buildCache?: RunnerJobRuntimeBuildCache;
  env?: R<Record<string, string>>;
  hostEnvAllowlist?: readonly string[];
  artifactPrepToken?: string;
  controlUrl?: string;
}>;
type J1 = {
  machineId?: string;
  repoUrl?: string;
  jobToken?: string;
  controlUrl?: string;
  artifactUploadUrl?: string;
  limits?: Limits;
};
type J2 = {
  command?: readonly string[];
  env?: R<Record<string, string>>;
  runtime?: RunnerJobRuntimeSpec;
  steps?: readonly M.JobStepSpec[];
  maxCacheGb?: number;
  pruneAll?: boolean;
  pruneScope?: "images" | "artifacts" | "build_cache" | "all";
  pruneRunId?: string;
  artifactOp?: P.MachineArtifactOpSpec;
  selfTestNonce?: string;
};
export type RunnerJobDispatch = M.JobSpec & R<J1 & J2>;
type PJ = { readonly job: RunnerJobDispatch; readonly msgId?: string };
export type PulledJob = PJ & {
  ack(): Promise<void>;
  nak?(delayMs?: number): Promise<void>;
  working?(): void | Promise<void>;
};
type R1 = { jobId: string; runId?: string; machineId: string; outcome: M.JobOutcome };
type R2 = {
  exitCode?: number | null;
  signal?: string | null;
  errorHash?: string;
  error?: string;
  errorCode?: string;
};
type R3 = {
  metrics?: M.MetricSamples;
  artifactsDigest?: string;
  uploadedArtifacts?: readonly M.UploadedAttemptArtifact[];
  artifactWarnings?: readonly string[];
  hiddenFeedbackCategory?: string;
  finishedAt?: number;
  runtimeImageDigest?: string;
  runtimeCacheHit?: boolean;
  stepResults?: readonly M.JobStepResult[];
  cacheReclaimedBytes?: number;
  devices?: readonly M.DeviceInfo[];
  deviceProbes?: readonly M.MachineDeviceProbe[];
  runtimeCapabilities?: M.MachineRuntimeCapabilities;
  artifacts?: readonly M.MachineArtifactInfo[];
  artifactOpData?: R<Record<string, unknown>>;
  selfTestNonce?: string;
  runnerVersion?: string;
};
export type RunnerJobResult = R<R1 & R2 & R3>;
type C1 = { jobId: string; machineId: string; stream: "stdout" | "stderr"; data: string };
export type RunnerLiveChunk = R<
  C1 & { atMs: number; seq: number; stepId?: string; executionRole?: M.ExecutionRole }
>;
type H1 = { machineId: string; devices: readonly M.DeviceTelemetry[]; at: number };
type H2 = {
  activeJobs: readonly string[];
  bootId?: string;
  runnerVersion?: string;
  transport?: string;
  deviceProbes?: readonly M.MachineDeviceProbe[];
  runtimeCapabilities?: M.MachineRuntimeCapabilities;
  artifacts?: readonly M.MachineArtifactInfo[];
};
export type RunnerHeartbeat = R<H1 & H2>;
export type RunnerCancelMessage = R<{ jobId: string; reason?: string }>;
type CancelFn = (msg: RunnerCancelMessage) => void | Promise<void>;
type T1 = { transportLabel: string; wsFactory?: NC.WsSocketFactory; natsUrlOverride?: string };
type T2 = { loopbackControlUrl?: string; forceControlGitProxy?: boolean; close(): Promise<void> };
export type ActiveRunnerTransport = R<T1 & T2>;
type TF1 = R<{
  controlUrl: string;
  machineId?: string;
  config?: Record<string, unknown>;
  signal?: AbortSignal;
}>;
export type RunnerTransportFactory = (opts: TF1) => Promise<ActiveRunnerTransport>;
export type RunnerNotebookBus = R<{
  subscribeCtrl(fn: (cmd: NotebookCtrlCommand) => void | Promise<void>): Promise<RunnerUnsubscribe>;
  publishCtrlReply(reply: NotebookCtrlReply): Promise<void>;
  subscribeIn(
    sessionId: string,
    fn: (envelope: NotebookIoEnvelope) => void | Promise<void>,
  ): Promise<RunnerUnsubscribe>;
  publishOut(sessionId: string, envelope: NotebookIoEnvelope): Promise<void>;
}>;
export type RunnerBus = {
  readonly transport: RunnerTransport;
  readonly notebookBus?: RunnerNotebookBus;
  pullJob(timeoutMs?: number): Promise<PulledJob | null>;
  pullCtrlJob?(timeoutMs?: number): Promise<PulledJob | null>;
  publishJobResult(result: RunnerJobResult, msgId?: string): Promise<unknown>;
  publishLive(jobId: string, chunk: RunnerLiveChunk): Promise<void>;
  publishHeartbeat(hb: RunnerHeartbeat): Promise<void>;
  subscribeCancel(fn: CancelFn): Promise<RunnerUnsubscribe>;
  close(): Promise<void>;
};
type N1 = { machineId: string; natsUrl: string; wsFallbackUrl?: string; seed: string };
type N2 = { caPem?: string; preferWs?: boolean; connectTimeoutMs?: number; controlUrl?: string };
type TlsFn = (opts: NodeConnectionOptions) => Promise<NC.NatsConnection>;
type WsFn = (opts: NC.WsConnectionOptions) => Promise<NC.NatsConnection>;
type N3 = { onError?: (e: unknown, c: string) => void; tlsConnect?: TlsFn; wsConnect?: WsFn };
type N4 = { transportFactory?: RunnerTransportFactory; wsFactory?: NC.WsSocketFactory };
type N5 = {
  transportLabel?: string;
  transportConfig?: Record<string, unknown>;
  runnerVersion?: string;
  signal?: AbortSignal;
};
type N6 = {
  pingIntervalMs?: number;
  maxPingOut?: number;
  reconnectTimeWaitMs?: number;
  maxReconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  onReconnect?: () => void | Promise<void>;
};
export type NatsRunnerBusOptions = R<N1 & N2 & N3 & N4 & N5 & N6>;

const [enc, dec] = [new TextEncoder(), new TextDecoder()];
const encodeJson = (data: unknown, max?: number) => {
  const b = enc.encode(JSON.stringify(data));
  if (max !== undefined && b.byteLength > max) throw new Error(`Payload ${b.byteLength} > ${max}`);
  return b;
};

export function clampPullExpiresMs(timeoutMs = 1_000): number {
  return Math.max(1_000, Math.round(Number.isFinite(timeoutMs) ? timeoutMs : 1_000));
}

export async function createNatsRunnerBus(opts: NatsRunnerBusOptions): Promise<RunnerBus> {
  const seedBytes = enc.encode(opts.seed.trim());
  fromSeed(seedBytes);
  const mid = opts.machineId;
  const defaultRunnerVersion = normalizeRunnerVersion(opts.runnerVersion) ?? RUNNER_VERSION;
  const auth = nkeyAuthenticator(seedBytes);
  const connectTimeoutMs = Math.max(50, Math.round(opts.connectTimeoutMs ?? 3_000));
  const reconnectBaseMs = Math.max(
    10,
    Math.round(opts.reconnectTimeWaitMs ?? DEFAULT_RUNNER_RECONNECT_WAIT_MS),
  );
  const reconnectMaxMs = Math.max(
    reconnectBaseMs,
    Math.round(opts.maxReconnectDelayMs ?? DEFAULT_RUNNER_MAX_RECONNECT_DELAY_MS),
  );
  const pingInterval = Math.max(
    50,
    Math.round(opts.pingIntervalMs ?? DEFAULT_RUNNER_PING_INTERVAL_MS),
  );
  const maxPingOut = Math.max(1, Math.round(opts.maxPingOut ?? DEFAULT_RUNNER_MAX_PING_OUT));
  const maxReconnectAttempts = opts.maxReconnectAttempts ?? DEFAULT_RUNNER_MAX_RECONNECT_ATTEMPTS;

  let reconnectAttempts = 0;
  const computeReconnectDelayMs = (attempt: number): number => {
    const raw = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.min(Math.max(0, attempt), 6));
    const jitter = Math.floor(Math.random() * Math.max(1, Math.round(raw * 0.2)));
    return Math.min(reconnectMaxMs, raw + jitter);
  };

  const base = {
    name: `runner:${mid}`,
    authenticator: auth,
    inboxPrefix: `_INBOX.m.${mid}`,
    timeout: connectTimeoutMs,
    reconnect: true,
    maxReconnectAttempts,
    reconnectTimeWait: reconnectBaseMs,
    reconnectDelayHandler: () => computeReconnectDelayMs(reconnectAttempts),
    pingInterval,
    maxPingOut,
    ignoreAuthErrorAbort: true,
  };
  const active = opts.transportFactory
    ? await opts.transportFactory({
        controlUrl: opts.controlUrl ?? opts.wsFallbackUrl ?? opts.natsUrl,
        machineId: mid,
        ...(opts.transportConfig ? { config: opts.transportConfig } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      })
    : undefined;
  const natsUrl = active?.natsUrlOverride ?? opts.natsUrl;
  const [customWs, tLabel] = [
    opts.wsFactory ?? active?.wsFactory,
    opts.transportLabel ?? active?.transportLabel,
  ];
  const tls = opts.caPem ? { ca: opts.caPem } : natsUrl.startsWith("tls://") ? {} : undefined;
  const tryTls = () =>
    (opts.tlsConnect ?? connect)({ ...base, servers: [natsUrl], ...(tls ? { tls } : {}) });
  const tryWs = (url: string, factory?: NC.WsSocketFactory) => {
    const wsOpts: WsWebSocket.ClientOptions = {
      handshakeTimeout: connectTimeoutMs,
      ...(opts.caPem ? { ca: opts.caPem } : {}),
    };
    // Safety: `ws` implements the DOM WebSocket surface (`binaryType`, `on*`, `send`, `close`) expected by `@nats-io/nats-core`.
    const inner: NC.WsSocketFactory =
      factory ??
      (async (u) => {
        const sock = new WsWebSocket(u, wsOpts);
        // Guard against uncaught EventEmitter 'error' crashes if WsTransport._cleanup()
        // detaches sock.onerror while ws is still aborting a CONNECTING handshake.
        sock.on("error", () => {});
        return { socket: sock as unknown as globalThis.WebSocket };
      });
    let factoryErr: unknown;
    const wsFactory: NC.WsSocketFactory = async (u, o) => {
      factoryErr = undefined;
      try {
        return await inner(u, o);
      } catch (err) {
        factoryErr = err;
        // Prevent @nats-io/nats-core WsTransport.close() deadlock when wsFactory rejects before socket assignment.
        const dead = {
          url: u,
          binaryType: "arraybuffer",
          bufferedAmount: 0,
          send() {},
          close() {},
          set onerror(fn: ((e: { message: string }) => void) | null) {
            if (fn) queueMicrotask(() => fn({ message: "wsFactory failed" }));
          },
        };
        return { socket: dead as unknown as globalThis.WebSocket };
      }
    };
    return (opts.wsConnect ?? wsconnect)({ ...base, servers: [url], wsFactory }).catch((err) => {
      throw factoryErr ?? err;
    });
  };
  const wsUrl =
    opts.wsFallbackUrl ?? (natsUrl.startsWith("ws") ? natsUrl : "wss://thermite.local/nats");
  const dial = async (): Promise<[NC.NatsConnection, "tls" | "wss"]> => {
    if (customWs) return [await tryWs(wsUrl, customWs), "wss"];
    if (opts.preferWs && opts.wsFallbackUrl) return [await tryWs(opts.wsFallbackUrl), "wss"];
    return tryTls()
      .then((c): [NC.NatsConnection, "tls"] => [c, "tls"])
      .catch(async (err) => {
        if (!opts.wsFallbackUrl) throw err;
        return [await tryWs(opts.wsFallbackUrl), "wss"];
      });
  };
  const [initialNc, initialTransport] = await dial().catch(async (err) => {
    await active?.close().catch(() => {});
    throw err;
  });

  let nc: NC.NatsConnection = initialNc;
  let js = jetstream(initialNc);
  let currentTransport: "tls" | "wss" = initialTransport;
  let connected = true;
  let closing = false;
  let consumer: Consumer | null = null;
  let ctrlConsumer: Consumer | null = null;
  let lastHeartbeat: RunnerHeartbeat | null = null;
  let redialPromise: Promise<void> | null = null;
  let cancelRedialSleep: (() => void) | null = null;
  let closePromise: Promise<void> | null = null;

  type CancelRegistration = {
    handler: CancelFn;
    sub: NC.Subscription | null;
    active: boolean;
  };
  type NotebookCtrlRegistration = {
    handler: (cmd: NotebookCtrlCommand) => void | Promise<void>;
    sub: NC.Subscription | null;
    active: boolean;
  };
  type NotebookInRegistration = {
    sessionId: string;
    handler: (envelope: NotebookIoEnvelope) => void | Promise<void>;
    sub: NC.Subscription | null;
    active: boolean;
  };
  const cancelRegs = new Set<CancelRegistration>();
  const nbCtrlRegs = new Set<NotebookCtrlRegistration>();
  const nbInRegs = new Set<NotebookInRegistration>();
  const nbReassembler = createNotebookChunkReassembler({
    maxMessageBytes: NOTEBOOK_MAX_MESSAGE_BYTES,
  });
  const activePulls = new Set<ConsumerMessages>();

  const buildHeartbeatPayload = (hb: RunnerHeartbeat): RunnerHeartbeat => {
    const hbVersion = normalizeRunnerVersion(hb.runnerVersion) ?? defaultRunnerVersion;
    return {
      ...hb,
      runnerVersion: hbVersion,
      ...(!hb.transport && tLabel ? { transport: tLabel } : {}),
    };
  };

  const abortActivePulls = (reason: string) => {
    consumer = null;
    ctrlConsumer = null;
    for (const iter of [...activePulls]) {
      activePulls.delete(iter);
      iter.stop(new Error(reason));
    }
  };

  const attachCancelReg = (reg: CancelRegistration, conn: NC.NatsConnection) => {
    if (!reg.active || closing) return;
    if (reg.sub) {
      reg.sub.unsubscribe();
      reg.sub = null;
    }
    const sub = conn.subscribe(Bus.machineCancelSubject(mid));
    reg.sub = sub;
    void (async () => {
      for await (const msg of sub) {
        if (!reg.active || closing) break;
        try {
          await reg.handler(JSON.parse(dec.decode(msg.data)) as RunnerCancelMessage);
        } catch (err) {
          opts.onError?.(err, "cancel");
        }
      }
    })().catch((err) => {
      if (!closing) opts.onError?.(err, "cancel");
    });
  };

  const attachNotebookCtrlReg = (reg: NotebookCtrlRegistration, conn: NC.NatsConnection) => {
    if (!reg.active || closing) return;
    if (reg.sub) {
      reg.sub.unsubscribe();
      reg.sub = null;
    }
    const sub = conn.subscribe(Bus.machineNotebookCtrlSubject(mid));
    reg.sub = sub;
    void (async () => {
      for await (const msg of sub) {
        if (!reg.active || closing) break;
        try {
          const assembled = nbReassembler.push(msg.data, "__ctrl__");
          if (assembled.status !== "complete") continue;
          const cmd = JSON.parse(dec.decode(assembled.payload)) as NotebookCtrlCommand;
          await reg.handler(cmd);
        } catch (err) {
          opts.onError?.(err, "nb_ctrl");
        }
      }
    })().catch((err) => {
      if (!closing) opts.onError?.(err, "nb_ctrl");
    });
  };

  const attachNotebookInReg = (reg: NotebookInRegistration, conn: NC.NatsConnection) => {
    if (!reg.active || closing) return;
    if (reg.sub) {
      reg.sub.unsubscribe();
      reg.sub = null;
    }
    const sub = conn.subscribe(Bus.machineNotebookInSubject(mid, reg.sessionId));
    reg.sub = sub;
    void (async () => {
      for await (const msg of sub) {
        if (!reg.active || closing) break;
        try {
          const assembled = nbReassembler.push(msg.data, reg.sessionId);
          if (assembled.status !== "complete") continue;
          const env = JSON.parse(dec.decode(assembled.payload)) as NotebookIoEnvelope;
          await reg.handler(env);
        } catch (err) {
          opts.onError?.(err, "nb_in");
        }
      }
    })().catch((err) => {
      if (!closing) opts.onError?.(err, "nb_in");
    });
  };

  const emitReconnectHeartbeat = (conn: NC.NatsConnection) => {
    if (closing || !connected || conn.isClosed()) return;
    if (lastHeartbeat) {
      try {
        conn.publish(
          Bus.machineHeartbeatSubject(mid),
          encodeJson(buildHeartbeatPayload({ ...lastHeartbeat, at: Date.now() })),
        );
      } catch (err) {
        opts.onError?.(err, "hb");
      }
    }
    if (opts.onReconnect) {
      void Promise.resolve(opts.onReconnect()).catch((err) => opts.onError?.(err, "reconnect"));
    }
  };

  const sleepRedial = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (closing) {
        resolve();
        return;
      }
      const done = () => {
        clearTimeout(timer);
        if (cancelRedialSleep === done) cancelRedialSleep = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      cancelRedialSleep = done;
    });

  const ensureRedialLoop = () => {
    if (closing || redialPromise) return;
    redialPromise = (async () => {
      let attempt = 0;
      while (!closing) {
        try {
          const [nextNc, nextTransport] = await dial();
          if (closing) {
            await nextNc.close().catch(() => {});
            return;
          }
          nc = nextNc;
          js = jetstream(nextNc);
          currentTransport = nextTransport;
          reconnectAttempts = 0;
          connected = true;
          consumer = null;
          ctrlConsumer = null;
          for (const reg of cancelRegs) attachCancelReg(reg, nextNc);
          for (const reg of nbCtrlRegs) attachNotebookCtrlReg(reg, nextNc);
          for (const reg of nbInRegs) attachNotebookInReg(reg, nextNc);
          attachConnectionLifecycle(nextNc);
          emitReconnectHeartbeat(nextNc);
          return;
        } catch (err) {
          if (closing) return;
          opts.onError?.(err, "nats");
          const waitMs = computeReconnectDelayMs(attempt);
          attempt += 1;
          await sleepRedial(waitMs);
        }
      }
    })().finally(() => {
      redialPromise = null;
    });
  };

  const attachConnectionLifecycle = (conn: NC.NatsConnection) => {
    if (typeof conn.status === "function") {
      void (async () => {
        try {
          for await (const s of conn.status()) {
            if (conn !== nc) break;
            if (s.type === "error") {
              opts.onError?.(s.error, "nats");
            } else if (s.type === "disconnect" || s.type === "staleConnection") {
              connected = false;
              abortActivePulls(`NATS ${s.type}`);
              if (!closing) {
                const msg =
                  s.type === "disconnect"
                    ? `disconnected from ${s.server}`
                    : "stale NATS connection";
                opts.onError?.(new Error(msg), "nats");
              }
            } else if (s.type === "reconnecting") {
              connected = false;
              reconnectAttempts += 1;
            } else if (s.type === "reconnect") {
              reconnectAttempts = 0;
              connected = true;
              consumer = null;
              ctrlConsumer = null;
              for (const reg of cancelRegs) {
                if (!reg.sub) attachCancelReg(reg, conn);
              }
              for (const reg of nbCtrlRegs) {
                if (!reg.sub) attachNotebookCtrlReg(reg, conn);
              }
              for (const reg of nbInRegs) {
                if (!reg.sub) attachNotebookInReg(reg, conn);
              }
              emitReconnectHeartbeat(conn);
            }
          }
        } catch {
          // status iterator closed
        }
      })();
    }
    if (typeof conn.closed === "function") {
      void conn
        .closed()
        .then((closeErr) => {
          if (closing || conn !== nc) return;
          connected = false;
          abortActivePulls("NATS connection closed");
          if (closeErr) opts.onError?.(closeErr, "nats");
          ensureRedialLoop();
        })
        .catch((err) => {
          if (closing || conn !== nc) return;
          connected = false;
          abortActivePulls("NATS connection closed");
          opts.onError?.(err, "nats");
          ensureRedialLoop();
        });
    }
  };

  attachConnectionLifecycle(nc);

  const assertConnected = () => {
    if (closing) throw new Error("NATS runner bus closed");
    if (!connected || nc.isClosed()) {
      if (nc.isClosed()) ensureRedialLoop();
      throw new Error("NATS runner bus disconnected; reconnecting");
    }
  };

  async function pullFromDurable(
    durableName: string,
    getCached: () => Consumer | null,
    setCached: (next: Consumer | null) => void,
    timeoutMs = 1_000,
  ): Promise<PulledJob | null> {
    if (closing) return null;
    if (!connected || nc.isClosed()) {
      setCached(null);
      if (nc.isClosed()) ensureRedialLoop();
      throw new Error("NATS runner bus disconnected; reconnecting");
    }
    const conn = nc;
    const expires = clampPullExpiresMs(timeoutMs);
    let msg: Awaited<ReturnType<Consumer["next"]>> = null;
    let iter: ConsumerMessages | null = null;
    try {
      let c = getCached();
      if (!c) {
        c = await js.consumers.get("JOBS", durableName);
        if (conn !== nc || closing || !connected || conn.isClosed()) {
          setCached(null);
          throw new Error("NATS runner bus disconnected; reconnecting");
        }
        setCached(c);
      }
      iter = await c.fetch({ max_messages: 1, expires });
      if (conn !== nc || closing || !connected || conn.isClosed()) {
        iter.stop();
        iter = null;
        setCached(null);
        throw new Error("NATS runner bus disconnected; reconnecting");
      }
      activePulls.add(iter);
      for await (const m of iter) {
        msg = m;
        break;
      }
    } catch (err) {
      setCached(null);
      throw err;
    } finally {
      if (iter) {
        activePulls.delete(iter);
        iter.stop();
      }
    }
    if (!msg) return null;
    const msgId = msg.headers?.get("Nats-Msg-Id") || undefined;
    return {
      job: JSON.parse(dec.decode(msg.data)) as RunnerJobDispatch,
      ...(msgId ? { msgId } : {}),
      ack: () => msg.ackAck().then(() => {}),
      nak: async (d?: number) => void msg.nak(d),
      working: () => void msg.working(),
    };
  }

  const notebookBus: RunnerNotebookBus = {
    async subscribeCtrl(handler) {
      const reg: NotebookCtrlRegistration = { handler, sub: null, active: true };
      nbCtrlRegs.add(reg);
      if (connected && !nc.isClosed() && !closing) {
        attachNotebookCtrlReg(reg, nc);
      }
      return {
        unsubscribe: () => {
          reg.active = false;
          nbCtrlRegs.delete(reg);
          reg.sub?.unsubscribe();
          reg.sub = null;
        },
      };
    },
    async publishCtrlReply(reply) {
      assertConnected();
      const subject = Bus.machineNotebookCtrlReplySubject(mid);
      const encoded = encodeNotebookFrames(JSON.stringify(reply), {
        maxFrameBytes: NOTEBOOK_MAX_NATS_FRAME_BYTES,
        maxMessageBytes: NOTEBOOK_MAX_MESSAGE_BYTES,
      });
      if (!encoded.ok) {
        const fallback: NotebookCtrlReply = {
          reqId: reply.reqId,
          ok: false,
          machineId: mid,
          ...(reply.sessionId ? { sessionId: reply.sessionId } : {}),
          errorCode: "INTERNAL",
          error: encoded.notice,
        };
        nc.publish(subject, encodeJson(fallback));
        return;
      }
      for (const frame of encoded.frames) {
        nc.publish(subject, frame);
      }
    },
    async subscribeIn(sessionId, handler) {
      Bus.assertSubjectToken(sessionId, "sessionId");
      const reg: NotebookInRegistration = { sessionId, handler, sub: null, active: true };
      nbInRegs.add(reg);
      if (connected && !nc.isClosed() && !closing) {
        attachNotebookInReg(reg, nc);
      }
      return {
        unsubscribe: () => {
          reg.active = false;
          nbInRegs.delete(reg);
          reg.sub?.unsubscribe();
          reg.sub = null;
          nbReassembler.clearSession(sessionId);
        },
      };
    },
    async publishOut(sessionId, envelope) {
      assertConnected();
      const subject = Bus.machineNotebookOutSubject(mid, sessionId);
      const encoded = encodeNotebookFrames(JSON.stringify(envelope), {
        maxFrameBytes: NOTEBOOK_MAX_NATS_FRAME_BYTES,
        maxMessageBytes: NOTEBOOK_MAX_MESSAGE_BYTES,
      });
      if (!encoded.ok) {
        const noticeFrame: NotebookIoEnvelope = {
          v: 1,
          kind: "jupyter",
          sessionId,
          channel: "iopub",
          header: {
            msg_type: "stream",
            session: sessionId,
          },
          parent_header: envelope.kind === "jupyter" ? envelope.parent_header : {},
          metadata: {},
          content: {
            name: "stderr",
            text: `\n${encoded.notice}\n`,
          },
        };
        nc.publish(subject, encodeJson(noticeFrame));
        return;
      }
      for (const frame of encoded.frames) {
        nc.publish(subject, frame);
      }
    },
  };

  return {
    get transport() {
      return currentTransport;
    },
    notebookBus,
    pullJob: (timeoutMs = 1_000) =>
      pullFromDurable(
        Bus.runnerConsumerName(mid),
        () => consumer,
        (next) => {
          consumer = next;
        },
        timeoutMs,
      ),
    pullCtrlJob: (timeoutMs = 1_000) =>
      pullFromDurable(
        Bus.runnerCtrlConsumerName(mid),
        () => ctrlConsumer,
        (next) => {
          ctrlConsumer = next;
        },
        timeoutMs,
      ),
    publishJobResult(result, msgId) {
      if (closing) return Promise.reject(new Error("NATS runner bus closed"));
      if (nc.isClosed()) {
        ensureRedialLoop();
        return Promise.reject(new Error("NATS runner bus disconnected; reconnecting"));
      }
      const id = msgId ?? Bus.jobMsgId(mid, result.jobId, "result");
      const data = encodeJson(result, Bus.MAX_JOB_PAYLOAD_BYTES);
      return js.publish(Bus.jobResultSubject(mid), data, { msgID: id });
    },
    publishLive: async (jobId, chunk) => {
      assertConnected();
      await js.publish(Bus.jobLiveSubject(mid, jobId), encodeJson(chunk));
    },
    publishHeartbeat: async (hb) => {
      const payload = buildHeartbeatPayload(hb);
      lastHeartbeat = payload;
      if (closing) return;
      assertConnected();
      nc.publish(Bus.machineHeartbeatSubject(mid), encodeJson(payload));
    },
    async subscribeCancel(handler) {
      const reg: CancelRegistration = { handler, sub: null, active: true };
      cancelRegs.add(reg);
      if (connected && !nc.isClosed() && !closing) {
        attachCancelReg(reg, nc);
      }
      return {
        unsubscribe: () => {
          reg.active = false;
          cancelRegs.delete(reg);
          reg.sub?.unsubscribe();
          reg.sub = null;
        },
      };
    },
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = (async () => {
          cancelRedialSleep?.();
          abortActivePulls("NATS runner bus closed");
          for (const reg of cancelRegs) {
            reg.active = false;
            reg.sub?.unsubscribe();
            reg.sub = null;
          }
          cancelRegs.clear();
          for (const reg of nbCtrlRegs) {
            reg.active = false;
            reg.sub?.unsubscribe();
            reg.sub = null;
          }
          nbCtrlRegs.clear();
          for (const reg of nbInRegs) {
            reg.active = false;
            reg.sub?.unsubscribe();
            reg.sub = null;
            nbReassembler.clearSession(reg.sessionId);
          }
          nbInRegs.clear();
          const conn = nc;
          const closeConn = async () => {
            if (conn.isClosed()) return;
            if (!connected) {
              await conn.close().catch(() => {});
              return;
            }
            let timer: NodeJS.Timeout | undefined;
            try {
              await Promise.race([
                conn.drain(),
                new Promise<void>((resolve) => {
                  timer = setTimeout(() => {
                    void conn.close().catch(() => {});
                    resolve();
                  }, 2_000);
                  timer.unref?.();
                }),
              ]);
            } catch {
              await conn.close().catch(() => {});
            } finally {
              if (timer) clearTimeout(timer);
            }
          };
          await closeConn().finally(async () => {
            if (redialPromise) await redialPromise.catch(() => {});
            await active?.close();
          });
        })();
      }
      return closePromise;
    },
  };
}
