import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  type DeviceInfo,
  RUNNER_CONSUMER_MAX_ACK_PENDING,
  WHOLE_GPU_MILLI_SHARE,
} from "@thermite/core/machine";
import type { DeviceAllocateOptions, WallPlugin, ZoneSpec } from "@thermite/core/plugin";
import {
  buildContainerArgs,
  CONTAINER_MPS_PIPE_DIR,
  CUDA_MPS_SOFT_NOTICE,
  CUDA_UNISOLATED_TIME_SLICE_NOTICE,
  computeRunnerMaxSlots,
  createCpuDevicePlugin,
  createCudaDevicePlugin,
  createFractionalAllocationTracker,
  createHostTestWallPlugin,
  createHostWallPlugin,
  createMetalDevicePlugin,
  createRunnerWorker,
  createWallContainerPlugin,
  type ExecProbe,
  filterDevicePlugins,
  isSafeMpsHostPath,
  isTransientDeviceBusyError,
  METAL_UNISOLATED_TIME_SLICE_NOTICE,
  type PulledJob,
  parseNvidiaSmiMigList,
  type RunnerBus,
  type RunnerDevicePlugin,
  type RunnerHeartbeat,
  type RunnerJobResult,
  validateDeviceSocketMount,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);

function createMemoryBus() {
  const heartbeats: RunnerHeartbeat[] = [];
  const results: RunnerJobResult[] = [];
  const bus: RunnerBus = {
    transport: "memory",
    pullJob: async () => null,
    publishJobResult: async (res) => {
      results.push(res);
    },
    publishLive: async () => {},
    publishHeartbeat: async (hb) => {
      heartbeats.push(hb);
    },
    subscribeCancel: async () => ({ unsubscribe() {} }),
    close: async () => {},
  };
  return { bus, heartbeats, results };
}

test("REQ-097: createFractionalAllocationTracker enforces Σ allocatedMilli <= 1000, exclusive vs fractional conflict, atomic multi-device acquire, and idempotent release", async () => {
  const tr = createFractionalAllocationTracker({ minMilliShare: 100 });

  // 0.5 + 0.5 <= 1.0 allowed
  const a1 = tr.acquire(
    ["cuda-0"],
    "job-1",
    { SHARE: "0.5" },
    { milliShare: 500, exclusive: false },
  );
  assert.equal(tr.allocatedMilli("cuda-0"), 500);
  assert.equal(tr.activeSlots("cuda-0"), 1);
  assert.equal(tr.hasExclusive("cuda-0"), false);

  // 0.5 + 0.6 rejected
  assert.throws(
    () => tr.acquire(["cuda-0"], "job-over", {}, { milliShare: 600, exclusive: false }),
    /busy.*exceeds remaining/i,
  );
  assert.equal(tr.allocatedMilli("cuda-0"), 500);
  assert.equal(tr.activeSlots("cuda-0"), 1);

  // Exclusive blocked while fractional lease is active
  assert.throws(
    () => tr.acquire(["cuda-0"], "job-excl", {}, { milliShare: 1000, exclusive: true }),
    /busy.*fractional/i,
  );

  // Second 0.5 fills device cleanly to 1000
  const a2 = tr.acquire(
    ["cuda-0"],
    "job-2",
    { SHARE: "0.5" },
    { milliShare: 500, exclusive: false },
  );
  assert.equal(tr.allocatedMilli("cuda-0"), 1000);
  assert.equal(tr.activeSlots("cuda-0"), 2);

  // Any additional share rejected
  assert.throws(
    () => tr.acquire(["cuda-0"], "job-3", {}, { milliShare: 100, exclusive: false }),
    /busy/i,
  );

  // Idempotent release frees only job-1's 500m
  await a1.release();
  await a1.release();
  assert.equal(tr.allocatedMilli("cuda-0"), 500);
  assert.equal(tr.activeSlots("cuda-0"), 1);

  await a2.release();
  assert.equal(tr.allocatedMilli("cuda-0"), 0);
  assert.equal(tr.activeSlots("cuda-0"), 0);

  // Exclusive lease blocks fractional siblings
  const ex = tr.acquire(["cuda-0"], "job-ex", {}, { milliShare: 1000, exclusive: true });
  assert.equal(tr.hasExclusive("cuda-0"), true);
  assert.throws(
    () => tr.acquire(["cuda-0"], "job-frac", {}, { milliShare: 200, exclusive: false }),
    /busy.*exclusive/i,
  );

  // Multi-device acquire fails atomically (does not leak cuda-1 when cuda-0 is busy)
  assert.throws(
    () => tr.acquire(["cuda-1", "cuda-0"], "job-multi", {}, { milliShare: 500, exclusive: false }),
    /busy/i,
  );
  assert.equal(tr.allocatedMilli("cuda-1"), 0);
  assert.equal(tr.activeSlots("cuda-1"), 0);
  await ex.release();

  // Rejects invalid milliShare values
  for (const bad of [0, -100, 50, 1001, 500.5, Number.NaN]) {
    assert.throws(
      () => tr.acquire(["cuda-0"], "job-bad", {}, { milliShare: bad, exclusive: false }),
      /Invalid milliShare/i,
    );
  }
});

