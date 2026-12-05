import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isThermiteError } from "@thermite/core/errors";
import { createPluginHost } from "@thermite/core/plugin";
import {
  createRocmDevicePlugin,
  createRocmPlugin,
  parseBytes,
  parseLastLineMetrics,
  parseRocmSmiOutput,
  parseRocmSmiPids,
  ROCM_DEVICE_MANIFEST,
  type RocmExec,
} from "../src/index.ts";

const ROCM_JSON = JSON.stringify({
  card0: {
    "Card Model": "0x0b0c",
    "Card Series": "AMD Instinct MI250X / MI250",
    "VRAM Total Memory (B)": "68702699520",
    "VRAM Total Used Memory (B)": "1073741824",
    "GPU use (%)": "4",
    "Temperature (Sensor edge) (C)": "39.0",
  },
  card1: {
    "Card series": "AMD Radeon RX 7900 XTX",
    "VRAM Total Memory (B)": "25753026560",
    "VRAM Total Used Memory (B)": "536870912",
    "GPU use (%)": "72",
    "Temperature (Sensor junction) (C)": "64",
  },
  card2: {
    "Product Name": "AMD Instinct MI300X",
    "VRAM Total Memory (MiB)": "196608",
    "VRAM Total Used Memory (MiB)": "2048",
    "GPU use (%)": "0",
    "Temperature (C)": "33",
  },
  system: {
    "Driver version": "6.3.6",
  },
});

const ROCM_CSV = [
  "device,Card series,Card vendor,VRAM Total Memory (B),VRAM Total Used Memory (B),GPU use (%)",
  'card0,AMD Radeon RX 7900 XTX,"Advanced Micro Devices, Inc. [AMD/ATI]",25753026560,536870912,8',
  'card1,AMD Instinct MI300X,"Advanced Micro Devices, Inc. [AMD/ATI]",206141652992,2147483648,0',
].join("\n");

const assertPidDead = (pid: number): void => {
  assert.throws(
    () => process.kill(pid, 0),
    (err: unknown) => err instanceof Error && "code" in err && err.code === "ESRCH",
  );
};

test("PluginHost.load registers device-rocm, applies settings, and unloads cleanly", async () => {
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unexpected action call");
    },
  });
  const plugin = createRocmPlugin({
    exists: (p) => p === "/dev/kfd-custom",
    exec: async (argv) => {
      if (argv.includes("--showpids")) {
        return { ok: true, stdout: JSON.stringify({ system: {} }), stderr: "", exitCode: 0 };
      }
      return { ok: true, stdout: ROCM_JSON, stderr: "", exitCode: 0 };
    },
  });

  const manifest = await host.load({
    manifest: plugin.manifest,
    setup: plugin.setup,
    settings: { kfdPath: "/dev/kfd-custom", drainMaxUtilPct: "80" },
  });
  assert.equal(manifest.name, "device-rocm");
  assert.equal(manifest.version, ROCM_DEVICE_MANIFEST.version);
  assert.equal(manifest.license, "Apache-2.0");

  const reg = host.devices.get("device-rocm");
  assert.ok(reg);
  assert.equal((await reg.probe()).length, 3);
  // With drainMaxUtilPct=80, card1 at 72% counts as drained
  assert.equal((await reg.checkDrained(["rocm-1"])).drained, true);

  await host.unload("device-rocm");
  assert.equal(host.devices.get("device-rocm"), undefined);

  // Invalid drainMaxUtilPct rejects cleanly during setup
  await assert.rejects(
    () =>
      host.load({
        manifest: plugin.manifest,
        setup: plugin.setup,
        settings: { drainMaxUtilPct: "999" },
      }),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
});

