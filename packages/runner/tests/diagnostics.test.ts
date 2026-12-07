import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WallPlugin } from "@thermite/core/plugin";
import {
  createHostTestWallPlugin,
  createRunnerWorker,
  type RunnerBus,
  spawnInProcessGroup,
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

test("REQ-092 / GOAL-02: pgid.ts head (32 KiB) + tail (224 KiB) ring buffer preserves fatal errors after >512 KiB of noisy output with omission marker and clean line boundaries", async () => {
  const chunks: Array<{ stream: "stdout" | "stderr"; data: string }> = [];
  const script = `
    process.stdout.write("HEADER_LINE_001: cmake configure started\\n");
    process.stdout.write("HEADER_LINE_002: target arch=sm_90\\n");
    for (let i = 0; i < 9000; i += 1) {
      process.stdout.write("[build " + String(i).padStart(5, "0") + "/09000] Compiling src/kernels/matmul_tile_" + String(i).padStart(5, "0") + ".cu with verbose flags -O3 -lineinfo\\n");
    }
    process.stdout.write("src/kernels/attention.cu(214): error: identifier \\"warp_reduce_sum\\" is undefined\\n");
    process.stdout.write("ptxas fatal   : Unresolved extern function 'matmul_f16_tile'\\n");
    process.stdout.write("FATAL_TAIL_MARKER_END\\n");

    process.stderr.write("STDERR_HEAD_001: nvcc driver init\\n");
    for (let i = 0; i < 8500; i += 1) {
      process.stderr.write("warning #" + String(i).padStart(5, "0") + ": unused local variable 'tmp_acc' in template instantiation of tile_gemm\\n");
    }
    process.stderr.write("ptxas fatal   : Stack frame size exceeded in kernel 'flash_fwd'\\n");
    process.stderr.write("STDERR_TAIL_MARKER_END\\n");
  `;

  const res = await spawnInProcessGroup([process.execPath, "-e", script], {
    onChunk: (c) => chunks.push({ stream: c.stream, data: c.data }),
  });

  assert.equal(res.exitCode, 0);
  // Both stdout and stderr exceeded 512 KiB and must be bounded to <= 256 KiB each.
  const outBytes = Buffer.byteLength(res.stdout, "utf8");
  const errBytes = Buffer.byteLength(res.stderr, "utf8");
  assert.ok(outBytes <= 256 * 1024, `stdout bytes ${outBytes} exceeded 256 KiB`);
  assert.ok(errBytes <= 256 * 1024, `stderr bytes ${errBytes} exceeded 256 KiB`);

  // Head (<= 32 KiB) preserved cleanly from start.
  assert.ok(res.stdout.startsWith("HEADER_LINE_001: cmake configure started\nHEADER_LINE_002:"));
  assert.ok(res.stderr.startsWith("STDERR_HEAD_001: nvcc driver init\n"));

  // Explicit omission marker present in both streams with exact positive omitted byte count.
  const outMarker = /\n… (\d+) bytes omitted …\n/.exec(res.stdout);
  assert.ok(outMarker, `expected omission marker in stdout, got tail: ${res.stdout.slice(-200)}`);
  assert.ok(Number(outMarker[1]) > 256 * 1024, `expected >256 KiB omitted, got ${outMarker[1]}`);
  const headPartBytes = Buffer.byteLength(res.stdout.slice(0, outMarker.index), "utf8");
  const tailPartBytes = Buffer.byteLength(
    res.stdout.slice(outMarker.index + outMarker[0].length),
    "utf8",
  );
  assert.ok(
    headPartBytes <= 32 * 1024 && headPartBytes > 28 * 1024,
    `expected head near 32 KiB, got ${headPartBytes}`,
  );
  assert.ok(
    tailPartBytes <= 224 * 1024 && tailPartBytes > 200 * 1024,
    `expected tail near 224 KiB, got ${tailPartBytes}`,
  );

  // Line-boundary alignment: head does not end mid-line, tail starts on a complete "[build ..." line.
  const headLastLine = res.stdout.slice(0, outMarker.index).split("\n").at(-1) ?? "";
  assert.ok(
    headLastLine.endsWith(".cu with verbose flags -O3 -lineinfo"),
    `head ended mid-line: ${JSON.stringify(headLastLine)}`,
  );
  const tailFirstLine =
    res.stdout
      .slice(outMarker.index + outMarker[0].length)
      .split("\n")
      .at(0) ?? "";
  assert.match(
    tailFirstLine,
    /^\[build \d{5}\/09000\] Compiling /,
    `tail started mid-line: ${JSON.stringify(tailFirstLine)}`,
  );

  // Fatal compiler / PTX errors after >512 KiB are preserved completely intact!
  assert.ok(
    res.stdout.includes(
      'src/kernels/attention.cu(214): error: identifier "warp_reduce_sum" is undefined',
    ),
  );
  assert.ok(res.stdout.includes("ptxas fatal   : Unresolved extern function 'matmul_f16_tile'"));
  assert.ok(res.stdout.endsWith("FATAL_TAIL_MARKER_END\n"));

  const errMarker = /\n… (\d+) bytes omitted …\n/.exec(res.stderr);
  assert.ok(errMarker, "expected omission marker in stderr");
  assert.ok(Number(errMarker[1]) > 256 * 1024);
  assert.ok(res.stderr.includes("ptxas fatal   : Stack frame size exceeded in kernel 'flash_fwd'"));
  assert.ok(res.stderr.endsWith("STDERR_TAIL_MARKER_END\n"));

  // Live streaming chunks still flowed for both streams.
  assert.ok(chunks.some((c) => c.stream === "stdout" && c.data.includes("FATAL_TAIL_MARKER_END")));
  assert.ok(chunks.some((c) => c.stream === "stderr" && c.data.includes("STDERR_TAIL_MARKER_END")));
});

test("REQ-092 / GOAL-02: pgid.ts omits marker when stream <= maxOutputBytes and stays UTF-8 safe without newlines", async () => {
  const small = await spawnInProcessGroup([
    process.execPath,
    "-e",
    'process.stdout.write("line-1\\nline-2\\nline-3\\n");',
  ]);
  assert.equal(small.stdout, "line-1\nline-2\nline-3\n");
  assert.equal(small.stdout.includes("bytes omitted"), false);

  // Multi-byte UTF-8 with no newlines must never produce U+FFFD replacement characters.
  const utf8 = await spawnInProcessGroup(
    [process.execPath, "-e", 'process.stdout.write("🔥".repeat(500));'],
    { maxOutputBytes: 128 },
  );
  assert.ok(Buffer.byteLength(utf8.stdout, "utf8") <= 128);
  assert.equal(utf8.stdout.includes("\uFFFD"), false, "truncated UTF-8 must not emit U+FFFD");
  assert.match(utf8.stdout, /\n… \d+ bytes omitted …\n/);

  // Custom headOutputBytes + tiny / zero maxOutputBytes edge cases stay bounded and crash-free.
  const custom = await spawnInProcessGroup(
    [
      process.execPath,
      "-e",
      'for (let i = 0; i < 40; i += 1) process.stdout.write("line-" + String(i).padStart(2, "0") + "\\r\\n");',
    ],
    { maxOutputBytes: 160, headOutputBytes: 32 },
  );
  assert.ok(Buffer.byteLength(custom.stdout, "utf8") <= 160);
  assert.ok(custom.stdout.startsWith("line-00\r\n"));
  assert.ok(custom.stdout.includes("line-39\r\n"));
  assert.match(custom.stdout, /\n… \d+ bytes omitted …\n/);
  assert.equal(
    custom.stdout.includes("\r\n… "),
    false,
    "CRLF head trim must not leave dangling \\r",
  );

  const zero = await spawnInProcessGroup(
    [process.execPath, "-e", 'process.stdout.write("ignored");'],
    { maxOutputBytes: 0 },
  );
  assert.equal(zero.stdout, "");

  const tiny = await spawnInProcessGroup(
    [process.execPath, "-e", 'process.stdout.write("abcdefghij0123456789");'],
    { maxOutputBytes: 10 },
  );
  assert.ok(Buffer.byteLength(tiny.stdout, "utf8") <= 10);
  assert.equal(tiny.stdout, "0123456789");
});

test("REQ-092 / GOAL-02: worker.ts does NOT shadow stdout test failures when stderr emits a warning line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-shadow-"));
  try {
    const worker = createRunnerWorker({
      machineId: "m-diag-shadow",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work"),
    });

    // Multi-step job: 1-line warning on stderr + multi-line test failure on stdout.
    const stepRes = await worker.processOne({
      job: {
        jobId: "job-shadow-steps",
        runId: "run-diag",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        steps: [
          {
            id: "goal_unit",
            kind: "goal",
            command: [
              process.execPath,
              "-e",
              `process.stderr.write("warning: deprecated CUDA_ARCH flag\\n");
               process.stdout.write("running 12 unit tests...\\nFAIL tests/matmul.test.ts\\nAssertionError: max abs diff 0.42 > 1e-3\\n");
               process.exitCode = 1;`,
            ],
          },
        ],
      },
      ack: async () => {},
    });

    assert.equal(stepRes.outcome, "invalid");
    const stepErr = stepRes.stepResults?.[0]?.error ?? "";
    assert.ok(stepErr.includes("[stderr]"), `expected [stderr] label, got: ${stepErr}`);
    assert.ok(stepErr.includes("[stdout]"), `expected [stdout] label, got: ${stepErr}`);
    assert.ok(stepErr.includes("warning: deprecated CUDA_ARCH flag"));
    assert.ok(stepErr.includes("FAIL tests/matmul.test.ts"));
    assert.ok(stepErr.includes("AssertionError: max abs diff 0.42 > 1e-3"));

    // Single-command jobs: identical stderr warning with DIFFERENT stdout failures must yield DIFFERENT errorHash!
    const singleA = await worker.processOne({
      job: {
        jobId: "job-shadow-single-a",
        runId: "run-diag",
        kind: "measure",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        command: [
          process.execPath,
          "-e",
          `process.stderr.write("warning: deprecated flag\\n");
           process.stdout.write("FAIL test_alpha\\nAssertionError: alpha mismatch\\n");
           process.exitCode = 1;`,
        ],
      },
      ack: async () => {},
    });
    const singleB = await worker.processOne({
      job: {
        jobId: "job-shadow-single-b",
        runId: "run-diag",
        kind: "measure",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        command: [
          process.execPath,
          "-e",
          `process.stderr.write("warning: deprecated flag\\n");
           process.stdout.write("FAIL test_beta\\nAssertionError: beta mismatch\\n");
           process.exitCode = 1;`,
        ],
      },
      ack: async () => {},
    });
    assert.equal(singleA.outcome, "invalid");
    assert.equal(singleB.outcome, "invalid");
    assert.ok(singleA.error?.includes("AssertionError: alpha mismatch"), singleA.error);
    assert.ok(singleB.error?.includes("AssertionError: beta mismatch"), singleB.error);
    assert.notEqual(
      singleA.errorHash,
      singleB.errorHash,
      "stderr warning must not shadow stdout failures in errorHash",
    );

    // Huge stderr AND huge stdout: both labeled blocks survive within <= 4 KiB without one wiping the other.
    const bothHuge = await worker.processOne({
      job: {
        jobId: "job-both-huge",
        runId: "run-diag",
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
              `for (let i = 0; i < 200; i += 1) {
                 process.stderr.write("stderr noise line " + i + " " + "e".repeat(40) + "\\n");
                 process.stdout.write("stdout noise line " + i + " " + "o".repeat(40) + "\\n");
               }
               process.stderr.write("STDERR_FATAL_KERNEL_ERROR\\n");
               process.stdout.write("STDOUT_FATAL_TEST_FAILURE\\n");
               process.exitCode = 1;`,
            ],
          },
        ],
      },
      ack: async () => {},
    });
    const bothErr = bothHuge.stepResults?.[0]?.error ?? "";
    assert.ok(Buffer.byteLength(bothErr, "utf8") <= 4096);
    assert.ok(bothErr.includes("[stderr]"));
    assert.ok(bothErr.includes("[stdout]"));
    assert.ok(bothErr.includes("STDERR_FATAL_KERNEL_ERROR"));
    assert.ok(bothErr.includes("STDOUT_FATAL_TEST_FAILURE"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("REQ-092 / GOAL-03: worker.ts computes identical normalized errorHash across different timestamps, PIDs, jobDir paths, and shuffled parallel [12/400] build lines", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-hash-"));
  try {
    const worker = createRunnerWorker({
      machineId: "m-diag-hash",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work"),
    });

    const buildScriptA = `
      const cwd = process.cwd();
      process.stdout.write([
        "2026-12-07T06:00:01.123Z [pid=10421] [12/400] Building CUDA object kernel_a.cu.o",
        "2026-12-07T06:00:02.456Z [pid=10422] [87/400] Building CUDA object kernel_b.cu.o",
        "2026-12-07T06:00:03.789Z [145/400] FAILED: CMakeFiles/app.dir/src/attn.cu.o (3.42s)",
        "\\u001b[31m" + cwd + "/src/attn.cu(142): error: identifier \\"warp_sync\\" is undefined\\u001b[0m",
        "/tmp/nvcc-a1b2c3d4/tmpxft_0001.ptx: ptxas fatal   : Unresolved extern function 'flash_fwd'",
        "ninja: build stopped: subcommand failed.",
      ].join("\\n") + "\\n");
      process.exitCode = 1;
    `;
    const buildScriptB = `
      const cwd = process.cwd();
      process.stdout.write([
        "2026-12-07T06:19:55.987Z [pid=88312] [305/400] Building CUDA object kernel_b.cu.o",
        "2026-12-07T06:19:56.654Z [pid=88313] [19/400] Building CUDA object kernel_a.cu.o",
        "/tmp/nvcc-f9e8d7c6/tmpxft_0001.ptx: ptxas fatal   : Unresolved extern function 'flash_fwd'",
        "2026-12-07T06:19:57.321Z [310/400] FAILED: CMakeFiles/app.dir/src/attn.cu.o (9.18s)",
        cwd + "/src/attn.cu(142): error: identifier \\"warp_sync\\" is undefined",
        "ninja: build stopped: subcommand failed.",
      ].join("\\n") + "\\n");
      process.exitCode = 1;
    `;
    const buildScriptDifferent = `
      const cwd = process.cwd();
      process.stdout.write([
        "2026-12-07T06:20:01.000Z [12/400] FAILED: CMakeFiles/app.dir/src/matmul.cu.o",
        cwd + "/src/matmul.cu(88): error: too many arguments in function call",
        "ninja: build stopped: subcommand failed.",
      ].join("\\n") + "\\n");
      process.exitCode = 1;
    `;

    const [resA, resB, resDiff] = await Promise.all([
      worker.processOne({
        job: {
          jobId: "job-build-attempt-1",
          runId: "run-hash",
          kind: "experiment",
          deviceIds: [],
          deadlineAt: Date.now() + 15_000,
          steps: [{ id: "build", kind: "build", command: [process.execPath, "-e", buildScriptA] }],
        },
        ack: async () => {},
      }),
      worker.processOne({
        job: {
          jobId: "job-build-attempt-2",
          runId: "run-hash",
          kind: "experiment",
          deviceIds: [],
          deadlineAt: Date.now() + 15_000,
          steps: [{ id: "build", kind: "build", command: [process.execPath, "-e", buildScriptB] }],
        },
        ack: async () => {},
      }),
      worker.processOne({
        job: {
          jobId: "job-build-attempt-3",
          runId: "run-hash",
          kind: "experiment",
          deviceIds: [],
          deadlineAt: Date.now() + 15_000,
          steps: [
            { id: "build", kind: "build", command: [process.execPath, "-e", buildScriptDifferent] },
          ],
        },
        ack: async () => {},
      }),
    ]);

    assert.equal(resA.outcome, "invalid");
    assert.equal(resB.outcome, "invalid");
    assert.equal(resDiff.outcome, "invalid");
    assert.ok(resA.errorHash && resB.errorHash && resDiff.errorHash);
    assert.equal(
      resA.errorHash,
      resB.errorHash,
      "equivalent failures with noisy timestamps/PIDs/jobDirs/parallel order must produce identical errorHash",
    );
    assert.equal(resA.stepResults?.[0]?.errorHash, resB.stepResults?.[0]?.errorHash);
    assert.notEqual(
      resA.errorHash,
      resDiff.errorHash,
      "distinct compiler errors must produce distinct errorHash",
    );

    // Multi-goal progress: fixing 1 of 2 failing goals changes top-level errorHash while keeping remaining goal's step hash identical.
    const twoFail = await worker.processOne({
      job: {
        jobId: "job-two-goals-fail",
        runId: "run-hash",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        steps: [
          {
            id: "goal_1",
            kind: "goal",
            command: [
              process.execPath,
              "-e",
              'console.error("error: goal_1 assertion"); process.exitCode = 1;',
            ],
          },
          {
            id: "goal_2",
            kind: "goal",
            command: [
              process.execPath,
              "-e",
              'console.error("error: goal_2 assertion"); process.exitCode = 1;',
            ],
          },
        ],
      },
      ack: async () => {},
    });
    const oneFail = await worker.processOne({
      job: {
        jobId: "job-one-goal-fail",
        runId: "run-hash",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        steps: [
          {
            id: "goal_1",
            kind: "goal",
            command: [
              process.execPath,
              "-e",
              'console.error("error: goal_1 assertion"); process.exitCode = 1;',
            ],
          },
          {
            id: "goal_2",
            kind: "goal",
            command: [process.execPath, "-e", 'console.log("ok");'],
          },
        ],
      },
      ack: async () => {},
    });
    assert.equal(twoFail.stepResults?.[0]?.errorHash, oneFail.stepResults?.[0]?.errorHash);
    assert.notEqual(twoFail.errorHash, oneFail.errorHash);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("REQ-092 / GOAL-02: worker.ts keeps newline-preserving stepResults errors <= 4 KiB/step and <= 16 KiB/job, concise 1-line job.error, secret scrubbing, and per-step metrics", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-worker-bounds-"));
  try {
    const baseWall = createHostTestWallPlugin();
    // 1. Multi-step job with 6 failing goal steps each emitting >10 KiB of multi-line diagnostics + secret header
    const bigFailWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        const zone = await baseWall.createZone(spec);
        return {
          ...zone,
          async exec(argv) {
            const label = argv[0] ?? "step";
            const noise = Array.from(
              { length: 180 },
              (_, i) => `[${label}] trace line ${i}: compiling chunk_${i}.cu with flags -O3`,
            ).join("\n");
            const secretLine = "using token Bearer demo-secret-token-for-scrub-test";
            const fatal = [
              secretLine,
              `${label}: src/kernel.cu(99): error: invalid type conversion`,
              `${label}: ptxas fatal   : Unresolved symbol 'bad_op_${label}'`,
              "ninja: build stopped: subcommand failed.",
            ].join("\n");
            return {
              exitCode: 1,
              signal: null,
              stdout: `${noise}\n${fatal}\n`,
              stderr: "",
            };
          },
        };
      },
    };

    const workerBig = createRunnerWorker({
      machineId: "m-diag-bounds",
      bus: createNoopBus(),
      wall: bigFailWall,
      devicePlugins: [],
      workRoot: join(dir, "work-big"),
    });

    const sixGoals = Array.from({ length: 6 }, (_, i) => ({
      id: `goal_${i + 1}`,
      kind: "goal" as const,
      command: [`step_${i + 1}`],
    }));
    const bigRes = await workerBig.processOne({
      job: {
        jobId: "job-6-big-fails",
        runId: "run-bounds",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        steps: sixGoals,
      },
      ack: async () => {},
    });

    assert.equal(bigRes.outcome, "invalid");
    assert.equal(bigRes.stepResults?.length, 6);

    // Top-level job.error must be a concise 1-line summary (no newlines, <= 240 chars, prefers real fatal error over "ninja: build stopped").
    assert.ok(bigRes.error, "expected concise top-level job.error");
    assert.equal(bigRes.error.includes("\n"), false, `job.error must be 1 line: ${bigRes.error}`);
    assert.ok(bigRes.error.length <= 240, `job.error exceeded 240 chars: ${bigRes.error.length}`);
    assert.ok(
      bigRes.error.includes("Unresolved symbol") ||
        bigRes.error.includes("invalid type conversion"),
      `expected concise job.error to surface fatal compiler line, got: ${bigRes.error}`,
    );
    assert.equal(bigRes.error.includes("demo-secret-token-for-scrub-test"), false);

    let totalDiagBytes = 0;
    for (const [idx, sr] of (bigRes.stepResults ?? []).entries()) {
      const stepErr = sr.error ?? "";
      const stepBytes = Buffer.byteLength(stepErr, "utf8");
      totalDiagBytes += stepBytes + Buffer.byteLength(sr.detail ?? "", "utf8");
      assert.ok(stepErr.length > 0, `step ${sr.id} must retain error excerpt`);
      assert.ok(stepErr.includes("\n"), `step ${sr.id} error must preserve newlines`);
      assert.ok(stepBytes <= 4096, `step ${sr.id} error ${stepBytes} > 4 KiB`);
      assert.ok(
        stepErr.includes(`Unresolved symbol 'bad_op_step_${idx + 1}'`),
        `step ${sr.id} must preserve tail fatal error, got: ${stepErr.slice(-200)}`,
      );
      assert.equal(
        stepErr.includes("demo-secret-token-for-scrub-test"),
        false,
        "sanitizeJobExcerpt must scrub secrets from step errors",
      );
      assert.ok(stepErr.includes("Bearer [redacted]"));
    }
    assert.ok(
      totalDiagBytes <= 16 * 1024,
      `total stepResults diagnostic bytes ${totalDiagBytes} exceeded 16 KiB`,
    );

    // 2. Real multi-step Goal job: passing goals preserve per-step metrics (including >512 KiB noisy stdout before JSON metric),
    //    failing goals preserve multi-line errors independently, and step.metric selects matching primary.
    const realWorker = createRunnerWorker({
      machineId: "m-diag-mixed",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      workRoot: join(dir, "work-mixed"),
    });
    const mixedRes = await realWorker.processOne({
      job: {
        jobId: "job-mixed-goals",
        runId: "run-mixed",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        steps: [
          {
            id: "build",
            kind: "build",
            command: [process.execPath, "-e", 'console.log("build ok");'],
          },
          {
            id: "goal_noisy_pass",
            kind: "goal",
            metric: "throughput",
            command: [
              process.execPath,
              "-e",
              `for (let i = 0; i < 8000; i += 1) {
                 process.stdout.write("warmup iter " + i + " " + "x".repeat(64) + "\\n");
               }
               console.log(JSON.stringify({ latency_ms: 8.5, throughput: 512.25 }));`,
            ],
          },
          {
            id: "goal_fail_1",
            kind: "goal",
            command: [
              process.execPath,
              "-e",
              `console.error("line 1: accuracy check failed\\nline 2: expected >= 0.95 got 0.81");
               process.exitCode = 1;`,
            ],
          },
          {
            id: "goal_pass_2",
            kind: "goal",
            metric: "accuracy",
            command: [
              process.execPath,
              "-e",
              "console.log(JSON.stringify({ accuracy: 0.99, loss: 0.04 }));",
            ],
          },
        ],
      },
      ack: async () => {},
    });

    assert.equal(mixedRes.outcome, "invalid");
    assert.equal(mixedRes.stepResults?.length, 4);
    assert.equal(mixedRes.stepResults?.[0]?.outcome, "ok");
    assert.equal(mixedRes.stepResults?.[1]?.outcome, "ok");
    assert.equal(mixedRes.stepResults?.[1]?.metrics?.primary, 512.25);
    assert.equal(mixedRes.stepResults?.[1]?.metrics?.extra?.latency_ms, 8.5);
    assert.equal(mixedRes.stepResults?.[2]?.outcome, "invalid");
    assert.ok(mixedRes.stepResults?.[2]?.error?.includes("line 1: accuracy check failed"));
    assert.ok(mixedRes.stepResults?.[2]?.error?.includes("line 2: expected >= 0.95 got 0.81"));
    assert.equal(mixedRes.stepResults?.[3]?.outcome, "ok");
    assert.equal(mixedRes.stepResults?.[3]?.metrics?.primary, 0.99);
    assert.equal(mixedRes.stepResults?.[3]?.metrics?.extra?.loss, 0.04);
    assert.equal(mixedRes.metrics?.extra?.throughput, 512.25);
    assert.equal(mixedRes.metrics?.extra?.accuracy, 0.99);

    // 3. Fatal error followed by >8 KiB of post-error teardown noise still surfaces in <= 4 KiB step excerpt.
    const teardownRes = await realWorker.processOne({
      job: {
        jobId: "job-teardown-noise",
        runId: "run-mixed",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        steps: [
          {
            id: "check",
            kind: "check",
            command: [
              process.execPath,
              "-e",
              `process.stdout.write("src/solver.cu(77): fatal error: out of shared memory\\n");
               for (let i = 0; i < 200; i += 1) {
                 process.stdout.write("teardown cleanup item " + i + " " + ".".repeat(40) + "\\n");
               }
               process.exitCode = 1;`,
            ],
          },
        ],
      },
      ack: async () => {},
    });
    const tdErr = teardownRes.stepResults?.[0]?.error ?? "";
    assert.ok(Buffer.byteLength(tdErr, "utf8") <= 4096);
    assert.ok(tdErr.includes("src/solver.cu(77): fatal error: out of shared memory"), tdErr);
    assert.ok(tdErr.includes("teardown cleanup item 199"), tdErr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