test("REQ-097: filterDevicePlugins forwards DeviceAllocateOptions to allocate & checkDrained and enforces whole-device exclusive fallback when fractionalCapabilities is omitted", async () => {
  const seenFracAllocOpts: Array<DeviceAllocateOptions | undefined> = [];
  const seenFracDrainOpts: Array<DeviceAllocateOptions | undefined> = [];
  const fracPlugin: RunnerDevicePlugin = {
    id: "dev-frac",
    version: "1.0.0",
    probe: async () => [
      {
        id: "cuda-0:mig-0",
        kind: "cuda",
        name: "A100 MIG",
        parentDeviceId: "cuda-0",
        fractionalCapabilities: {
          supported: true,
          modes: ["mig", "exclusive"],
          migInstance: true,
          parentDeviceId: "cuda-0",
        },
      },
      {
        id: "cuda-1",
        kind: "cuda",
        name: "RTX 4090",
        fractionalCapabilities: {
          supported: true,
          modes: ["exclusive", "unisolated_time_slice"],
          minMilliShare: 100,
        },
      },
    ],
    allocate: async (ids, _jobId, opts) => {
      seenFracAllocOpts.push(opts);
      return {
        deviceIds: ids,
        env: {},
        isolationMode: "unisolated_time_slice",
        release: async () => {},
      };
    },
    checkDrained: async (_ids, opts) => {
      seenFracDrainOpts.push(opts);
      return { drained: true };
    },
    measure: async () => ({ ok: true }),
    telemetry: async () => [
      { id: "cuda-0:mig-0", drained: true },
      { id: "cuda-1", drained: true },
    ],
  };

  // External plugin (like device-rocm / device-vulkan) that omits fractionalCapabilities
  const seenLegacyAllocOpts: Array<DeviceAllocateOptions | undefined> = [];
  const seenLegacyDrainOpts: Array<DeviceAllocateOptions | undefined> = [];
  const legacyAllocations = new Set<string>();
  const legacyPlugin: RunnerDevicePlugin = {
    id: "device-rocm-mock",
    version: "1.0.0",
    probe: async () => [{ id: "rocm-0", kind: "gpu", name: "AMD MI300X" }],
    allocate: async (ids, _jobId, opts) => {
      seenLegacyAllocOpts.push(opts);
      for (const id of ids) {
        if (legacyAllocations.has(id)) throw new Error(`ROCm device ${id} allocated to job`);
        legacyAllocations.add(id);
      }
      return {
        deviceIds: ids,
        env: { ROCR_VISIBLE_DEVICES: "0", THERMITE_DEVICE_IDS: ids.join(",") },
        release: async () => {
          for (const id of ids) legacyAllocations.delete(id);
        },
      };
    },
    checkDrained: async (ids, opts) => {
      seenLegacyDrainOpts.push(opts);
      return { drained: !ids.some((id) => legacyAllocations.has(id)) };
    },
    measure: async () => ({ ok: true }),
    telemetry: async () => [{ id: "rocm-0", drained: !legacyAllocations.has("rocm-0") }],
  };

  const filtered = filterDevicePlugins([fracPlugin, legacyPlugin], ["cuda-0", "cuda-1", "rocm-0"]);
  const [fFrac, fLegacy] = filtered;
  assert.ok(fFrac && fLegacy);

  // Parent cuda-0 allows MIG child cuda-0:mig-0
  const probedFrac = await fFrac.probe();
  assert.deepEqual(
    probedFrac.map((d) => d.id),
    ["cuda-0:mig-0", "cuda-1"],
  );
  const reqOpts: DeviceAllocateOptions = {
    milliShare: 500,
    exclusive: false,
    isolationPreference: "time_slice",
    jobKind: "experiment",
  };
  await fFrac.allocate(["cuda-1"], "j-frac-1", reqOpts);
  await fFrac.checkDrained(["cuda-1"], reqOpts);
  assert.deepEqual(seenFracAllocOpts[0], reqOpts);
  assert.deepEqual(seenFracDrainOpts[0], reqOpts);

  // External plugin omitting fractionalCapabilities defaults cleanly to whole-device exclusive
  const legAlloc = await fLegacy.allocate(["rocm-0"], "j-rocm-1", {
    milliShare: 500,
    exclusive: false,
    isolationPreference: "mps",
  });
  assert.equal(legAlloc.isolationMode, "exclusive");
  assert.equal(seenLegacyAllocOpts[0]?.milliShare, WHOLE_GPU_MILLI_SHARE);
  assert.equal(seenLegacyAllocOpts[0]?.exclusive, true);
  assert.equal(seenLegacyAllocOpts[0]?.isolationPreference, "exclusive");

  // Second concurrent fractional attempt on non-fractional plugin fails (exclusive enforced)
  await assert.rejects(
    () => fLegacy.allocate(["rocm-0"], "j-rocm-2", { milliShare: 500, exclusive: false }),
    /allocated/i,
  );
  const legDrain = await fLegacy.checkDrained(["rocm-0"], { milliShare: 500, exclusive: false });
  assert.equal(legDrain.drained, false);
  assert.equal(seenLegacyDrainOpts[0]?.milliShare, WHOLE_GPU_MILLI_SHARE);
  assert.equal(seenLegacyDrainOpts[0]?.exclusive, true);
  await legAlloc.release();
});

