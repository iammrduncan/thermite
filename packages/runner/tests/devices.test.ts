import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  collectDeviceTelemetry,
  createBuiltinDevicePlugins,
  createCpuDevicePlugin,
  createCudaDevicePlugin,
  createMetalDevicePlugin,
  detectHostHardware,
  type ExecProbe,
  filterDevicePlugins,
  parseLastLineMetrics,
  probeAllDevices,
  probeHostContainerEngine,
} from "../src/devices/index.ts";

test("device-cpu probes real host CPU, enforces exclusive/shared allocation, checks drain, and measures metrics", async () => {
  const cpu = createCpuDevicePlugin({ loadAvg: () => [0.2, 0.2, 0.2], maxLoadPerCore: 1.0 });
  assert.equal(cpu.id, "device-cpu");
  assert.equal(cpu.version, "1.0.0");

  const devices = await cpu.probe();
  assert.equal(devices.length, 1);
  const dev = devices[0];
  assert.ok(dev);
  assert.equal(dev.id, "cpu-0");
  assert.equal(dev.kind, "cpu");
  assert.equal(dev.cpuCores, Math.max(1, os.cpus().length));
  assert.ok((dev.memoryBytes ?? 0) > 0);
  assert.ok(dev.capabilities?.includes("cpu"));
  assert.ok(dev.capabilities?.includes(os.arch()));

  assert.equal((await cpu.checkDrained(["cpu-0"])).drained, true);
  const alloc = await cpu.allocate(["cpu-0"], "job-1");
  assert.deepEqual(alloc.deviceIds, ["cpu-0"]);
  assert.equal(alloc.env.THERMITE_DEVICE_IDS, "cpu-0");
  assert.equal((await cpu.checkDrained(["cpu-0"])).drained, false);
  await assert.rejects(() => cpu.allocate(["cpu-0"], "job-2"), /busy/i);
  await assert.rejects(() => cpu.allocate(["cpu-9"], "job-3"), /Unknown CPU device/);
  await alloc.release();
  assert.equal((await cpu.checkDrained(["cpu-0"])).drained, true);

  const sharedCpu = createCpuDevicePlugin({
    exclusive: false,
    maxConcurrent: 2,
    loadAvg: () => [0.1],
  });
  const s1 = await sharedCpu.allocate(["cpu-0"], "job-a");
  const s2 = await sharedCpu.allocate(["cpu-0"], "job-b");
  await assert.rejects(() => sharedCpu.allocate(["cpu-0"], "job-c"), /busy/i);
  await s1.release();
  await s2.release();

  const busyCpu = createCpuDevicePlugin({
    loadAvg: () => [os.cpus().length * 2.5, 0, 0],
    maxLoadPerCore: 1.0,
  });
  const busyDrain = await busyCpu.checkDrained(["cpu-0"]);
  assert.equal(busyDrain.drained, false);
  assert.match(busyDrain.detail ?? "", /cpu load/);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-cpu-measure-"));
  try {
    const ac = new AbortController();
    const res = await cpu.measure(
      {
        jobId: "job-m1",
        deviceIds: ["cpu-0"],
        workDir: tmp,
        command: [
          process.execPath,
          "-e",
          'console.log("warmup"); console.log(JSON.stringify({ time_s: 0.125, gflops: 42.5, note: "ignored" }));',
        ],
        timeoutMs: 5_000,
      },
      ac.signal,
    );
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.metrics, { time_s: 0.125, gflops: 42.5 });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }

  const tel = await cpu.telemetry();
  assert.equal(tel.length, 1);
  assert.equal(tel[0]?.id, "cpu-0");
  assert.equal(tel[0]?.drained, true);
  assert.ok((tel[0]?.memoryUsedBytes ?? 0) >= 0);
});

test("parseLastLineMetrics handles valid JSON, trailing logs, and invalid JSON", () => {
  assert.deepEqual(parseLastLineMetrics('log line\n{"loss": 0.42, "acc": 0.99, "tag": "x"}\n'), {
    loss: 0.42,
    acc: 0.99,
  });
  assert.equal(parseLastLineMetrics("plain output without json\n"), undefined);
  assert.equal(parseLastLineMetrics("{not valid json}\n"), undefined);
  assert.equal(parseLastLineMetrics('{"tag":"only-string"}\n'), undefined);
});

