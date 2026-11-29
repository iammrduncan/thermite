import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import type { HarnessEvent, HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
} from "../../control/src/index.ts";
import { createTestBus } from "../../control/tests/helpers/bus-test.ts";
import { createTestPgSql } from "../../control/tests/helpers/pg-test.ts";
import {
  bootRunnerDaemon,
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  joinMachine,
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
            const writeTool = spec.tools.find((t) => t.name === "write_file");
            assert.ok(writeTool);
            const ac = new AbortController();
            await writeTool.execute(
              { path: "src/matmul.mjs", content: MATMUL_CPU_OPTIMIZED_KERNEL },
              { signal: ac.signal, callId: "c1" },
            );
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
      assert.ok(
        bus.jobResults.filter((r) => r.runId === runId && r.outcome === "ok").length === 5,
        "2 interleaved AB/BA blocks (4 jobs) + 1 held-out case = 5 real passing benchmark jobs",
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
});