test("REQ-097 (Tenet #5): device-cuda implements honest 4-tier GPU isolation (exclusive, mig, mps_soft, unisolated_time_slice) and fractional telemetry", async () => {
  // --- Tier 1 (exclusive) & Tier 4 (unisolated_time_slice) when neither MIG nor MPS is present ---
  const rtxCsv = "0, NVIDIA GeForce RTX 4090, 24564, 512, 4, 38, 560.35.03";
  let computeApps = "";
  let gpuUtil = 4;
  const rtxProbe: ExecProbe = async (argv) => {
    const cmd = argv.join(" ");
    if (cmd.includes("--query-gpu=")) {
      return {
        ok: true,
        stdout: `0, NVIDIA GeForce RTX 4090, 24564, 512, ${gpuUtil}, 38, 560.35.03`,
        stderr: "",
        exitCode: 0,
      };
    }
    if (cmd === "nvidia-smi -L") {
      return {
        ok: true,
        stdout: "GPU 0: NVIDIA GeForce RTX 4090 (UUID: GPU-00000000-1111-2222-3333-444444444444)\n",
        stderr: "",
        exitCode: 0,
      };
    }
    if (cmd.includes("--query-compute-apps=")) {
      return { ok: true, stdout: computeApps, stderr: "", exitCode: 0 };
    }
    if (cmd.startsWith("nvidia-ctk cdi list")) {
      return { ok: true, stdout: "nvidia.com/gpu=0\n", stderr: "", exitCode: 0 };
    }
    return { ok: false, stdout: "", stderr: "unknown", exitCode: 1 };
  };

  const cudaUnisolated = createCudaDevicePlugin({
    execProbe: rtxProbe,
    statPath: () => null, // No live MPS FIFO
    exists: (p) => p === "/etc/cdi/nvidia.yaml",
  });

  const probedUnisolated = await cudaUnisolated.probe();
  assert.equal(probedUnisolated.length, 1);
  assert.equal(probedUnisolated[0]?.fractionalCapabilities?.supported, true);
  assert.deepEqual(probedUnisolated[0]?.fractionalCapabilities?.modes, [
    "exclusive",
    "unisolated_time_slice",
  ]);
  assert.equal(
    probedUnisolated[0]?.fractionalCapabilities?.notice,
    CUDA_UNISOLATED_TIME_SLICE_NOTICE,
  );

  // Exclusive allocation (Tier 1)
  const exAlloc = await cudaUnisolated.allocate(["cuda-0"], "j-ex", {
    milliShare: 1000,
    exclusive: true,
  });
  assert.equal(exAlloc.isolationMode, "exclusive");
  assert.deepEqual(exAlloc.containerDevices, ["nvidia.com/gpu=0"]);
  assert.equal(exAlloc.deviceSocketMounts, undefined);
  assert.equal((await cudaUnisolated.checkDrained(["cuda-0"])).drained, false);
  assert.equal(
    (await cudaUnisolated.checkDrained(["cuda-0"], { exclusive: false, milliShare: 500 })).drained,
    false,
  );
  await exAlloc.release();

  // Unisolated time-slice fallback (Tier 4): NEVER claims hardware isolation
  const ts1 = await cudaUnisolated.allocate(["cuda-0"], "j-ts-1", {
    milliShare: 500,
    exclusive: false,
  });
  assert.equal(ts1.isolationMode, "unisolated_time_slice");
  assert.equal(ts1.isolationNotice, CUDA_UNISOLATED_TIME_SLICE_NOTICE);
  assert.equal(ts1.env.THERMITE_GPU_SHARE, "0.5");
  assert.equal(ts1.env.THERMITE_GPU_MEMORY_LIMIT_MB, "12282");
  assert.equal(ts1.deviceSocketMounts, undefined);

  // Co-resident compute app + high util does NOT deadlock non-exclusive fractional checkDrained
  computeApps = "9001, 4096\n";
  gpuUtil = 85;
  assert.equal(
    (await cudaUnisolated.checkDrained(["cuda-0"], { exclusive: false, milliShare: 500 })).drained,
    true,
  );
  assert.equal(
    (await cudaUnisolated.checkDrained(["cuda-0"], { exclusive: false, milliShare: 600 })).drained,
    false,
  );
  // Strict exclusive checkDrained STILL fails when allocated or compute apps active
  assert.equal((await cudaUnisolated.checkDrained(["cuda-0"])).drained, false);

  const ts2 = await cudaUnisolated.allocate(["cuda-0"], "j-ts-2", {
    milliShare: 500,
    exclusive: false,
  });
  assert.equal(ts2.isolationMode, "unisolated_time_slice");

  const telTs = await cudaUnisolated.telemetry();
  assert.equal(telTs[0]?.allocatedMilliShare, 1000);
  assert.equal(telTs[0]?.activeSlots, 2);
  assert.equal(telTs[0]?.isolationMode, "unisolated_time_slice");
  assert.equal(telTs[0]?.memoryFreeBytes, (24564 - 512) * 1024 * 1024);

  await ts1.release();
  await ts2.release();
  computeApps = "";
  gpuUtil = 4;

  // Explicit MPS/MIG preference fails honestly when absent
  await assert.rejects(
    () =>
      cudaUnisolated.allocate(["cuda-0"], "j-mps-req", {
        milliShare: 500,
        exclusive: false,
        isolationPreference: "mps",
      }),
    /no live host MPS daemon FIFO/i,
  );
  await assert.rejects(
    () =>
      cudaUnisolated.allocate(["cuda-0"], "j-mig-req", {
        milliShare: 500,
        exclusive: false,
        isolationPreference: "mig",
      }),
    /no MIG instances are configured/i,
  );

  // Honest selfTest reports unisolated_time_slice warning
  const stUnisolated = await cudaUnisolated.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
  });
  assert.equal(stUnisolated?.ok, true);
  assert.match(stUnisolated?.probes.fractional_isolation ?? "", /UNISOLATED_GPU_SHARE/);

  // --- Tier 3 (mps_soft): Real FIFO detection under allowlisted temp MPS dir ---
  const mpsDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-mps-test-"));
  try {
    await execFileAsync("mkfifo", [path.join(mpsDir, "control")]);
    const cudaMps = createCudaDevicePlugin({
      execProbe: rtxProbe,
      mpsPipeDir: mpsDir,
      exists: (p) => p === "/etc/cdi/nvidia.yaml",
    });

    const probedMps = await cudaMps.probe();
    assert.deepEqual(probedMps[0]?.fractionalCapabilities?.modes, [
      "exclusive",
      "mps_soft",
      "unisolated_time_slice",
    ]);
    assert.equal(probedMps[0]?.fractionalCapabilities?.mpsPipeDir, mpsDir);
    assert.equal(probedMps[0]?.fractionalCapabilities?.notice, CUDA_MPS_SOFT_NOTICE);

    const mpsAlloc = await cudaMps.allocate(["cuda-0"], "j-mps-1", {
      milliShare: 500,
      exclusive: false,
    });
    assert.equal(mpsAlloc.isolationMode, "mps_soft");
    assert.equal(mpsAlloc.isolationNotice, CUDA_MPS_SOFT_NOTICE);
    assert.deepEqual(mpsAlloc.deviceSocketMounts, [
      { hostPath: mpsDir, containerPath: CONTAINER_MPS_PIPE_DIR, readOnly: false },
    ]);
    assert.equal(mpsAlloc.env.CUDA_MPS_PIPE_DIRECTORY, CONTAINER_MPS_PIPE_DIR);
    assert.equal(mpsAlloc.env.CUDA_MPS_ACTIVE_THREAD_PERCENTAGE, "50");
    assert.equal(mpsAlloc.env.CUDA_MPS_PINNED_DEVICE_MEM_LIMIT, "0=12282M");
    assert.equal(mpsAlloc.env.THERMITE_GPU_SHARE, "0.5");

    const telMps = await cudaMps.telemetry();
    assert.equal(telMps[0]?.allocatedMilliShare, 500);
    assert.equal(telMps[0]?.activeSlots, 1);
    assert.equal(telMps[0]?.isolationMode, "mps_soft");

    // Verify container args accept the MPS deviceSocketMount cleanly
    const cArgs = buildContainerArgs(
      {
        runId: "r-mps",
        laneId: "l-0",
        workspaceDir: "/tmp/ws",
        scratchDir: "/tmp/scr",
        devices: mpsAlloc.containerDevices,
        deviceSocketMounts: mpsAlloc.deviceSocketMounts,
        limits: { memoryMb: 4096, diskMb: 1024, cpuCores: 2 },
      },
      ["python3", "train.py"],
      { engine: "podman", image: "nvcr.io/nvidia/cuda:12.8.0-devel", containerName: "c-mps" },
    );
    assert.ok(cArgs.includes(`${mpsDir}:${CONTAINER_MPS_PIPE_DIR}:rw`));
    assert.ok(cArgs.includes("--network=none"));
    assert.ok(cArgs.includes("--cpus"));

    await mpsAlloc.release();
  } finally {
    await fs.rm(mpsDir, { recursive: true, force: true });
  }

  // --- Tier 2 (mig): A100/H100 nvidia-smi -L parsing, CDI mount, and per-MIG-UUID drain ---
  const migListOutput = [
    "GPU 0: NVIDIA A100-SXM4-80GB (UUID: GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee)",
    "  MIG 3g.40gb     Device  0: (UUID: MIG-11111111-1111-1111-1111-111111111111)",
    "  MIG 3g.40gb     Device  1: (UUID: MIG-22222222-2222-2222-2222-222222222222)",
    "GPU 1: NVIDIA H100 80GB HBM3 (UUID: GPU-99999999-8888-7777-6666-555555555555)",
  ].join("\n");
  const parsedMigs = parseNvidiaSmiMigList(migListOutput);
  assert.equal(parsedMigs.length, 2);
  assert.equal(parsedMigs[0]?.id, "cuda-0:mig-0");
  assert.equal(parsedMigs[0]?.parentDeviceId, "cuda-0");
  assert.equal(parsedMigs[0]?.cdiDevice, "nvidia.com/gpu=0:0");
  assert.equal(parsedMigs[0]?.memoryBytes, 40 * 1024 * 1024 * 1024);

  const busyMigUuids = new Set<string>(["MIG-22222222-2222-2222-2222-222222222222"]);
  const migProbe: ExecProbe = async (argv) => {
    const cmd = argv.join(" ");
    if (cmd.includes("--query-gpu=")) {
      return {
        ok: true,
        stdout: [
          "0, NVIDIA A100-SXM4-80GB, 81920, 0, [N/A], 35, 560.35.03",
          "1, NVIDIA H100 80GB HBM3, 81920, 512, 2, 34, 560.35.03",
        ].join("\n"),
        stderr: "",
        exitCode: 0,
      };
    }
    if (cmd === "nvidia-smi -L") {
      return { ok: true, stdout: migListOutput, stderr: "", exitCode: 0 };
    }
    if (cmd.includes("--query-compute-apps=")) {
      const iFlag = argv.indexOf("-i");
      const sel = iFlag >= 0 ? (argv[iFlag + 1] ?? "") : "";
      const hit = sel.split(",").some((s) => busyMigUuids.has(s));
      return { ok: true, stdout: hit ? "7777, 8192\n" : "", stderr: "", exitCode: 0 };
    }
    return { ok: true, stdout: rtxCsv, stderr: "", exitCode: 0 };
  };

  const cudaMig = createCudaDevicePlugin({ execProbe: migProbe, statPath: () => null });
  const migDevs = await cudaMig.probe();
  assert.deepEqual(
    migDevs.map((d) => d.id),
    ["cuda-0:mig-0", "cuda-0:mig-1", "cuda-1"],
  );
  assert.equal(migDevs[0]?.parentDeviceId, "cuda-0");
  assert.equal(migDevs[0]?.memoryBytes, 40 * 1024 * 1024 * 1024);
  assert.equal(migDevs[0]?.fractionalCapabilities?.migInstance, true);
  assert.deepEqual(migDevs[0]?.fractionalCapabilities?.modes, ["mig", "exclusive"]);

  // Per-MIG-UUID drain check: mig-0 is drained even while mig-1 has an active compute app!
  assert.equal((await cudaMig.checkDrained(["cuda-0:mig-0"])).drained, true);
  assert.equal((await cudaMig.checkDrained(["cuda-0:mig-1"])).drained, false);

  // Allocate MIG slice -> CDI nvidia.com/gpu=0:0 + MIG UUID in CUDA_VISIBLE_DEVICES
  const migAlloc = await cudaMig.allocate(["cuda-0:mig-0"], "j-mig-0");
  assert.equal(migAlloc.isolationMode, "mig");
  assert.deepEqual(migAlloc.containerDevices, ["nvidia.com/gpu=0:0"]);
  assert.equal(migAlloc.env.CUDA_VISIBLE_DEVICES, "MIG-11111111-1111-1111-1111-111111111111");
  // Cannot allocate raw parent cuda-0 while MIG slices are configured
  await assert.rejects(() => cudaMig.allocate(["cuda-0"], "j-parent"), /has MIG enabled/i);

  const migTel = await cudaMig.telemetry();
  assert.deepEqual(
    migTel.map((t) => ({
      id: t.id,
      mode: t.isolationMode,
      slots: t.activeSlots,
      drained: t.drained,
    })),
    [
      { id: "cuda-0:mig-0", mode: "mig", slots: 1, drained: false },
      { id: "cuda-0:mig-1", mode: "mig", slots: 0, drained: false },
      { id: "cuda-1", mode: "exclusive", slots: 0, drained: true },
    ],
  );
  await migAlloc.release();
});

