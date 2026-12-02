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
