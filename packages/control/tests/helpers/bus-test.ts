import {
  assertSubjectToken,
  ctrlDispatchSubject,
  JETSTREAM_STREAMS,
  type JetStreamName,
  jobDispatchSubject,
  jobLiveSubject,
  jobMsgId,
  matchesNatsSubject,
  runnerConsumerName,
  runnerCtrlConsumerName,
} from "@thermite/core/bus";
import {
  type ControlBus,
  type DispatchJobOptions,
  encodeJobPayload,
  type JobDispatchPayload,
  type JobResultMessage,
  type LiveMessage,
  type MachineHeartbeatMessage,
  renderNatsUsersConfig,
  type SubscriptionHandle,
  writeNatsConfigAtomic,
} from "../../src/bus/index.ts";

export type PulledTestJob = {
  readonly job: JobDispatchPayload;
  readonly msgId: string;
  readonly seq: number;
  ack(): Promise<void>;
  nak(): Promise<void>;
};

export type TestCancelMessage = {
  readonly jobId: string;
  readonly reason: string;
  readonly at: number;
};

export type TestRunnerBusPort = {
  readonly transport: "memory";
  pullJob(timeoutMs?: number): Promise<PulledTestJob | null>;
  pullCtrlJob(timeoutMs?: number): Promise<PulledTestJob | null>;
  publishJobResult(result: JobResultMessage): Promise<{ duplicate: boolean }>;
  publishLive(jobId: string, chunk: unknown): Promise<void>;
  publishHeartbeat(
    hb: Omit<MachineHeartbeatMessage, "machineId" | "at"> & {
      readonly machineId?: string;
      readonly at?: number;
    },
  ): Promise<void>;
  subscribeCancel(
    handler: (msg: TestCancelMessage) => void | Promise<void>,
  ): Promise<SubscriptionHandle>;
  close(): Promise<void>;
};

type QueuedJob = {
  seq: number;
  machineId: string;
  lane: "job" | "ctrl";
  msgId: string;
  job: JobDispatchPayload;
  inFlight: boolean;
};

export type TestBus = ControlBus & {
  readonly provisionedStreams: Set<JetStreamName>;
  readonly consumers: Map<string, { stream: string; durable: string; filterSubject: string }>;
  readonly events: Array<{
    subject: string;
    payload: unknown;
    msgId?: string;
    headers?: Readonly<Record<string, string>>;
  }>;
  readonly liveMessages: LiveMessage[];
  readonly cancels: Array<{ machineId: string; jobId: string; reason: string }>;
  readonly heartbeats: MachineHeartbeatMessage[];
  readonly jobResults: JobResultMessage[];
  readonly dispatchedLanes: Map<string, "job" | "ctrl">;
  reloadCount: number;
  lastUsersConfig?: string;
  createRunnerPort(machineId: string): TestRunnerBusPort;
  /** Resets all unacked in-flight JOBS back to pending, simulating NATS/runner restart. */
  simulateRestart(): void;
};

