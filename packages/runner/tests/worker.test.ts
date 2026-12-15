import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WallPlugin, ZoneSpec } from "@thermite/core/plugin";
import {
  createHostTestWallPlugin,
  createRunnerWorker,
  type RunnerBus,
  type RunnerDevicePlugin,
  type RunnerLiveChunk,
} from "../src/index.ts";

function createNoopBus(): RunnerBus {
  return {
    transport: "memory",
    pullJob: async () => null,
    publishJobResult: async () => {},
    publishLive: async () => {},
    publishHeartbeat: async () => {},
    subscribeCancel: async () => ({ unsubscribe() {} }),
    close: async () => {},
  };
}

test("createRunnerWorker forwards cpuCores to zoneSpec.limits and sets CPU/RAM/GPU resource env vars without overriding explicit job.env", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-resources-"));
  try {
    const seenSpecs: ZoneSpec[] = [];
    const seenEnvs: Array<Record<string, string> | undefined> = [];
    const baseWall = createHostTestWallPlugin();
    const spyWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        seenSpecs.push(spec);
        const zone = await baseWall.createZone(spec);
        return {
          ...zone,
          async exec(_argv, opts) {
            seenEnvs.push(opts?.env ? { ...opts.env } : undefined);
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          },
        };
      },
    };
    const devPlugin: RunnerDevicePlugin = {
      id: "dev-test",
      version: "1.0.0",
      probe: async () => [{ id: "gpu-0", kind: "cuda", name: "Test GPU" }],
      allocate: async (ids) => ({
        deviceIds: ids,
        env: { THERMITE_DEVICE_IDS: ids.join(","), CUDA_VISIBLE_DEVICES: "0" },
        release: async () => {},
      }),
      checkDrained: async () => ({ drained: true }),
      measure: async () => ({ ok: true }),
      telemetry: async () => [{ id: "gpu-0", drained: true }],
    };

    const worker = createRunnerWorker({
      machineId: "m-res-1",
      bus: createNoopBus(),
      wall: spyWall,
      devicePlugins: [devPlugin],
      workRoot: join(dir, "work"),
    });

    // 1. Full CPU + RAM + GPU limits forwarded to zoneSpec and env vars.
    const r1 = await worker.processOne({
      job: {
        jobId: "job-res-full",
        runId: "run-res",
        kind: "measure",
        deviceIds: ["gpu-0"],
        deadlineAt: Date.now() + 10_000,
        limits: {
          cpuCores: 4,
          memoryMb: 4096,
          diskMb: 2048,
          maxProcs: 128,
          gpuCount: 1,
          gpuMemoryMb: 12288,
        },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(r1.outcome, "ok");
    assert.equal(seenSpecs[0]?.limits.cpuCores, 4);
    assert.equal(seenSpecs[0]?.limits.memoryMb, 4096);
    assert.equal(seenSpecs[0]?.limits.diskMb, 2048);
    assert.equal(seenSpecs[0]?.limits.maxProcs, 128);
    assert.equal(seenEnvs[0]?.THERMITE_CPU_CORES, "4");
    assert.equal(seenEnvs[0]?.OMP_NUM_THREADS, "4");
    assert.equal(seenEnvs[0]?.OPENBLAS_NUM_THREADS, "4");
    assert.equal(seenEnvs[0]?.MKL_NUM_THREADS, "4");
    assert.equal(seenEnvs[0]?.NUMEXPR_NUM_THREADS, "4");
    assert.equal(seenEnvs[0]?.RAYON_NUM_THREADS, "4");
    assert.equal(seenEnvs[0]?.THERMITE_MEMORY_LIMIT_MB, "4096");
    assert.equal(seenEnvs[0]?.THERMITE_MEMORY_LIMIT_BYTES, String(4096 * 1024 * 1024));
    assert.equal(seenEnvs[0]?.THERMITE_GPU_COUNT, "1");
    assert.equal(seenEnvs[0]?.THERMITE_GPU_MEMORY_LIMIT_MB, "12288");
    assert.equal(seenEnvs[0]?.CUDA_VISIBLE_DEVICES, "0");

    // 2. Fractional cpuCores clamps thread vars to >= 1, gpuCount=0 is preserved, and explicit job.env overrides resourceEnv.
    const r2 = await worker.processOne({
      job: {
        jobId: "job-res-override",
        runId: "run-res",
        kind: "measure",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        limits: { cpuCores: 0.4, memoryMb: 2048, gpuCount: 0 },
        env: {
          OMP_NUM_THREADS: "2",
          THERMITE_MEMORY_LIMIT_MB: "512",
          CUSTOM_FLAG: "yes",
        },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(r2.outcome, "ok");
    assert.equal(seenSpecs[1]?.limits.cpuCores, 0.4);
    assert.equal(seenEnvs[1]?.THERMITE_CPU_CORES, "0.4");
    assert.equal(seenEnvs[1]?.OMP_NUM_THREADS, "2", "explicit job.env must win over resourceEnv");
    assert.equal(seenEnvs[1]?.OPENBLAS_NUM_THREADS, "1");
    assert.equal(seenEnvs[1]?.MKL_NUM_THREADS, "1");
    assert.equal(seenEnvs[1]?.NUMEXPR_NUM_THREADS, "1");
    assert.equal(seenEnvs[1]?.RAYON_NUM_THREADS, "1");
    assert.equal(seenEnvs[1]?.THERMITE_MEMORY_LIMIT_MB, "512");
    assert.equal(seenEnvs[1]?.THERMITE_MEMORY_LIMIT_BYTES, String(2048 * 1024 * 1024));
    assert.equal(seenEnvs[1]?.THERMITE_GPU_COUNT, "0");
    assert.equal(seenEnvs[1]?.THERMITE_GPU_MEMORY_LIMIT_MB, undefined);
    assert.equal(seenEnvs[1]?.CUSTOM_FLAG, "yes");

    // 3. Omitted / non-positive limits omit cpuCores + GPU env vars while always setting default memory limit env vars.
    const r3 = await worker.processOne({
      job: {
        jobId: "job-res-defaults",
        runId: "run-res",
        kind: "build",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        limits: { cpuCores: 0, gpuMemoryMb: 0 },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(r3.outcome, "ok");
    assert.equal(Object.hasOwn(seenSpecs[2]?.limits ?? {}, "cpuCores"), false);
    assert.equal(seenEnvs[2]?.THERMITE_MEMORY_LIMIT_MB, "1024");
    assert.equal(seenEnvs[2]?.THERMITE_MEMORY_LIMIT_BYTES, String(1024 * 1024 * 1024));
    assert.equal(seenEnvs[2]?.THERMITE_CPU_CORES, undefined);
    assert.equal(seenEnvs[2]?.OMP_NUM_THREADS, undefined);
    assert.equal(seenEnvs[2]?.THERMITE_GPU_COUNT, undefined);
    assert.equal(seenEnvs[2]?.THERMITE_GPU_MEMORY_LIMIT_MB, undefined);

    // 4. Real child process under host wall observes injected resource env vars.
    const liveWorker = createRunnerWorker({
      machineId: "m-res-real",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work-real"),
    });
    const r4 = await liveWorker.processOne({
      job: {
        jobId: "job-res-child",
        runId: "run-res",
        kind: "measure",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        limits: { cpuCores: 2.6, memoryMb: 1536, gpuCount: 1, gpuMemoryMb: 8192 },
        command: [
          process.execPath,
          "-e",
          `const e = process.env;
if (e.THERMITE_CPU_CORES !== "2.6" || e.OMP_NUM_THREADS !== "3" || e.RAYON_NUM_THREADS !== "3" || e.THERMITE_MEMORY_LIMIT_MB !== "1536" || e.THERMITE_GPU_COUNT !== "1" || e.THERMITE_GPU_MEMORY_LIMIT_MB !== "8192") {
  process.exit(2);
}
console.log(JSON.stringify({ ok: 1 }));`,
        ],
      },
      ack: async () => {},
    });
    assert.equal(r4.outcome, "ok", JSON.stringify(r4));
    assert.equal(r4.metrics?.primary, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createRunnerWorker backs off on repeated pullJob errors, resets streak on success, and stop() cancels backoff immediately", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-backoff-"));
  try {
    // 1. Repeated pullJob errors trigger exponential backoff (< 10 calls in 250ms) and stop() cancels immediately.
    let pullCalls = 0;
    const errors: Array<{ ctx: string; msg: string }> = [];
    const failingBus: RunnerBus = {
      ...createNoopBus(),
      async pullJob() {
        pullCalls += 1;
        throw new Error("transient jetstream error");
      },
    };
    const worker = createRunnerWorker({
      machineId: "m-backoff-1",
      bus: failingBus,
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work-1"),
      heartbeatIntervalMs: 60_000,
      onError: (err, ctx) => {
        errors.push({ ctx, msg: err instanceof Error ? err.message : String(err) });
      },
    });

    await worker.start();
    try {
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(pullCalls >= 1, `expected at least 1 pull attempt, got ${pullCalls}`);
      assert.ok(
        pullCalls < 10,
        `expected backoff to prevent tight spin (< 10 calls in 300ms), got ${pullCalls}`,
      );
      assert.ok(errors.some((e) => e.ctx === "pull_loop"));

      // Ensure we are in the >= 500ms backoff window (after at least 2 failures) before calling stop().
      const deadline = Date.now() + 1_000;
      while (pullCalls < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(pullCalls >= 2, `expected >= 2 pull attempts before stop, got ${pullCalls}`);

      const stopStart = performance.now();
      await worker.stop();
      const stopElapsedMs = performance.now() - stopStart;
      assert.ok(
        stopElapsedMs < 200,
        `stop() must cancel pending backoff immediately, took ${stopElapsedMs.toFixed(1)}ms`,
      );

      const countAfterStop = pullCalls;
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(pullCalls, countAfterStop, "no pullJob calls should happen after stop()");
    } finally {
      await worker.stop();
    }

    // 2. A successful pullJob resets pullErrStreak back to 0 (next failure backs off 250ms, not 1000ms).
    const callTimes: number[] = [];
    let seq = 0;
    let resolveFifth: (() => void) | null = null;
    const fifthCalled = new Promise<void>((r) => {
      resolveFifth = r;
    });
    const flakyBus: RunnerBus = {
      ...createNoopBus(),
      async pullJob() {
        seq += 1;
        callTimes.push(performance.now());
        if (seq === 1 || seq === 2) throw new Error(`fail-${seq}`);
        if (seq === 3) return null; // success -> resets pullErrStreak to 0
        if (seq === 4) throw new Error("fail-after-reset");
        resolveFifth?.();
        return null;
      },
    };
    const worker2 = createRunnerWorker({
      machineId: "m-backoff-2",
      bus: flakyBus,
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work-2"),
      heartbeatIntervalMs: 60_000,
    });
    await worker2.start();
    try {
      await Promise.race([
        fifthCalled,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("timed out waiting for 5th pullJob call")), 3_000),
        ),
      ]);
      const gapAfterReset = (callTimes[4] ?? 0) - (callTimes[3] ?? 0);
      assert.ok(
        gapAfterReset >= 180 && gapAfterReset < 750,
        `expected ~250ms backoff after streak reset (not 1000ms), got ${gapAfterReset.toFixed(1)}ms`,
      );
    } finally {
      await worker2.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("HIGH-09: processOne keeps JetStream lease alive via working() periodically and stops cleanly before ack", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-lease-"));
  try {
    let workingCalls = 0;
    let ackCalled = false;
    let workingAfterAck = 0;
    const baseWall = createHostTestWallPlugin();
    const slowWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        const zone = await baseWall.createZone(spec);
        return {
          ...zone,
          async exec() {
            await new Promise((r) => setTimeout(r, 140));
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          },
        };
      },
    };
    const worker = createRunnerWorker({
      machineId: "m-lease-1",
      bus: createNoopBus(),
      wall: slowWall,
      devicePlugins: [],
      workRoot: join(dir, "work"),
      workingLeaseIntervalMs: 30,
    });

    const pulled = {
      job: {
        jobId: "job-lease-1",
        runId: "run-lease",
        kind: "measure" as const,
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        command: ["true"],
      },
      working: () => {
        if (ackCalled) workingAfterAck += 1;
        else workingCalls += 1;
      },
      ack: async () => {
        ackCalled = true;
      },
    };
    const res = await worker.processOne(pulled);
    assert.equal(res.outcome, "ok");
    assert.equal(ackCalled, true);
    assert.ok(workingCalls >= 3, `expected >= 3 working() lease pings, got ${workingCalls}`);

    const countAtAck = workingCalls;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(workingAfterAck, 0, "working() must never fire after ack()");
    assert.equal(workingCalls, countAtAck);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("HIGH-09: split -ctrl lane executes self_test concurrently without head-of-line blocking behind a running experiment job", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-ctrl-lane-"));
  try {
    let releaseExperiment: () => void = () => {};
    let markExpStarted: () => void = () => {};
    const expRunning = new Promise<void>((r) => {
      markExpStarted = r;
    });
    const expGate = new Promise<void>((r) => {
      releaseExperiment = r;
    });

    const baseWall = createHostTestWallPlugin();
    const blockingWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        const zone = await baseWall.createZone(spec);
        return {
          ...zone,
          async exec() {
            markExpStarted?.();
            await expGate;
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          },
        };
      },
    };

    const publishedIds: string[] = [];
    let expDispatched = false;
    let ctrlDispatched = false;
    let resolveSelfTestDone: (() => void) | null = null;
    const selfTestDone = new Promise<void>((r) => {
      resolveSelfTestDone = r;
    });

    const dualBus = {
      ...createNoopBus(),
      async pullJob(timeoutMs = 50) {
        if (!expDispatched) {
          expDispatched = true;
          return {
            job: {
              jobId: "job-exp-blocking",
              runId: "run-ctrl-test",
              kind: "experiment" as const,
              deviceIds: [],
              deadlineAt: Date.now() + 10_000,
              command: ["true"],
            },
            ack: async () => {},
          };
        }
        await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 20)));
        return null;
      },
      async pullCtrlJob(timeoutMs = 50) {
        if (expDispatched && !ctrlDispatched) {
          await expRunning;
          ctrlDispatched = true;
          return {
            job: {
              jobId: "job-ctrl-selftest",
              runId: "system",
              kind: "self_test" as const,
              deviceIds: [],
              deadlineAt: Date.now() + 10_000,
            },
            ack: async () => {},
          };
        }
        await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 20)));
        return null;
      },
      async publishJobResult(result: { jobId: string }) {
        publishedIds.push(result.jobId);
        if (result.jobId === "job-ctrl-selftest") resolveSelfTestDone?.();
      },
    } as RunnerBus;

    const worker = createRunnerWorker({
      machineId: "m-ctrl-lane-1",
      bus: dualBus,
      wall: blockingWall,
      devicePlugins: [],
      workRoot: join(dir, "work"),
      heartbeatIntervalMs: 60_000,
      pollTimeoutMs: 25,
    });

    await worker.start();
    try {
      const hb = await worker.emitHeartbeat();
      assert.equal(hb.runtimeCapabilities?.ctrlLane, true);
      await Promise.race([
        selfTestDone,
        new Promise<never>((_, rej) =>
          setTimeout(
            () => rej(new Error("self_test head-of-line blocked behind experiment job")),
            1_500,
          ),
        ),
      ]);
      // self_test MUST complete while experiment is still blocked!
      assert.deepEqual(publishedIds, ["job-ctrl-selftest"]);
      releaseExperiment?.();
      const waitEnd = Date.now() + 1_500;
      while (!publishedIds.includes("job-exp-blocking") && Date.now() < waitEnd) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.deepEqual(publishedIds, ["job-ctrl-selftest", "job-exp-blocking"]);
    } finally {
      releaseExperiment?.();
      await worker.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("MED-02: worker clamps runtime prepareTimeoutMs and artifact_op timeoutMs to job deadlineAt - now", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-deadline-"));
  try {
    let seenPrepareTimeout: number | undefined;
    let seenOpTimeout: number | undefined;
    const fixedNow = 1_700_000_000_000;

    const spyProvisioner = {
      async prepare(input: { runtime?: { prepareTimeoutMs?: number }; timeoutMs?: number }) {
        seenPrepareTimeout = input.timeoutMs ?? input.runtime?.prepareTimeoutMs;
        return {
          cacheHit: true,
          mounts: [],
          env: {},
          tmpfsMb: 256,
          tmpfsExec: false,
          maxProcs: 64,
          release: async () => {},
        };
      },
      async pruneCache() {
        return { reclaimedBytes: 0, cacheUsedBytes: 0, prunedRefs: [] };
      },
      async listArtifacts() {
        return [];
      },
      async getCapabilities() {
        return { containerEngine: "none" as const };
      },
      async detectEngine() {
        return null;
      },
      async runArtifactOp(input: { params?: Record<string, unknown>; timeoutMs?: number }) {
        seenOpTimeout =
          input.timeoutMs ??
          (typeof input.params?.timeoutMs === "number" ? input.params.timeoutMs : undefined);
        return { ok: true };
      },
      async stageIntoVolume() {},
      async removeVolume() {},
      getArtifactCacheDir: () => join(dir, "art"),
    };

    const worker = createRunnerWorker({
      machineId: "m-deadline-1",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work"),
      now: () => fixedNow,
      runtimeProvisioner: spyProvisioner as never,
    });

    await worker.processOne({
      job: {
        jobId: "job-prep-clamp",
        runId: "run-clamp",
        kind: "measure",
        deviceIds: [],
        deadlineAt: fixedNow + 2_500,
        runtime: { prepareTimeoutMs: 600_000 },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(seenPrepareTimeout, 2_500);

    await worker.processOne({
      job: {
        jobId: "job-op-clamp",
        runId: "system",
        kind: "artifact_op",
        deviceIds: [],
        deadlineAt: fixedNow + 4_000,
        artifactOp: {
          providerId: "machinelearning-models",
          op: "prewarm",
          params: { artifact: "ml/demo", timeoutMs: 3_600_000 },
        },
      },
      ack: async () => {},
    });
    assert.equal(seenOpTimeout, 4_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("MED-10: self_test echoes selfTestNonce on JobResultMessage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-nonce-"));
  try {
    let published: Record<string, unknown> | undefined;
    const bus = {
      ...createNoopBus(),
      async publishJobResult(res: Record<string, unknown>) {
        published = res;
      },
    } as RunnerBus;
    const worker = createRunnerWorker({
      machineId: "m-nonce-1",
      bus,
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work"),
    });
    await worker.processOne({
      job: {
        jobId: "self_test:m-nonce-1:abc",
        runId: "system",
        kind: "self_test",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        selfTestNonce: "0123456789abcdef0123456789abcdef",
      },
      ack: async () => {},
    });
    assert.equal(published?.outcome, "ok");
    assert.equal(published?.selfTestNonce, "0123456789abcdef0123456789abcdef");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("multi-step Goal execution emits structured stepId on RunnerLiveChunk while preserving [step:<id>] prefix and omitting stepId on single-command jobs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-stepid-"));
  try {
    const live: RunnerLiveChunk[] = [];
    const bus: RunnerBus = {
      ...createNoopBus(),
      async publishLive(_jobId, chunk) {
        live.push(chunk);
      },
    };

    // 1. Streaming host wall: start line, stdout, and stderr all carry stepId and preserve [step:<id>] prefix.
    const worker = createRunnerWorker({
      machineId: "m-stepid-1",
      bus,
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work-stream"),
    });
    const r1 = await worker.processOne({
      job: {
        jobId: "job-stepid-stream",
        runId: "run-stepid",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        steps: [
          {
            id: "build",
            kind: "build",
            command: [
              process.execPath,
              "-e",
              'process.stdout.write("compiling\\n"); process.stderr.write("warn: unused\\n");',
            ],
          },
          {
            id: "goal_2",
            kind: "goal",
            command: [
              process.execPath,
              "-e",
              'process.stderr.write("CUDA assertion failed\\n"); process.exit(134);',
            ],
          },
        ],
      },
      ack: async () => {},
    });
    assert.equal(r1.outcome, "invalid");
    const buildChunks = live.filter((c) => c.jobId === "job-stepid-stream" && c.stepId === "build");
    const goalChunks = live.filter((c) => c.jobId === "job-stepid-stream" && c.stepId === "goal_2");
    assert.ok(
      buildChunks.some(
        (c) => c.stream === "stdout" && c.data.includes("[step:build] kind=build started"),
      ),
    );
    assert.ok(
      buildChunks.some(
        (c) =>
          c.stream === "stdout" && c.data.includes("[step:build] ") && c.data.includes("compiling"),
      ),
    );
    assert.ok(
      buildChunks.some(
        (c) =>
          c.stream === "stderr" &&
          c.data.includes("[step:build] ") &&
          c.data.includes("warn: unused"),
      ),
    );
    assert.ok(
      goalChunks.some(
        (c) =>
          c.stream === "stderr" &&
          c.data.includes("[step:goal_2] ") &&
          c.data.includes("CUDA assertion failed"),
      ),
    );
    assert.ok(
      live
        .filter((c) => c.jobId === "job-stepid-stream")
        .every((c) => typeof c.stepId === "string"),
      "every chunk from a multi-step job must carry structured stepId",
    );

    // 2. Non-streaming wall fallback (exec returns stdout/stderr without invoking onChunk) still sets stepId.
    const baseWall = createHostTestWallPlugin();
    const bufferedWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        const zone = await baseWall.createZone(spec);
        return {
          ...zone,
          async exec() {
            return {
              exitCode: 0,
              signal: null,
              stdout: "buffered out\n",
              stderr: "buffered err\n",
            };
          },
        };
      },
    };
    const bufferedWorker = createRunnerWorker({
      machineId: "m-stepid-2",
      bus,
      wall: bufferedWall,
      devicePlugins: [],
      workRoot: join(dir, "work-buffered"),
    });
    const r2 = await bufferedWorker.processOne({
      job: {
        jobId: "job-stepid-fallback",
        runId: "run-stepid",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        steps: [{ id: "check_buf", kind: "check", command: ["true"] }],
      },
      ack: async () => {},
    });
    assert.equal(r2.outcome, "ok");
    const fbChunks = live.filter((c) => c.jobId === "job-stepid-fallback");
    assert.ok(
      fbChunks.some(
        (c) =>
          c.stepId === "check_buf" &&
          c.stream === "stdout" &&
          c.data.includes("[step:check_buf] buffered out"),
      ),
    );
    assert.ok(
      fbChunks.some(
        (c) =>
          c.stepId === "check_buf" &&
          c.stream === "stderr" &&
          c.data.includes("[step:check_buf] buffered err"),
      ),
    );

    // 3. Single-command (non-step) jobs omit stepId cleanly.
    const r3 = await worker.processOne({
      job: {
        jobId: "job-single-cmd",
        runId: "run-stepid",
        kind: "measure",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        command: [process.execPath, "-e", 'console.log("single-cmd-out")'],
      },
      ack: async () => {},
    });
    assert.equal(r3.outcome, "ok");
    const singleChunks = live.filter((c) => c.jobId === "job-single-cmd");
    assert.ok(singleChunks.length >= 1);
    for (const c of singleChunks) {
      assert.equal(c.stepId, undefined);
      assert.equal(Object.hasOwn(c, "stepId"), false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("createRunnerWorker remaps physical CUDA_VISIBLE_DEVICES to container-local 0..N-1 inside CDI containers while keeping host indices and MIG UUIDs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-cuda-remap-"));
  try {
    const seenEnvs: Array<Record<string, string> | undefined> = [];
    const baseWall = createHostTestWallPlugin();
    const containerSpyWall: WallPlugin = {
      ...baseWall,
      id: "wall-container",
      capabilities: { ...baseWall.capabilities, boundary: "container" },
      async createZone(spec) {
        const zone = await baseWall.createZone(spec);
        return {
          ...zone,
          async exec(_argv, opts) {
            seenEnvs.push(opts?.env ? { ...opts.env } : undefined);
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          },
        };
      },
    };
    const cudaPlugin: RunnerDevicePlugin = {
      id: "device-cuda",
      version: "1.0.0",
      probe: async () => [
        { id: "cuda-0", kind: "cuda", name: "GPU 0" },
        { id: "cuda-1", kind: "cuda", name: "GPU 1" },
        { id: "cuda-3", kind: "cuda", name: "GPU 3" },
        { id: "cuda-0:mig-0", kind: "cuda", name: "GPU 0 MIG" },
      ],
      allocate: async (ids) => {
        if (ids[0]?.includes(":mig-")) {
          return {
            deviceIds: ids,
            env: {
              THERMITE_DEVICE_IDS: ids.join(","),
              CUDA_VISIBLE_DEVICES: "MIG-11111111-1111-1111-1111-111111111111",
            },
            containerDevices: ["nvidia.com/gpu=0:0"],
            release: async () => {},
          };
        }
        const indices = ids.map((id) => id.replace("cuda-", ""));
        return {
          deviceIds: ids,
          env: {
            THERMITE_DEVICE_IDS: ids.join(","),
            CUDA_VISIBLE_DEVICES: indices.join(","),
          },
          containerDevices: indices.map((idx) => `nvidia.com/gpu=${idx}`),
          release: async () => {},
        };
      },
      checkDrained: async () => ({ drained: true }),
      measure: async () => ({ ok: true }),
      telemetry: async () => [],
    };

    const containerWorker = createRunnerWorker({
      machineId: "m-cuda-c",
      bus: createNoopBus(),
      wall: containerSpyWall,
      devicePlugins: [cudaPlugin],
      workRoot: join(dir, "work-c"),
    });

    // 1. Single cuda-1 inside CDI container -> CUDA_VISIBLE_DEVICES remapped "1" -> "0"
    const r1 = await containerWorker.processOne({
      job: {
        jobId: "job-cuda-1",
        runId: "run-cuda",
        kind: "worker_preview",
        deviceIds: ["cuda-1"],
        deadlineAt: Date.now() + 10_000,
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(r1.outcome, "ok");
    assert.equal(
      seenEnvs[0]?.CUDA_VISIBLE_DEVICES,
      "0",
      "CDI container mounting only nvidia.com/gpu=1 must see CUDA_VISIBLE_DEVICES=0",
    );
    assert.equal(seenEnvs[0]?.THERMITE_DEVICE_IDS, "cuda-1");

    // 2. Non-contiguous cuda-1 + cuda-3 inside CDI container -> CUDA_VISIBLE_DEVICES remapped "1,3" -> "0,1"
    const r2 = await containerWorker.processOne({
      job: {
        jobId: "job-cuda-1-3",
        runId: "run-cuda",
        kind: "measure",
        deviceIds: ["cuda-1", "cuda-3"],
        deadlineAt: Date.now() + 10_000,
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(r2.outcome, "ok");
    assert.equal(seenEnvs[1]?.CUDA_VISIBLE_DEVICES, "0,1");
    assert.equal(seenEnvs[1]?.THERMITE_DEVICE_IDS, "cuda-1,cuda-3");

    // 3. MIG slice inside CDI container preserves its MIG UUID untouched
    const r3 = await containerWorker.processOne({
      job: {
        jobId: "job-cuda-mig",
        runId: "run-cuda",
        kind: "measure",
        deviceIds: ["cuda-0:mig-0"],
        deadlineAt: Date.now() + 10_000,
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(r3.outcome, "ok");
    assert.equal(seenEnvs[2]?.CUDA_VISIBLE_DEVICES, "MIG-11111111-1111-1111-1111-111111111111");

    // 4. Host wall keeps host GPU ordinal CUDA_VISIBLE_DEVICES="1"
    const hostSpyWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        const zone = await baseWall.createZone(spec);
        return {
          ...zone,
          async exec(_argv, opts) {
            seenEnvs.push(opts?.env ? { ...opts.env } : undefined);
            return { exitCode: 0, signal: null, stdout: "", stderr: "" };
          },
        };
      },
    };
    const hostWorker = createRunnerWorker({
      machineId: "m-cuda-h",
      bus: createNoopBus(),
      wall: hostSpyWall,
      devicePlugins: [cudaPlugin],
      workRoot: join(dir, "work-h"),
    });
    const r4 = await hostWorker.processOne({
      job: {
        jobId: "job-cuda-host-1",
        runId: "run-cuda",
        kind: "measure",
        deviceIds: ["cuda-1"],
        deadlineAt: Date.now() + 10_000,
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(r4.outcome, "ok");
    assert.equal(seenEnvs[3]?.CUDA_VISIBLE_DEVICES, "1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
