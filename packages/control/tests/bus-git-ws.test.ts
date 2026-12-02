import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";

const execFileAsync = promisify(execFile);

import { JETSTREAM_STREAMS, MAX_JOB_PAYLOAD_BYTES, matchesNatsSubject } from "@thermite/core/bus";
import { isThermiteError } from "@thermite/core/errors";
import { WebSocket, WebSocketServer } from "ws";
import {
  createNatsControlBus,
  encodeJobPayload,
  renderNatsUsersConfig,
  streamSpecToNatsConfig,
} from "../src/bus/index.ts";
import { createGitHttpHandler, createJobTokenStore } from "../src/git-http.ts";
import { attachNatsWsProxy } from "../src/ws-proxy.ts";
import { createTestBus } from "./helpers/bus-test.ts";

function listenServer(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(addr.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

test("renderNatsUsersConfig renders 2 accounts, all 5 NKey principals, deny rules, and rejects invalid input", () => {
  const controlKey = createUser().getPublicKey();
  const sysKey = createUser().getPublicKey();
  const backupKey = createUser().getPublicKey();
  const liveKey = createUser().getPublicKey();
  const runnerA = createUser().getPublicKey();
  const runnerB = createUser().getPublicKey();

  const conf = renderNatsUsersConfig({
    controlPubKey: controlKey,
    systemPubKey: sysKey,
    backupPubKey: backupKey,
    liveReaderPubKey: liveKey,
    runners: [
      { machineId: "m-beta", publicKey: runnerB },
      { machineId: "m-alpha", publicKey: runnerA },
    ],
    wsPort: 9222,
    tls: {
      certFile: "/etc/nats/cert.pem",
      keyFile: "/etc/nats/key.pem",
      caFile: "/etc/nats/ca.pem",
    },
  });

  assert.match(conf, /system_account: SYS/);
  assert.match(conf, /THERMITE \{\n\s+jetstream: enabled/);
  assert.match(conf, /SYS \{\n\s+users: \[/);
  assert.ok(conf.includes(controlKey));
  assert.ok(conf.includes(sysKey));
  assert.ok(conf.includes(backupKey));
  assert.ok(conf.includes(liveKey));
  assert.ok(conf.includes(runnerA));
  assert.ok(conf.includes(runnerB));
  assert.ok(conf.includes('deny: ["$JS.API.STREAM.DELETE.EVENTS"]'));
  assert.ok(conf.includes('deny: [">"]'), "live-reader live_only mode must deny all publishes");
  assert.ok(conf.includes('allow: ["t.live.>"]'));
  assert.ok(conf.includes('"$JS.API.CONSUMER.MSG.NEXT.JOBS.runner-m-alpha"'));
  assert.ok(conf.includes('"_INBOX.m.m-alpha.>"'));
  assert.ok(conf.includes('"$JS.API.STREAM.SNAPSHOT.EVENTS"'));
  assert.ok(conf.includes('"$SYS.REQ.SERVER.*.RELOAD"'));
  assert.ok(conf.includes("port: 9222"));
  // Deterministic runner ordering: m-alpha before m-beta.
  assert.ok(conf.indexOf("runner:m-alpha") < conf.indexOf("runner:m-beta"));

  assert.throws(
    () =>
      renderNatsUsersConfig({
        controlPubKey: controlKey,
        systemPubKey: sysKey,
        runners: [
          { machineId: "dup", publicKey: runnerA },
          { machineId: "dup", publicKey: runnerB },
        ],
      }),
    (err) => isThermiteError(err) && err.code === "CONFLICT",
  );
  assert.throws(
    () =>
      renderNatsUsersConfig({
        controlPubKey: 'bad"\nkey',
        systemPubKey: sysKey,
        runners: [],
      }),
    (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );

  // Stream specs + payload size limit.
  const jobsCfg = streamSpecToNatsConfig(JETSTREAM_STREAMS.JOBS);
  assert.equal(jobsCfg.name, "JOBS");
  assert.equal(jobsCfg.retention, "workqueue");
  assert.equal(jobsCfg.discard_new_per_subject, true);
  assert.equal(jobsCfg.max_msg_size, MAX_JOB_PAYLOAD_BYTES);

  assert.throws(
    () =>
      encodeJobPayload({
        jobId: "j-big",
        runId: "r-1",
        deviceIds: ["cpu-0"],
        kind: "build",
        deadlineAt: 1000,
        reason: "x".repeat(MAX_JOB_PAYLOAD_BYTES),
      }),
    (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
});

test("in-memory test bus enforces stream provisioning, $SYS reload, dedup, workqueue redelivery, LIVE, hb, and cancel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thm-bus-"));
  const bus = createTestBus();

  await bus.provisionStreams();
  assert.deepEqual([...bus.provisionedStreams].sort(), ["EVENTS", "JOBS", "LIVE"]);

  await bus.ensureRunnerConsumer("m-1");
  assert.equal(bus.consumers.get("runner-m-1")?.filterSubject, "t.machine.m-1.job.dispatch");

  const configPath = join(dir, "nats.conf");
  await bus.syncUsersConfig({
    configPath,
    controlPubKey: createUser().getPublicKey(),
    systemPubKey: createUser().getPublicKey(),
    runners: [{ machineId: "m-1", publicKey: createUser().getPublicKey() }],
  });
  assert.equal(bus.reloadCount, 1);
  const cfgStat = await stat(configPath);
  assert.equal(cfgStat.mode & 0o777, 0o600);
  assert.ok((await readFile(configPath, "utf8")).includes("runner:m-1"));

  // Workqueue + Nats-Msg-Id dedup + restart redelivery.
  const job = {
    jobId: "j-1",
    runId: "r-1",
    deviceIds: ["cpu-0"],
    kind: "build" as const,
    deadlineAt: Date.now() + 30_000,
  };
  assert.deepEqual(await bus.dispatchJob("m-1", job), { duplicate: false });
  assert.deepEqual(await bus.dispatchJob("m-1", job), { duplicate: true });

  const runner = bus.createRunnerPort("m-1");
  const firstPull = await runner.pullJob(50);
  assert.equal(firstPull?.job.jobId, "j-1");
  // Simulate crash/restart BEFORE ack -> message must be redelivered!
  bus.simulateRestart();
  const redelivered = await runner.pullJob(50);
  assert.equal(redelivered?.job.jobId, "j-1");
  await redelivered?.ack();
  // After ack, workqueue deletes message -> restart produces nothing.
  bus.simulateRestart();
  assert.equal(await runner.pullJob(20), null);

  // Job result dedup + subscription.
  const receivedResults: string[] = [];
  const resSub = await bus.subscribeJobResults((m) => {
    receivedResults.push(m.jobId);
  });
  assert.deepEqual(
    await runner.publishJobResult({ jobId: "j-1", runId: "r-1", machineId: "m-1", outcome: "ok" }),
    { duplicate: false },
  );
  assert.deepEqual(
    await runner.publishJobResult({ jobId: "j-1", runId: "r-1", machineId: "m-1", outcome: "ok" }),
    { duplicate: true },
  );
  assert.deepEqual(receivedResults, ["j-1"]);
  resSub.unsubscribe();

  // LIVE, heartbeat, cancel.
  const liveSeen: string[] = [];
  const liveSub = await bus.subscribeLive("t.machine.m-1.job.>", (m) => {
    liveSeen.push(`${m.subject}:${String(m.data)}`);
  });
  await runner.publishLive("j-1", "stdout-line");
  assert.deepEqual(liveSeen, ["t.machine.m-1.job.j-1.live:stdout-line"]);
  liveSub.unsubscribe();

  const hbSeen: string[] = [];
  const hbSub = await bus.subscribeHeartbeats((m) => {
    hbSeen.push(m.machineId);
  });
  await runner.publishHeartbeat({ devices: [], activeJobs: [] });
  assert.deepEqual(hbSeen, ["m-1"]);
  hbSub.unsubscribe();

  const cancelsSeen: string[] = [];
  const cancelSub = await runner.subscribeCancel((m) => {
    cancelsSeen.push(`${m.jobId}:${m.reason}`);
  });
  await bus.cancelJob("m-1", "j-1", "timeout");
  assert.deepEqual(cancelsSeen, ["j-1:timeout"]);
  cancelSub.unsubscribe();

  await runner.close();
  await bus.close();
});

test("createGitHttpHandler serves real git clone/fetch with valid job token and blocks invalid/expired/wrong-repo/receive-pack/traversal", async () => {
  const root = await mkdtemp(join(tmpdir(), "thm-git-"));
  const reposDir = join(root, "repos");
  const bareRepo = join(reposDir, "demo.git");
  const seedDir = join(root, "seed");
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Thermite Test",
    GIT_AUTHOR_EMAIL: "test@thermite.local",
    GIT_COMMITTER_NAME: "Thermite Test",
    GIT_COMMITTER_EMAIL: "test@thermite.local",
  };

  execFileSync("git", ["init", "--bare", "-b", "main", bareRepo], { stdio: "pipe" });
  execFileSync("git", ["init", "-b", "main", seedDir], { stdio: "pipe" });
  await writeFile(join(seedDir, "hello.txt"), "hello-thermite-v1\n");
  execFileSync("git", ["-C", seedDir, "add", "hello.txt"], { stdio: "pipe" });
  execFileSync("git", ["-C", seedDir, "commit", "-m", "init"], { env: gitEnv, stdio: "pipe" });
  const commitSha = execFileSync("git", ["-C", seedDir, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", seedDir, "push", bareRepo, "HEAD:refs/heads/main"], { stdio: "pipe" });

  let now = 1_000_000;
  const tokens = createJobTokenStore({ now: () => now, defaultTtlMs: 60_000 });
  const handler = createGitHttpHandler({
    reposDir,
    validateToken: (tok, repoId) => tokens.validate(tok, repoId),
  });

  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end("not-git");
      }
    });
  });
  const port = await listenServer(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Non-/git path falls through.
    const otherRes = await fetch(`${baseUrl}/health`);
    assert.equal(otherRes.status, 404);
    assert.equal(await otherRes.text(), "not-git");

    // Missing token -> 401.
    const noAuth = await fetch(`${baseUrl}/git/demo.git/info/refs?service=git-upload-pack`);
    assert.equal(noAuth.status, 401);
    assert.ok(noAuth.headers.get("www-authenticate")?.includes("Basic"));

    // Invalid token -> 403.
    const badTok = await fetch(`${baseUrl}/git/demo.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: "Bearer bogus" },
    });
    assert.equal(badTok.status, 403);

    // Wrong repo token -> 403.
    const wrongRepoTok = tokens.issue({ jobId: "j1", machineId: "m1", repoId: "other" });
    const wrongRepo = await fetch(`${baseUrl}/git/demo.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Bearer ${wrongRepoTok}` },
    });
    assert.equal(wrongRepo.status, 403);

    // Path traversal -> 403.
    const validTok = tokens.issue({ jobId: "j2", machineId: "m1", repoId: "demo", ttlMs: 10_000 });
    const traversal = await fetch(
      `${baseUrl}/git/..%2Fsecret.git/info/refs?service=git-upload-pack`,
      { headers: { authorization: `Bearer ${validTok}` } },
    );
    assert.equal(traversal.status, 403);

    // Push (git-receive-pack) -> 403 even with valid token.
    const pushRefs = await fetch(`${baseUrl}/git/demo.git/info/refs?service=git-receive-pack`, {
      headers: { authorization: `Bearer ${validTok}` },
    });
    assert.equal(pushRefs.status, 403);
    const pushPost = await fetch(`${baseUrl}/git/demo.git/git-receive-pack`, {
      method: "POST",
      headers: { authorization: `Bearer ${validTok}` },
      body: "",
    });
    assert.equal(pushPost.status, 403);

    // REAL git clone over Basic auth (x-token:<tok>).
    const cloneDir = join(root, "clone");
    await execFileAsync("git", [
      "clone",
      `http://x-token:${validTok}@127.0.0.1:${port}/git/demo.git`,
      cloneDir,
    ]);
    assert.equal(await readFile(join(cloneDir, "hello.txt"), "utf8"), "hello-thermite-v1\n");

    // REAL git fetch by exact 40-char SHA with Bearer extraHeader (matches runner git-fetch).
    const fetchDir = join(root, "fetch");
    execFileSync("git", ["init", fetchDir], { stdio: "pipe" });
    await execFileAsync("git", [
      "-C",
      fetchDir,
      "-c",
      `http.extraHeader=Authorization: Bearer ${validTok}`,
      "fetch",
      "--depth=1",
      `${baseUrl}/git/demo.git`,
      commitSha,
    ]);
    const fetchedSha = execFileSync("git", ["-C", fetchDir, "rev-parse", "FETCH_HEAD"], {
      encoding: "utf8",
    }).trim();
    assert.equal(fetchedSha, commitSha);

    // Expiry blocks subsequent request.
    now += 10_001;
    const expired = await fetch(`${baseUrl}/git/demo.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Bearer ${validTok}` },
    });
    assert.equal(expired.status, 403);

    // Revocation blocks immediately.
    const revTok = tokens.issue({ jobId: "j3", machineId: "m1", repoId: "demo" });
    tokens.revoke(revTok);
    const revoked = await fetch(`${baseUrl}/git/demo.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Bearer ${revTok}` },
    });
    assert.equal(revoked.status, 403);
  } finally {
    await closeServer(server);
  }
});

