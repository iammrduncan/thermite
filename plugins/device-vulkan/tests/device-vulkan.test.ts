import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import {
  createVulkanDevicePlugin,
  createVulkanPlugin,
  parseBytes,
  parseLastLineMetrics,
  parseVulkanSummary,
  VULKAN_DEVICE_MANIFEST,
  type VulkanBusyStatus,
  type VulkanExec,
} from "../src/index.ts";

const MESA_SUMMARY = `==========
VULKANINFO
==========

Vulkan Instance Version: 1.3.275

Devices:
========
GPU0:
\tapiVersion         = 1.3.274
\tdriverVersion      = 24.0.9 (0x06000009)
\tvendorID           = 0x1002
\tdeviceID           = 0x744c
\tdeviceType         = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU
\tdeviceName         = AMD Radeon RX 7900 XTX (RADV NAVI31)
\tdriverID           = DRIVER_ID_MESA_RADV
\tdriverName         = radv
\tdriverInfo         = Mesa 24.0.9
\tmemoryHeaps[0].size = 25769803776 (24.00 GiB)
GPU1:
\tapiVersion         = 1.3.274
\tdriverVersion      = 24.0.9
\tvendorID           = 0x8086
\tdeviceID           = 0x46a6
\tdeviceType         = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU
\tdeviceName         = Intel Iris Xe Graphics (ADL GT2)
\tdriverID           = DRIVER_ID_INTEL_OPEN_SOURCE_MESA
\tdriverName         = Intel open-source Mesa driver
\tdriverInfo         = Mesa 24.0.9
\theapSize           = 8.00 GiB
GPU2:
\tapiVersion         = 1.3.274
\tdriverVersion      = 0.0.1
\tvendorID           = 0x10005
\tdeviceID           = 0x0000
\tdeviceType         = PHYSICAL_DEVICE_TYPE_CPU
\tdeviceName         = llvmpipe (LLVM 18.1.3)
\tdriverName         = llvmpipe
`;

const MOLTENVK_SUMMARY = `Devices:
========
GPU0:
\tapiVersion         = 1.2.280
\tdriverVersion      = 0.2.2019
\tvendorID           = 0x106b
\tdeviceID           = 0x1004
\tdeviceType         = PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU
\tdeviceName         = Apple M3 Max
\tdriverID           = DRIVER_ID_MOLTENVK
\tdriverName         = MoltenVK
\tdriverInfo         = 1.2.8
\tmemorySize         = 103079215104
`;

const assertPidDead = (pid: number): void => {
  assert.throws(
    () => process.kill(pid, 0),
    (err: unknown) => err instanceof Error && "code" in err && err.code === "ESRCH",
  );
};

test("PluginHost.load registers device-vulkan, passes settings, and unloads cleanly", async () => {
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unexpected action call");
    },
  });
  const plugin = createVulkanPlugin({
    platform: "linux",
    exists: (p) => p === "/custom/dri",
    readdir: async () => ["renderD128"],
    exec: async () => ({ ok: true, stdout: MESA_SUMMARY, stderr: "", exitCode: 0 }),
  });

  const manifest = await host.load({
    manifest: plugin.manifest,
    setup: plugin.setup,
    settings: {
      driDir: "/custom/dri",
      icdFilenames: "/usr/share/vulkan/icd.d/radeon_icd.json",
    },
  });
  assert.equal(manifest.name, "device-vulkan");
  assert.equal(manifest.version, VULKAN_DEVICE_MANIFEST.version);
  assert.equal(manifest.license, "Apache-2.0");

  const reg = host.devices.get("device-vulkan");
  assert.ok(reg);
  const devs = await reg.probe();
  assert.equal(devs.length, 2);
  const alloc = await reg.allocate(["vulkan-0"], "job-host-1");
  assert.equal(alloc.env.VK_ICD_FILENAMES, "/usr/share/vulkan/icd.d/radeon_icd.json");
  assert.equal(alloc.env.MESA_VK_DEVICE_SELECT, "1002:744c");
  await alloc.release();

  await host.unload("device-vulkan");
  assert.equal(host.devices.get("device-vulkan"), undefined);
});

