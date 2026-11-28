import { type Consumer, jetstream } from "@nats-io/jetstream";
import type * as NC from "@nats-io/nats-core";
import { nkeyAuthenticator, wsconnect } from "@nats-io/nats-core";
import { fromSeed } from "@nats-io/nkeys";
import { connect, type NodeConnectionOptions } from "@nats-io/transport-node";
import * as Bus from "@thermite/core/bus";
import type * as M from "@thermite/core/machine";
import WsWebSocket from "ws";

type R<T> = Readonly<T>;
type Limits = R<{ memoryMb?: number; diskMb?: number; maxProcs?: number }>;
export type RunnerTransport = "tls" | "wss" | "memory";
type Unsub = (() => void | Promise<void>) | { unsubscribe(): void | Promise<void> };
export type RunnerUnsubscribe = Unsub;
type J1 = { machineId?: string; repoUrl?: string; jobToken?: string; limits?: Limits };
type J2 = { command?: readonly string[]; env?: R<Record<string, string>> };
export type RunnerJobDispatch = M.JobSpec & R<J1 & J2>;
type PJ = { readonly job: RunnerJobDispatch; readonly msgId?: string };
export type PulledJob = PJ & { ack(): Promise<void>; nak?(delayMs?: number): Promise<void> };
type R1 = { jobId: string; runId?: string; machineId: string; outcome: M.JobOutcome };
type R2 = { exitCode?: number | null; signal?: string | null; errorHash?: string; error?: string };
type R3 = { metrics?: M.MetricSamples; artifactsDigest?: string; finishedAt?: number };
export type RunnerJobResult = R<R1 & R2 & R3>;
type C1 = { jobId: string; machineId: string; stream: "stdout" | "stderr"; data: string };
export type RunnerLiveChunk = R<C1 & { atMs: number; seq: number }>;
type H1 = { machineId: string; devices: readonly M.DeviceTelemetry[]; at: number };
export type RunnerHeartbeat = R<H1 & { activeJobs: readonly string[] }>;
export type RunnerCancelMessage = R<{ jobId: string; reason?: string }>;
type CancelFn = (msg: RunnerCancelMessage) => void | Promise<void>;
export type RunnerBus = {
  readonly transport: RunnerTransport;
  pullJob(timeoutMs?: number): Promise<PulledJob | null>;
  publishJobResult(result: RunnerJobResult, msgId?: string): Promise<unknown>;
  publishLive(jobId: string, chunk: RunnerLiveChunk): Promise<void>;
  publishHeartbeat(hb: RunnerHeartbeat): Promise<void>;
  subscribeCancel(fn: CancelFn): Promise<RunnerUnsubscribe>;
  close(): Promise<void>;
};
type N1 = { machineId: string; natsUrl: string; wsFallbackUrl?: string; seed: string };
type N2 = { caPem?: string; preferWs?: boolean; connectTimeoutMs?: number };
type TlsFn = (opts: NodeConnectionOptions) => Promise<NC.NatsConnection>;
type WsFn = (opts: NC.WsConnectionOptions) => Promise<NC.NatsConnection>;
type N3 = { onError?: (e: unknown, c: string) => void; tlsConnect?: TlsFn; wsConnect?: WsFn };
export type NatsRunnerBusOptions = R<N1 & N2 & N3>;

const [enc, dec] = [new TextEncoder(), new TextDecoder()];
const encodeJson = (data: unknown, max?: number) => {
  const b = enc.encode(JSON.stringify(data));
  if (max !== undefined && b.byteLength > max) throw new Error(`Payload ${b.byteLength} > ${max}`);
  return b;
};

export async function createNatsRunnerBus(opts: NatsRunnerBusOptions): Promise<RunnerBus> {
  const seedBytes = enc.encode(opts.seed.trim());
  fromSeed(seedBytes);
  const mid = opts.machineId;
  const auth = nkeyAuthenticator(seedBytes);
  const base = {
    authenticator: auth,
    inboxPrefix: `_INBOX.m.${mid}`,
    timeout: opts.connectTimeoutMs ?? 3_000,
  };
  const tls = opts.caPem ? { ca: opts.caPem } : opts.natsUrl.startsWith("tls://") ? {} : undefined;
  const tryTls = () =>
    (opts.tlsConnect ?? connect)({ ...base, servers: [opts.natsUrl], ...(tls ? { tls } : {}) });
  const tryWs = (url: string) => {
    const wsOpts = opts.caPem ? { ca: opts.caPem } : undefined;
    const wsFactory: NC.WsSocketFactory = async (u) => ({
      // Safety: `ws` implements the DOM WebSocket surface (`binaryType`, `on*`, `send`, `close`) expected by `@nats-io/nats-core`.
      socket: new WsWebSocket(u, wsOpts) as unknown as globalThis.WebSocket,
    });
    return (opts.wsConnect ?? wsconnect)({ ...base, servers: [url], wsFactory });
  };
  let nc: NC.NatsConnection;
  let transport: "tls" | "wss";
  if (opts.preferWs && opts.wsFallbackUrl)
    [nc, transport] = [await tryWs(opts.wsFallbackUrl), "wss"];
  else {
    try {
      [nc, transport] = [await tryTls(), "tls"];
    } catch (err) {
      if (!opts.wsFallbackUrl) throw err;
      [nc, transport] = [await tryWs(opts.wsFallbackUrl), "wss"];
    }
  }
  const js = jetstream(nc);
  const subs = new Set<NC.Subscription>();
  let consumer: Consumer | null = null;
  return {
    transport,
    async pullJob(timeoutMs = 1_000) {
      consumer ??= await js.consumers.get("JOBS", `runner-${mid}`);
      const msg = await consumer.next({ expires: timeoutMs });
      if (!msg) return null;
      const msgId = msg.headers?.get("Nats-Msg-Id") || undefined;
      return {
        job: JSON.parse(dec.decode(msg.data)) as RunnerJobDispatch,
        ...(msgId ? { msgId } : {}),
        ack: () => msg.ackAck().then(() => {}),
        nak: async (d?: number) => void msg.nak(d),
      };
    },
    publishJobResult(result, msgId) {
      const id = msgId ?? Bus.jobMsgId(mid, result.jobId, "result");
      const data = encodeJson(result, Bus.MAX_JOB_PAYLOAD_BYTES);
      return js.publish(Bus.jobResultSubject(mid), data, { msgID: id });
    },
    publishLive: (jobId, chunk) =>
      js.publish(Bus.jobLiveSubject(mid, jobId), encodeJson(chunk)).then(() => {}),
    publishHeartbeat: async (hb) =>
      void nc.publish(Bus.machineHeartbeatSubject(mid), encodeJson(hb)),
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
      for (const sub of subs) sub.unsubscribe();
      subs.clear();
      await nc.drain();
    },
  };
}