test("device-cuda parses nvidia-smi CSV, checks drained/busy states, sets CUDA_VISIBLE_DEVICES, and handles missing nvidia-smi", async () => {
  const missingCuda = createCudaDevicePlugin({
    execProbe: async () => ({
      ok: false,
      stdout: "",
      stderr: "spawn nvidia-smi ENOENT",
      exitCode: null,
    }),
  });
  assert.deepEqual(await missingCuda.probe(), []);
  assert.deepEqual(await missingCuda.telemetry(), []);
  assert.equal((await missingCuda.checkDrained(["cuda-0"])).drained, false);

  let activeAppsOutput = "";
  let gpuCsv = [
    "0, NVIDIA GeForce RTX 4090, 24564, 512, 4, 38, 550.54.14",
    "1, NVIDIA A100-SXM4-80GB, 81920, 12000, 62, 55, 550.54.14",
  ].join("\n");

  const mockProbe: ExecProbe = async (argv) => {
    const joined = argv.join(" ");
    if (joined.includes("--query-gpu=")) {
      return { ok: true, stdout: gpuCsv, stderr: "", exitCode: 0 };
    }
    if (joined.includes("--query-compute-apps=")) {
      return { ok: true, stdout: activeAppsOutput, stderr: "", exitCode: 0 };
    }
    return { ok: false, stdout: "", stderr: "unexpected command", exitCode: 1 };
  };

  const cuda = createCudaDevicePlugin({ execProbe: mockProbe });
  assert.equal(cuda.id, "device-cuda");

  const devs = await cuda.probe();
  assert.equal(devs.length, 2);
  assert.equal(devs[0]?.id, "cuda-0");
  assert.equal(devs[0]?.kind, "cuda");
  assert.equal(devs[0]?.name, "NVIDIA GeForce RTX 4090");
  assert.equal(devs[0]?.cpuCores, undefined);
  assert.equal(devs[0]?.memoryBytes, 24564 * 1024 * 1024);
  assert.deepEqual(devs[0]?.capabilities, ["cuda", "gpu", "driver:550.54.14"]);
  assert.equal(devs[1]?.id, "cuda-1");
  assert.equal(devs[1]?.cpuCores, undefined);

  assert.equal((await cuda.checkDrained(["cuda-0"])).drained, true);
  const busyUtil = await cuda.checkDrained(["cuda-1"]);
  assert.equal(busyUtil.drained, false);
  assert.match(busyUtil.detail ?? "", /utilization 62% > 15%/);

  activeAppsOutput = "4210, 4096\n";
  const busyApps = await cuda.checkDrained(["cuda-0"]);
  assert.equal(busyApps.drained, false);
  assert.match(busyApps.detail ?? "", /1 active compute app/);
  activeAppsOutput = "";

  const alloc = await cuda.allocate(["cuda-0"], "job-gpu");
  assert.equal(alloc.env.CUDA_VISIBLE_DEVICES, "0");
  assert.equal((await cuda.checkDrained(["cuda-0"])).drained, false);
  await assert.rejects(() => cuda.allocate(["cuda-0"], "job-gpu-2"), /busy/i);
  await alloc.release();

  const tel = await cuda.telemetry();
  assert.equal(tel.length, 2);
  assert.equal(tel[0]?.id, "cuda-0");
  assert.equal(tel[0]?.utilizationPct, 4);
  assert.equal(tel[0]?.memoryUsedBytes, 512 * 1024 * 1024);
  assert.equal(tel[0]?.temperatureC, 38);
  assert.equal(tel[0]?.drained, true);
  assert.equal(tel[1]?.drained, false);

  gpuCsv = "";
  assert.deepEqual(await cuda.probe(), []);
});

