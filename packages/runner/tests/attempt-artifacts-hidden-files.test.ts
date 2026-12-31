import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  MAX_ATTEMPT_ARTIFACT_FILE_BYTES,
  MAX_DYNAMIC_HIDDEN_FILES_BYTES,
} from "@thermite/core/api";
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

function createCpuStubDevice(): RunnerDevicePlugin {
  return {
    id: "dev-cpu-stub",
    version: "1.0.0",
    probe: async () => [{ id: "cpu-0", kind: "cpu", name: "CPU 0" }],
    allocate: async (ids) => ({
      deviceIds: ids,
      env: { THERMITE_DEVICE_IDS: ids.join(",") },
      release: async () => {},
    }),
    checkDrained: async () => ({ drained: true }),
    measure: async () => ({ ok: true }),
    telemetry: async () => [{ id: "cpu-0", drained: true }],
  };
}

test("Enabler 3 (Runner): uploads flat regular files on judge/clean_room only, skips symlinks/subdirs/oversized/excess, never uploads on worker_preview", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-runner-art-"));
  try {
    const uploads: Array<{
      url: string;
      method: string;
      auth: string | null;
      sha256: string | null;
      contentType: string | null;
      bytes: number;
    }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const hdrs = new Headers(init?.headers);
      const bodyBuf =
        init?.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : typeof init?.body === "string"
            ? Buffer.from(init.body, "utf8")
            : Buffer.alloc(0);
      uploads.push({
        url,
        method: init?.method ?? "GET",
        auth: hdrs.get("authorization"),
        sha256: hdrs.get("x-thermite-sha256"),
        contentType: hdrs.get("content-type"),
        bytes: bodyBuf.byteLength,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 201 });
    };

    const worker = createRunnerWorker({
      machineId: "m-art-runner",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [createCpuStubDevice()],
      workRoot: join(dir, "work"),
      fetch: mockFetch,
    });

    // 1. worker_preview NEVER uploads even if command writes to THERMITE_ATTEMPT_ARTIFACTS
    const previewRes = await worker.processOne({
      job: {
        jobId: "job-prev-1",
        runId: "run-1",
        attemptId: "att-prev-1",
        kind: "worker_preview",
        executionRole: "worker_preview",
        deviceIds: ["cpu-0"],
        deadlineAt: Date.now() + 15_000,
        jobToken: "tok-preview",
        artifactUploadUrl: "http://127.0.0.1:8800/v1/jobs/job-prev-1/artifacts",
        command: [
          "sh",
          "-c",
          'printf \'{"a":1}\' > "$THERMITE_ATTEMPT_ARTIFACTS/should_not_upload.json"',
        ],
      },
      ack: async () => {},
    });
    assert.equal(previewRes.outcome, "ok");
    assert.equal(uploads.length, 0);
    assert.equal(previewRes.uploadedArtifacts, undefined);

    // 2. judge job uploads valid flat files, skips symlinks/subdirs/oversized/bad-name with warnings
    const outsideSecret = join(dir, "outside.txt");
    await writeFile(outsideSecret, "do-not-upload", "utf8");
    const script = [
      'printf \'{"ok":true}\' > "$THERMITE_ATTEMPT_ARTIFACTS/report.json"',
      "printf '<svg/>' > \"$THERMITE_ATTEMPT_ARTIFACTS/plot.svg\"",
      'mkdir -p "$THERMITE_ATTEMPT_ARTIFACTS/nested" && printf \'x\' > "$THERMITE_ATTEMPT_ARTIFACTS/nested/sub.txt"',
      `ln -s "${outsideSecret}" "$THERMITE_ATTEMPT_ARTIFACTS/link.txt"`,
      "printf 'bad' > \"$THERMITE_ATTEMPT_ARTIFACTS/bad name.txt\"",
      `node -e "require('node:fs').writeFileSync(process.env.THERMITE_ATTEMPT_ARTIFACTS + '/huge.bin', Buffer.alloc(${MAX_ATTEMPT_ARTIFACT_FILE_BYTES + 10}))"`,
      "printf '{\"time_s\":1.25}\n'",
    ].join(" && ");

    const judgeRes = await worker.processOne({
      job: {
        jobId: "job-judge-1",
        runId: "run-1",
        attemptId: "att-judge-1",
        kind: "measure",
        executionRole: "judge",
        deviceIds: ["cpu-0"],
        deadlineAt: Date.now() + 15_000,
        jobToken: "tok-judge-1",
        artifactUploadUrl: "http://127.0.0.1:8800/v1/jobs/job-judge-1/artifacts",
        command: ["sh", "-c", script],
      },
      ack: async () => {},
    });
    assert.equal(judgeRes.outcome, "ok");
    assert.equal(uploads.length, 2);
    const byUrl = new Map(uploads.map((u) => [u.url.split("/").pop(), u]));
    const jsonUp = byUrl.get("report.json");
    const svgUp = byUrl.get("plot.svg");
    assert.ok(jsonUp);
    assert.ok(svgUp);
    assert.equal(jsonUp.method, "PUT");
    assert.equal(jsonUp.auth, "Bearer tok-judge-1");
    assert.equal(jsonUp.contentType, "application/json");
    assert.equal(jsonUp.sha256, createHash("sha256").update('{"ok":true}').digest("hex"));
    assert.equal(svgUp.contentType, "image/svg+xml");

    assert.equal(judgeRes.uploadedArtifacts?.length, 2);
    assert.ok(judgeRes.artifactWarnings && judgeRes.artifactWarnings.length >= 4);
    assert.ok(judgeRes.artifactWarnings.some((w) => w.includes("non-symlink")));
    assert.ok(judgeRes.artifactWarnings.some((w) => w.includes("invalid flat filename")));
    assert.ok(judgeRes.artifactWarnings.some((w) => w.includes("exceeds")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Enabler 5 (Runner): hiddenFiles rejects worker_preview fail-closed, enforces 256 KiB cap & flat names, stages 0444 in 0555 dir on judge, and parses feedback category", async () => {
  const dir = await mkdtemp(join(tmpdir(), "thermite-runner-dyn-"));
  try {
    const defaultHostWorker = createRunnerWorker({
      machineId: "m-dyn-runner-default",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [createCpuStubDevice()],
      workRoot: join(dir, "work-default"),
    });
    const worker = createRunnerWorker({
      machineId: "m-dyn-runner",
      bus: createNoopBus(),
      wall: createHostTestWallPlugin(),
      devicePlugins: [createCpuStubDevice()],
      runtimePolicy: { allowHostHiddenInputs: true },
      workRoot: join(dir, "work"),
    });

    const sampleFile = {
      name: "case_01.json",
      contentBase64: Buffer.from('{"input":123}', "utf8").toString("base64"),
    };

    // 0. Default host wall (boundary="app") without allowHostHiddenInputs refuses hiddenFiles fail-closed
    const hostDenied = await defaultHostWorker.processOne({
      job: {
        jobId: "job-dyn-host-denied",
        runId: "run-dyn",
        kind: "measure",
        executionRole: "judge",
        deviceIds: ["cpu-0"],
        deadlineAt: Date.now() + 15_000,
        hiddenFiles: [sampleFile],
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(hostDenied.outcome, "invalid");
    assert.equal(hostDenied.errorCode, "FORBIDDEN");
    assert.match(hostDenied.error ?? "", /allowHostHiddenInputs/);

    // 1. worker_preview with hiddenFiles -> FORBIDDEN (command must NOT run)
    const markerFile = join(dir, "must-not-exist");
    const prevDenied = await worker.processOne({
      job: {
        jobId: "job-dyn-preview",
        runId: "run-dyn",
        kind: "worker_preview",
        executionRole: "worker_preview",
        deviceIds: ["cpu-0"],
        deadlineAt: Date.now() + 15_000,
        hiddenFiles: [sampleFile],
        command: ["sh", "-c", `touch "${markerFile}"`],
      },
      ack: async () => {},
    });
    assert.equal(prevDenied.outcome, "invalid");
    assert.match(prevDenied.error ?? "", /FORBIDDEN/);
    await assert.rejects(() => stat(markerFile));

    // 2. Oversized hiddenFiles (> 256 KiB) -> rejected before command runs
    const overCap = await worker.processOne({
      job: {
        jobId: "job-dyn-over",
        runId: "run-dyn",
        kind: "measure",
        executionRole: "judge",
        deviceIds: ["cpu-0"],
        deadlineAt: Date.now() + 15_000,
        hiddenFiles: [
          {
            name: "oversized.bin",
            contentBase64: Buffer.alloc(MAX_DYNAMIC_HIDDEN_FILES_BYTES + 1, 0x58).toString(
              "base64",
            ),
          },
        ],
        command: ["sh", "-c", `touch "${markerFile}"`],
      },
      ack: async () => {},
    });
    assert.equal(overCap.outcome, "invalid");
    assert.match(overCap.error ?? "", /256|byte limit|exceeds/i);
    await assert.rejects(() => stat(markerFile));

    // 3. Invalid traversal filename -> rejected before command runs
    const badName = await worker.processOne({
      job: {
        jobId: "job-dyn-badname",
        runId: "run-dyn",
        kind: "measure",
        executionRole: "judge",
        deviceIds: ["cpu-0"],
        deadlineAt: Date.now() + 15_000,
        hiddenFiles: [{ name: "../escape.json", contentBase64: sampleFile.contentBase64 }],
        command: ["sh", "-c", `touch "${markerFile}"`],
      },
      ack: async () => {},
    });
    assert.equal(badName.outcome, "invalid");
    assert.match(badName.error ?? "", /invalid|name/i);
    await assert.rejects(() => stat(markerFile));

    // 4. Valid judge job receives THERMITE_HIDDEN_DYNAMIC_DIR with 0444 file inside 0555 dir & parses hidden_feedback_category
    const verifyScript = [
      'test -n "$THERMITE_HIDDEN_DYNAMIC_DIR"',
      'CONTENT=$(cat "$THERMITE_HIDDEN_DYNAMIC_DIR/case_01.json")',
      'test "$CONTENT" = \'{"input":123}\'',
      "MODE_DIR=$(node -e \"const fs=require('node:fs');console.log((fs.statSync(process.env.THERMITE_HIDDEN_DYNAMIC_DIR).mode&0o777).toString(8))\")",
      "MODE_FILE=$(node -e \"const fs=require('node:fs');console.log((fs.statSync(process.env.THERMITE_HIDDEN_DYNAMIC_DIR+'/case_01.json').mode&0o777).toString(8))\")",
      'test "$MODE_DIR" = "555"',
      'test "$MODE_FILE" = "444"',
      'printf \'{"dynamic_ok":0,"hidden_feedback_category":"boundary_overflow"}\n\'',
    ].join(" && ");

    const okJudge = await worker.processOne({
      job: {
        jobId: "job-dyn-ok",
        runId: "run-dyn",
        kind: "measure",
        executionRole: "judge",
        deviceIds: ["cpu-0"],
        deadlineAt: Date.now() + 15_000,
        hiddenFiles: [sampleFile],
        command: ["sh", "-c", verifyScript],
      },
      ack: async () => {},
    });
    assert.equal(okJudge.outcome, "ok");
    assert.equal(okJudge.metrics?.extra?.dynamic_ok, 0);
    assert.equal(okJudge.hiddenFeedbackCategory, "boundary_overflow");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