test("attachNatsWsProxy relays text/binary frames and close codes bidirectionally over loopback HTTP", async () => {
  const upstreamWss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => upstreamWss.once("listening", () => resolve()));
  const upstreamPort = (upstreamWss.address() as AddressInfo).port;

  upstreamWss.on("connection", (ws) => {
    ws.on("message", (data, isBinary) => {
      if (!isBinary && data.toString("utf8") === "close-me") {
        ws.close(4001, "upstream-bye");
        return;
      }
      ws.send(data, { binary: isBinary });
    });
  });

  const proxyServer = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const proxy = attachNatsWsProxy(proxyServer, {
    upstreamUrl: `ws://127.0.0.1:${upstreamPort}`,
    path: "/nats",
  });
  const proxyPort = await listenServer(proxyServer);

  try {
    const client = new WebSocket(`ws://127.0.0.1:${proxyPort}/nats`);
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });

    const replies: Array<{ text?: string; bin?: Buffer }> = [];
    const twoReplies = new Promise<void>((resolve) => {
      client.on("message", (data, isBinary) => {
        if (isBinary) replies.push({ bin: Buffer.from(data as Buffer) });
        else replies.push({ text: data.toString("utf8") });
        if (replies.length === 2) resolve();
      });
    });

    client.send("PING\r\n");
    client.send(Buffer.from([0xde, 0xad, 0xbe, 0xef]), { binary: true });
    await twoReplies;

    assert.equal(replies[0]?.text, "PING\r\n");
    assert.deepEqual(replies[1]?.bin, Buffer.from([0xde, 0xad, 0xbe, 0xef]));

    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      client.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
    });
    client.send("close-me");
    assert.deepEqual(await closed, { code: 4001, reason: "upstream-bye" });
  } finally {
    await proxy.close();
    await closeServer(proxyServer);
    await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
  }
});