test("device-metal parses Apple Silicon M3 Max + MLX present/absent on darwin and returns [] on Linux", async () => {
  const linuxMetal = createMetalDevicePlugin({ platform: "linux" });
  assert.deepEqual(await linuxMetal.probe(), []);
  assert.deepEqual(await linuxMetal.telemetry(), []);
  assert.equal((await linuxMetal.checkDrained(["metal-0"])).drained, false);

  const memBytes = 128 * 1024 * 1024 * 1024;
  const displayJson = JSON.stringify({
    SPDisplaysDataType: [
      {
        sppci_model: "Apple M3 Max",
        sppci_cores: "40",
        spdisplays_mtlgpufamilysupport: "spdisplays_metal3",
      },
    ],
  });

  const makeDarwinProbe =
    (mlxInstalled: boolean): ExecProbe =>
    async (argv) => {
      const cmd = argv.join(" ");
      if (cmd === "sysctl -n machdep.cpu.brand_string") {
        return { ok: true, stdout: "Apple M3 Max\n", stderr: "", exitCode: 0 };
      }
      if (cmd === "sysctl -n hw.memsize") {
        return { ok: true, stdout: `${memBytes}\n`, stderr: "", exitCode: 0 };
      }
      if (cmd === "system_profiler SPDisplaysDataType -json") {
        return { ok: true, stdout: displayJson, stderr: "", exitCode: 0 };
      }
      if (argv[0] === "python3") {
        return mlxInstalled
          ? { ok: true, stdout: "ok\n", stderr: "", exitCode: 0 }
          : {
              ok: false,
              stdout: "",
              stderr: "ModuleNotFoundError: No module named 'mlx'",
              exitCode: 1,
            };
      }
      return { ok: false, stdout: "", stderr: "unknown", exitCode: 1 };
    };

  const metalWithMlx = createMetalDevicePlugin({
    platform: "darwin",
    execProbe: makeDarwinProbe(true),
  });
  const devsMlx = await metalWithMlx.probe();
  assert.equal(devsMlx.length, 1);
  assert.equal(devsMlx[0]?.id, "metal-0");
  assert.equal(devsMlx[0]?.kind, "metal");
  assert.equal(devsMlx[0]?.name, "Apple M3 Max (40-core GPU)");
  assert.equal(devsMlx[0]?.cpuCores, undefined);
  assert.equal(devsMlx[0]?.memoryBytes, memBytes);
  assert.deepEqual(devsMlx[0]?.capabilities, ["metal", "gpu", "mlx"]);

  const alloc = await metalWithMlx.allocate(["metal-0"], "job-mlx");
  assert.equal(alloc.env.MLX_METAL_DEVICE, "0");
  assert.equal((await metalWithMlx.checkDrained(["metal-0"])).drained, false);
  const telBusy = await metalWithMlx.telemetry();
  assert.equal(telBusy[0]?.drained, false);
  await alloc.release();
  assert.equal((await metalWithMlx.checkDrained(["metal-0"])).drained, true);

  const metalNoMlx = createMetalDevicePlugin({
    platform: "darwin",
    execProbe: makeDarwinProbe(false),
  });
  const devsNoMlx = await metalNoMlx.probe();
  assert.equal(devsNoMlx.length, 1);
  assert.deepEqual(devsNoMlx[0]?.capabilities, ["metal", "gpu"]);
});

test("createBuiltinDevicePlugins aggregates probes and telemetry cleanly across cpu/cuda/metal", async () => {
  const plugins = createBuiltinDevicePlugins({
    cpu: { loadAvg: () => [0.1] },
    cuda: {
      execProbe: async () => ({ ok: false, stdout: "", stderr: "missing", exitCode: null }),
    },
    metal: { platform: "linux" },
  });
  assert.deepEqual(
    plugins.map((p) => p.id),
    ["device-cpu", "device-cuda", "device-metal"],
  );
  const devices = await probeAllDevices(plugins);
  assert.equal(devices.length, 1);
  assert.equal(devices[0]?.id, "cpu-0");
  const telemetry = await collectDeviceTelemetry(plugins);
  assert.equal(telemetry.length, 1);
  assert.equal(telemetry[0]?.id, "cpu-0");
});