test("device-vulkan parses multi-GPU Mesa + /dev/dri, MoltenVK, and handles missing vulkaninfo or /dev/dri", async () => {
  const parsed = parseVulkanSummary(MESA_SUMMARY);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.id, "vulkan-0");
  assert.equal(parsed[0]?.memoryBytes, 25_769_803_776);
  assert.equal(parsed[1]?.id, "vulkan-1");
  assert.equal(parsed[1]?.memoryBytes, 8 * 1024 ** 3);

  const mesa = createVulkanDevicePlugin({
    platform: "linux",
    exists: () => true,
    readdir: async () => ["card0", "renderD129", "renderD128"],
    exec: async (argv) => {
      assert.deepEqual(argv, ["vulkaninfo", "--summary"]);
      return { ok: true, stdout: MESA_SUMMARY, stderr: "", exitCode: 0 };
    },
  });
  const devs = await mesa.probe();
  assert.equal(devs.length, 2);
  assert.equal(devs[0]?.id, "vulkan-0");
  assert.equal(devs[0]?.kind, "gpu");
  assert.equal(devs[0]?.name, "AMD Radeon RX 7900 XTX (RADV NAVI31)");
  assert.equal(devs[0]?.memoryBytes, 25_769_803_776);
  assert.ok(devs[0]?.capabilities?.includes("gpu"));
  assert.ok(devs[0]?.capabilities?.includes("vulkan"));
  assert.ok(devs[0]?.capabilities?.includes("discrete"));
  assert.ok(devs[0]?.capabilities?.includes("mesa"));
  assert.ok(devs[0]?.capabilities?.includes("vendor:1002"));
  assert.ok(devs[0]?.capabilities?.includes("device:744c"));
  assert.ok(devs[0]?.capabilities?.includes("driver:24.0.9"));
  assert.ok(devs[0]?.capabilities?.includes("dri:renderD128"));
  assert.ok(devs[1]?.capabilities?.includes("integrated"));
  assert.ok(devs[1]?.capabilities?.includes("dri:renderD129"));

  // MoltenVK works even without /dev/dri
  const molten = createVulkanDevicePlugin({
    platform: "darwin",
    exists: () => false,
    exec: async () => ({ ok: true, stdout: MOLTENVK_SUMMARY, stderr: "", exitCode: 0 }),
  });
  const moltenDevs = await molten.probe();
  assert.equal(moltenDevs.length, 1);
  assert.equal(moltenDevs[0]?.id, "vulkan-0");
  assert.equal(moltenDevs[0]?.kind, "gpu");
  assert.equal(moltenDevs[0]?.name, "Apple M3 Max");
  assert.equal(moltenDevs[0]?.memoryBytes, 103_079_215_104);
  assert.ok(moltenDevs[0]?.capabilities?.includes("moltenvk"));

  // Linux without /dev/dri returns [] cleanly
  const noDri = createVulkanDevicePlugin({
    platform: "linux",
    exists: () => false,
    exec: async () => ({ ok: true, stdout: MESA_SUMMARY, stderr: "", exitCode: 0 }),
  });
  assert.deepEqual(await noDri.probe(), []);

  // Unreadable /dev/dri never throws
  const errDri = createVulkanDevicePlugin({
    platform: "linux",
    exists: () => true,
    readdir: async () => {
      throw new Error("EACCES");
    },
    exec: async () => ({ ok: true, stdout: MESA_SUMMARY, stderr: "", exitCode: 0 }),
  });
  assert.deepEqual(await errDri.probe(), []);

  // Missing vulkaninfo returns [] cleanly
  const missing: VulkanExec = async () => ({
    ok: false,
    stdout: "",
    stderr: "spawn vulkaninfo ENOENT",
    exitCode: null,
  });
  const noVk = createVulkanDevicePlugin({
    platform: "linux",
    exists: () => true,
    readdir: async () => ["renderD128"],
    exec: missing,
  });
  assert.deepEqual(await noVk.probe(), []);
  assert.deepEqual(await noVk.telemetry(), []);
  assert.deepEqual(await noVk.checkDrained(["vulkan-0"]), {
    drained: false,
    detail: "vulkan unavailable",
  });
});

