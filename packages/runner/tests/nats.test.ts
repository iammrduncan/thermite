import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { WebSocketServer } from "ws";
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