test("filterDevicePlugins is unconstrained by default and enforces explicit allowedDeviceIds constraints", async () => {
  const gpuCsv = [
    "0, NVIDIA GeForce RTX 4090, 24564, 512, 4, 38, 550.54.14",
    "1, NVIDIA A100-SXM4-80GB, 81920, 1024, 5, 40, 550.54.14",
  ].join("\n");
  const cudaProbe: ExecProbe = async (argv) => {
    const joined = argv.join(" ");
    if (joined.includes("--query-gpu=")) {
      return { ok: true, stdout: gpuCsv, stderr: "", exitCode: 0 };
    }
    if (joined.includes("--query-compute-apps=")) {
      return { ok: true, stdout: "", stderr: "", exitCode: 0 };
    }
    return { ok: false, stdout: "", stderr: "unexpected", exitCode: 1 };
  };

  const base = createBuiltinDevicePlugins({
    cpu: { loadAvg: () => [0.1] },
    cuda: { execProbe: cudaProbe },
    metal: { platform: "linux" },
  });

  // Unconstrained by default when undefined or empty
  assert.equal(filterDevicePlugins(base), base);
  assert.equal(filterDevicePlugins(base, []), base);
  assert.deepEqual(
    (await probeAllDevices(filterDevicePlugins(base))).map((d) => d.id),
    ["cpu-0", "cuda-0", "cuda-1"],
  );

  // Constrained to cuda-1 only
  const constrained = filterDevicePlugins(base, ["cuda-1"]);
  assert.deepEqual(
    (await probeAllDevices(constrained)).map((d) => d.id),
    ["cuda-1"],
  );
  assert.deepEqual(
    (await collectDeviceTelemetry(constrained)).map((t) => t.id),
    ["cuda-1"],
  );

  const [cpuPlugin, cudaPlugin] = constrained;
  assert.ok(cpuPlugin && cudaPlugin);
  await assert.rejects(() => cpuPlugin.allocate(["cpu-0"], "job-1"), /not allowed/i);
  await assert.rejects(() => cpuPlugin.allocate([], "job-2"), /no allowed devices/i);
  await assert.rejects(() => cudaPlugin.allocate(["cuda-0"], "job-3"), /not allowed/i);

  const allocDirect = await cudaPlugin.allocate(["cuda-1"], "job-4");
  assert.deepEqual(allocDirect.deviceIds, ["cuda-1"]);
  assert.equal(allocDirect.env.CUDA_VISIBLE_DEVICES, "1");
  await allocDirect.release();

  // Empty allocate([]) narrows to the plugin's allowed probed IDs
  const allocEmpty = await cudaPlugin.allocate([], "job-5");
  assert.deepEqual(allocEmpty.deviceIds, ["cuda-1"]);
  assert.equal(allocEmpty.env.CUDA_VISIBLE_DEVICES, "1");
  await allocEmpty.release();
});

test("detectHostHardware reports hostname, platform, arch, wallMode, containerEngine, timestamp, and probed devices", async () => {
  const hw = await detectHostHardware();
  assert.equal(hw.hostname, os.hostname());
  assert.equal(hw.platform, process.platform);
  assert.equal(hw.arch, process.arch);
  assert.ok(
    hw.containerEngine === null ||
      hw.containerEngine === "docker" ||
      hw.containerEngine === "podman",
  );
  assert.equal(
    hw.wallMode,
    process.platform === "linux" && hw.containerEngine !== null ? "container" : "host",
  );
  assert.ok(!Number.isNaN(Date.parse(hw.detectedAt)), "detectedAt must be an ISO timestamp");
  const cpuDev = hw.devices.find((d) => d.id === "cpu-0" && d.kind === "cpu");
  assert.ok(cpuDev, "real host detection must include cpu-0");
  assert.equal(cpuDev.cpuCores, Math.max(1, os.cpus().length));
});