export function createTestBus(): TestBus {
  const provisionedStreams = new Set<JetStreamName>();
  const consumers = new Map<string, { stream: string; durable: string; filterSubject: string }>();
  const events: TestBus["events"] = [];
  const liveMessages: LiveMessage[] = [];
  const cancels: TestBus["cancels"] = [];
  const heartbeats: MachineHeartbeatMessage[] = [];
  const jobResults: JobResultMessage[] = [];
  const dispatchedLanes = new Map<string, "job" | "ctrl">();

  const seenEventMsgIds = new Set<string>();
  const seenJobMsgIds = new Set<string>();
  const jobQueue: QueuedJob[] = [];
  let jobSeq = 0;

  const jobResultHandlers = new Set<(msg: JobResultMessage) => void | Promise<void>>();
  const bufferedResults: JobResultMessage[] = [];
  const hbHandlers = new Set<(msg: MachineHeartbeatMessage) => void | Promise<void>>();
  const liveSubs = new Set<{
    pattern: string;
    handler: (msg: LiveMessage) => void | Promise<void>;
  }>();
  const cancelSubs = new Map<string, Set<(msg: TestCancelMessage) => void | Promise<void>>>();
  const pullWaiters = new Map<string, Set<() => void>>();

  function wakePullers(machineId: string): void {
    const waiters = pullWaiters.get(machineId);
    if (!waiters) return;
    for (const wake of [...waiters]) wake();
  }

  async function emitLive(subject: string, data: unknown): Promise<void> {
    const msg: LiveMessage = { subject, data, at: Date.now() };
    liveMessages.push(msg);
    for (const sub of [...liveSubs]) {
      if (matchesNatsSubject(sub.pattern, subject)) await sub.handler(msg);
    }
  }

  const bus: TestBus = {
    provisionedStreams,
    consumers,
    events,
    liveMessages,
    cancels,
    heartbeats,
    jobResults,
    dispatchedLanes,
    reloadCount: 0,
    lastUsersConfig: undefined,

    async provisionStreams() {
      for (const name of Object.keys(JETSTREAM_STREAMS) as JetStreamName[]) {
        provisionedStreams.add(name);
      }
    },
    async ensureRunnerConsumer(machineId) {
      const id = assertSubjectToken(machineId, "machineId");
      const durable = runnerConsumerName(id);
      consumers.set(durable, {
        stream: "JOBS",
        durable,
        filterSubject: jobDispatchSubject(id),
      });
      const ctrlDurable = runnerCtrlConsumerName(id);
      consumers.set(ctrlDurable, {
        stream: "JOBS",
        durable: ctrlDurable,
        filterSubject: ctrlDispatchSubject(id),
      });
    },
    async deleteRunnerConsumer(machineId) {
      const id = assertSubjectToken(machineId, "machineId");
      consumers.delete(runnerConsumerName(id));
      consumers.delete(runnerCtrlConsumerName(id));
    },
    async publishEvent(subject, payload, opts) {
      if (opts?.msgId) {
        if (seenEventMsgIds.has(opts.msgId)) return;
        seenEventMsgIds.add(opts.msgId);
      }
      events.push({ subject, payload, msgId: opts?.msgId, headers: opts?.headers });
    },
    async dispatchJob(machineId, job, dispatchOpts?: DispatchJobOptions) {
      const id = assertSubjectToken(machineId, "machineId");
      encodeJobPayload(job);
      const msgId = jobMsgId(id, job.jobId, "dispatch");
      if (seenJobMsgIds.has(msgId)) return { duplicate: true };
      seenJobMsgIds.add(msgId);
      const lane = dispatchOpts?.lane ?? "job";
      dispatchedLanes.set(job.jobId, lane);
      jobQueue.push({ seq: ++jobSeq, machineId: id, lane, msgId, job, inFlight: false });
      wakePullers(id);
      return { duplicate: false };
    },
    async cancelJob(machineId, jobId, reason) {
      const id = assertSubjectToken(machineId, "machineId");
      const msg: TestCancelMessage = { jobId, reason, at: Date.now() };
      cancels.push({ machineId: id, jobId, reason });
      const subs = cancelSubs.get(id);
      if (!subs) return;
      for (const handler of [...subs]) await handler(msg);
    },
    async publishLive(subject, payload) {
      await emitLive(subject, payload);
    },
    async subscribeJobResults(handler) {
      jobResultHandlers.add(handler);
      while (bufferedResults.length > 0) {
        const next = bufferedResults.shift();
        if (next) await handler(next);
      }
      return {
        unsubscribe() {
          jobResultHandlers.delete(handler);
        },
      };
    },
    async subscribeHeartbeats(handler) {
      hbHandlers.add(handler);
      return {
        unsubscribe() {
          hbHandlers.delete(handler);
        },
      };
    },
    async subscribeLive(subjectPattern, handler) {
      const entry = { pattern: subjectPattern, handler };
      liveSubs.add(entry);
      return {
        unsubscribe() {
          liveSubs.delete(entry);
        },
      };
    },
    async reloadServer() {
      bus.reloadCount += 1;
    },
    async syncUsersConfig(opts) {
      const rendered = renderNatsUsersConfig(opts);
      bus.lastUsersConfig = rendered;
      await writeNatsConfigAtomic(opts.configPath, rendered);
      await bus.reloadServer();
    },
    async close() {
      jobResultHandlers.clear();
      hbHandlers.clear();
      liveSubs.clear();
      cancelSubs.clear();
      for (const waiters of pullWaiters.values()) {
        for (const wake of [...waiters]) wake();
      }
      pullWaiters.clear();
    },
    simulateRestart() {
      const affected = new Set<string>();
      for (const entry of jobQueue) {
        if (entry.inFlight) {
          entry.inFlight = false;
          affected.add(entry.machineId);
        }
      }
      for (const mid of affected) wakePullers(mid);
    },
    createRunnerPort(machineId: string): TestRunnerBusPort {
      const id = assertSubjectToken(machineId, "machineId");
      let closed = false;
      const localCancelHandlers = new Set<(msg: TestCancelMessage) => void | Promise<void>>();
      const localWaiters = new Set<() => void>();

      const takeNext = (lane: "job" | "ctrl"): PulledTestJob | null => {
        const found = jobQueue.find((j) => j.machineId === id && j.lane === lane && !j.inFlight);
        if (!found) return null;
        found.inFlight = true;
        return {
          job: found.job,
          msgId: found.msgId,
          seq: found.seq,
          async ack() {
            const idx = jobQueue.indexOf(found);
            if (idx >= 0) jobQueue.splice(idx, 1);
          },
          async nak() {
            found.inFlight = false;
            wakePullers(id);
          },
        };
      };

      const pullLane = async (lane: "job" | "ctrl", timeoutMs = 200) => {
        if (closed) return null;
        const immediate = takeNext(lane);
        if (immediate) return immediate;
        if (timeoutMs <= 0) return null;

        return new Promise<PulledTestJob | null>((resolve) => {
          let done = false;
          const waiters = pullWaiters.get(id) ?? new Set<() => void>();
          pullWaiters.set(id, waiters);

          const finish = (job: PulledTestJob | null) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            waiters.delete(onWake);
            localWaiters.delete(onClose);
            resolve(job);
          };
          const onWake = () => {
            if (closed) return finish(null);
            const next = takeNext(lane);
            if (next) finish(next);
          };
          const onClose = () => finish(null);
          const timer = setTimeout(() => finish(null), timeoutMs);
          waiters.add(onWake);
          localWaiters.add(onClose);
        });
      };

      return {
        transport: "memory",
        pullJob: (timeoutMs = 200) => pullLane("job", timeoutMs),
        pullCtrlJob: (timeoutMs = 200) => pullLane("ctrl", timeoutMs),
        async publishJobResult(result) {
          const msgId = jobMsgId(id, result.jobId, "result");
          if (seenJobMsgIds.has(msgId)) return { duplicate: true };
          seenJobMsgIds.add(msgId);
          jobResults.push(result);
          if (jobResultHandlers.size === 0) {
            bufferedResults.push(result);
          } else {
            for (const handler of [...jobResultHandlers]) await handler(result);
          }
          return { duplicate: false };
        },
        async publishLive(jobId, chunk) {
          await emitLive(jobLiveSubject(id, jobId), chunk);
        },
        async publishHeartbeat(hb) {
          const full: MachineHeartbeatMessage = {
            ...hb,
            machineId: hb.machineId ?? id,
            devices: hb.devices,
            activeJobs: hb.activeJobs,
            at: hb.at ?? Date.now(),
          };
          heartbeats.push(full);
          for (const handler of [...hbHandlers]) await handler(full);
        },
        async subscribeCancel(handler) {
          const set = cancelSubs.get(id) ?? new Set();
          cancelSubs.set(id, set);
          set.add(handler);
          localCancelHandlers.add(handler);
          return {
            unsubscribe() {
              set.delete(handler);
              localCancelHandlers.delete(handler);
            },
          };
        },
        async close() {
          closed = true;
          const set = cancelSubs.get(id);
          if (set) {
            for (const h of localCancelHandlers) set.delete(h);
          }
          localCancelHandlers.clear();
          for (const w of [...localWaiters]) w();
          localWaiters.clear();
        },
      };
    },
  };

  return bus;
}