test("NATS control bus reloadServer targets $SYS.REQ.SERVER.<server_id>.RELOAD and throws on JSON error replies", async () => {
  const reloadSubjects: string[] = [];
  let reloadReply = "";
  const sockets = new Set<Socket>();

  const startFakeNats = async (serverId: string) => {
    const tcp = createTcpServer((sock) => {
      sockets.add(sock);
      sock.once("close", () => sockets.delete(sock));
      const subs = new Map<string, string>();
      const addr = tcp.address() as AddressInfo;
      const info = {
        server_id: serverId,
        server_name: "fake-nats",
        version: "2.15.1",
        proto: 1,
        host: "127.0.0.1",
        port: addr.port,
        headers: true,
        max_payload: 1_048_576,
        nonce: "test-nonce-123",
      };
      sock.write(`INFO ${JSON.stringify(info)}\r\n`);

      let buf = Buffer.alloc(0);
      const replyTo = (replySubj: string, body: string) => {
        for (const [sid, pat] of subs) {
          if (matchesNatsSubject(pat, replySubj)) {
            const payload = Buffer.from(body, "utf8");
            sock.write(`MSG ${replySubj} ${sid} ${payload.byteLength}\r\n`);
            sock.write(payload);
            sock.write("\r\n");
            return;
          }
        }
      };

      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const nl = buf.indexOf("\r\n");
          if (nl === -1) break;
          const line = buf.subarray(0, nl).toString("utf8");
          const parts = line.split(" ");
          const op = parts[0]?.toUpperCase() ?? "";
          if (op === "PUB" || op === "HPUB") {
            const totalBytes = Number(parts.at(-1));
            const end = nl + 2 + totalBytes + 2;
            if (buf.byteLength < end) break;
            buf = buf.subarray(end);
            const subj = parts[1] ?? "";
            const reply =
              (op === "PUB" && parts.length === 4) || (op === "HPUB" && parts.length === 5)
                ? (parts[2] ?? "")
                : "";
            if (subj === "$JS.API.INFO" && reply) {
              replyTo(
                reply,
                JSON.stringify({
                  memory: 0,
                  storage: 0,
                  streams: 0,
                  consumers: 0,
                  limits: { max_memory: -1, max_storage: -1, max_streams: -1, max_consumers: -1 },
                }),
              );
            } else if (subj.startsWith("$SYS.REQ.SERVER.") && reply) {
              reloadSubjects.push(subj);
              replyTo(reply, reloadReply);
            }
            continue;
          }
          buf = buf.subarray(nl + 2);
          if (op === "PING") {
            sock.write("PONG\r\n");
          } else if (op === "SUB") {
            const subj = parts[1] ?? "";
            const sid = parts.at(-1) ?? "";
            if (subj && sid) subs.set(sid, subj);
          } else if (op === "UNSUB") {
            const sid = parts[1] ?? "";
            if (sid) subs.delete(sid);
          }
        }
      });
    });

    const port = await new Promise<number>((resolve, reject) => {
      tcp.once("error", reject);
      tcp.listen(0, "127.0.0.1", () => resolve((tcp.address() as AddressInfo).port));
    });
    return {
      port,
      close: async () => {
        for (const s of sockets) s.destroy();
        await new Promise<void>((resolve) => tcp.close(() => resolve()));
      },
    };
  };

  // encodeJobPayload preserves optional limits fields
  const encoded = encodeJobPayload({
    jobId: "j-lim",
    runId: "r-1",
    deviceIds: ["cuda-0"],
    kind: "measure",
    deadlineAt: 1000,
    limits: {
      cpuCores: 4,
      memoryMb: 8192,
      diskMb: 1024,
      maxProcs: 64,
      gpuCount: 1,
      gpuMemoryMb: 16384,
    },
  });
  const decoded = JSON.parse(new TextDecoder().decode(encoded)) as {
    limits?: Record<string, number>;
  };
  assert.deepEqual(decoded.limits, {
    cpuCores: 4,
    memoryMb: 8192,
    diskMb: 1024,
    maxProcs: 64,
    gpuCount: 1,
    gpuMemoryMb: 16384,
  });

  const controlSeed = createUser().getSeed();
  const systemSeed = createUser().getSeed();

  const srv = await startFakeNats("ND2151REALSERVERID");
  const bus = await createNatsControlBus({
    servers: `nats://127.0.0.1:${srv.port}`,
    controlSeed,
    systemSeed,
    timeoutMs: 2_000,
  });
  try {
    // 1. Empty reply succeeds and targets exact server_id subject (NOT PING.RELOAD)
    reloadReply = "";
    await bus.reloadServer();
    assert.deepEqual(reloadSubjects, ["$SYS.REQ.SERVER.ND2151REALSERVERID.RELOAD"]);

    // 2. Non-error JSON reply succeeds
    reloadReply = JSON.stringify({
      server: { id: "ND2151REALSERVERID" },
      data: { status: "reloaded" },
    });
    await bus.reloadServer();
    assert.equal(reloadSubjects.length, 2);

    // 3. Structured NATS JSON { error: { code, description } } throws ThermiteError("INTERNAL")
    reloadReply = JSON.stringify({
      server: { id: "ND2151REALSERVERID" },
      error: { code: 500, description: "parse error in users.conf line 42" },
    });
    await assert.rejects(
      () => bus.reloadServer(),
      (err) =>
        isThermiteError(err) &&
        err.code === "INTERNAL" &&
        /parse error in users\.conf line 42/.test(err.message),
    );

    // 4. String JSON { error: "..." } throws ThermiteError("INTERNAL")
    reloadReply = JSON.stringify({ error: "reload permission denied" });
    await assert.rejects(
      () => bus.reloadServer(),
      (err) =>
        isThermiteError(err) &&
        err.code === "INTERNAL" &&
        /reload permission denied/.test(err.message),
    );
  } finally {
    await bus.close();
    await srv.close();
  }
});