test("device-vulkan enforces exclusive allocation conflicts, validation errors, idempotent release, checkDrained, and telemetry", async () => {
  const busyMap = new Map<string, VulkanBusyStatus>([
    [
      "vulkan-0",
      { busy: false, utilizationPct: 3, memoryUsedBytes: 512 * 1024 * 1024, temperatureC: 41 },
    ],
    [
      "vulkan-1",
      { busy: false, utilizationPct: 6, memoryUsedBytes: 256 * 1024 * 1024, temperatureC: 37 },
    ],
  ]);
  const vk = createVulkanDevicePlugin({
    platform: "linux",
    exists: () => true,
    readdir: async () => ["renderD128", "renderD129"],
    exec: async () => ({ ok: true, stdout: MESA_SUMMARY, stderr: "", exitCode: 0 }),
    probeBusy: async (gpu) => busyMap.get(gpu.id) ?? { busy: false },
    icdFilenames: "/etc/vulkan/icd.d/radv.json",
  });

  assert.deepEqual(await vk.checkDrained(["vulkan-0", "vulkan-1"]), { drained: true });

  const a1 = await vk.allocate(["vulkan-0"], "job-1");
  assert.deepEqual(a1.deviceIds, ["vulkan-0"]);
  assert.equal(a1.env.THERMITE_DEVICE_IDS, "vulkan-0");
  assert.equal(a1.env.THERMITE_VULKAN_DEVICE, "0");
  assert.equal(a1.env.MESA_VK_DEVICE_SELECT, "1002:744c");
  assert.equal(a1.env.VK_ICD_FILENAMES, "/etc/vulkan/icd.d/radv.json");

  // Conflict on already allocated device; partial multi-device request must not leak vulkan-1 lock
  await assert.rejects(
    () => vk.allocate(["vulkan-1", "vulkan-0"], "job-2"),
    (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
  );
  // vulkan-1 must still be free
  assert.equal((await vk.checkDrained(["vulkan-1"])).drained, true);
  assert.equal((await vk.checkDrained(["vulkan-0"])).drained, false);

  // Unknown and invalid device IDs reject with VALIDATION_ERROR
  await assert.rejects(
    () => vk.allocate(["vulkan-9"], "job-3"),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  await assert.rejects(
    () => vk.allocate(["cuda-0"], "job-3"),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  await assert.rejects(
    () => vk.allocate(["vulkan-1"], "   "),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );

  // Telemetry shows vulkan-0 not drained (allocated) and vulkan-1 drained
  const telDuring = await vk.telemetry();
  assert.equal(telDuring.length, 2);
  assert.equal(telDuring[0]?.id, "vulkan-0");
  assert.equal(telDuring[0]?.drained, false);
  assert.equal(telDuring[0]?.utilizationPct, 3);
  assert.equal(telDuring[0]?.memoryUsedBytes, 512 * 1024 * 1024);
  assert.equal(telDuring[0]?.temperatureC, 41);
  assert.equal(telDuring[1]?.id, "vulkan-1");
  assert.equal(telDuring[1]?.drained, true);

  // Release is idempotent and does not disturb a subsequent holder
  await a1.release();
  const a2 = await vk.allocate(["vulkan-0"], "job-2");
  await a1.release();
  assert.equal((await vk.checkDrained(["vulkan-0"])).drained, false);
  await a2.release();
  assert.equal((await vk.checkDrained(["vulkan-0"])).drained, true);

  // Sysfs/render node busy detection
  busyMap.set("vulkan-0", { busy: true, utilizationPct: 88, detail: "renderD128 active" });
  const busyRes = await vk.checkDrained(["vulkan-0"]);
  assert.equal(busyRes.drained, false);
  assert.match(busyRes.detail ?? "", /renderD128 active/);

  busyMap.set("vulkan-0", { busy: false, utilizationPct: 45 });
  const highUtil = await vk.checkDrained(["vulkan-0"]);
  assert.equal(highUtil.drained, false);
  assert.match(highUtil.detail ?? "", /45% > 15%/);
});

test("device-vulkan measure parses metrics, passes env, and kills grandchild process group on timeout and AbortSignal", async () => {
  assert.deepEqual(parseLastLineMetrics('log\n{"fps": 144.5, "label": "ok"}\n'), { fps: 144.5 });
  assert.equal(parseLastLineMetrics("not json\n"), undefined);

  const vk = createVulkanDevicePlugin({
    platform: "linux",
    exists: () => true,
    readdir: async () => ["renderD128"],
    exec: async () => ({ ok: true, stdout: MESA_SUMMARY, stderr: "", exitCode: 0 }),
    icdFilenames: "/etc/vulkan/icd.d/radv.json",
    killGraceMs: 100,
  });
  await vk.probe();

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-vk-measure-"));
  try {
    const okRes = await vk.measure(
      {
        jobId: "job-m1",
        deviceIds: ["vulkan-0"],
        workDir: tmp,
        command: [
          process.execPath,
          "-e",
          'console.log("bench start"); console.log(JSON.stringify({ gflops: 912.5, okEnv: process.env.THERMITE_VULKAN_DEVICE === "0" && process.env.MESA_VK_DEVICE_SELECT === "1002:744c" && process.env.VK_ICD_FILENAMES === "/etc/vulkan/icd.d/radv.json" ? 1 : 0, tag: "ignored" }));',
        ],
        timeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.exitCode, 0);
    assert.deepEqual(okRes.metrics, { gflops: 912.5, okEnv: 1 });

    // Timeout kills trapped parent + grandchild via -pgid
    const timeoutPidFile = path.join(tmp, "timeout-gc.pid");
    const timeoutRes = await vk.measure(
      {
        jobId: "job-m-timeout",
        deviceIds: ["vulkan-0"],
        workDir: tmp,
        command: [
          "sh",
          "-c",
          'trap ":" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; wait; wait',
          "_",
          timeoutPidFile,
        ],
        timeoutMs: 200,
      },
      new AbortController().signal,
    );
    assert.equal(timeoutRes.ok, false);
    const timeoutGcPid = Number((await fs.readFile(timeoutPidFile, "utf8")).trim());
    assert.ok(Number.isInteger(timeoutGcPid) && timeoutGcPid > 1);
    assertPidDead(timeoutGcPid);

    // AbortSignal kills trapped parent + grandchild via -pgid
    const abortPidFile = path.join(tmp, "abort-gc.pid");
    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort(), 200);
    try {
      const abortRes = await vk.measure(
        {
          jobId: "job-m-abort",
          deviceIds: ["vulkan-0"],
          workDir: tmp,
          command: [
            "sh",
            "-c",
            'trap ":" TERM; sleep 30 >/dev/null 2>&1 & echo $! > "$1"; wait; wait',
            "_",
            abortPidFile,
          ],
          timeoutMs: 10_000,
        },
        ac.signal,
      );
      assert.equal(abortRes.ok, false);
    } finally {
      clearTimeout(abortTimer);
    }
    const abortGcPid = Number((await fs.readFile(abortPidFile, "utf8")).trim());
    assert.ok(Number.isInteger(abortGcPid) && abortGcPid > 1);
    assertPidDead(abortGcPid);

    // Pre-aborted signal returns immediately without running command
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await vk.measure(
      {
        jobId: "job-m-pre",
        deviceIds: ["vulkan-0"],
        workDir: tmp,
        command: [process.execPath, "-e", 'console.log("{\\"x\\":1}")'],
      },
      preAborted.signal,
    );
    assert.equal(preRes.ok, false);
    assert.equal(preRes.exitCode, null);
    assert.equal(preRes.metrics, undefined);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("device-vulkan regressions: rolling tail metrics (>256KiB), safe parseBytes, free-GPU & token lock, lazy measure probe, single MESA selector", async () => {
  // M4: Safe byte parsing (units before raw int, negative rejected, UINT64_MAX/Infinity rejected)
  assert.equal(parseBytes("196608 MiB"), 196_608 * 1024 ** 2);
  assert.equal(parseBytes("8.00 GiB"), 8 * 1024 ** 3);
  assert.equal(parseBytes("512 KiB"), 512 * 1024);
  assert.equal(parseBytes("4096 B"), 4096);
  assert.equal(parseBytes("16 GB"), 16_000_000_000);
  assert.equal(parseBytes("256 MB"), 256_000_000);
  assert.equal(parseBytes("64 KB"), 64_000);
  assert.equal(parseBytes("25769803776 (0x600000000) (24.00 GiB)"), 25_769_803_776);
  assert.equal(parseBytes("0x600000000 (24.00 GiB)"), 25_769_803_776);
  assert.equal(parseBytes("-8.00 GiB"), undefined);
  assert.equal(parseBytes("(-8.00 GiB)"), undefined);
  assert.equal(parseBytes("-1024"), undefined);
  assert.equal(parseBytes("18446744073709551615"), undefined);
  assert.equal(parseBytes("99999999999999999 GiB"), undefined);
  assert.equal(parseBytes("1e309"), undefined);
  assert.equal(parseBytes("0 B"), undefined);

  const edgeSummary = `GPU0:
\tdeviceName = Edge Vulkan GPU
\tdeviceType = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU
\theapSize   = 196608 MiB
GPU1:
\tdeviceName = Overflow Vulkan GPU
\tdeviceType = PHYSICAL_DEVICE_TYPE_DISCRETE_GPU
\theapSize   = 18446744073709551615
`;
  const parsedEdge = parseVulkanSummary(edgeSummary);
  assert.equal(parsedEdge[0]?.memoryBytes, 196_608 * 1024 ** 2);
  assert.equal(parsedEdge[1]?.memoryBytes, undefined);

  // M5: Free-GPU selection for allocate([]) & unique token lock rejecting same-jobId duplicate allocate
  const vk = createVulkanDevicePlugin({
    platform: "linux",
    exists: () => true,
    readdir: async () => ["renderD128", "renderD129"],
    exec: async () => ({ ok: true, stdout: MESA_SUMMARY, stderr: "", exitCode: 0 }),
  });
  const a1 = await vk.allocate([], "job-same");
  assert.deepEqual(a1.deviceIds, ["vulkan-0"]);
  // Duplicate active allocate by the SAME jobId must throw CONFLICT
  await assert.rejects(
    () => vk.allocate(["vulkan-0"], "job-same"),
    (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
  );
  // allocate([]) selects the first FREE GPU (vulkan-1)
  const a2 = await vk.allocate([], "job-second");
  assert.deepEqual(a2.deviceIds, ["vulkan-1"]);
  // When all GPUs are allocated, allocate([]) throws CONFLICT
  await assert.rejects(
    () => vk.allocate([], "job-third"),
    (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
  );
  await a1.release();
  await a2.release();

  // L4: Multi-GPU allocate does not comma-join multiple MESA_VK_DEVICE_SELECT pairs
  const multi = await vk.allocate(["vulkan-0", "vulkan-1"], "job-multi");
  assert.equal(multi.env.THERMITE_VULKAN_DEVICE, "0,1");
  assert.equal(multi.env.MESA_VK_DEVICE_SELECT, "1002:744c");
  assert.equal(multi.env.MESA_VK_DEVICE_SELECT.includes(","), false);
  await multi.release();

  // M3 + L4: Lazy probe in measure() BEFORE any probe() call + >256 KiB rolling tail metrics buffer
  const freshVk = createVulkanDevicePlugin({
    platform: "linux",
    exists: () => true,
    readdir: async () => ["renderD128"],
    exec: async () => ({ ok: true, stdout: MESA_SUMMARY, stderr: "", exitCode: 0 }),
  });
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-vk-reg-"));
  try {
    const res = await freshVk.measure(
      {
        jobId: "job-tail",
        deviceIds: ["vulkan-0"],
        workDir: tmp,
        command: [
          process.execPath,
          "-e",
          'for (let i = 0; i < 320; i++) process.stdout.write("x".repeat(1024) + "\\n"); console.log(JSON.stringify({ tflops: 99.5, lazyMesa: process.env.MESA_VK_DEVICE_SELECT === "1002:744c" ? 1 : 0 }));',
        ],
        timeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.metrics, { tflops: 99.5, lazyMesa: 1 });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("device-vulkan allocate emits DRI render node containerDevices, video/render groups, runtimeHints, and honest selfTest", async () => {
  let renderReadable = true;
  let icdReadable = true;
  const vk = createVulkanDevicePlugin({
    platform: "linux",
    exists: (p) =>
      p === "/dev/dri" ? true : p === "/usr/share/vulkan/icd.d" ? icdReadable : false,
    canRead: (p) =>
      p.includes("renderD")
        ? renderReadable
        : p === "/usr/share/vulkan/icd.d"
          ? icdReadable
          : false,
    readdir: async () => ["renderD128", "renderD129"],
    exec: async () => ({ ok: true, stdout: MESA_SUMMARY, stderr: "", exitCode: 0 }),
  });

  assert.ok(vk.runtimeHints?.baseImages?.length);
  const alloc = await vk.allocate(["vulkan-0"], "job-vk-container");
  assert.deepEqual(alloc.containerDevices, ["/dev/dri/renderD128"]);
  assert.deepEqual(alloc.containerGroups, ["video", "render"]);
  await alloc.release();

  // Fallback to /dev/dri when GPU has no specific renderNode (e.g. MoltenVK)
  const vkFallback = createVulkanDevicePlugin({
    platform: "darwin",
    exists: () => false,
    readdir: async () => [],
    exec: async () => ({ ok: true, stdout: MOLTENVK_SUMMARY, stderr: "", exitCode: 0 }),
  });
  const fbAlloc = await vkFallback.allocate(["vulkan-0"], "job-vk-fb");
  assert.deepEqual(fbAlloc.containerDevices, ["/dev/dri"]);
  assert.deepEqual(fbAlloc.containerGroups, ["video", "render"]);
  await fbAlloc.release();

  assert.ok(vk.selfTest);
  const pass = await vk.selfTest({ wallId: "wall-container", wallBoundary: "container" });
  assert.equal(pass.ok, true);
  assert.match(pass.probes.dri ?? "", /^ok/);
  assert.match(pass.probes.icd ?? "", /^ok/);

  renderReadable = false;
  const failDri = await vk.selfTest({ wallId: "wall-container", wallBoundary: "container" });
  assert.equal(failDri.ok, false);
  assert.match(failDri.detail ?? "", /video and render/i);

  renderReadable = true;
  icdReadable = false;
  const failIcd = await vk.selfTest({ wallId: "wall-container", wallBoundary: "container" });
  assert.equal(failIcd.ok, false);
  assert.match(failIcd.detail ?? "", /ICD/i);
});