test("REQ-097: device-cpu and device-metal support fractional milli-share accounting and honest isolation notices", async () => {
  const cpu = createCpuDevicePlugin({ loadAvg: () => [0.1] });
  const cpuProbed = await cpu.probe();
  assert.equal(cpuProbed[0]?.fractionalCapabilities?.supported, true);
  const c1 = await cpu.allocate(["cpu-0"], "j-c1", { milliShare: 500, exclusive: false });
  assert.equal(c1.env.THERMITE_CPU_SHARE, "0.5");
  assert.ok(Number(c1.env.THERMITE_CPU_CORES_SHARE) > 0);
  assert.equal(
    (await cpu.checkDrained(["cpu-0"], { milliShare: 500, exclusive: false })).drained,
    true,
  );
  const c2 = await cpu.allocate(["cpu-0"], "j-c2", { milliShare: 500, exclusive: false });
  assert.equal(
    (await cpu.checkDrained(["cpu-0"], { milliShare: 100, exclusive: false })).drained,
    false,
  );
  const cpuTel = await cpu.telemetry();
  assert.equal(cpuTel[0]?.allocatedMilliShare, 1000);
  assert.equal(cpuTel[0]?.activeSlots, 2);
  assert.ok((cpuTel[0]?.memoryFreeBytes ?? -1) >= 0);
  await c1.release();
  await c2.release();

  const metal = createMetalDevicePlugin({
    platform: "darwin",
    execProbe: async (argv) => {
      const cmd = argv.join(" ");
      if (cmd.includes("brand_string"))
        return { ok: true, stdout: "Apple M3 Max\n", stderr: "", exitCode: 0 };
      if (cmd.includes("hw.memsize"))
        return { ok: true, stdout: String(64 * 1024 ** 3), stderr: "", exitCode: 0 };
      return { ok: true, stdout: "{}", stderr: "", exitCode: 0 };
    },
  });
  const mDevs = await metal.probe();
  assert.equal(mDevs[0]?.fractionalCapabilities?.supported, true);
  assert.equal(mDevs[0]?.fractionalCapabilities?.notice, METAL_UNISOLATED_TIME_SLICE_NOTICE);

  const m1 = await metal.allocate(["metal-0"], "j-m1", { milliShare: 500, exclusive: false });
  assert.equal(m1.isolationMode, "unisolated_time_slice");
  assert.equal(m1.isolationNotice, METAL_UNISOLATED_TIME_SLICE_NOTICE);
  assert.equal(m1.env.THERMITE_GPU_SHARE, "0.5");
  await assert.rejects(
    () => metal.allocate(["metal-0"], "j-m-mps", { milliShare: 500, isolationPreference: "mps" }),
    /does not support mps/i,
  );
  await m1.release();
});