test("device-rocm parses rocm-smi JSON and CSV fallback and returns [] cleanly when /dev/kfd or rocm-smi is absent", async () => {
  const fromJson = parseRocmSmiOutput(ROCM_JSON);
  assert.equal(fromJson.length, 3);
  assert.equal(fromJson[0]?.id, "rocm-0");
  assert.equal(fromJson[0]?.name, "AMD Instinct MI250X / MI250");
  assert.equal(fromJson[0]?.memoryBytes, 68_702_699_520);
  assert.equal(fromJson[2]?.memoryBytes, 196_608 * 1024 * 1024);

  const fromCsv = parseRocmSmiOutput(ROCM_CSV);
  assert.equal(fromCsv.length, 2);
  assert.equal(fromCsv[0]?.id, "rocm-0");
  assert.equal(fromCsv[0]?.name, "AMD Radeon RX 7900 XTX");
  assert.equal(fromCsv[0]?.memoryBytes, 25_753_026_560);
  assert.equal(fromCsv[0]?.utilizationPct, 8);
  assert.equal(fromCsv[1]?.id, "rocm-1");
  assert.equal(fromCsv[1]?.memoryUsedBytes, 2_147_483_648);

  // Fallback to --csv when --json exits non-zero
  const csvFallback = createRocmDevicePlugin({
    exists: () => true,
    exec: async (argv) => {
      if (argv.includes("--json")) {
        return { ok: false, stdout: "", stderr: "unrecognized arguments: --json", exitCode: 2 };
      }
      if (argv.includes("--csv")) {
        return { ok: true, stdout: ROCM_CSV, stderr: "", exitCode: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", exitCode: 1 };
    },
  });
  const csvDevs = await csvFallback.probe();
  assert.equal(csvDevs.length, 2);
  assert.equal(csvDevs[0]?.kind, "gpu");
  assert.deepEqual(csvDevs[0]?.capabilities, ["gpu", "rocm", "hip"]);

  // Missing /dev/kfd returns [] cleanly
  const noKfd = createRocmDevicePlugin({
    exists: () => false,
    exec: async () => {
      throw new Error("should not run rocm-smi without /dev/kfd");
    },
  });
  assert.deepEqual(await noKfd.probe(), []);
  assert.deepEqual(await noKfd.telemetry(), []);
  const noKfdDrain = await noKfd.checkDrained(["rocm-0"]);
  assert.equal(noKfdDrain.drained, false);
  assert.match(noKfdDrain.detail ?? "", /\/dev\/kfd unavailable/);

  // Missing rocm-smi binary (ENOENT) returns [] cleanly
  const noSmi = createRocmDevicePlugin({
    exists: () => true,
    exec: async () => ({ ok: false, stdout: "", stderr: "spawn rocm-smi ENOENT", exitCode: null }),
  });
  assert.deepEqual(await noSmi.probe(), []);
  assert.deepEqual(await noSmi.telemetry(), []);
  assert.deepEqual(await noSmi.checkDrained(["rocm-0"]), {
    drained: false,
    detail: "rocm-smi unavailable",
  });
});

test("device-rocm enforces exclusive allocation with ROCR/HIP_VISIBLE_DEVICES, checkDrained (idle/PID/busy), and telemetry", async () => {
  let pidsOut = JSON.stringify({ system: {} });
  let pidsJsonFail = false;
  const mockExec: RocmExec = async (argv) => {
    if (argv.includes("--showpids")) {
      if (pidsJsonFail && argv.includes("--json")) {
        return { ok: false, stdout: "", stderr: "unsupported --json", exitCode: 2 };
      }
      return { ok: true, stdout: pidsOut, stderr: "", exitCode: 0 };
    }
    return { ok: true, stdout: ROCM_JSON, stderr: "", exitCode: 0 };
  };

  const rocm = createRocmDevicePlugin({ exists: () => true, exec: mockExec });
  assert.equal(rocm.id, "device-rocm");

  const devs = await rocm.probe();
  assert.equal(devs.length, 3);
  assert.equal(devs[0]?.id, "rocm-0");
  assert.equal(devs[0]?.kind, "gpu");
  assert.deepEqual(devs[0]?.capabilities, ["gpu", "rocm", "hip", "driver:6.3.6"]);

  // Idle GPU vs busy utilization GPU
  assert.deepEqual(await rocm.checkDrained(["rocm-0"]), { drained: true });
  const busyUtil = await rocm.checkDrained(["rocm-1"]);
  assert.equal(busyUtil.drained, false);
  assert.match(busyUtil.detail ?? "", /rocm-1 utilization 72% > 15%/);

  // Active global KFD compute PID
  pidsOut = JSON.stringify({ system: { PID4210: "python3, 1, 4294967296, 0, 0" } });
  const busyPid = await rocm.checkDrained(["rocm-0"]);
  assert.equal(busyPid.drained, false);
  assert.match(busyPid.detail ?? "", /1 active compute process/);

  // Per-card PID isolates only the active card
  pidsOut = JSON.stringify({
    card0: {},
    card2: { PID8810: "torch, 1, 2147483648, 0, 0" },
  });
  assert.equal((await rocm.checkDrained(["rocm-0"])).drained, true);
  assert.equal((await rocm.checkDrained(["rocm-2"])).drained, false);

  // Plain-text --showpids fallback parsing
  pidsJsonFail = true;
  pidsOut = [
    "KFD process information:",
    "PID     PROCESS NAME    GPU(s)  VRAM USED       SDMA USED       CU OCCUPANCY",
    "4210    python3         1       4294967296      0               50",
  ].join("\n");
  assert.equal((await rocm.checkDrained(["rocm-0"])).drained, false);
  assert.equal(parseRocmSmiPids("No KFD PIDs currently running\n").globalCount, 0);
  pidsJsonFail = false;
  pidsOut = JSON.stringify({ system: {} });

  // Multi-GPU allocation sets exact index list on ROCR_VISIBLE_DEVICES and HIP_VISIBLE_DEVICES
  const alloc = await rocm.allocate(["rocm-0", "rocm-2"], "job-rocm-1");
  assert.deepEqual(alloc.deviceIds, ["rocm-0", "rocm-2"]);
  assert.equal(alloc.env.THERMITE_DEVICE_IDS, "rocm-0,rocm-2");
  assert.equal(alloc.env.ROCR_VISIBLE_DEVICES, "0,2");
  assert.equal(alloc.env.HIP_VISIBLE_DEVICES, "0,2");
  assert.equal((await rocm.checkDrained(["rocm-0"])).drained, false);

  // Conflict throws ThermiteError("CONFLICT") without leaking lock on rocm-1
  await assert.rejects(
    () => rocm.allocate(["rocm-1", "rocm-2"], "job-rocm-2"),
    (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
  );
  // Unknown / malformed device throws VALIDATION_ERROR
  await assert.rejects(
    () => rocm.allocate(["rocm-9"], "job-rocm-3"),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );
  await assert.rejects(
    () => rocm.allocate(["gpu-0"], "job-rocm-3"),
    (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
  );

  // Telemetry reports VRAM, utilization, temperature, and drained state accurately
  const tel = await rocm.telemetry();
  assert.equal(tel.length, 3);
  assert.equal(tel[0]?.id, "rocm-0");
  assert.equal(tel[0]?.drained, false); // allocated locally
  assert.equal(tel[0]?.utilizationPct, 4);
  assert.equal(tel[0]?.memoryUsedBytes, 1_073_741_824);
  assert.equal(tel[0]?.temperatureC, 39);
  assert.equal(tel[1]?.id, "rocm-1");
  assert.equal(tel[1]?.drained, false); // 72% utilization
  assert.equal(tel[2]?.id, "rocm-2");
  assert.equal(tel[2]?.drained, false); // allocated locally

  // Idempotent release does not unlock a subsequent job
  await alloc.release();
  const next = await rocm.allocate(["rocm-0"], "job-rocm-2");
  await alloc.release();
  assert.equal((await rocm.checkDrained(["rocm-0"])).drained, false);
  await next.release();
  assert.equal((await rocm.checkDrained(["rocm-0"])).drained, true);
  assert.equal((await rocm.checkDrained(["rocm-2"])).drained, true);
});

test("device-rocm measure passes ROCR/HIP env, parses metrics, and kills grandchild process group on timeout and AbortSignal", async () => {
  assert.deepEqual(parseLastLineMetrics('warmup\n{"tflops": 128.4, "note": "x"}\n'), {
    tflops: 128.4,
  });
  assert.equal(parseLastLineMetrics("{bad json}\n"), undefined);

  const rocm = createRocmDevicePlugin({
    exists: () => true,
    exec: async () => ({ ok: true, stdout: ROCM_JSON, stderr: "", exitCode: 0 }),
    killGraceMs: 100,
  });

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rocm-measure-"));
  try {
    const okRes = await rocm.measure(
      {
        jobId: "job-rm1",
        deviceIds: ["rocm-0", "rocm-2"],
        workDir: tmp,
        command: [
          process.execPath,
          "-e",
          'console.log("hip bench"); console.log(JSON.stringify({ tflops: 245.2, envOk: process.env.ROCR_VISIBLE_DEVICES === "0,2" && process.env.HIP_VISIBLE_DEVICES === "0,2" && process.env.THERMITE_DEVICE_IDS === "rocm-0,rocm-2" ? 1 : 0 }));',
        ],
        timeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.exitCode, 0);
    assert.deepEqual(okRes.metrics, { tflops: 245.2, envOk: 1 });

    // Timeout kills trapped parent + grandchild via -pgid
    const timeoutPidFile = path.join(tmp, "rocm-timeout.pid");
    const timeoutRes = await rocm.measure(
      {
        jobId: "job-rm-timeout",
        deviceIds: ["rocm-0"],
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
    const abortPidFile = path.join(tmp, "rocm-abort.pid");
    const ac = new AbortController();
    const abortTimer = setTimeout(() => ac.abort(), 200);
    try {
      const abortRes = await rocm.measure(
        {
          jobId: "job-rm-abort",
          deviceIds: ["rocm-0"],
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

    // Pre-aborted signal returns immediately
    const preAborted = new AbortController();
    preAborted.abort();
    const preRes = await rocm.measure(
      {
        jobId: "job-rm-pre",
        deviceIds: ["rocm-0"],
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

test("device-rocm regressions: rolling tail metrics (>256KiB), safe parseBytes, free-GPU & token lock, warning-prefixed JSON/CSV fallback, blank PID count, blank setting", async () => {
  // M4: Safe byte parsing
  assert.equal(parseBytes("196608 MiB"), 196_608 * 1024 ** 2);
  assert.equal(parseBytes("8.00 GiB"), 8 * 1024 ** 3);
  assert.equal(parseBytes("512 KiB"), 512 * 1024);
  assert.equal(parseBytes("4096 B"), 4096);
  assert.equal(parseBytes("16 GB"), 16_000_000_000);
  assert.equal(parseBytes("256 MB"), 256_000_000);
  assert.equal(parseBytes("64 KB"), 64_000);
  assert.equal(parseBytes("-8.00 GiB"), undefined);
  assert.equal(parseBytes("-1024", "VRAM Total Memory (B)"), undefined);
  assert.equal(parseBytes("18446744073709551615", "VRAM Total Memory (B)"), undefined);
  assert.equal(parseBytes("99999999999999999 GiB"), undefined);
  assert.equal(parseBytes("1e309", "VRAM Total Memory (B)"), undefined);
  assert.equal(parseBytes(Number.POSITIVE_INFINITY, "VRAM Total Memory (B)"), undefined);
  assert.equal(parseBytes("0", "VRAM Total Memory (B)", false), undefined);
  assert.equal(parseBytes("0", "VRAM Total Used Memory (B)", true), 0);

  const overflowJson = JSON.stringify({
    card0: {
      "Card Series": "AMD Overflow Test",
      "VRAM Total Memory (B)": "18446744073709551615",
      "VRAM Total Used Memory (B)": "-512",
    },
  });
  const parsedOverflow = parseRocmSmiOutput(overflowJson);
  assert.equal(parsedOverflow.length, 1);
  assert.equal(parsedOverflow[0]?.memoryBytes, undefined);
  assert.equal(parsedOverflow[0]?.memoryUsedBytes, undefined);

  // M8: Warning-prefixed exit-0 --json extracts JSON cleanly; non-JSON exit-0 falls back to --csv
  const warningJson = `WARNING: GPU in low-power state\n${ROCM_JSON}`;
  assert.equal(parseRocmSmiOutput(warningJson).length, 3);

  let execCalls = 0;
  const warnFallback = createRocmDevicePlugin({
    exists: () => true,
    exec: async (argv) => {
      execCalls += 1;
      if (argv.includes("--json")) {
        return {
          ok: true,
          stdout: "WARNING: --json unavailable in this build\n",
          stderr: "",
          exitCode: 0,
        };
      }
      if (argv.includes("--csv")) {
        return { ok: true, stdout: ROCM_CSV, stderr: "", exitCode: 0 };
      }
      return { ok: false, stdout: "", stderr: "unexpected", exitCode: 1 };
    },
  });
  const fallbackDevs = await warnFallback.probe();
  assert.equal(fallbackDevs.length, 2);
  assert.equal(execCalls, 2);

  // M8: Warning-prefixed PIDs JSON + blank GPU-count field counts as active (not coerced to 0)
  const blankCountPids = parseRocmSmiPids(
    `WARNING: kfd notice\n${JSON.stringify({
      system: {
        PID1001: "python, , 1024",
        PID1002: "idle-helper, 0, 0, 0, 0",
      },
    })}`,
  );
  assert.equal(blankCountPids.globalCount, 1);

  // M5: Free-GPU selection on allocate([]) & duplicate active allocate by same jobId throws CONFLICT
  const rocm = createRocmDevicePlugin({
    exists: () => true,
    exec: async (argv) => {
      if (argv.includes("--showpids")) {
        return { ok: true, stdout: JSON.stringify({ system: {} }), stderr: "", exitCode: 0 };
      }
      return { ok: true, stdout: ROCM_JSON, stderr: "", exitCode: 0 };
    },
  });
  const a0 = await rocm.allocate([], "job-same");
  assert.deepEqual(a0.deviceIds, ["rocm-0"]);
  await assert.rejects(
    () => rocm.allocate(["rocm-0"], "job-same"),
    (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
  );
  const a1 = await rocm.allocate([], "job-2");
  assert.deepEqual(a1.deviceIds, ["rocm-1"]);
  const a2 = await rocm.allocate([], "job-3");
  assert.deepEqual(a2.deviceIds, ["rocm-2"]);
  await assert.rejects(
    () => rocm.allocate([], "job-4"),
    (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
  );
  await a0.release();
  await a1.release();
  await a2.release();

  // L4: Whitespace-only drainMaxUtilPct rejects with VALIDATION_ERROR (not coerced to 0)
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unexpected");
    },
  });
  const plugin = createRocmPlugin({ exists: () => false });
  for (const badVal of ["   ", ""]) {
    await assert.rejects(
      () =>
        host.load({
          manifest: plugin.manifest,
          setup: plugin.setup,
          settings: { drainMaxUtilPct: badVal },
        }),
      (err: unknown) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
    );
  }

  // M3: Rolling tail buffer preserves trailing JSON metrics line after >256 KiB stdout
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rocm-reg-"));
  try {
    const res = await rocm.measure(
      {
        jobId: "job-tail",
        deviceIds: ["rocm-0"],
        workDir: tmp,
        command: [
          process.execPath,
          "-e",
          'for (let i = 0; i < 320; i++) process.stdout.write("y".repeat(1024) + "\\n"); console.log(JSON.stringify({ tflops: 99.5 }));',
        ],
        timeoutMs: 5_000,
      },
      new AbortController().signal,
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.metrics, { tflops: 99.5 });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("device-rocm allocate emits /dev/kfd + /dev/dri containerDevices, video/render groups, runtimeHints, and honest selfTest", async () => {
  let kfdOk = true;
  const driOk = true;
  const rocm = createRocmDevicePlugin({
    exists: (p) => (p === "/dev/kfd" ? kfdOk : p === "/dev/dri" ? driOk : false),
    canRead: (p) => (p === "/dev/kfd" ? kfdOk : p === "/dev/dri" ? driOk : false),
    exec: async () => ({ ok: true, stdout: ROCM_JSON, stderr: "", exitCode: 0 }),
  });

  assert.ok(rocm.runtimeHints?.baseImages?.length);
  const alloc = await rocm.allocate(["rocm-0"], "job-rocm-container");
  assert.deepEqual(alloc.containerDevices, ["/dev/kfd", "/dev/dri"]);
  assert.deepEqual(alloc.containerGroups, ["video", "render"]);
  await alloc.release();

  assert.ok(rocm.selfTest);
  const pass = await rocm.selfTest({ wallId: "wall-container", wallBoundary: "container" });
  assert.equal(pass.ok, true);
  assert.equal(pass.probes.kfd, "ok");
  assert.equal(pass.probes.dri, "ok");

  kfdOk = false;
  const fail = await rocm.selfTest({ wallId: "wall-container", wallBoundary: "container" });
  assert.equal(fail.ok, false);
  assert.match(fail.probes.kfd ?? "", /missing or unreadable/);
  assert.match(fail.detail ?? "", /video and render/i);
});
