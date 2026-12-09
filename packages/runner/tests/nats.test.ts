import assert from "node:assert/strict";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import test from "node:test";
import type * as NC from "@nats-io/nats-core";
import { createUser } from "@nats-io/nkeys";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import { clampPullExpiresMs, createNatsRunnerBus } from "../src/index.ts";

test("clampPullExpiresMs enforces @nats-io/jetstream >= 1000ms minimum and handles non-finite inputs", () => {
  assert.equal(clampPullExpiresMs(), 1_000);
  assert.equal(clampPullExpiresMs(undefined), 1_000);
  assert.equal(clampPullExpiresMs(250), 1_000);
  assert.equal(clampPullExpiresMs(0), 1_000);
  assert.equal(clampPullExpiresMs(-500), 1_000);
  assert.equal(clampPullExpiresMs(999), 1_000);
  assert.equal(clampPullExpiresMs(999.4), 1_000);
  assert.equal(clampPullExpiresMs(Number.NaN), 1_000);
  assert.equal(clampPullExpiresMs(Number.POSITIVE_INFINITY), 1_000);
  assert.equal(clampPullExpiresMs(Number.NEGATIVE_INFINITY), 1_000);
  assert.equal(clampPullExpiresMs(1_000), 1_000);
  assert.equal(clampPullExpiresMs(1_234.6), 1_235);
  assert.equal(clampPullExpiresMs(5_000), 5_000);
});

test("createNatsRunnerBus.pullJob clamps expires >= 1000ms for JetStream consumer.next and resets consumer on error", async () => {
  const machineId = "m-pull-clamp";
  const durable = `runner-${machineId}`;
  let consumerInfoRequests = 0;
  const observedExpiresNs: number[] = [];
  let failNextPull = false;

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/nats" });
  await new Promise<void>((r) => wss.once("listening", r));
  const wsPort = (wss.address() as AddressInfo).port;

  wss.on("connection", (sock) => {
    const subs = new Map<string, string>();
    let buf = "";
    const info = JSON.stringify({
      server_id: "pull-clamp-test",
      version: "2.11.0",
      proto: 1,
      max_payload: 1048576,
      headers: true,
      nonce: "pull-clamp-nonce-1",
    });
    sock.send(Buffer.from(`INFO ${info}\r\n`));

    const findSid = (subject: string): string | undefined => {
      const exact = subs.get(subject);
      if (exact) return exact;
      for (const [pattern, sid] of subs) {
        if (pattern.endsWith(".*")) {
          const prefix = pattern.slice(0, -1);
          if (subject.startsWith(prefix) && !subject.slice(prefix.length).includes(".")) return sid;
        } else if (pattern.endsWith(".>")) {
          const prefix = pattern.slice(0, -1);
          if (subject.startsWith(prefix)) return sid;
        }
      }
      return undefined;
    };

    sock.on("message", (raw) => {
      buf += Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      while (buf.includes("\r\n")) {
        const lineEnd = buf.indexOf("\r\n");
        const line = buf.slice(0, lineEnd);
        if (line.startsWith("PUB ")) {
          const parts = line.split(/\s+/);
          const subject = parts[1] ?? "";
          const reply = parts.length === 4 ? (parts[2] ?? "") : "";
          const byteLen = Number(parts[parts.length - 1] ?? "0");
          const afterLine = lineEnd + 2;
          if (Buffer.byteLength(buf.slice(afterLine)) < byteLen + 2) break;
          const restBuf = Buffer.from(buf.slice(afterLine), "utf8");
          const payload = restBuf.subarray(0, byteLen).toString("utf8");
          buf = restBuf.subarray(byteLen + 2).toString("utf8");

          if (subject === `$JS.API.CONSUMER.INFO.JOBS.${durable}`) {
            consumerInfoRequests += 1;
            const body = JSON.stringify({
              stream_name: "JOBS",
              name: durable,
              config: { durable_name: durable, ack_policy: "explicit" },
            });
            const sid = findSid(reply) ?? "1";
            sock.send(Buffer.from(`MSG ${reply} ${sid} ${Buffer.byteLength(body)}\r\n${body}\r\n`));
          } else if (subject === `$JS.API.CONSUMER.MSG.NEXT.JOBS.${durable}`) {
            const req = JSON.parse(payload) as { expires?: number };
            if (typeof req.expires === "number") observedExpiresNs.push(req.expires);
            const sid = findSid(reply) ?? "1";
            const hdr = failNextPull
              ? "NATS/1.0 409 Consumer Deleted\r\n\r\n"
              : "NATS/1.0 408 Request Timeout\r\nNats-Pending-Messages: 1\r\n\r\n";
            const hlen = Buffer.byteLength(hdr);
            sock.send(Buffer.from(`HMSG ${reply} ${sid} ${hlen} ${hlen}\r\n${hdr}\r\n`));
          }
          continue;
        }

        buf = buf.slice(lineEnd + 2);
        if (line === "PING") {
          sock.send(Buffer.from("PONG\r\n"));
        } else if (line.startsWith("SUB ")) {
          const parts = line.split(/\s+/);
          const subject = parts[1];
          const sid = parts[parts.length - 1];
          if (subject && sid) subs.set(subject, sid);
        } else if (line.startsWith("UNSUB ")) {
          const sid = line.split(/\s+/)[1];
          for (const [k, v] of subs) {
            if (v === sid) subs.delete(k);
          }
        }
      }
    });
  });

  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  try {
    const bus = await createNatsRunnerBus({
      machineId,
      natsUrl: "nats://127.0.0.1:1",
      wsFallbackUrl: `ws://127.0.0.1:${wsPort}/nats`,
      preferWs: true,
      seed,
      connectTimeoutMs: 1_000,
    });
    try {
      // 1. Sub-1000ms timeout (250ms) clamps to 1000ms (1_000_000_000ns) instead of throwing InvalidArgumentError.
      const res1 = await bus.pullJob(250);
      assert.equal(res1, null);
      assert.equal(observedExpiresNs[0], 1_000 * 1_000_000);
      assert.equal(consumerInfoRequests, 1);

      // 2. Valid >= 1000ms timeout (5000ms) passes through as 5_000_000_000ns and reuses cached consumer.
      const res2 = await bus.pullJob(5_000);
      assert.equal(res2, null);
      assert.equal(observedExpiresNs[1], 5_000 * 1_000_000);
      assert.equal(consumerInfoRequests, 1);

      // 3. When consumer.next throws (e.g. 409 Consumer Deleted), cached consumer is reset so next poll re-fetches it.
      failNextPull = true;
      await assert.rejects(bus.pullJob(250), /consumer deleted|409/i);
      failNextPull = false;

      const res3 = await bus.pullJob(250);
      assert.equal(res3, null);
      assert.equal(consumerInfoRequests, 2, "cached consumer must reset after pull error");
      assert.equal(observedExpiresNs[3], 1_000 * 1_000_000);
    } finally {
      await bus.close();
    }
  } finally {
    await new Promise<void>((r) => wss.close(() => r()));
  }
});