test("REQ-097 (Tenet #5): wall/container strictly validates ZoneSpec.deviceSocketMounts against allowlisted MPS paths and blocks host dir & symlink escapes", async () => {
  const baseSpec: ZoneSpec = {
    runId: "r-sock",
    laneId: "l-0",
    workspaceDir: "/tmp/ws",
    scratchDir: "/tmp/scr",
    limits: { memoryMb: 512, diskMb: 256 },
  };

  // Valid allowlisted paths accepted
  for (const okHost of ["/tmp/nvidia-mps", "/run/nvidia-mps", "/var/run/nvidia-mps"]) {
    const v = validateDeviceSocketMount({
      hostPath: okHost,
      containerPath: CONTAINER_MPS_PIPE_DIR,
      readOnly: false,
    });
    assert.equal(v.containerPath, CONTAINER_MPS_PIPE_DIR);
    assert.equal(v.readOnly, false);
  }

  // Rejects arbitrary host dirs, /workspace, traversal .., docker.sock, and bad container targets
  const badHostPaths = [
    "/etc",
    "/tmp",
    "/tmp/arbitrary-dir",
    "/workspace",
    "/workspace/nvidia-mps",
    "/var/run/docker.sock",
    "/run",
    "/tmp/nvidia-mps/../etc",
    "/tmp/nvidia-mps:ro",
    "relative/nvidia-mps",
  ];
  for (const badHost of badHostPaths) {
    assert.equal(isSafeMpsHostPath(badHost), false, `expected ${badHost} to be rejected`);
    assert.throws(
      () =>
        buildContainerArgs(
          {
            ...baseSpec,
            deviceSocketMounts: [{ hostPath: badHost, containerPath: CONTAINER_MPS_PIPE_DIR }],
          },
          ["true"],
          { engine: "podman", image: "alpine:3.20", containerName: "c-bad-host" },
        ),
      /Invalid|Forbidden/i,
    );
  }

  for (const badTarget of ["/workspace", "/etc/mps", "/tmp/nvidia-mps", "/run/nvidia-mps/../etc"]) {
    assert.throws(
      () =>
        buildContainerArgs(
          {
            ...baseSpec,
            deviceSocketMounts: [{ hostPath: "/tmp/nvidia-mps", containerPath: badTarget }],
          },
          ["true"],
          { engine: "podman", image: "alpine:3.20", containerName: "c-bad-target" },
        ),
      /Invalid|Forbidden/i,
    );
  }

  // Real symlink escape check: symlink under /tmp/thermite-mps-* pointing to /etc or outside safe dirs
  const symBase = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-mps-sym-"));
  const escapeTarget = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-outside-"));
  const evilLink = path.join(symBase, "escape");
  const danglingLink = path.join(symBase, "dangling");
  try {
    await fs.symlink(escapeTarget, evilLink);
    await fs.symlink(path.join(escapeTarget, "does-not-exist"), danglingLink);

    assert.throws(
      () =>
        validateDeviceSocketMount({
          hostPath: evilLink,
          containerPath: CONTAINER_MPS_PIPE_DIR,
        }),
      /symlink resolves outside allowlisted/i,
    );
    assert.throws(
      () =>
        validateDeviceSocketMount({
          hostPath: path.join(evilLink, "nested"),
          containerPath: CONTAINER_MPS_PIPE_DIR,
        }),
      /symlink resolves outside allowlisted/i,
    );
    assert.throws(
      () =>
        validateDeviceSocketMount({
          hostPath: danglingLink,
          containerPath: CONTAINER_MPS_PIPE_DIR,
        }),
      /dangling or unreadable symlink/i,
    );

    // Host wall rewrites CUDA_MPS_PIPE_DIRECTORY=/run/nvidia-mps to validated real host dir
    const hostWall = createHostWallPlugin();
    const realMpsDir = path.join(symBase, "pipe");
    await fs.mkdir(realMpsDir, { recursive: true });
    const hostWs = path.join(escapeTarget, "ws");
    const hostScr = path.join(escapeTarget, "scr");
    const zone = await hostWall.createZone({
      runId: "r-host-mps",
      laneId: "l-0",
      workspaceDir: hostWs,
      scratchDir: hostScr,
      deviceSocketMounts: [{ hostPath: realMpsDir, containerPath: CONTAINER_MPS_PIPE_DIR }],
      limits: { memoryMb: 256, diskMb: 64 },
    });
    const res = await zone.exec(
      [process.execPath, "-e", "process.stdout.write(process.env.CUDA_MPS_PIPE_DIRECTORY || '')"],
      { env: { CUDA_MPS_PIPE_DIRECTORY: CONTAINER_MPS_PIPE_DIR } },
    );
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, realMpsDir);
    await zone.destroy();
  } finally {
    await fs.rm(symBase, { recursive: true, force: true });
    await fs.rm(escapeTarget, { recursive: true, force: true });
  }
});