test("detectHostHardware probes container engine reachability via info, respects THERMITE_ENGINE, and defaults wallMode by platform", async () => {
  const baseDeviceOpts = {
    cpu: { loadAvg: () => [0.1] },
    cuda: {
      execProbe: async () => ({ ok: false, stdout: "", stderr: "missing", exitCode: 1 }),
    },
    metal: { platform: "linux" as const },
  };

  // 1. Linux + podman reachable via `podman info` (never `--version`) -> containerEngine="podman", wallMode="container".
  const podmanCalls: Array<{ argv: readonly string[]; timeoutMs?: number }> = [];
  const hwPodman = await detectHostHardware({
    ...baseDeviceOpts,
    platform: "linux",
    env: {},
    probeTimeoutMs: 2_500,
    execProbe: async (argv, opts) => {
      podmanCalls.push({
        argv: [...argv],
        ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      });
      if (argv[0] === "podman" && argv[1] === "info") {
        return { ok: true, stdout: "podman ok\n", stderr: "", exitCode: 0 };
      }
      return { ok: false, stdout: "", stderr: "unavailable", exitCode: 1 };
    },
  });
  assert.equal(hwPodman.containerEngine, "podman");
  assert.equal(hwPodman.wallMode, "container");
  assert.deepEqual(podmanCalls, [{ argv: ["podman", "info"], timeoutMs: 2_500 }]);

  // 2. Linux + podman unreachable + docker reachable -> containerEngine="docker", wallMode="container".
  const dockerCalls: string[][] = [];
  const hwDocker = await detectHostHardware({
    ...baseDeviceOpts,
    platform: "linux",
    env: {},
    execProbe: async (argv) => {
      dockerCalls.push([...argv]);
      if (argv[0] === "docker" && argv[1] === "info") {
        return { ok: true, stdout: "docker ok\n", stderr: "", exitCode: 0 };
      }
      return { ok: false, stdout: "", stderr: "daemon down", exitCode: 1 };
    },
  });
  assert.equal(hwDocker.containerEngine, "docker");
  assert.equal(hwDocker.wallMode, "container");
  assert.deepEqual(dockerCalls, [
    ["podman", "info"],
    ["docker", "info"],
  ]);

  // 3. Linux + THERMITE_ENGINE=docker prefers docker first even when podman is also reachable.
  const prefCalls: string[][] = [];
  const hwPrefDocker = await detectHostHardware({
    ...baseDeviceOpts,
    platform: "linux",
    env: { THERMITE_ENGINE: "docker" },
    execProbe: async (argv) => {
      prefCalls.push([...argv]);
      return { ok: true, stdout: "ok\n", stderr: "", exitCode: 0 };
    },
  });
  assert.equal(hwPrefDocker.containerEngine, "docker");
  assert.equal(hwPrefDocker.wallMode, "container");
  assert.deepEqual(prefCalls, [["docker", "info"]]);

  // 4. Linux + THERMITE_ENGINE=docker falls back to podman when docker info fails (e.g., EACCES as thermite-runner).
  const fallbackEngine = await probeHostContainerEngine({
    platform: "linux",
    env: { THERMITE_ENGINE: "docker" },
    execProbe: async (argv) =>
      argv[0] === "podman" && argv[1] === "info"
        ? { ok: true, stdout: "ok", stderr: "", exitCode: 0 }
        : { ok: false, stdout: "", stderr: "permission denied", exitCode: 1 },
  });
  assert.equal(fallbackEngine, "podman");

  // 5. Linux + no reachable engine (including throwing execProbe & unsafe THERMITE_ENGINE value) -> null / "host".
  const noneCalls: string[][] = [];
  const hwNone = await detectHostHardware({
    ...baseDeviceOpts,
    platform: "linux",
    env: { THERMITE_ENGINE: "bogus;id" },
    execProbe: async (argv) => {
      noneCalls.push([...argv]);
      if (argv[0] === "podman") throw new Error("ENOENT");
      return { ok: false, stdout: "", stderr: "not reachable", exitCode: 1 };
    },
  });
  assert.equal(hwNone.containerEngine, null);
  assert.equal(hwNone.wallMode, "host");
  assert.deepEqual(noneCalls, [
    ["podman", "info"],
    ["docker", "info"],
  ]);

  // 6. darwin always returns wallMode="host" and containerEngine=null without invoking container probes.
  let darwinProbeCalls = 0;
  const hwDarwin = await detectHostHardware({
    ...baseDeviceOpts,
    platform: "darwin",
    env: { THERMITE_ENGINE: "docker" },
    execProbe: async () => {
      darwinProbeCalls += 1;
      return { ok: true, stdout: "ok", stderr: "", exitCode: 0 };
    },
  });
  assert.equal(hwDarwin.platform, "darwin");
  assert.equal(hwDarwin.containerEngine, null);
  assert.equal(hwDarwin.wallMode, "host");
  assert.equal(darwinProbeCalls, 0);
});