test("HIGH-09: createNatsRunnerBus.pullCtrlJob pulls runner-<id>-ctrl and exposes working() lease ping", async () => {
  const machineId = "m-ctrl-nats";
  const ctrlDurable = `runner-${machineId}-ctrl`;
  const ackPayloads: Array<{ subject: string; payload: string }> = [];
  let ctrlInfoHits = 0;

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/nats" });
  await new Promise<void>((r) => wss.once("listening", r));
  const wsPort = (wss.address() as AddressInfo).port;

  wss.on("connection", (sock) => {
    const subs = new Map<string, string>();
    let buf = "";
    const info = JSON.stringify({
      server_id: "ctrl-lane-test",
      version: "2.11.0",
      proto: 1,
      max_payload: 1048576,
      headers: true,
      nonce: "ctrl-lane-nonce-1",
    });
    sock.send(Buffer.from(`INFO ${info}\r\n`));

    const findSid = (subject: string): string | undefined => {
      const exact = subs.get(subject);
      if (exact) return exact;
      for (const [pattern, sid] of subs) {
        if (pattern.endsWith(".*")) {
          const prefix = pattern.slice(0, -1);
          if (subject.startsWith(prefix) && !subject.slice(prefix.length).includes(".")) return sid;
        } else if (pattern.endsWith(".>")) {
          const prefix = pattern.slice(0, -1);
          if (subject.startsWith(prefix)) return sid;
        }
      }
      return undefined;
    };

    sock.on("message", (raw) => {
      buf += Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      while (buf.includes("\r\n")) {
        const lineEnd = buf.indexOf("\r\n");
        const line = buf.slice(0, lineEnd);
        if (line.startsWith("PUB ")) {
          const parts = line.split(/\s+/);
          const subject = parts[1] ?? "";
          const reply = parts.length === 4 ? (parts[2] ?? "") : "";
          const byteLen = Number(parts[parts.length - 1] ?? "0");
          const afterLine = lineEnd + 2;
          if (Buffer.byteLength(buf.slice(afterLine)) < byteLen + 2) break;
          const restBuf = Buffer.from(buf.slice(afterLine), "utf8");
          const payload = restBuf.subarray(0, byteLen).toString("utf8");
          buf = restBuf.subarray(byteLen + 2).toString("utf8");

          if (subject === `$JS.API.CONSUMER.INFO.JOBS.${ctrlDurable}`) {
            ctrlInfoHits += 1;
            const body = JSON.stringify({
              stream_name: "JOBS",
              name: ctrlDurable,
              config: { durable_name: ctrlDurable, ack_policy: "explicit" },
            });
            const sid = findSid(reply) ?? "1";
            sock.send(Buffer.from(`MSG ${reply} ${sid} ${Buffer.byteLength(body)}\r\n${body}\r\n`));
          } else if (subject === `$JS.API.CONSUMER.MSG.NEXT.JOBS.${ctrlDurable}`) {
            const sid = findSid(reply) ?? "1";
            const ackSubj = `$JS.ACK.JOBS.${ctrlDurable}.1.1.1.1700000000000000000.0`;
            const jobBody = JSON.stringify({
              jobId: "ctrl-job-1",
              runId: "system",
              kind: "self_test",
              deviceIds: [],
              deadlineAt: Date.now() + 10_000,
            });
            sock.send(
              Buffer.from(
                `MSG t.machine.${machineId}.ctrl.dispatch ${sid} ${ackSubj} ${Buffer.byteLength(jobBody)}\r\n${jobBody}\r\n`,
              ),
            );
          } else if (subject.startsWith(`$JS.ACK.JOBS.${ctrlDurable}.`)) {
            ackPayloads.push({ subject, payload });
            if (reply) {
              const sid = findSid(reply) ?? "1";
              sock.send(Buffer.from(`MSG ${reply} ${sid} 0\r\n\r\n`));
            }
          }
          continue;
        }
        buf = buf.slice(lineEnd + 2);
        if (line === "PING") sock.send(Buffer.from("PONG\r\n"));
        else if (line.startsWith("SUB ")) {
          const parts = line.split(/\s+/);
          const subject = parts[1];
          const sid = parts[parts.length - 1];
          if (subject && sid) subs.set(subject, sid);
        } else if (line.startsWith("UNSUB ")) {
          const sid = line.split(/\s+/)[1];
          for (const [k, v] of subs) {
            if (v === sid) subs.delete(k);
          }
        }
      }
    });
  });

  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  try {
    const bus = await createNatsRunnerBus({
      machineId,
      natsUrl: "nats://127.0.0.1:1",
      wsFallbackUrl: `ws://127.0.0.1:${wsPort}/nats`,
      preferWs: true,
      seed,
      connectTimeoutMs: 1_000,
    });
    try {
      assert.equal(typeof bus.pullCtrlJob, "function");
      const pulled = await bus.pullCtrlJob?.(1_000);
      assert.ok(pulled);
      assert.equal(pulled.job.jobId, "ctrl-job-1");
      assert.equal(ctrlInfoHits, 1);
      assert.equal(typeof pulled.working, "function");
      await pulled.working?.();
      await pulled.ack();
      assert.ok(
        ackPayloads.some((p) => p.payload === "+WPI"),
        `expected +WPI working ping on ack subject, got ${JSON.stringify(ackPayloads)}`,
      );
      assert.ok(ackPayloads.some((p) => p.payload === "+ACK"));
    } finally {
      await bus.close();
    }
  } finally {
    await new Promise<void>((r) => wss.close(() => r()));
  }
});

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

