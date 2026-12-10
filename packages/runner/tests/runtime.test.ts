import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import type { HarnessEvent, HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { WebSocketServer } from "ws";
import {
  bootControlRuntime,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
} from "../../control/src/index.ts";
import { createTestBus } from "../../control/tests/helpers/bus-test.ts";
import { createTestPgSql } from "../../control/tests/helpers/pg-test.ts";
import { submitWorkerTools } from "../../control/tests/helpers/worker-submit.ts";
import {
  bootRunnerDaemon,
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  joinMachine,
  resolveJobRepoUrl,
} from "../src/index.ts";

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function seedRunnerConfig(
  dir: string,
  overrides?: Partial<{ machineId: string; wallPlugin: string }>,
) {
  await mkdir(dir, { recursive: true });
  const machineId = overrides?.machineId ?? "m_runtime_test";
  const kp = createUser();
  const seed = new TextDecoder().decode(kp.getSeed());
  await writeFile(join(dir, "runner.nk"), `${seed}\n`, { mode: 0o600 });
  await writeFile(
    join(dir, "runner.json"),
    `${JSON.stringify(
      {
        machineId,
        controlUrl: "http://127.0.0.1:8800",
        natsUrl: "nats://127.0.0.1:4222",
        wallPlugin: overrides?.wallPlugin ?? "wall-host",
        wallVersion: "1.0.0",
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return { machineId, seed, publicKey: kp.getPublicKey() };
}

describe("Runner production daemon runtime (bootRunnerDaemon)", () => {
  test("boots from runner.json + runner.nk, proves wall self-test, emits heartbeats, executes jobs, and stops cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-runner-rt-"));
    const configDir = join(dir, "cfg");
    const bus = createTestBus();
    await bus.provisionStreams();

    try {
      const { machineId } = await seedRunnerConfig(configDir);
      await bus.ensureRunnerConsumer(machineId);
      const runnerPort = bus.createRunnerPort(machineId);

      let readyInfo: { machineId: string; wallProofDigest: string; devicesCount: number } | null =
        null;
      const handle = await bootRunnerDaemon({
        configDir,
        bus: runnerPort,
        wall: createHostTestWallPlugin(),
        devicePlugins: createBuiltinDevicePlugins(),
        heartbeatIntervalMs: 50,
        pollTimeoutMs: 50,
        onReady: (info) => {
          readyInfo = info;
        },
      });

      try {
        assert.equal(handle.machineId, machineId);
        assert.match(handle.wallProofDigest, /^[0-9a-f]{64}$/);
        assert.ok(readyInfo !== null);
        const ready: { machineId: string; wallProofDigest: string; devicesCount: number } =
          readyInfo;
        assert.equal(ready.machineId, machineId);
        assert.equal(ready.wallProofDigest, handle.wallProofDigest);
        assert.ok(ready.devicesCount >= 1);

        // Heartbeats are emitted on boot and periodically
        await waitFor(() => bus.heartbeats.length >= 2);
        assert.equal(bus.heartbeats[0]?.machineId, machineId);

        // Execute a real job dispatched via ControlBus
        const jobId = "job-runner-rt-1";
        await bus.dispatchJob(machineId, {
          jobId,
          runId: "run-rt-1",
          kind: "measure",
          deviceIds: ["cpu-0"],
          deadlineAt: Date.now() + 10_000,
          command: [
            process.execPath,
            "-e",
            'console.log("step ok"); console.log(JSON.stringify({ time_ms: 1.75, gflops: 12.4 }));',
          ],
        });

        await waitFor(() => bus.jobResults.some((r) => r.jobId === jobId));
        const res = bus.jobResults.find((r) => r.jobId === jobId);
        assert.ok(res);
        assert.equal(res.outcome, "ok");
        assert.equal(res.machineId, machineId);
        assert.equal(res.metrics?.primary, 1.75);
        assert.ok(res.artifactsDigest && res.artifactsDigest.length === 64);

        // Dedup ledger persisted under configDir/dedup.json
        const dedup = JSON.parse(await readFile(join(configDir, "dedup.json"), "utf8")) as Record<
          string,
          unknown
        >;
        assert.ok(Object.hasOwn(dedup, jobId));
      } finally {
        await handle.stop();
        // Idempotent second stop
        await handle.stop();
      }

      // No heartbeats emitted after stop()
      const hbAfterStop = bus.heartbeats.length;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(bus.heartbeats.length, hbAfterStop);
    } finally {
      await bus.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("shuts down cleanly when AbortSignal aborts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-runner-abort-"));
    const bus = createTestBus();
    await bus.provisionStreams();

    try {
      const { machineId } = await seedRunnerConfig(dir);
      const ac = new AbortController();
      const handle = await bootRunnerDaemon({
        configDir: dir,
        bus: bus.createRunnerPort(machineId),
        wall: createHostTestWallPlugin(),
        devicePlugins: createBuiltinDevicePlugins(),
        heartbeatIntervalMs: 40,
        pollTimeoutMs: 50,
        signal: ac.signal,
      });
      await waitFor(() => bus.heartbeats.length >= 1);
      ac.abort("shutdown_signal");
      await handle.stop();
      const count = bus.heartbeats.length;
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(bus.heartbeats.length, count);
    } finally {
      await bus.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fails closed when runner.json, runner.nk, or wall self-test is missing or invalid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-runner-fail-"));
    const bus = createTestBus();

    try {
      // 1. Missing runner.json
      await assert.rejects(
        bootRunnerDaemon({
          configDir: join(dir, "empty"),
          bus: bus.createRunnerPort("m_missing"),
          wall: createHostTestWallPlugin(),
        }),
        /runner\.json/i,
      );

      // 2. runner.json present, runner.nk missing
      const noKeyDir = join(dir, "no-key");
      await mkdir(noKeyDir, { recursive: true });
      await writeFile(
        join(noKeyDir, "runner.json"),
        JSON.stringify({
          machineId: "m_nokey",
          controlUrl: "http://127.0.0.1:8800",
          natsUrl: "nats://127.0.0.1:4222",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
        }),
      );
      await assert.rejects(
        bootRunnerDaemon({
          configDir: noKeyDir,
          bus: bus.createRunnerPort("m_nokey"),
          wall: createHostTestWallPlugin(),
        }),
        /runner\.nk/i,
      );

      // 3. Corrupt NKey seed rejected without leaking seed text
      const badKeyDir = join(dir, "bad-key");
      await seedRunnerConfig(badKeyDir, { machineId: "m_badkey" });
      await writeFile(join(badKeyDir, "runner.nk"), "SECRET_INVALID_SEED_SENTINEL\n", {
        mode: 0o600,
      });
      await assert.rejects(
        bootRunnerDaemon({
          configDir: badKeyDir,
          bus: bus.createRunnerPort("m_badkey"),
          wall: createHostTestWallPlugin(),
        }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /invalid ed25519 nkey/i);
          assert.ok(!msg.includes("SECRET_INVALID_SEED_SENTINEL"));
          return true;
        },
      );

      // 4. Wall self-test failure fails closed
      const badWallDir = join(dir, "bad-wall");
      await seedRunnerConfig(badWallDir, { machineId: "m_badwall" });
      await assert.rejects(
        bootRunnerDaemon({
          configDir: badWallDir,
          bus: bus.createRunnerPort("m_badwall"),
          wall: createHostTestWallPlugin({ failProbe: "secret_read" }),
          devicePlugins: createBuiltinDevicePlugins(),
        }),
        /self-test failed/i,
      );
    } finally {
      await bus.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("full live Control + RunnerDaemon E2E: joinMachine, heartbeat self_test, real Git-HTTP fetch, and real matmul-cpu benchmark execution", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-full-e2e-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const scriptedHarness: HarnessPlugin = {
      id: "scripted-full-e2e",
      name: "Scripted Full E2E",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: false,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(): AsyncIterable<HarnessEvent> {
            if (spec.role === "advisor") {
              yield {
                type: "text_delta",
                delta: JSON.stringify({
                  finding: { kind: "clean", summary: "Scripted advisor check passed." },
                }),
              };
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            assert.ok(writeTool);
            const ac = new AbortController();
            await writeTool.execute(
              { path: "src/matmul.mjs", content: MATMUL_CPU_OPTIMIZED_KERNEL },
              { signal: ac.signal, callId: "c1" },
            );
            await submitWorkerTools(spec.tools, {
              summary: "Switched matmul to i-k-j unrolled loop.",
            });
            yield { type: "text_delta", delta: "Switched matmul to i-k-j unrolled loop." };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer(_t, id) {
            return { id: id ?? "s", mode: "queued" };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const ctl = await bootControlRuntime({
      dataDir: join(dir, "control-data"),
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      harness: scriptedHarness,
      maxAttemptsPerRun: 1,
      hillClimbBlocks: 2,
      trialPollMs: 10,
      connectRetries: 1,
      retryDelayMs: 10,
    });
    let runnerHandle: Awaited<ReturnType<typeof bootRunnerDaemon>> | null = null;

    try {
      const auth = {
        principalId: "owner:e2e",
        grant: createGrantFromProfile({
          id: "g-owner-e2e",
          label: "e2e",
          profile: "owner",
          grantedBy: "test",
        }),
        nowMs: Date.now(),
      };

      assert.ok(ctl.server.providerStore);
      await ctl.server.providerStore.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });

      const { token } = await ctl.server.door.execute(
        "machines.token_create",
        { label: "real-runner", ttlSeconds: 300 },
        auth,
      );
      const devicePlugins = createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1, 0.1, 0.1] } });
      const runnerCfgDir = join(dir, "runner-cfg");
      // Uses wallMode: "host" directly without manual wall injection (#6)
      const joined = await joinMachine({
        controlUrl: ctl.url,
        token,
        configDir: runnerCfgDir,
        name: "real-runner",
        wallMode: "host",
        devicePlugins,
        skipService: true,
      });
      assert.equal(joined.config.wallPlugin, "wall-host");

      runnerHandle = await bootRunnerDaemon({
        configDir: runnerCfgDir,
        bus: bus.createRunnerPort(joined.machineId),
        devicePlugins,
        heartbeatIntervalMs: 60,
        pollTimeoutMs: 50,
      });

      // Runner heartbeat triggers Control's real self_test job -> runner executes it -> wallPassed becomes true
      await waitFor(
        () => ctl.server.record.getState().machines[joined.machineId]?.wallPassed === true,
        8_000,
      );

      // Start real matmul-cpu campaign: Control dispatches real bench.mjs + check.mjs jobs to RunnerDaemon!
      const cmp = await ctl.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );
      const { runId } = await ctl.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      );

      await waitFor(() => ctl.server.record.getState().runs[runId]?.status === "completed", 20_000);

      const attempts = Object.values(ctl.server.record.getState().attempts).filter(
        (a) => a.runId === runId,
      );
      assert.equal(attempts.length, 1);
      assert.ok(
        attempts[0]?.verdict,
        "attempt must have a statistical judge verdict from real bench.mjs runs",
      );
      const judgeJobIds = new Set(
        Object.values(ctl.server.record.getState().jobs)
          .filter((j) => j.runId === runId && j.kind !== "worker_preview")
          .map((j) => j.jobId),
      );
      const previewJobIds = new Set(
        Object.values(ctl.server.record.getState().jobs)
          .filter((j) => j.runId === runId && j.kind === "worker_preview")
          .map((j) => j.jobId),
      );
      assert.ok(
        previewJobIds.size >= 1,
        "worker_preview jobs must run on the real RunnerDaemon before submit_attempt",
      );
      assert.equal(
        bus.jobResults.filter(
          (r) => r.runId === runId && r.outcome === "ok" && judgeJobIds.has(r.jobId),
        ).length,
        5,
        "2 interleaved AB/BA blocks (4 jobs) + 1 held-out case = 5 real passing Judge benchmark jobs",
      );
    } finally {
      if (runnerHandle) await runnerHandle.stop();
      await ctl.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("worker self_test job runs active wall.selfTest() bound to nonce and fails closed on broken wall (#7)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-worker-selftest-"));
    const bus = createTestBus();
    await bus.provisionStreams();
    try {
      const { createRunnerWorker } = await import("../src/index.ts");
      const machineId = "m_selftest_unit";
      await bus.ensureRunnerConsumer(machineId);
      const port = bus.createRunnerPort(machineId);

      // Healthy wall returns nonce-bound 64-hex digest and ignores command: ["true"]
      const workerOk = createRunnerWorker({
        machineId,
        bus: port,
        wall: createHostTestWallPlugin(),
        workRoot: join(dir, "work-ok"),
        devicePlugins: createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1, 0.1, 0.1] } }),
      });
      const res1 = await workerOk.processOne({
        job: {
          jobId: "st-1",
          runId: "system",
          kind: "self_test",
          deviceIds: [],
          deadlineAt: Date.now() + 10_000,
          command: ["true"],
          env: { THERMITE_SELF_TEST_NONCE: "nonce-alpha" },
        },
        ack: async () => {},
      });
      const res2 = await workerOk.processOne({
        job: {
          jobId: "st-2",
          runId: "system",
          kind: "self_test",
          deviceIds: [],
          deadlineAt: Date.now() + 10_000,
          command: ["true"],
          env: { THERMITE_SELF_TEST_NONCE: "nonce-beta" },
        },
        ack: async () => {},
      });
      assert.equal(res1.outcome, "ok");
      assert.match(res1.artifactsDigest ?? "", /^[0-9a-f]{64}$/);
      assert.notEqual(res1.artifactsDigest, res2.artifactsDigest, "nonce must bind proof digest");

      // Broken wall returns outcome: "invalid" even when command: ["true"] is supplied
      const workerBad = createRunnerWorker({
        machineId,
        bus: port,
        wall: createHostTestWallPlugin({ failProbe: "network_egress" }),
        workRoot: join(dir, "work-bad"),
        devicePlugins: createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1, 0.1, 0.1] } }),
      });
      const resBad = await workerBad.processOne({
        job: {
          jobId: "st-bad",
          runId: "system",
          kind: "self_test",
          deviceIds: [],
          deadlineAt: Date.now() + 10_000,
          command: ["true"],
          env: { THERMITE_SELF_TEST_NONCE: "nonce-gamma" },
        },
        ack: async () => {},
      });
      assert.equal(resBad.outcome, "invalid");
      assert.ok(resBad.errorHash);
      await port.close();
    } finally {
      await bus.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("resolveJobRepoUrl rewrites internal/loopback /git/ URLs, preserves external URLs, and bootRunnerDaemon wires controlUrl and THERMITE_NATS_PREFER_WS=1", async () => {
    // Pure helper unit assertions
    assert.equal(
      resolveJobRepoUrl("http://127.0.0.1:8800/git/matmul-cpu.git", "https://thermite.example"),
      "https://thermite.example/git/matmul-cpu.git",
    );
    assert.equal(
      resolveJobRepoUrl(
        "http://127.0.0.1:8800/git/matmul-cpu.git?depth=1",
        "https://thermite.example/app/",
      ),
      "https://thermite.example/app/git/matmul-cpu.git?depth=1",
    );
    for (const internalRepo of [
      "http://0.0.0.0:8800/git/matmul-cpu.git",
      "http://localhost:8800/git/matmul-cpu.git",
      "http://[::1]:8800/git/matmul-cpu.git",
      "http://[::]:8800/git/matmul-cpu.git",
      "http://control:8800/git/matmul-cpu.git",
    ]) {
      assert.equal(
        resolveJobRepoUrl(internalRepo, "http://203.0.113.10:8800"),
        "http://203.0.113.10:8800/git/matmul-cpu.git",
        `expected rewrite for ${internalRepo}`,
      );
    }

    // Never touches external Git URLs, non-/git/ paths, or when controlUrl is missing/wildcard
    assert.equal(
      resolveJobRepoUrl("https://github.com/org/repo.git", "https://thermite.example"),
      "https://github.com/org/repo.git",
    );
    assert.equal(
      resolveJobRepoUrl("https://github.com/git/repo.git", "https://thermite.example"),
      "https://github.com/git/repo.git",
    );
    assert.equal(
      resolveJobRepoUrl("http://127.0.0.1:8800/api/repo.git", "https://thermite.example"),
      "http://127.0.0.1:8800/api/repo.git",
    );
    assert.equal(
      resolveJobRepoUrl("http://127.0.0.1:8800/git/matmul-cpu.git"),
      "http://127.0.0.1:8800/git/matmul-cpu.git",
    );
    assert.equal(
      resolveJobRepoUrl("http://127.0.0.1:8800/git/matmul-cpu.git", "http://0.0.0.0:8800"),
      "http://127.0.0.1:8800/git/matmul-cpu.git",
    );
    assert.equal(
      resolveJobRepoUrl("http://127.0.0.1:8800/git/matmul-cpu.git", "http://127.0.0.1:8800"),
      "http://127.0.0.1:8800/git/matmul-cpu.git",
    );

    // Integration: bootRunnerDaemon forwards THERMITE_NATS_PREFER_WS=1 to createNatsRunnerBus
    // so it connects directly to wsFallbackUrl WITHOUT touching the TCP natsUrl listener.
    const dir = await mkdtemp(join(tmpdir(), "thermite-runner-prefer-ws-"));
    let tcpConnections = 0;
    let wsConnections = 0;
    const wsFrames: string[] = [];

    const tcpTrap = createServer((sock) => {
      tcpConnections += 1;
      sock.destroy();
    });
    await new Promise<void>((r) => tcpTrap.listen(0, "127.0.0.1", r));
    const tcpPort = (tcpTrap.address() as AddressInfo).port;

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/nats" });
    await new Promise<void>((r) => wss.once("listening", r));
    const wsPort = (wss.address() as AddressInfo).port;
    wss.on("connection", (sock) => {
      wsConnections += 1;
      let inboxSid = "1";
      const info = JSON.stringify({
        server_id: "prefer-ws-test",
        version: "2.11.0",
        proto: 1,
        max_payload: 1048576,
        headers: true,
        nonce: "prefer-ws-nonce-1",
      });
      sock.send(Buffer.from(`INFO ${info}\r\n`));
      sock.on("message", (raw) => {
        const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
        wsFrames.push(text);
        const subMatch = /SUB\s+_INBOX\.[^\s]+\s+(\S+)/.exec(text);
        if (subMatch?.[1]) inboxSid = subMatch[1];
        const jsMatch = /PUB\s+\$JS\.API\.[^\s]+\s+(\S+)\s+\d+/.exec(text);
        if (jsMatch?.[1]) {
          const body = JSON.stringify({
            error: { code: 404, err_code: 10014, description: "consumer not found" },
          });
          sock.send(
            Buffer.from(`MSG ${jsMatch[1]} ${inboxSid} ${Buffer.byteLength(body)}\r\n${body}\r\n`),
          );
        }
        if (text.includes("PING\r\n")) sock.send(Buffer.from("PONG\r\n"));
      });
    });

    const prevPreferWs = process.env.THERMITE_NATS_PREFER_WS;
    process.env.THERMITE_NATS_PREFER_WS = "1";
    try {
      const cfgDir = join(dir, "cfg");
      const { machineId } = await seedRunnerConfig(cfgDir, { machineId: "m_prefer_ws" });
      await writeFile(
        join(cfgDir, "runner.json"),
        `${JSON.stringify(
          {
            machineId,
            controlUrl: "https://thermite.example",
            natsUrl: `nats://127.0.0.1:${tcpPort}`,
            wsFallbackUrl: `ws://127.0.0.1:${wsPort}/nats`,
            wallPlugin: "wall-host",
            wallVersion: "1.0.0",
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );

      const handle = await bootRunnerDaemon({
        configDir: cfgDir,
        wall: createHostTestWallPlugin(),
        devicePlugins: createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1, 0.1, 0.1] } }),
        heartbeatIntervalMs: 60_000,
      });
      try {
        await waitFor(() => wsFrames.some((f) => f.includes(`PUB t.machine.${machineId}.hb`)));
        assert.equal(wsConnections, 1, "THERMITE_NATS_PREFER_WS=1 must connect over WebSocket");
        assert.equal(tcpConnections, 0, "THERMITE_NATS_PREFER_WS=1 must bypass TCP NATS");
      } finally {
        await handle.stop();
      }
    } finally {
      if (prevPreferWs === undefined) delete process.env.THERMITE_NATS_PREFER_WS;
      else process.env.THERMITE_NATS_PREFER_WS = prevPreferWs;
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => tcpTrap.close(() => r()));
      await rm(dir, { recursive: true, force: true });
    }

    // Integration: bootRunnerDaemon passes cfg.controlUrl to worker so an unroutable
    // /git/matmul-cpu.git URL is rewritten to cfg.controlUrl before fetching from Control.
    const repoDir = await mkdtemp(join(tmpdir(), "thermite-runner-repo-rewrite-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const ctl = await bootControlRuntime({
      dataDir: join(repoDir, "ctl"),
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      connectRetries: 1,
      retryDelayMs: 10,
    });
    let daemon: Awaited<ReturnType<typeof bootRunnerDaemon>> | null = null;
    try {
      const cfgDir = join(repoDir, "runner-cfg");
      const { machineId } = await seedRunnerConfig(cfgDir, { machineId: "m_repo_rewrite" });
      await writeFile(
        join(cfgDir, "runner.json"),
        `${JSON.stringify(
          {
            machineId,
            controlUrl: ctl.url,
            natsUrl: "nats://127.0.0.1:4222",
            wallPlugin: "wall-host",
            wallVersion: "1.0.0",
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
      await bus.ensureRunnerConsumer(machineId);
      daemon = await bootRunnerDaemon({
        configDir: cfgDir,
        bus: bus.createRunnerPort(machineId),
        wall: createHostTestWallPlugin(),
        devicePlugins: createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1, 0.1, 0.1] } }),
        heartbeatIntervalMs: 60_000,
        pollTimeoutMs: 50,
      });

      const jobId = "job-repo-rewrite-1";
      const jobToken = ctl.server.jobTokens.issue({ jobId, machineId, repoId: "matmul-cpu" });
      await bus.dispatchJob(machineId, {
        jobId,
        runId: "run-rewrite-1",
        kind: "measure",
        deviceIds: ["cpu-0"],
        deadlineAt: Date.now() + 10_000,
        repoUrl: "http://0.0.0.0:8800/git/matmul-cpu.git",
        commitRef: "HEAD",
        jobToken,
        command: [
          process.execPath,
          "-e",
          'const fs=require("node:fs"); if(!fs.existsSync("src/matmul.mjs")) process.exit(2); console.log(JSON.stringify({ ok: 1 }));',
        ],
      });

      await waitFor(() => bus.jobResults.some((r) => r.jobId === jobId));
      const res = bus.jobResults.find((r) => r.jobId === jobId);
      assert.ok(res);
      assert.equal(res.outcome, "ok", JSON.stringify(res));
    } finally {
      if (daemon) await daemon.stop();
      await ctl.close();
      await bus.close();
      await sql.end();
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  test("bootRunnerDaemon exposes all devices unconstrained by default and enforces allowedDevices from runner.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-runner-allowed-"));
    const bus = createTestBus();
    await bus.provisionStreams();

    const gpuCsv = [
      "0, NVIDIA RTX 4090, 24564, 128, 1, 35, 550.54.14",
      "1, NVIDIA A100, 81920, 256, 2, 36, 550.54.14",
    ].join("\n");
    const makePlugins = () =>
      createBuiltinDevicePlugins({
        cpu: { loadAvg: () => [0.1] },
        cuda: {
          execProbe: async (argv) =>
            argv.join(" ").includes("--query-gpu=")
              ? { ok: true, stdout: gpuCsv, stderr: "", exitCode: 0 }
              : { ok: true, stdout: "", stderr: "", exitCode: 0 },
        },
        metal: { platform: "linux" },
      });

    try {
      // 1. Unconstrained runner.json (no allowedDevices) exposes all 3 devices
      const uncDir = join(dir, "unconstrained");
      const { machineId: uncId } = await seedRunnerConfig(uncDir, { machineId: "m_unc" });
      let uncCount = -1;
      const uncHandle = await bootRunnerDaemon({
        configDir: uncDir,
        bus: bus.createRunnerPort(uncId),
        wall: createHostTestWallPlugin(),
        devicePlugins: makePlugins(),
        heartbeatIntervalMs: 60_000,
        pollTimeoutMs: 50,
        onReady: (info) => {
          uncCount = info.devicesCount;
        },
      });
      try {
        assert.equal(uncCount, 3);
        const hb = bus.heartbeats.find((h) => h.machineId === uncId);
        assert.ok(hb);
        assert.deepEqual(
          hb.devices.map((d) => d.id),
          ["cpu-0", "cuda-0", "cuda-1"],
        );
      } finally {
        await uncHandle.stop();
      }

      // 2. Constrained runner.json (allowedDevices: ["cuda-1"]) exposes ONLY cuda-1
      const conDir = join(dir, "constrained");
      const { machineId: conId } = await seedRunnerConfig(conDir, { machineId: "m_con" });
      await writeFile(
        join(conDir, "runner.json"),
        `${JSON.stringify(
          {
            machineId: conId,
            controlUrl: "http://127.0.0.1:8800",
            natsUrl: "nats://127.0.0.1:4222",
            wallPlugin: "wall-host",
            wallVersion: "1.0.0",
            allowedDevices: ["cuda-1"],
          },
          null,
          2,
        )}\n`,
        { mode: 0o600 },
      );
      let conCount = -1;
      const conHandle = await bootRunnerDaemon({
        configDir: conDir,
        bus: bus.createRunnerPort(conId),
        wall: createHostTestWallPlugin(),
        devicePlugins: makePlugins(),
        heartbeatIntervalMs: 60_000,
        pollTimeoutMs: 50,
        onReady: (info) => {
          conCount = info.devicesCount;
        },
      });
      try {
        assert.equal(conCount, 1);
        const hb = bus.heartbeats.find((h) => h.machineId === conId);
        assert.ok(hb);
        assert.deepEqual(
          hb.devices.map((d) => d.id),
          ["cuda-1"],
        );
      } finally {
        await conHandle.stop();
      }

      // 3. Invalid allowedDevices in runner.json fails closed
      const badDir = join(dir, "bad-allowed");
      await seedRunnerConfig(badDir, { machineId: "m_bad_allowed" });
      await writeFile(
        join(badDir, "runner.json"),
        JSON.stringify({
          machineId: "m_bad_allowed",
          controlUrl: "http://127.0.0.1:8800",
          natsUrl: "nats://127.0.0.1:4222",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          allowedDevices: "cpu-0",
        }),
        { mode: 0o600 },
      );
      await assert.rejects(
        bootRunnerDaemon({
          configDir: badDir,
          bus: bus.createRunnerPort("m_bad_allowed"),
          wall: createHostTestWallPlugin(),
        }),
        /allowedDevices/,
      );
    } finally {
      await bus.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("bootRunnerDaemon surfaces worker and NATS errors via onError and logs rate-limited diagnostics to stderr by default", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-runner-diag-"));
    try {
      // 1. Custom onError receives both NATS bus errors ("cancel") and worker errors ("pull_loop").
      const cfgWs = join(dir, "cfg-ws");
      const { machineId } = await seedRunnerConfig(cfgWs, { machineId: "m_diag_ws" });
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/nats" });
      await new Promise<void>((r) => wss.once("listening", r));
      const wsPort = (wss.address() as AddressInfo).port;
      wss.on("connection", (sock) => {
        let inboxSid = "1";
        let sentBadCancel = false;
        const info = JSON.stringify({
          server_id: "diag-test",
          version: "2.11.0",
          proto: 1,
          max_payload: 1048576,
          headers: true,
          nonce: "diag-nonce-1",
        });
        sock.send(Buffer.from(`INFO ${info}\r\n`));
        sock.on("message", (raw) => {
          const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
          const inboxSub = /SUB\s+_INBOX\.[^\s]+\s+(\S+)/.exec(text);
          if (inboxSub?.[1]) inboxSid = inboxSub[1];
          const cancelSub = new RegExp(`SUB\\s+t\\.machine\\.${machineId}\\.cancel\\s+(\\S+)`).exec(
            text,
          );
          if (cancelSub?.[1] && !sentBadCancel) {
            sentBadCancel = true;
            const bad = "{not-json";
            sock.send(
              Buffer.from(
                `MSG t.machine.${machineId}.cancel ${cancelSub[1]} ${Buffer.byteLength(bad)}\r\n${bad}\r\n`,
              ),
            );
          }
          const jsMatch = /PUB\s+\$JS\.API\.[^\s]+\s+(\S+)\s+\d+/.exec(text);
          if (jsMatch?.[1]) {
            const body = JSON.stringify({
              error: { code: 404, err_code: 10014, description: "consumer not found" },
            });
            sock.send(
              Buffer.from(
                `MSG ${jsMatch[1]} ${inboxSid} ${Buffer.byteLength(body)}\r\n${body}\r\n`,
              ),
            );
          }
          if (text.includes("PING\r\n")) sock.send(Buffer.from("PONG\r\n"));
        });
      });

      const prevPreferWs = process.env.THERMITE_NATS_PREFER_WS;
      process.env.THERMITE_NATS_PREFER_WS = "1";
      try {
        await writeFile(
          join(cfgWs, "runner.json"),
          `${JSON.stringify(
            {
              machineId,
              controlUrl: "http://127.0.0.1:8800",
              natsUrl: "nats://127.0.0.1:1",
              wsFallbackUrl: `ws://127.0.0.1:${wsPort}/nats`,
              wallPlugin: "wall-host",
              wallVersion: "1.0.0",
            },
            null,
            2,
          )}\n`,
          { mode: 0o600 },
        );

        const captured: Array<{ ctx: string; msg: string }> = [];
        const handle = await bootRunnerDaemon({
          configDir: cfgWs,
          wall: createHostTestWallPlugin(),
          devicePlugins: createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1] } }),
          heartbeatIntervalMs: 60_000,
          onError: (err, ctx) => {
            captured.push({ ctx, msg: err instanceof Error ? err.message : String(err) });
          },
        });
        try {
          await waitFor(
            () =>
              captured.some((e) => e.ctx === "cancel") &&
              captured.some((e) => e.ctx === "pull_loop"),
          );
          assert.ok(captured.some((e) => e.ctx === "cancel"));
          assert.ok(captured.some((e) => e.ctx === "pull_loop"));
        } finally {
          await handle.stop();
        }
      } finally {
        if (prevPreferWs === undefined) delete process.env.THERMITE_NATS_PREFER_WS;
        else process.env.THERMITE_NATS_PREFER_WS = prevPreferWs;
        await new Promise<void>((r) => wss.close(() => r()));
      }

      // 2. Default stderr logger writes "[thermite-runner] <ctx>: <message>\n" and rate-limits repeats.
      const cfgStderr = join(dir, "cfg-stderr");
      await seedRunnerConfig(cfgStderr, { machineId: "m_diag_stderr" });
      let pullAttempts = 0;
      let hbAttempts = 0;
      const stderrLines: string[] = [];
      const origWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
        const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        if (text.startsWith("[thermite-runner]")) {
          stderrLines.push(text);
          return true;
        }
        return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stderr.write;

      try {
        const handle = await bootRunnerDaemon({
          configDir: cfgStderr,
          wall: createHostTestWallPlugin(),
          devicePlugins: createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1] } }),
          heartbeatIntervalMs: 30,
          bus: {
            transport: "memory",
            async pullJob() {
              pullAttempts += 1;
              await new Promise((r) => setTimeout(r, 10));
              throw new Error("jetstream consumer offline");
            },
            publishJobResult: async () => {},
            publishLive: async () => {},
            async publishHeartbeat() {
              hbAttempts += 1;
              if (hbAttempts > 1) throw new Error("heartbeat publish failed");
            },
            subscribeCancel: async () => ({ unsubscribe() {} }),
            close: async () => {},
          },
        });
        try {
          await waitFor(() => pullAttempts >= 5 && hbAttempts >= 3, 10_000);
        } finally {
          await handle.stop();
        }
      } finally {
        process.stderr.write = origWrite;
      }

      const pullLines = stderrLines.filter((l) =>
        l.includes("[thermite-runner] pull_loop: jetstream consumer offline\n"),
      );
      const hbLines = stderrLines.filter((l) =>
        l.includes("[thermite-runner] hb: heartbeat publish failed\n"),
      );
      assert.equal(
        pullLines.length,
        1,
        `expected rate-limited pull_loop line, got: ${stderrLines}`,
      );
      assert.equal(hbLines.length, 1, `expected rate-limited hb line, got: ${stderrLines}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("bootRunnerDaemon defaults pollTimeoutMs to 5000ms (>= 1000ms JetStream minimum)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-runner-poll-default-"));
    try {
      await seedRunnerConfig(dir, { machineId: "m_poll_default" });
      const seenTimeouts: Array<number | undefined> = [];
      let resolveFirst: (() => void) | null = null;
      const firstPulled = new Promise<void>((r) => {
        resolveFirst = r;
      });
      const handle = await bootRunnerDaemon({
        configDir: dir,
        wall: createHostTestWallPlugin(),
        devicePlugins: createBuiltinDevicePlugins({ cpu: { loadAvg: () => [0.1] } }),
        heartbeatIntervalMs: 60_000,
        bus: {
          transport: "memory",
          async pullJob(timeoutMs) {
            seenTimeouts.push(timeoutMs);
            resolveFirst?.();
            await new Promise((r) => setTimeout(r, 15));
            return null;
          },
          publishJobResult: async () => {},
          publishLive: async () => {},
          publishHeartbeat: async () => {},
          subscribeCancel: async () => ({ unsubscribe() {} }),
          close: async () => {},
        },
      });
      try {
        await firstPulled;
        assert.ok(seenTimeouts.length >= 1);
        assert.equal(seenTimeouts[0], 5_000);
      } finally {
        await handle.stop();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