test("REQ-097: concurrent runLoop runs 2+ fractional jobs simultaneously (capped <= 16), serializes saveDedup, handles duplicate-in-active, waits locally on transient race under withWorkingLease, stamps bootId, and refreshes devices on self_test", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p2-conc-"));
  try {
    // 1. Unique bootId per worker instance & stamped on every heartbeat + live MIG refresh in self_test
    let migEnabled = false;
    const dynamicCuda = createCudaDevicePlugin({
      statPath: () => null,
      execProbe: async (argv) => {
        const cmd = argv.join(" ");
        if (cmd.includes("--query-gpu=")) {
          return {
            ok: true,
            stdout: "0, NVIDIA A100-SXM4-80GB, 81920, 0, 2, 35, 560.35.03",
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd === "nvidia-smi -L") {
          return {
            ok: true,
            stdout: migEnabled
              ? [
                  "GPU 0: NVIDIA A100-SXM4-80GB (UUID: GPU-aaa)",
                  "  MIG 3g.40gb Device 0: (UUID: MIG-000)",
                  "  MIG 3g.40gb Device 1: (UUID: MIG-111)",
                ].join("\n")
              : "GPU 0: NVIDIA A100-SXM4-80GB (UUID: GPU-aaa)\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd.includes("--query-compute-apps=")) {
          return { ok: true, stdout: "", stderr: "", exitCode: 0 };
        }
        return { ok: true, stdout: "", stderr: "", exitCode: 0 };
      },
    });

    const mem1 = createMemoryBus();
    const w1 = createRunnerWorker({
      machineId: "m-boot-1",
      bus: mem1.bus,
      wall: createHostTestWallPlugin(),
      devicePlugins: [dynamicCuda],
      workRoot: path.join(dir, "w1"),
      heartbeatIntervalMs: 60_000,
    });
    const w2 = createRunnerWorker({
      machineId: "m-boot-1",
      bus: createMemoryBus().bus,
      wall: createHostTestWallPlugin(),
      devicePlugins: [dynamicCuda],
      workRoot: path.join(dir, "w2"),
      heartbeatIntervalMs: 60_000,
    });
    assert.ok(w1.bootId.length >= 16);
    assert.notEqual(w1.bootId, w2.bootId, "each runner process must generate a unique bootId");

    const hb1 = await w1.emitHeartbeat();
    assert.equal(hb1.bootId, w1.bootId);

    // Live MIG reconfiguration reflected in self_test result.devices without re-enrollment
    migEnabled = true;
    const stRes = await w1.processOne({
      job: {
        jobId: "st-reverify-mig",
        runId: "system",
        kind: "self_test",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
      },
      ack: async () => {},
    });
    assert.equal(stRes.outcome, "ok");
    assert.deepEqual(
      stRes.devices?.map((d) => d.id),
      ["cuda-0:mig-0", "cuda-0:mig-1"],
    );

    // 2. Concurrent runLoop executes 2 fractional (0.5x) jobs simultaneously on cuda-0,
    // handles duplicate-in-active redelivery cleanly, and waits on transient exclusive race under withWorkingLease!
    const sharedCuda = createCudaDevicePlugin({
      statPath: () => null,
      execProbe: async (argv) => {
        const cmd = argv.join(" ");
        if (cmd.includes("--query-gpu=")) {
          return {
            ok: true,
            stdout: "0, NVIDIA RTX 4090, 24564, 512, 4, 38, 560.35.03",
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd === "nvidia-smi -L") {
          return {
            ok: true,
            stdout: "GPU 0: NVIDIA RTX 4090 (UUID: GPU-0)\n",
            stderr: "",
            exitCode: 0,
          };
        }
        return { ok: true, stdout: "", stderr: "", exitCode: 0 };
      },
    });

    let activeInExec = 0;
    let peakInExec = 0;
    const execCountByJob = new Map<string, number>();
    let bothFracInsideResolve!: () => void;
    const bothFracInside = new Promise<void>((r) => {
      bothFracInsideResolve = r;
    });
    let releaseFracGate!: () => void;
    const fracGate = new Promise<void>((r) => {
      releaseFracGate = r;
    });

    const baseWall = createHostTestWallPlugin();
    const barrierWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        const z = await baseWall.createZone(spec);
        return {
          ...z,
          async exec(_argv, execOpts) {
            const jid = execOpts?.env?.TEST_JOB_ID ?? "unknown";
            execCountByJob.set(jid, (execCountByJob.get(jid) ?? 0) + 1);
            activeInExec += 1;
            peakInExec = Math.max(peakInExec, activeInExec);
            try {
              if (jid === "frac-1" || jid === "frac-2") {
                if (activeInExec >= 2) bothFracInsideResolve();
                await fracGate;
              } else {
                await new Promise((r) => setTimeout(r, 15));
              }
              return { exitCode: 0, signal: null, stdout: JSON.stringify({ ok: 1 }), stderr: "" };
            } finally {
              activeInExec -= 1;
            }
          },
        };
      },
    };

    let dupAcked = 0;
    let dupWorking = 0;
    let raceWorking = 0;
    let raceNak = 0;
    const published = new Map<string, RunnerJobResult>();
    const queue: PulledJob[] = [
      {
        job: {
          jobId: "frac-1",
          runId: "r-conc",
          kind: "experiment",
          deviceIds: ["cuda-0"],
          deadlineAt: Date.now() + 15_000,
          resourceLease: { gpuMilliShare: 500, exclusive: false, deviceIds: ["cuda-0"] },
          env: { TEST_JOB_ID: "frac-1" },
          command: ["true"],
        },
        ack: async () => {},
      },
      {
        job: {
          jobId: "frac-2",
          runId: "r-conc",
          kind: "experiment",
          deviceIds: ["cuda-0"],
          deadlineAt: Date.now() + 15_000,
          resourceLease: { gpuMilliShare: 500, exclusive: false, deviceIds: ["cuda-0"] },
          env: { TEST_JOB_ID: "frac-2" },
          command: ["true"],
        },
        ack: async () => {},
      },
      // Duplicate redelivery of frac-1 while frac-1 is actively executing!
      {
        job: {
          jobId: "frac-1",
          runId: "r-conc",
          kind: "experiment",
          deviceIds: ["cuda-0"],
          deadlineAt: Date.now() + 15_000,
          resourceLease: { gpuMilliShare: 500, exclusive: false, deviceIds: ["cuda-0"] },
          env: { TEST_JOB_ID: "frac-1" },
          command: ["true"],
        },
        working: () => {
          dupWorking += 1;
        },
        ack: async () => {
          dupAcked += 1;
        },
      },
      // Exclusive job arriving while frac-1 & frac-2 still hold cuda-0 -> transient release race!
      {
        job: {
          jobId: "excl-wait",
          runId: "r-conc",
          kind: "experiment",
          deviceIds: ["cuda-0"],
          deadlineAt: Date.now() + 15_000,
          resourceLease: { gpuMilliShare: 1000, exclusive: true, deviceIds: ["cuda-0"] },
          env: { TEST_JOB_ID: "excl-wait" },
          command: ["true"],
        },
        working: () => {
          raceWorking += 1;
        },
        nak: async () => {
          raceNak += 1;
        },
        ack: async () => {},
      },
    ];

    const dedupPath = path.join(dir, "dedup-conc.json");
    const concBus: RunnerBus = {
      transport: "memory",
      async pullJob(timeoutMs = 25) {
        const next = queue.shift();
        if (next) return next;
        await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 15)));
        return null;
      },
      publishJobResult: async (res) => {
        published.set(res.jobId, res);
      },
      publishLive: async () => {},
      publishHeartbeat: async () => {},
      subscribeCancel: async () => ({ unsubscribe() {} }),
      close: async () => {},
    };

    const concWorker = createRunnerWorker({
      machineId: "m-conc",
      bus: concBus,
      wall: barrierWall,
      devicePlugins: [sharedCuda],
      workRoot: path.join(dir, "work-conc"),
      dedupStatePath: dedupPath,
      heartbeatIntervalMs: 60_000,
      pollTimeoutMs: 20,
      workingLeaseIntervalMs: 25,
      deviceAcquireWaitMs: 10_000,
      deviceAcquirePollMs: 15,
    });

    await concWorker.start();
    try {
      // Wait until BOTH fractional jobs are executing concurrently on cuda-0!
      await Promise.race([
        bothFracInside,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("expected frac-1 & frac-2 to run concurrently")), 10_000),
        ),
      ]);
      assert.equal(peakInExec, 2, "two 0.5x fractional jobs MUST run concurrently on cuda-0");

      // Let duplicate redelivery and exclusive waiter sit briefly under withWorkingLease
      await new Promise((r) => setTimeout(r, 90));
      releaseFracGate();

      const waitEnd = Date.now() + 10_000;
      while (
        (!published.has("frac-1") ||
          !published.has("frac-2") ||
          !published.has("excl-wait") ||
          dupAcked < 1) &&
        Date.now() < waitEnd
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(published.get("frac-1")?.outcome, "ok");
      assert.equal(published.get("frac-2")?.outcome, "ok");
      assert.equal(
        published.get("excl-wait")?.outcome,
        "ok",
        "transient slot race MUST wait locally and succeed without crash_infra",
      );
      assert.equal(execCountByJob.get("frac-1"), 1, "duplicate-in-active MUST NOT double-execute");
      assert.equal(dupAcked, 1, "duplicate redelivery MUST ack cleanly after primary completes");
      assert.ok(dupWorking >= 1, "duplicate redelivery should keep lease alive with working()");
      assert.ok(raceWorking >= 1, "transient waiter must send working() lease pings while waiting");
      assert.equal(raceNak, 0, "transient slot race must NEVER blind-nak into max_deliver");
    } finally {
      releaseFracGate();
      await concWorker.stop();
    }

    // 3. Concurrency cap <= 16 (RUNNER_CONSUMER_MAX_ACK_PENDING) + serialized saveDedup integrity
    const manyDevices: DeviceInfo[] = Array.from({ length: 4 }, (_, i) => ({
      id: `gpu-${i}`,
      kind: "cuda",
      name: `GPU ${i}`,
      fractionalCapabilities: {
        supported: true,
        modes: ["exclusive", "unisolated_time_slice"],
        minMilliShare: 100,
      },
    }));
    assert.equal(computeRunnerMaxSlots(manyDevices), RUNNER_CONSUMER_MAX_ACK_PENDING);
    assert.equal(
      isTransientDeviceBusyError(new Error("Device cuda-0 busy: exclusive lease active")),
      true,
    );
    assert.equal(isTransientDeviceBusyError(new Error("Unknown CUDA device")), false);

    let capActive = 0;
    let capPeak = 0;
    let capCompleted = 0;
    const capDedupPath = path.join(dir, "dedup-cap16.json");
    const capQueue: PulledJob[] = Array.from({ length: 20 }, (_, i) => ({
      job: {
        jobId: `cap-job-${i}`,
        runId: "r-cap",
        kind: "build",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        command: ["true"],
      },
      ack: async () => {},
    }));
    const capWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        const z = await baseWall.createZone(spec);
        return {
          ...z,
          async exec() {
            capActive += 1;
            capPeak = Math.max(capPeak, capActive);
            try {
              await new Promise((r) => setTimeout(r, 40));
              return { exitCode: 0, signal: null, stdout: "", stderr: "" };
            } finally {
              capActive -= 1;
            }
          },
        };
      },
    };
    const capWorker = createRunnerWorker({
      machineId: "m-cap16",
      bus: {
        transport: "memory",
        async pullJob(timeoutMs = 20) {
          const next = capQueue.shift();
          if (next) return next;
          await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 10)));
          return null;
        },
        publishJobResult: async () => {
          capCompleted += 1;
        },
        publishLive: async () => {},
        publishHeartbeat: async () => {},
        subscribeCancel: async () => ({ unsubscribe() {} }),
        close: async () => {},
      },
      wall: capWall,
      devicePlugins: [],
      maxConcurrency: 32, // Requests 32 -> MUST clamp strictly to RUNNER_CONSUMER_MAX_ACK_PENDING (16)
      workRoot: path.join(dir, "work-cap16"),
      dedupStatePath: capDedupPath,
      heartbeatIntervalMs: 60_000,
      pollTimeoutMs: 15,
    });
    await capWorker.start();
    try {
      const waitEnd = Date.now() + 5_000;
      while (capCompleted < 20 && Date.now() < waitEnd) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(capCompleted, 20);
      assert.ok(
        capPeak <= RUNNER_CONSUMER_MAX_ACK_PENDING,
        `peak concurrency (${capPeak}) must never exceed ${RUNNER_CONSUMER_MAX_ACK_PENDING}`,
      );
      assert.ok(capPeak >= 4, `expected true concurrent execution, got peak=${capPeak}`);
    } finally {
      await capWorker.stop();
    }

    // Serialized saveDedup must persist ALL 20 concurrent completions with zero corruption/clobbering
    const persistedDedup = JSON.parse(await fs.readFile(capDedupPath, "utf8")) as Record<
      string,
      RunnerJobResult
    >;
    assert.equal(Object.keys(persistedDedup).length, 20);
    for (let i = 0; i < 20; i += 1) {
      assert.equal(persistedDedup[`cap-job-${i}`]?.outcome, "ok");
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("REQ-100: multi-step jobs honor per-step timeoutMs and continueOnFail (including container step-session recovery on continued timeout)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p2-steps-"));
  try {
    const worker = createRunnerWorker({
      machineId: "m-steps-p2",
      bus: createMemoryBus().bus,
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: path.join(dir, "work"),
    });

    // 1. Per-step timeoutMs + continueOnFail: true -> step 1 times out, step 2 STILL runs & passes
    const rContTimeout = await worker.processOne({
      job: {
        jobId: "j-step-timeout-continue",
        runId: "r-steps",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        steps: [
          {
            id: "goal_slow",
            kind: "goal",
            timeoutMs: 120,
            continueOnFail: true,
            command: [process.execPath, "-e", "setTimeout(() => {}, 10_000)"],
          },
          {
            id: "goal_fast",
            kind: "goal",
            command: [process.execPath, "-e", "console.log(JSON.stringify({ acc: 0.99 }))"],
          },
        ],
      },
      ack: async () => {},
    });
    assert.equal(rContTimeout.outcome, "invalid");
    assert.equal(rContTimeout.stepResults?.length, 2);
    assert.equal(rContTimeout.stepResults?.[0]?.id, "goal_slow");
    assert.equal(rContTimeout.stepResults?.[0]?.outcome, "timeout");
    assert.equal(rContTimeout.stepResults?.[1]?.id, "goal_fast");
    assert.equal(rContTimeout.stepResults?.[1]?.outcome, "ok");
    assert.equal(rContTimeout.stepResults?.[1]?.metrics?.primary, 0.99);

    // 2. check step with continueOnFail: true -> failing check does NOT skip subsequent goals
    const rCheckContinue = await worker.processOne({
      job: {
        jobId: "j-check-continue",
        runId: "r-steps",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        steps: [
          {
            id: "check",
            kind: "check",
            continueOnFail: true,
            command: [
              process.execPath,
              "-e",
              "process.stderr.write('lint warning\\n'); process.exit(1)",
            ],
          },
          {
            id: "goal_1",
            kind: "goal",
            command: [process.execPath, "-e", "console.log(JSON.stringify({ pass: 1 }))"],
          },
        ],
      },
      ack: async () => {},
    });
    assert.equal(rCheckContinue.outcome, "invalid");
    assert.deepEqual(
      rCheckContinue.stepResults?.map((s) => ({ id: s.id, outcome: s.outcome })),
      [
        { id: "check", outcome: "invalid" },
        { id: "goal_1", outcome: "ok" },
      ],
    );

    // 3. goal step with explicit continueOnFail: false -> stops immediately and skips later goals
    const rGoalStop = await worker.processOne({
      job: {
        jobId: "j-goal-stop",
        runId: "r-steps",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        steps: [
          {
            id: "goal_1",
            kind: "goal",
            continueOnFail: false,
            command: [process.execPath, "-e", "process.exit(1)"],
          },
          {
            id: "goal_2",
            kind: "goal",
            command: [process.execPath, "-e", 'console.log("should not run")'],
          },
        ],
      },
      ack: async () => {},
    });
    assert.equal(rGoalStop.outcome, "invalid");
    assert.deepEqual(
      rGoalStop.stepResults?.map((s) => ({ id: s.id, outcome: s.outcome })),
      [
        { id: "goal_1", outcome: "invalid" },
        { id: "goal_2", outcome: "skipped" },
      ],
    );

    // 4. Container wall with stepSession reopens a fresh step container after a continued per-step timeout
    let createCount = 0;
    let execCount = 0;
    const mockContainerWall = createWallContainerPlugin({
      engine: "podman",
      gitProbe: async () => ({ ok: true }),
      execRunner: async (argv) => {
        const sub = argv[1];
        if (sub === "--version") {
          return {
            exitCode: 0,
            signal: null,
            stdout: "podman 5.2\n",
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
        if (sub === "create") {
          createCount += 1;
          return {
            exitCode: 0,
            signal: null,
            stdout: `cid-${createCount}\n`,
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
        if (sub === "start" || sub === "kill" || sub === "rm") {
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
        if (sub === "exec") {
          execCount += 1;
          if (execCount === 1) {
            return {
              exitCode: null,
              signal: "SIGKILL",
              stdout: "",
              stderr: "",
              timedOut: true,
              cancelled: false,
              killedFor: "timeout",
            };
          }
          return {
            exitCode: 0,
            signal: null,
            stdout: JSON.stringify({ score: 7 }),
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      },
    });
    const cWorker = createRunnerWorker({
      machineId: "m-steps-container",
      bus: createMemoryBus().bus,
      wall: mockContainerWall,
      devicePlugins: [],
      workRoot: path.join(dir, "work-c"),
    });
    const rContainer = await cWorker.processOne({
      job: {
        jobId: "j-step-container-reopen",
        runId: "r-steps",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        steps: [
          { id: "s1", kind: "goal", timeoutMs: 100, continueOnFail: true, command: ["sleep", "5"] },
          { id: "s2", kind: "goal", command: ["echo", "ok"] },
        ],
      },
      ack: async () => {},
    });
    assert.equal(rContainer.outcome, "invalid");
    assert.equal(
      createCount,
      2,
      "must reopen fresh step container after timed-out container was killed",
    );
    assert.deepEqual(
      rContainer.stepResults?.map((s) => ({ id: s.id, outcome: s.outcome })),
      [
        { id: "s1", outcome: "timeout" },
        { id: "s2", outcome: "ok" },
      ],
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