type MockNatsWsServer = {
  readonly port: number;
  readonly heartbeats: Array<{ subject: string; payload: string }>;
  readonly consumerInfoHits: () => number;
  readonly connections: () => number;
  setIgnorePings(ignore: boolean): void;
  enqueueJob(jobId: string): void;
  sendCancel(machineId: string, jobId: string, reason: string): void;
  close(terminateClients?: boolean): Promise<void>;
};

async function startRestartableNatsWsServer(opts: {
  port?: number;
  machineId: string;
}): Promise<MockNatsWsServer> {
  const durable = `runner-${opts.machineId}`;
  const heartbeats: Array<{ subject: string; payload: string }> = [];
  const queuedJobs: string[] = [];
  let consumerInfoCount = 0;
  let connectionCount = 0;
  let ignorePings = false;
  const activeClients = new Set<{ sock: WsSocket; subs: Map<string, string> }>();

  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: opts.port ?? 0,
    path: "/nats",
  });
  await new Promise<void>((resolve, reject) => {
    wss.once("error", reject);
    wss.once("listening", () => resolve());
  });
  const port = (wss.address() as AddressInfo).port;

  const findSid = (subs: Map<string, string>, subject: string): string | undefined => {
    const exact = subs.get(subject);
    if (exact) return exact;
    for (const [pattern, sid] of subs) {
      if (pattern.endsWith(".*")) {
        const prefix = pattern.slice(0, -1);
        if (subject.startsWith(prefix) && !subject.slice(prefix.length).includes(".")) return sid;
      } else if (pattern.endsWith(".>")) {
        const prefix = pattern.slice(0, -1);
        if (subject.startsWith(prefix)) return sid;
      }
    }
    return undefined;
  };

  wss.on("connection", (sock) => {
    connectionCount += 1;
    const subs = new Map<string, string>();
    const entry = { sock, subs };
    activeClients.add(entry);
    sock.on("close", () => activeClients.delete(entry));

    let buf = "";
    const info = JSON.stringify({
      server_id: `mock-nats-${connectionCount}`,
      version: "2.11.0",
      proto: 1,
      max_payload: 1048576,
      headers: true,
      nonce: `nonce-${connectionCount}`,
    });
    sock.send(Buffer.from(`INFO ${info}\r\n`));

    sock.on("message", (raw) => {
      buf += Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      while (buf.includes("\r\n")) {
        const lineEnd = buf.indexOf("\r\n");
        const line = buf.slice(0, lineEnd);
        if (line.startsWith("PUB ")) {
          const parts = line.split(/\s+/);
          const subject = parts[1] ?? "";
          const reply = parts.length === 4 ? (parts[2] ?? "") : "";
          const byteLen = Number(parts[parts.length - 1] ?? "0");
          const afterLine = lineEnd + 2;
          if (Buffer.byteLength(buf.slice(afterLine)) < byteLen + 2) break;
          const restBuf = Buffer.from(buf.slice(afterLine), "utf8");
          const payload = restBuf.subarray(0, byteLen).toString("utf8");
          buf = restBuf.subarray(byteLen + 2).toString("utf8");

          if (subject === `t.machine.${opts.machineId}.hb`) {
            heartbeats.push({ subject, payload });
          } else if (subject === `$JS.API.CONSUMER.INFO.JOBS.${durable}`) {
            consumerInfoCount += 1;
            const body = JSON.stringify({
              stream_name: "JOBS",
              name: durable,
              config: { durable_name: durable, ack_policy: "explicit" },
            });
            const sid = findSid(subs, reply) ?? "1";
            sock.send(Buffer.from(`MSG ${reply} ${sid} ${Buffer.byteLength(body)}\r\n${body}\r\n`));
          } else if (subject === `$JS.API.CONSUMER.MSG.NEXT.JOBS.${durable}`) {
            const sid = findSid(subs, reply) ?? "1";
            const nextJobId = queuedJobs.shift();
            if (nextJobId) {
              const ackSubj = `$JS.ACK.JOBS.${durable}.1.1.1.1700000000000000000.0`;
              const jobBody = JSON.stringify({
                jobId: nextJobId,
                runId: "run-reconnect",
                kind: "measure",
                deviceIds: ["cpu-0"],
                deadlineAt: Date.now() + 10_000,
              });
              sock.send(
                Buffer.from(
                  `MSG t.machine.${opts.machineId}.job.dispatch ${sid} ${ackSubj} ${Buffer.byteLength(jobBody)}\r\n${jobBody}\r\n`,
                ),
              );
            } else {
              const hdr = "NATS/1.0 408 Request Timeout\r\nNats-Pending-Messages: 1\r\n\r\n";
              const hlen = Buffer.byteLength(hdr);
              sock.send(Buffer.from(`HMSG ${reply} ${sid} ${hlen} ${hlen}\r\n${hdr}\r\n`));
            }
          } else if (subject.startsWith(`$JS.ACK.JOBS.${durable}.`) && reply) {
            const sid = findSid(subs, reply) ?? "1";
            sock.send(Buffer.from(`MSG ${reply} ${sid} 0\r\n\r\n`));
          }
          continue;
        }
        buf = buf.slice(lineEnd + 2);
        if (line === "PING") {
          if (!ignorePings) sock.send(Buffer.from("PONG\r\n"));
        } else if (line.startsWith("SUB ")) {
          const parts = line.split(/\s+/);
          const subject = parts[1];
          const sid = parts[parts.length - 1];
          if (subject && sid) subs.set(subject, sid);
        } else if (line.startsWith("UNSUB ")) {
          const sid = line.split(/\s+/)[1];
          for (const [k, v] of subs) {
            if (v === sid) subs.delete(k);
          }
        }
      }
    });
  });

  return {
    port,
    heartbeats,
    consumerInfoHits: () => consumerInfoCount,
    connections: () => connectionCount,
    setIgnorePings(ignore: boolean) {
      ignorePings = ignore;
    },
    enqueueJob(jobId: string) {
      queuedJobs.push(jobId);
    },
    sendCancel(machineId: string, jobId: string, reason: string) {
      const subject = `t.machine.${machineId}.cancel`;
      const body = JSON.stringify({ jobId, reason });
      for (const client of activeClients) {
        const sid = findSid(client.subs, subject);
        if (sid && client.sock.readyState === client.sock.OPEN) {
          client.sock.send(
            Buffer.from(`MSG ${subject} ${sid} ${Buffer.byteLength(body)}\r\n${body}\r\n`),
          );
        }
      }
    },
    async close(terminateClients = true) {
      if (terminateClients) {
        for (const c of activeClients) c.sock.terminate();
      }
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

test("createNatsRunnerBus configures unlimited reconnect, fast ping keepalive, and auth-error tolerance by default", async () => {
  const captured: NC.WsConnectionOptions[] = [];
  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  const fakeNc = {
    options: { inboxPrefix: "_INBOX.m.m-defaults" },
    publish() {},
    subscribe() {
      return {
        unsubscribe() {},
        async *[Symbol.asyncIterator]() {},
      };
    },
    status() {
      return {
        async *[Symbol.asyncIterator]() {},
      };
    },
    closed: () => new Promise<void>(() => {}),
    isClosed: () => false,
    async drain() {},
    async close() {},
  } as unknown as NC.NatsConnection;

  const bus = await createNatsRunnerBus({
    machineId: "m-defaults",
    natsUrl: "nats://127.0.0.1:1",
    wsFallbackUrl: "wss://control.example/nats",
    preferWs: true,
    seed,
    wsConnect: async (wsOpts) => {
      captured.push(wsOpts);
      return fakeNc;
    },
  });
  await bus.close();

  assert.equal(captured.length, 1);
  const wsOpts = captured[0];
  assert.ok(wsOpts);
  assert.equal(wsOpts.reconnect, true);
  assert.equal(wsOpts.maxReconnectAttempts, -1, "runner must never stop reconnecting");
  assert.equal(wsOpts.ignoreAuthErrorAbort, true, "transient auth reload must not abort reconnect");
  assert.ok(
    typeof wsOpts.pingInterval === "number" &&
      wsOpts.pingInterval > 0 &&
      wsOpts.pingInterval <= 15_000,
    `expected fast NATS pingInterval <= 15s, got ${String(wsOpts.pingInterval)}`,
  );
  assert.equal(wsOpts.maxPingOut, 2);
  assert.equal(typeof wsOpts.reconnectDelayHandler, "function");
});

test("createNatsRunnerBus recovers WSS connection across prolonged server restart (>10 failed attempts), re-attaches cancel + JetStream consumers, and resumes heartbeats", async () => {
  const machineId = "m-wss-restart";
  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  const srv1 = await startRestartableNatsWsServer({ machineId });
  const port = srv1.port;

  let srv2: MockNatsWsServer | null = null;
  let bus: Awaited<ReturnType<typeof createNatsRunnerBus>> | null = null;
  try {
    const errors: string[] = [];
    const cancels: Array<{ jobId: string; reason?: string }> = [];
    let failedDialAttempts = 0;

    bus = await createNatsRunnerBus({
      machineId,
      natsUrl: "nats://127.0.0.1:1",
      wsFallbackUrl: `ws://127.0.0.1:${port}/nats`,
      preferWs: true,
      seed,
      connectTimeoutMs: 400,
      reconnectTimeWaitMs: 30,
      maxReconnectDelayMs: 60,
      pingIntervalMs: 500,
      onError: (err, ctx) => {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${ctx}:${msg}`);
        if (ctx === "nats" && /reconnecting|disconnect/i.test(msg)) failedDialAttempts += 1;
      },
    } as Parameters<typeof createNatsRunnerBus>[0]);

    const cancelSub = await bus.subscribeCancel((m) => {
      cancels.push(m);
    });
    await bus.publishHeartbeat({
      machineId,
      devices: [{ id: "cpu-0", drained: true }],
      activeJobs: [],
      at: Date.now(),
    });
    await waitFor(() => srv1.heartbeats.length >= 1);
    assert.equal(await bus.pullJob(1_000), null);
    assert.equal(srv1.consumerInfoHits(), 1);

    // Simulate prolonged Control outage (>10 failed reconnect attempts so default NATS limit=10 would die permanently).
    await srv1.close(true);
    await new Promise((r) => setTimeout(r, 750));

    // While disconnected, pullJob must fail fast and publishLive must reject asynchronously (never throw synchronously).
    const activeBus = bus;
    const pullStart = Date.now();
    await assert.rejects(() => activeBus.pullJob(5_000));
    assert.ok(Date.now() - pullStart < 2_000, "pullJob while disconnected must fail fast");
    const livePromise = activeBus.publishLive("job-disconnected-live", {
      jobId: "job-disconnected-live",
      machineId,
      stream: "stdout",
      data: "offline chunk\n",
      atMs: Date.now(),
      seq: 1,
    });
    assert.ok(
      livePromise instanceof Promise,
      "publishLive must return a Promise when disconnected",
    );
    await assert.rejects(livePromise, /disconnected/i);

    // Bring Control /nats WS back up on the same port.
    const restarted = await startRestartableNatsWsServer({ port, machineId });
    srv2 = restarted;
    restarted.enqueueJob("job-after-restart-1");

    // Runner must automatically reconnect and emit heartbeat without manual restart.
    await waitFor(() => restarted.connections() >= 1 && restarted.heartbeats.length >= 1, 5_000);

    // Subsequent heartbeats succeed cleanly.
    const hbBefore = restarted.heartbeats.length;
    await activeBus.publishHeartbeat({
      machineId,
      devices: [{ id: "cpu-0", drained: true }],
      activeJobs: ["job-after-restart-1"],
      at: Date.now(),
    });
    await waitFor(() => restarted.heartbeats.length > hbBefore, 3_000);

    // JetStream consumer cache was reset on disconnect, so pullJob re-fetches durable consumer and pulls queued job.
    const pulled = await activeBus.pullJob(1_500);
    assert.ok(pulled, "expected queued job to be pulled after WSS reconnect");
    assert.equal(pulled.job.jobId, "job-after-restart-1");
    assert.ok(
      restarted.consumerInfoHits() >= 1,
      "must re-fetch JetStream consumer after reconnect",
    );
    await pulled.ack();

    // Pre-restart cancel subscription must continue working after reconnect.
    restarted.sendCancel(machineId, "job-after-restart-1", "control_cancelled");
    await waitFor(() => cancels.some((c) => c.jobId === "job-after-restart-1"), 3_000);

    // Suppress unused counter warning while documenting outage duration.
    assert.ok(failedDialAttempts >= 0 && errors.length >= 1);
    await (typeof cancelSub === "function" ? cancelSub() : cancelSub.unsubscribe());
  } finally {
    await bus?.close();
    await srv2?.close(true);
  }
});

test("createNatsRunnerBus detects half-open WSS socket via ping timeout and recovers via bus-level redial if nc closes", async () => {
  const machineId = "m-wss-halfopen";
  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());

  // Part 1: Half-open blackhole detection (server stops replying PONG) -> reconnects cleanly.
  const srv = await startRestartableNatsWsServer({ machineId });
  const bus = await createNatsRunnerBus({
    machineId,
    natsUrl: "nats://127.0.0.1:1",
    wsFallbackUrl: `ws://127.0.0.1:${srv.port}/nats`,
    preferWs: true,
    seed,
    connectTimeoutMs: 500,
    pingIntervalMs: 80,
    maxPingOut: 2,
    reconnectTimeWaitMs: 40,
    maxReconnectDelayMs: 80,
  } as Parameters<typeof createNatsRunnerBus>[0]);
  try {
    await bus.publishHeartbeat({
      machineId,
      devices: [],
      activeJobs: [],
      at: Date.now(),
    });
    await waitFor(() => srv.heartbeats.length >= 1);
    const initialConns = srv.connections();

    // Stop answering NATS PING frames so the socket appears half-open; restore PONG once reconnect fires.
    const hbBeforeStale = srv.heartbeats.length;
    srv.setIgnorePings(true);
    setTimeout(() => srv.setIgnorePings(false), 320);

    await waitFor(
      () => srv.connections() > initialConns && srv.heartbeats.length > hbBeforeStale,
      4_000,
    );
    const hbBefore = srv.heartbeats.length;
    await bus.publishHeartbeat({
      machineId,
      devices: [],
      activeJobs: [],
      at: Date.now(),
    });
    await waitFor(() => srv.heartbeats.length > hbBefore, 3_000);
  } finally {
    await bus.close();
    await srv.close(true);
  }

  // Part 2: Unexpected nc.close() (e.g. finite maxReconnectAttempts exhausted) triggers bus-level redial + cancel re-attach.
  const srvA = await startRestartableNatsWsServer({ machineId });
  const portA = srvA.port;
  let srvB: MockNatsWsServer | null = null;
  const cancels: string[] = [];
  const bus2 = await createNatsRunnerBus({
    machineId,
    natsUrl: "nats://127.0.0.1:1",
    wsFallbackUrl: `ws://127.0.0.1:${portA}/nats`,
    preferWs: true,
    seed,
    connectTimeoutMs: 300,
    maxReconnectAttempts: 1,
    reconnectTimeWaitMs: 30,
    maxReconnectDelayMs: 60,
  } as Parameters<typeof createNatsRunnerBus>[0]);
  try {
    await bus2.subscribeCancel((m) => {
      cancels.push(m.jobId);
    });
    await bus2.publishHeartbeat({ machineId, devices: [], activeJobs: [], at: Date.now() });
    await waitFor(() => srvA.heartbeats.length >= 1);

    // Tear down server long enough for NATS client's maxReconnectAttempts=1 to close nc permanently.
    await srvA.close(true);
    await new Promise((r) => setTimeout(r, 250));

    // Restart server: bus-level redial loop must reconnect a fresh NatsConnection and re-subscribe cancel.
    const restartedB = await startRestartableNatsWsServer({ port: portA, machineId });
    srvB = restartedB;
    await waitFor(() => restartedB.connections() >= 1 && restartedB.heartbeats.length >= 1, 5_000);

    restartedB.sendCancel(machineId, "job-redial-cancel", "cancelled");
    await waitFor(() => cancels.includes("job-redial-cancel"), 3_000);

    // Closing bus while disconnected must finish promptly without hanging on nc.drain().
    await restartedB.close(true);
    srvB = null;
    await new Promise((r) => setTimeout(r, 80));
    const closeStart = Date.now();
    await bus2.close();
    assert.ok(Date.now() - closeStart < 2_000, "bus.close() while disconnected must not hang");
  } finally {
    await bus2.close();
    await srvB?.close(true);
  }
});

test("createNatsRunnerBus does not emit uncaughtException when WS handshake times out in CONNECTING state", async () => {
  const stallTcp = createTcpServer((sock) => {
    sock.resume();
  });
  await new Promise<void>((resolve) => stallTcp.listen(0, "127.0.0.1", () => resolve()));
  const stallPort = (stallTcp.address() as AddressInfo).port;
  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);
  try {
    await assert.rejects(
      createNatsRunnerBus({
        machineId: "m-stall-handshake",
        natsUrl: "nats://127.0.0.1:1",
        wsFallbackUrl: `ws://127.0.0.1:${stallPort}/nats`,
        preferWs: true,
        seed,
        connectTimeoutMs: 120,
      }),
    );
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(uncaught.length, 0, `unexpected uncaughtException: ${String(uncaught[0])}`);
  } finally {
    process.off("uncaughtException", onUncaught);
    await new Promise<void>((resolve) => stallTcp.close(() => resolve()));
  }
});
