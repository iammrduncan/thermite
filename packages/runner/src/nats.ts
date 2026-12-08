import { type Consumer, jetstream } from "@nats-io/jetstream";
import type * as NC from "@nats-io/nats-core";
import { nkeyAuthenticator, wsconnect } from "@nats-io/nats-core";
import { fromSeed } from "@nats-io/nkeys";
import { connect, type NodeConnectionOptions } from "@nats-io/transport-node";
import * as Bus from "@thermite/core/bus";
import type * as M from "@thermite/core/machine";
import type * as P from "@thermite/core/plugin";
import WsWebSocket from "ws";
import { normalizeRunnerVersion, RUNNER_VERSION } from "./version.ts";

type R<T> = Readonly<T>;
type Limits = R<{
  cpuCores?: number;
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
type J1 = { machineId?: string; repoUrl?: string; jobToken?: string; limits?: Limits };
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
export type RunnerBus = {
  readonly transport: RunnerTransport;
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
export type NatsRunnerBusOptions = R<N1 & N2 & N3 & N4 & N5>;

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
  const base = {
    name: `runner:${mid}`,
    authenticator: auth,
    inboxPrefix: `_INBOX.m.${mid}`,
    timeout: opts.connectTimeoutMs ?? 3_000,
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
    const wsOpts = opts.caPem ? { ca: opts.caPem } : undefined;
    // Safety: `ws` implements the DOM WebSocket surface (`binaryType`, `on*`, `send`, `close`) expected by `@nats-io/nats-core`.
    const inner: NC.WsSocketFactory =
      factory ??
      (async (u) => ({ socket: new WsWebSocket(u, wsOpts) as unknown as globalThis.WebSocket }));
    let factoryErr: unknown;
    const wsFactory: NC.WsSocketFactory = async (u, o) => {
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
  const [nc, transport] = await dial().catch(async (err) => {
    await active?.close().catch(() => {});
    throw err;
  });
  const js = jetstream(nc);
  const subs = new Set<NC.Subscription>();
  let consumer: Consumer | null = null;
  let ctrlConsumer: Consumer | null = null;
  let closing = false;
  async function pullFromDurable(
    durableName: string,
    getCached: () => Consumer | null,
    setCached: (next: Consumer | null) => void,
    timeoutMs = 1_000,
  ): Promise<PulledJob | null> {
    const expires = clampPullExpiresMs(timeoutMs);
    let msg: Awaited<ReturnType<Consumer["next"]>>;
    try {
      let c = getCached();
      if (!c) {
        c = await js.consumers.get("JOBS", durableName);
        setCached(c);
      }
      msg = await c.next({ expires });
    } catch (err) {
      setCached(null);
      throw err;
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
  if (opts.onError && typeof nc.status === "function") {
    void (async () => {
      try {
        for await (const s of nc.status()) {
          if (s.type === "error") {
            opts.onError?.(s.error, "nats");
          } else if (!closing && s.type === "disconnect") {
            opts.onError?.(new Error(`disconnected from ${s.server}`), "nats");
          }
        }
      } catch {
        // connection closed
      }
    })();
  }
  return {
    transport,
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
      const id = msgId ?? Bus.jobMsgId(mid, result.jobId, "result");
      const data = encodeJson(result, Bus.MAX_JOB_PAYLOAD_BYTES);
      return js.publish(Bus.jobResultSubject(mid), data, { msgID: id });
    },
    publishLive: (jobId, chunk) =>
      js.publish(Bus.jobLiveSubject(mid, jobId), encodeJson(chunk)).then(() => {}),
    publishHeartbeat: async (hb) => {
      const hbVersion = normalizeRunnerVersion(hb.runnerVersion) ?? defaultRunnerVersion;
      const payload: RunnerHeartbeat = {
        ...hb,
        runnerVersion: hbVersion,
        ...(!hb.transport && tLabel ? { transport: tLabel } : {}),
      };
      nc.publish(Bus.machineHeartbeatSubject(mid), encodeJson(payload));
    },
    async subscribeCancel(handler) {
      const sub = nc.subscribe(Bus.machineCancelSubject(mid));
      subs.add(sub);
      void (async () => {
        for await (const msg of sub) {
          try {
            await handler(JSON.parse(dec.decode(msg.data)) as RunnerCancelMessage);
          } catch (err) {
            opts.onError?.(err, "cancel");
          }
        }
      })();
      return {
        unsubscribe: () => {
          subs.delete(sub);
          sub.unsubscribe();
        },
      };
    },
    async close() {
      closing = true;
      for (const sub of subs) sub.unsubscribe();
      subs.clear();
      await nc.drain().finally(() => active?.close());
    },
  };
}
