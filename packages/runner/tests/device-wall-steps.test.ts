import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { WallPlugin, ZoneSpec } from "@thermite/core/plugin";
import {
  buildContainerArgs,
  checkPodmanCdiCompatibility,
  createCudaDevicePlugin,
  createHostTestWallPlugin,
  createHostWallPlugin,
  createMetalDevicePlugin,
  createRunnerWorker,
  createRuntimeProvisioner,
  loadRunnerDevicePlugin,
  parseCdiSpecVersion,
  parsePodmanVersion,
  type RunnerBus,
  type RunnerDevicePlugin,
  type RunnerHeartbeat,
  type RunnerLiveChunk,
  resolveJoinDevicePlugins,
  runActiveWallSelfTest,
  scrubHostEnv,
} from "../src/index.ts";

function createMemoryBus() {
  const live: RunnerLiveChunk[] = [];
  const heartbeats: RunnerHeartbeat[] = [];
  const bus: RunnerBus = {
    transport: "memory",
    pullJob: async () => null,
    publishJobResult: async () => {},
    publishLive: async (_jobId, chunk) => {
      live.push(chunk);
    },
    publishHeartbeat: async (hb) => {
      heartbeats.push(hb);
    },
    subscribeCancel: async () => ({ unsubscribe() {} }),
    close: async () => {},
  };
  return { bus, live, heartbeats };
}

test("buildContainerArgs enforces ZoneSpec image, validated --device/--group-add, tmpfsMb/tmpfsExec, maxProcs, and {source,target} :ro mounts while preserving offline flags", () => {
  const spec: ZoneSpec = {
    runId: "run_rt",
    laneId: "lane_0",
    workspaceDir: "/var/tmp/ws",
    scratchDir: "/var/tmp/scratch",
    image: `ghcr.io/acme/cuda@sha256:${"a".repeat(64)}`,
    devices: ["nvidia.com/gpu=0", "/dev/kfd", "/dev/dri/renderD128"],
    groups: ["video", "render", "dialout"],
    tmpfsMb: 2048,
    tmpfsExec: true,
    readOnlyMounts: [
      { source: "/srv/artifacts/llama-3", target: "/models/llama-3" },
      "/opt/legacy-data",
    ],
    limits: { memoryMb: 8192, diskMb: 1024, maxProcs: 2048 },
  };
  const args = buildContainerArgs(spec, ["python3", "bench.py"], {
    engine: "podman",
    image: "docker.io/library/alpine:3.20",
    containerName: "thermite-rt-1",
    env: { MODEL_PATH: "/models/llama-3" },
  });

  // Security invariants preserved unconditionally; CDI devices omit --read-only so OCI
  // createContainer hooks (e.g. nvidia-cdi-hook create-symlinks/update-ldcache) do not EROFS.
  assert.ok(args.includes("--rm"));
  assert.ok(args.includes("--network=none"));
  assert.equal(args.includes("--read-only"), false);
  assert.ok(args.includes("--cap-drop=ALL"));
  assert.ok(args.includes("--security-opt=no-new-privileges"));

  // Non-CDI device mounts (/dev/kfd, /dev/dri/renderD128) still keep --read-only
  const nonCdiArgs = buildContainerArgs(
    { ...spec, devices: ["/dev/kfd", "/dev/dri/renderD128"] },
    ["python3", "bench.py"],
    {
      engine: "podman",
      image: "docker.io/library/alpine:3.20",
      containerName: "thermite-rt-ro",
    },
  );
  assert.ok(nonCdiArgs.includes("--read-only"));

  // Configurable tmpfs + pids + devices + groups + mapped :ro mounts + image override
  assert.ok(args.includes("--tmpfs=/tmp:rw,exec,nosuid,size=2048m"));
  const pidsIdx = args.indexOf("--pids-limit");
  assert.equal(args[pidsIdx + 1], "2048");
  assert.ok(args.includes("/srv/artifacts/llama-3:/models/llama-3:ro"));
  assert.ok(args.includes("/opt/legacy-data:/opt/legacy-data:ro"));
  const deviceFlags = args.flatMap((v, i) => (v === "--device" ? [args[i + 1]] : []));
  assert.deepEqual(deviceFlags, ["nvidia.com/gpu=0", "/dev/kfd", "/dev/dri/renderD128"]);
  const groupFlags = args.flatMap((v, i) => (v === "--group-add" ? [args[i + 1]] : []));
  assert.deepEqual(groupFlags, ["video", "render", "dialout"]);
  assert.deepEqual(args.slice(-3), [spec.image, "python3", "bench.py"]);

  // Defaults: 512m noexec tmpfs & 1024 pids-limit
  const defaultArgs = buildContainerArgs(
    {
      runId: "r",
      laneId: "l",
      workspaceDir: "/tmp/w",
      scratchDir: "/tmp/s",
      limits: { memoryMb: 512, diskMb: 256 },
    },
    ["true"],
    { engine: "podman", image: "alpine:3.20", containerName: "c1" },
  );
  assert.ok(defaultArgs.includes("--tmpfs=/tmp:rw,noexec,nosuid,size=512m"));
  assert.equal(defaultArgs[defaultArgs.indexOf("--pids-limit") + 1], "1024");

  // Rejects unsafe device/group injections
  for (const badDev of ["--privileged", "/dev/../etc/shadow", "nvidia.com/gpu=0;rm -rf /"]) {
    assert.throws(
      () =>
        buildContainerArgs({ ...spec, devices: [badDev] }, ["true"], {
          engine: "podman",
          image: "alpine:3.20",
          containerName: "c2",
        }),
      /Invalid container device/,
    );
  }
  for (const badGrp of ["--privileged", "video;id", "a".repeat(40)]) {
    assert.throws(
      () =>
        buildContainerArgs({ ...spec, groups: [badGrp] }, ["true"], {
          engine: "podman",
          image: "alpine:3.20",
          containerName: "c3",
        }),
      /Invalid container group/,
    );
  }
});

test("wall-host scrubHostEnv enforces strict dual intersection and ALWAYS blocks secret-shaped names", async () => {
  const fakeHostEnv = {
    PATH: "/usr/bin",
    LANG: "C.UTF-8",
    CUDA_HOME: "/usr/local/cuda",
    ZIG_GLOBAL_CACHE_DIR: "/var/cache/zig",
    ONLY_CAMPAIGN: "nope-1",
    ONLY_RUNNER: "nope-2",
    OPENAI_API_KEY: "sk-secret",
    AWS_ACCESS_KEY_ID: "AKIA_SECRET",
    MY_TOKEN: "tok-secret",
    APP_SECRET: "app-secret",
    DB_PASSWORD: "pw-secret",
    NATS_SEED: "SU_SECRET",
  };
  const env = scrubHostEnv(
    "/tmp/scratch",
    { JOB_VAR: "1" },
    [
      "CUDA_HOME",
      "ONLY_CAMPAIGN",
      "OPENAI_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "MY_TOKEN",
      "APP_SECRET",
      "DB_PASSWORD",
      "NATS_SEED",
    ],
    [
      "CUDA_HOME",
      "ONLY_RUNNER",
      "OPENAI_API_KEY",
      "AWS_ACCESS_KEY_ID",
      "MY_TOKEN",
      "APP_SECRET",
      "DB_PASSWORD",
      "NATS_SEED",
    ],
    fakeHostEnv,
  );
  assert.equal(env.CUDA_HOME, "/usr/local/cuda");
  assert.equal(env.JOB_VAR, "1");
  assert.equal(env.ONLY_CAMPAIGN, undefined);
  assert.equal(env.ONLY_RUNNER, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.AWS_ACCESS_KEY_ID, undefined);
  assert.equal(env.MY_TOKEN, undefined);
  assert.equal(env.APP_SECRET, undefined);
  assert.equal(env.DB_PASSWORD, undefined);
  assert.equal(env.NATS_SEED, undefined);

  // Live host wall child process verification
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-host-env-"));
  const prevTool = process.env.THERMITE_TEST_SAFE_TOOL;
  const prevSecret = process.env.THERMITE_TEST_API_KEY;
  process.env.THERMITE_TEST_SAFE_TOOL = "/opt/zig";
  process.env.THERMITE_TEST_API_KEY = "never-leak";
  try {
    const wall = createHostWallPlugin({
      allowedHostEnv: ["THERMITE_TEST_SAFE_TOOL", "THERMITE_TEST_API_KEY"],
    });
    const zone = await wall.createZone({
      runId: "r-env",
      laneId: "l-env",
      workspaceDir: path.join(dir, "ws"),
      scratchDir: path.join(dir, "scr"),
      envAllowlist: ["THERMITE_TEST_SAFE_TOOL", "THERMITE_TEST_API_KEY"],
      limits: { memoryMb: 256, diskMb: 64 },
    });
    const res = await zone.exec([
      process.execPath,
      "-e",
      "process.stdout.write(JSON.stringify({ tool: process.env.THERMITE_TEST_SAFE_TOOL ?? null, key: process.env.THERMITE_TEST_API_KEY ?? null }))",
    ]);
    assert.equal(res.exitCode, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { tool: "/opt/zig", key: null });
    await zone.destroy();
  } finally {
    if (prevTool === undefined) delete process.env.THERMITE_TEST_SAFE_TOOL;
    else process.env.THERMITE_TEST_SAFE_TOOL = prevTool;
    if (prevSecret === undefined) delete process.env.THERMITE_TEST_API_KEY;
    else process.env.THERMITE_TEST_API_KEY = prevSecret;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("device-cuda emits CDI containerDevices & honest CDI selfTest; device-metal fails honestly on container wall; runActiveWallSelfTest aggregates deviceProbes", async () => {
  const gpuCsv = [
    "0, NVIDIA RTX 4090, 24564, 512, 2, 36, 580.178",
    "1, NVIDIA A100, 81920, 512, 3, 38, 580.178",
  ].join("\n");

  let cdiExists = false;
  let cdiListOk = true;
  const cuda = createCudaDevicePlugin({
    exists: (p) => cdiExists && p === "/etc/cdi/nvidia.yaml",
    execProbe: async (argv) => {
      const cmd = argv.join(" ");
      if (cmd.includes("--query-gpu=")) {
        return { ok: true, stdout: gpuCsv, stderr: "", exitCode: 0 };
      }
      if (cmd.startsWith("nvidia-ctk cdi list")) {
        return cdiListOk
          ? { ok: true, stdout: "nvidia.com/gpu=0\nnvidia.com/gpu=1\n", stderr: "", exitCode: 0 }
          : { ok: false, stdout: "", stderr: "no cdi devices", exitCode: 1 };
      }
      return { ok: true, stdout: "", stderr: "", exitCode: 0 };
    },
  });

  // allocate emits vendor-neutral CDI containerDevices
  const alloc = await cuda.allocate(["cuda-0", "cuda-1"], "job-cuda-cdi");
  assert.deepEqual(alloc.containerDevices, ["nvidia.com/gpu=0", "nvidia.com/gpu=1"]);
  assert.deepEqual(alloc.containerGroups, []);
  await alloc.release();

  // selfTest on container wall fails with exact actionable remediation when /etc/cdi/nvidia.yaml is missing
  assert.ok(cuda.selfTest);
  const missRep = await cuda.selfTest({ wallId: "wall-container", wallBoundary: "container" });
  assert.equal(missRep.ok, false);
  assert.match(
    missRep.detail ?? "",
    /sudo nvidia-ctk cdi generate --output=\/etc\/cdi\/nvidia\.yaml/,
  );

  // selfTest passes when CDI spec exists AND nvidia-ctk cdi list returns nvidia.com/gpu=
  cdiExists = true;
  const okRep = await cuda.selfTest({ wallId: "wall-container", wallBoundary: "container" });
  assert.equal(okRep.ok, true);
  assert.equal(okRep.probes.cdi_spec, "/etc/cdi/nvidia.yaml");
  assert.equal(okRep.probes.cdi_list, "ok");
  assert.match(okRep.detail ?? "", /CDI ready.*580\.178/);

  // selfTest fails when nvidia-ctk cdi list fails
  cdiListOk = false;
  const badList = await cuda.selfTest({ wallId: "wall-container", wallBoundary: "container" });
  assert.equal(badList.ok, false);
  assert.match(
    badList.detail ?? "",
    /sudo nvidia-ctk cdi generate --output=\/etc\/cdi\/nvidia\.yaml/,
  );

  // device-metal fails honestly on container wall and passes on darwin host wall
  const metal = createMetalDevicePlugin({
    platform: "darwin",
    execProbe: async (argv) => {
      const cmd = argv.join(" ");
      if (cmd.includes("brand_string"))
        return { ok: true, stdout: "Apple M3 Max\n", stderr: "", exitCode: 0 };
      if (cmd.includes("hw.memsize"))
        return { ok: true, stdout: "68719476736\n", stderr: "", exitCode: 0 };
      return { ok: true, stdout: "{}", stderr: "", exitCode: 0 };
    },
  });
  assert.ok(metal.selfTest);
  const metalContainer = await metal.selfTest({
    wallId: "wall-container",
    wallBoundary: "container",
  });
  assert.equal(metalContainer.ok, false);
  assert.match(metalContainer.detail ?? "", /Metal GPU unavailable inside Linux container walls/i);

  const metalHost = await metal.selfTest({ wallId: "wall-host", wallBoundary: "app" });
  assert.equal(metalHost.ok, true);

  // runActiveWallSelfTest aggregates deviceProbes and fails closed when a detected device plugin fails
  const containerWallStub: WallPlugin = {
    ...createHostTestWallPlugin(),
    id: "wall-container",
    capabilities: {
      boundary: "container",
      localShell: true,
      externalCli: true,
      networkProxy: true,
    },
    async selfTest() {
      return {
        ok: true,
        wallId: "wall-container",
        boundary: "container",
        probes: { secret_read: "blocked", orphan_kill: "killed", git: "ok" },
        skipped: [],
      };
    },
  };
  const proofFail = await runActiveWallSelfTest(
    containerWallStub,
    undefined,
    async () => ({ ok: true }),
    { devicePlugins: [cuda], containerEngine: "podman" },
  );
  assert.equal(proofFail.passed, false);
  assert.equal(proofFail.deviceProbes?.length, 1);
  assert.equal(proofFail.deviceProbes?.[0]?.devicePluginId, "device-cuda");
  assert.match(proofFail.detail, /nvidia-ctk cdi generate/);

  cdiListOk = true;
  const proofPass = await runActiveWallSelfTest(
    containerWallStub,
    undefined,
    async () => ({ ok: true }),
    { devicePlugins: [cuda], containerEngine: "podman" },
  );
  assert.equal(proofPass.passed, true);
  assert.equal(proofPass.deviceProbes?.[0]?.ok, true);
});

test("loadRunnerDevicePlugin dynamically loads repo plugins/device-rocm, plugins/device-vulkan, and custom device-esp32 plugins", async () => {
  const rocm = await loadRunnerDevicePlugin("device-rocm");
  assert.ok(rocm);
  assert.equal(rocm.id, "device-rocm");
  assert.equal(typeof rocm.selfTest, "function");

  const vulkan = await loadRunnerDevicePlugin("device-vulkan");
  assert.ok(vulkan);
  assert.equal(vulkan.id, "device-vulkan");
  assert.equal(typeof vulkan.selfTest, "function");

  // Future hardware plugin (device-esp32) works with ZERO core or wall-container edits
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-esp32-plugin-"));
  try {
    await fs.mkdir(path.join(dir, "device-esp32", "src"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "device-esp32", "src", "index.ts"),
      `export function createEsp32DevicePlugin() {
  return {
    id: "device-esp32",
    version: "1.0.0",
    async probe() { return [{ id: "esp32-0", kind: "mcu", name: "ESP32-S3" }]; },
    async allocate(ids: readonly string[]) {
      return {
        deviceIds: [...ids],
        env: { ESPPORT: "/dev/ttyUSB0" },
        containerDevices: ["/dev/ttyUSB0"],
        containerGroups: ["dialout"],
        async release() {},
      };
    },
    async checkDrained() { return { drained: true }; },
    async measure() { return { ok: true }; },
  };
}
`,
      "utf8",
    );
    const esp = await loadRunnerDevicePlugin("device-esp32", { THERMITE_PLUGINS_DIR: dir });
    assert.ok(esp);
    assert.equal(esp.id, "device-esp32");
    const alloc = await esp.allocate(["esp32-0"], "job-esp");
    assert.deepEqual(alloc.containerDevices, ["/dev/ttyUSB0"]);
    assert.deepEqual(alloc.containerGroups, ["dialout"]);
    await alloc.release();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("createRunnerWorker executes multi-step steps[] in one shared workspace + $THERMITE_ATTEMPT_ARTIFACTS, skips goals on build fail, supports prune_cache, and emits logical runtime/artifact metadata", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-worker-steps-"));
  const artifactHostPath = path.join(dir, "secret-local-artifact.bin");
  await fs.writeFile(artifactHostPath, "artifact-bytes-123", "utf8");

  try {
    const { bus, live, heartbeats } = createMemoryBus();
    const seenSpecs: ZoneSpec[] = [];
    let releasedDeviceCount = 0;
    const baseWall = createHostTestWallPlugin();
    const spyWall: WallPlugin = {
      ...baseWall,
      async createZone(spec) {
        seenSpecs.push(spec);
        return baseWall.createZone(spec);
      },
    };
    const devPlugin: RunnerDevicePlugin = {
      id: "dev-mock-gpu",
      version: "1.0.0",
      probe: async () => [{ id: "gpu-0", kind: "cuda", name: "Mock GPU" }],
      allocate: async (ids) => ({
        deviceIds: ids,
        env: { THERMITE_DEVICE_IDS: ids.join(","), CUDA_VISIBLE_DEVICES: "0" },
        containerDevices: ["nvidia.com/gpu=0"],
        containerGroups: ["video"],
        release: async () => {
          releasedDeviceCount += 1;
        },
      }),
      checkDrained: async () => ({ drained: true }),
      measure: async () => ({ ok: true }),
      selfTest: async () => ({
        ok: true,
        devicePluginId: "dev-mock-gpu",
        probes: { mock_gpu: "ok" },
        detail: "Mock GPU ready",
      }),
      telemetry: async () => [{ id: "gpu-0", drained: true }],
    };

    const workRoot = path.join(dir, "work");
    const provisioner = createRuntimeProvisioner({
      workRoot,
      machineId: "m-steps",
      engine: "podman",
      execRunner: async (argv) => {
        if (argv[1] === "info") {
          return {
            exitCode: 0,
            signal: null,
            stdout: "podman info ok\n",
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
      policy: {
        artifacts: { "models/test-bin": artifactHostPath },
      },
    });

    const worker = createRunnerWorker({
      machineId: "m-steps",
      bus,
      wall: spyWall,
      devicePlugins: [devPlugin],
      runtimeProvisioner: provisioner,
      workRoot,
    });

    // 1. Multi-step happy path: 1x build creates ./built.txt, 1x check reads it, goal_1 writes $THERMITE_ATTEMPT_ARTIFACTS/smoke.json, goal_2 verifies it!
    const r1 = await worker.processOne({
      job: {
        jobId: "job-steps-ok",
        runId: "run-steps",
        kind: "experiment",
        deviceIds: ["gpu-0"],
        deadlineAt: Date.now() + 20_000,
        runtime: {
          mounts: [{ artifact: "models/test-bin", target: "/models/test-bin", env: "TEST_MODEL" }],
          tmpfsMb: 1024,
          maxProcs: 2048,
        },
        steps: [
          {
            id: "build",
            kind: "build",
            command: [
              process.execPath,
              "-e",
              'const fs=require("node:fs"); fs.writeFileSync("built.txt", "compiled-once"); console.log("build done");',
            ],
          },
          {
            id: "check",
            kind: "check",
            command: [
              process.execPath,
              "-e",
              'const fs=require("node:fs"); if (fs.readFileSync("built.txt","utf8")!=="compiled-once") process.exit(2); console.log("check ok");',
            ],
          },
          {
            id: "goal_smoke",
            kind: "goal",
            command: [
              process.execPath,
              "-e",
              'const fs=require("node:fs"); const p=require("node:path"); fs.writeFileSync(p.join(process.env.THERMITE_ATTEMPT_ARTIFACTS, "smoke.json"), JSON.stringify({ ok: true, model: fs.readFileSync(process.env.TEST_MODEL,"utf8") })); console.log(JSON.stringify({ throughput: 42.5 }));',
            ],
          },
          {
            id: "goal_verify",
            kind: "goal",
            command: [
              process.execPath,
              "-e",
              'const fs=require("node:fs"); const p=require("node:path"); const rec=JSON.parse(fs.readFileSync(p.join(process.env.THERMITE_ATTEMPT_ARTIFACTS,"smoke.json"),"utf8")); if (!rec.ok || rec.model !== "artifact-bytes-123") process.exit(3); console.log(JSON.stringify({ verified: 1 }));',
            ],
          },
        ],
      },
      ack: async () => {},
    });

    assert.equal(r1.outcome, "ok", JSON.stringify(r1));
    assert.equal(r1.stepResults?.length, 4);
    assert.deepEqual(
      r1.stepResults?.map((s) => ({ id: s.id, kind: s.kind, outcome: s.outcome })),
      [
        { id: "build", kind: "build", outcome: "ok" },
        { id: "check", kind: "check", outcome: "ok" },
        { id: "goal_smoke", kind: "goal", outcome: "ok" },
        { id: "goal_verify", kind: "goal", outcome: "ok" },
      ],
    );
    assert.equal(r1.stepResults?.[2]?.metrics?.primary, 42.5);
    assert.equal(r1.stepResults?.[3]?.metrics?.primary, 1);
    assert.equal(seenSpecs.length, 1, "multi-step attempt must create ONE zone");
    assert.deepEqual(seenSpecs[0]?.devices, ["nvidia.com/gpu=0"]);
    assert.deepEqual(seenSpecs[0]?.groups, ["video"]);
    assert.equal(seenSpecs[0]?.limits.maxProcs, 2048);
    assert.equal(releasedDeviceCount, 1);
    assert.ok(live.some((c) => c.data.includes("[step:goal_smoke]") && c.stepId === "goal_smoke"));
    // Atomic finally cleanup removed jobDir
    assert.ok(seenSpecs[0]);
    assert.equal(existsSync(seenSpecs[0].workspaceDir), false);

    // 2. Build failure marks remaining goals as skipped cleanly without running them
    const markerFile = path.join(dir, "goal-should-not-run.txt");
    const r2 = await worker.processOne({
      job: {
        jobId: "job-steps-build-fail",
        runId: "run-steps",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        steps: [
          {
            id: "build",
            kind: "build",
            command: [process.execPath, "-e", 'console.error("compile error"); process.exit(1);'],
          },
          {
            id: "goal_1",
            kind: "goal",
            command: [
              process.execPath,
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "ran")`,
            ],
          },
          {
            id: "goal_2",
            kind: "goal",
            command: [process.execPath, "-e", 'console.log("never")'],
          },
        ],
      },
      ack: async () => {},
    });
    assert.equal(r2.outcome, "invalid");
    assert.equal(existsSync(markerFile), false, "goals MUST NOT execute after build failure");
    assert.deepEqual(
      r2.stepResults?.map((s) => ({ id: s.id, outcome: s.outcome, detail: s.detail })),
      [
        { id: "build", outcome: "invalid", detail: undefined },
        { id: "goal_1", outcome: "skipped", detail: "Skipped: build/check failed" },
        { id: "goal_2", outcome: "skipped", detail: "Skipped: build/check failed" },
      ],
    );

    // 3. Timeout aborts immediately without running subsequent steps
    const r3 = await worker.processOne({
      job: {
        jobId: "job-steps-timeout",
        runId: "run-steps",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        steps: [
          {
            id: "goal_slow",
            kind: "goal",
            timeoutMs: 120,
            command: [process.execPath, "-e", "setTimeout(() => {}, 10_000)"],
          },
          {
            id: "goal_after",
            kind: "goal",
            command: [process.execPath, "-e", "console.log('should not run')"],
          },
        ],
      },
      ack: async () => {},
    });
    assert.equal(r3.outcome, "timeout");
    assert.equal(r3.stepResults?.length, 1);
    assert.equal(r3.stepResults?.[0]?.outcome, "timeout");

    // 4. self_test and heartbeat include deviceProbes, runtimeCapabilities, and logical artifacts (never host paths!)
    const stRes = await worker.processOne({
      job: {
        jobId: "job-st-meta",
        runId: "system",
        kind: "self_test",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
      },
      ack: async () => {},
    });
    assert.equal(stRes.outcome, "ok");
    assert.equal(stRes.deviceProbes?.[0]?.devicePluginId, "dev-mock-gpu");
    assert.ok(stRes.runtimeCapabilities);
    assert.equal(stRes.artifacts?.[0]?.name, "models/test-bin");
    assert.equal(JSON.stringify(stRes).includes("secret-local-artifact.bin"), false);

    const hb = await worker.emitHeartbeat();
    assert.equal(heartbeats.length, 1);
    assert.equal(hb.deviceProbes?.[0]?.devicePluginId, "dev-mock-gpu");
    assert.ok(hb.runtimeCapabilities);
    assert.equal(hb.artifacts?.[0]?.name, "models/test-bin");
    assert.equal(JSON.stringify(hb).includes("secret-local-artifact.bin"), false);

    // 5. prune_cache job dispatches provisioner.pruneCache() and returns cacheReclaimedBytes
    const pruneRes = await worker.processOne({
      job: {
        jobId: "job-prune-1",
        runId: "system",
        kind: "prune_cache",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        pruneAll: true,
      },
      ack: async () => {},
    });
    assert.equal(pruneRes.outcome, "ok");
    assert.equal(pruneRes.cacheReclaimedBytes, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("join.sh dry-run and Linux CDI/device-group baseline preflight work cleanly", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux-only join.sh device preflight test");
    return;
  }
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
  const joinSh = path.join(repoRoot, "join.sh");
  const out = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(
        "sh",
        [joinSh, "--pair", "thm_pair_v1_preflight_check", "--wall", "container", "--dry-run"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    },
  );
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /Devices \/ CDI:/);
});

test("Track A (A7): resolveJoinDevicePlugins supports explicit --device-plugin and safe ROCm auto-enrollment with CPU-only fallback", async () => {
  const fakeRocmWithGpu: RunnerDevicePlugin = {
    id: "device-rocm",
    version: "1.0.0",
    probe: async () => [{ id: "rocm-0", kind: "gpu", name: "AMD Radeon Mock" }],
    allocate: async (ids) => ({ deviceIds: [...ids], env: {}, async release() {} }),
    checkDrained: async () => ({ drained: true }),
    measure: async () => ({ ok: true }),
  };
  const fakeRocmEmpty: RunnerDevicePlugin = {
    ...fakeRocmWithGpu,
    probe: async () => [],
  };

  // 1. /dev/kfd exists AND probe() finds >= 1 GPU -> auto-enables device-rocm
  const autoOk = await resolveJoinDevicePlugins({
    platform: "linux",
    existsSyncImpl: (p) => p === "/dev/kfd",
    loadDevicePlugin: async (slug) => (slug === "device-rocm" ? fakeRocmWithGpu : undefined),
  });
  assert.deepEqual(autoOk.persistedSlugs, ["device-rocm"]);
  assert.ok(autoOk.plugins.some((p) => p.id === "device-rocm"));

  // 2. /dev/kfd exists BUT rocm-smi missing (probe() returns []) -> clean CPU-only fallback
  const fallbackEmpty = await resolveJoinDevicePlugins({
    platform: "linux",
    existsSyncImpl: (p) => p === "/dev/kfd",
    loadDevicePlugin: async (slug) => (slug === "device-rocm" ? fakeRocmEmpty : undefined),
  });
  assert.deepEqual(fallbackEmpty.persistedSlugs, []);
  assert.equal(
    fallbackEmpty.plugins.some((p) => p.id === "device-rocm"),
    false,
  );

  // 3. /dev/kfd missing -> does not load device-rocm
  let loaderCalled = false;
  const noKfd = await resolveJoinDevicePlugins({
    platform: "linux",
    existsSyncImpl: () => false,
    loadDevicePlugin: async () => {
      loaderCalled = true;
      return fakeRocmWithGpu;
    },
  });
  assert.equal(loaderCalled, false);
  assert.deepEqual(noKfd.persistedSlugs, []);

  // 4. Explicit devicePluginSlugs loads & persists plugin and rejects missing or invalid slugs
  const explicitOk = await resolveJoinDevicePlugins({
    platform: "linux",
    existsSyncImpl: () => false,
    devicePluginSlugs: ["device-rocm", "device-rocm"],
    loadDevicePlugin: async (slug) => (slug === "device-rocm" ? fakeRocmWithGpu : undefined),
  });
  assert.deepEqual(explicitOk.persistedSlugs, ["device-rocm"]);
  assert.ok(explicitOk.plugins.some((p) => p.id === "device-rocm"));

  await assert.rejects(
    resolveJoinDevicePlugins({
      devicePluginSlugs: ["device-missing"],
      loadDevicePlugin: async () => undefined,
    }),
    /Runner device plugin "device-missing" is not installed/,
  );
  await assert.rejects(
    resolveJoinDevicePlugins({
      devicePluginSlugs: ["../bad"],
      loadDevicePlugin: async () => undefined,
    }),
    /Invalid runner device plugin/,
  );
});

test("parseCdiSpecVersion, parsePodmanVersion, and checkPodmanCdiCompatibility classify Podman vs nvidia-ctk CDI mismatches", () => {
  assert.deepEqual(parseCdiSpecVersion("cdiVersion: 0.8.0\nkind: nvidia.com/gpu\n"), {
    version: "0.8.0",
    semver: [0, 8, 0],
    hasAdditionalGids: false,
  });
  assert.deepEqual(
    parseCdiSpecVersion(
      [
        "# cdiVersion: 0.9.0",
        'cdiVersion: "1.0.0" # generated by nvidia-ctk',
        "containerEdits:",
        "  # additionalGids:",
        "  env:",
        "    - NVIDIA_VISIBLE_DEVICES=void",
      ].join("\n"),
    ),
    {
      version: "1.0.0",
      semver: [1, 0, 0],
      hasAdditionalGids: false,
    },
  );
  assert.deepEqual(
    parseCdiSpecVersion(
      ["cdiVersion: '0.6.0'", "containerEdits:", "  additionalGids:", "    - 44"].join("\n"),
    ),
    {
      version: "0.6.0",
      semver: [0, 6, 0],
      hasAdditionalGids: true,
    },
  );
  assert.deepEqual(
    parseCdiSpecVersion('{"cdiVersion":"0.8.0","containerEdits":{"additionalGids":[44]}}'),
    {
      version: "0.8.0",
      semver: [0, 8, 0],
      hasAdditionalGids: true,
    },
  );
  assert.equal(parseCdiSpecVersion("kind: nvidia.com/gpu\n"), null);
  assert.equal(parseCdiSpecVersion(""), null);

  assert.deepEqual(parsePodmanVersion("podman version 4.9.3\n"), [4, 9, 3]);
  assert.deepEqual(parsePodmanVersion("podman version 5.2.0\n"), [5, 2, 0]);
  assert.deepEqual(parsePodmanVersion("podman version 4.9.3+ds1-1ubuntu0.2\n"), [4, 9, 3]);
  assert.deepEqual(parsePodmanVersion("podman-remote version 5.0.0-rc4\n"), [5, 0, 0]);
  assert.equal(parsePodmanVersion("docker version 26.1.3\n"), null);
  assert.equal(parsePodmanVersion(""), null);

  const incompat08 = checkPodmanCdiCompatibility(
    "cdiVersion: 0.8.0\nkind: nvidia.com/gpu\n",
    "podman version 4.9.3\n",
  );
  assert.equal(incompat08.compatible, false);
  assert.equal(incompat08.probeValue, "incompatible (0.8.0 with podman 4.9.3)");
  assert.match(incompat08.detail, /0\.5\.0/);
  assert.match(incompat08.detail, /Podman >= 5\.0/i);
  assert.match(incompat08.detail, /Docker/i);
  assert.equal(
    incompat08.detail.includes("THERMITE_ENGINE=docker"),
    false,
    "remediation must not cite THERMITE_ENGINE=docker which wall-container ignores",
  );

  // Double-digit semver comparisons (0.10.0 vs 0.7.0; 4.10.0 vs 5.0.0; 5.10.0 vs 5.0.0)
  const incompat010 = checkPodmanCdiCompatibility(
    "cdiVersion: 0.10.0\nkind: nvidia.com/gpu\n",
    "podman version 4.9.3\n",
  );
  assert.equal(incompat010.compatible, false);
  assert.equal(incompat010.probeValue, "incompatible (0.10.0 with podman 4.9.3)");

  const incompat410 = checkPodmanCdiCompatibility(
    "cdiVersion: 0.8.0\nkind: nvidia.com/gpu\n",
    "podman version 4.10.0\n",
  );
  assert.equal(incompat410.compatible, false);
  assert.equal(incompat410.probeValue, "incompatible (0.8.0 with podman 4.10.0)");

  const compat510 = checkPodmanCdiCompatibility(
    "cdiVersion: 0.10.0\ncontainerEdits:\n  additionalGids:\n    - 44\n",
    "podman version 5.10.0\n",
  );
  assert.equal(compat510.compatible, true);
  assert.equal(compat510.cdiVersion, "0.10.0");
  assert.equal(compat510.podmanVersion, "5.10.0");

  // Half-applied downgrade: cdiVersion lowered to 0.5.0 while leftover additionalGids: remains
  const incompat05Gids = checkPodmanCdiCompatibility(
    "cdiVersion: 0.5.0\ncontainerEdits:\n  additionalGids:\n    - 44\n",
    "podman version 4.9.3\n",
  );
  assert.equal(incompat05Gids.compatible, false);
  assert.equal(incompat05Gids.probeValue, "incompatible (0.5.0 with podman 4.9.3)");
  assert.match(incompat05Gids.detail, /additionalGids/);

  const incompat06Gids = checkPodmanCdiCompatibility(
    "cdiVersion: 0.6.0\ncontainerEdits:\n  additionalGids:\n    - 44\n",
    "podman version 4.9.3\n",
  );
  assert.equal(incompat06Gids.compatible, false);
  assert.equal(incompat06Gids.probeValue, "incompatible (0.6.0 with podman 4.9.3)");
  assert.match(incompat06Gids.detail, /additionalGids/);

  const compat06Plain = checkPodmanCdiCompatibility(
    "cdiVersion: 0.6.0\nkind: nvidia.com/gpu\n",
    "podman version 4.9.3\n",
  );
  assert.equal(compat06Plain.compatible, true);
  assert.equal(compat06Plain.cdiVersion, "0.6.0");

  const compatFallback = checkPodmanCdiCompatibility(
    "cdiVersion: 0.8.0\nkind: nvidia.com/gpu\n",
    "",
  );
  assert.equal(compatFallback.compatible, true);
});

test("device-cuda selfTest flags Podman < 5.0 vs CDI >= 0.7.0 or additionalGids mismatches and preserves Docker and fallback behavior", async () => {
  const gpuCsv = "0, NVIDIA RTX 4090, 24564, 512, 2, 36, 580.178\n";

  const makeCuda = (opts: {
    cdiText: string | null | ((path: string) => string | null);
    podmanStdout?: string;
    podmanOk?: boolean;
    onPodmanCall?: () => void;
    cdiPaths?: readonly string[];
    exists?: (p: string) => boolean;
  }) => {
    const cdiText = opts.cdiText;
    return createCudaDevicePlugin({
      ...(opts.cdiPaths ? { cdiPaths: opts.cdiPaths } : {}),
      exists: opts.exists ?? ((p) => p === "/etc/cdi/nvidia.yaml"),
      readFile: typeof cdiText === "function" ? cdiText : () => cdiText,
      execProbe: async (argv) => {
        const cmd = argv.join(" ");
        if (cmd.includes("--query-gpu=")) {
          return { ok: true, stdout: gpuCsv, stderr: "", exitCode: 0 };
        }
        if (cmd.startsWith("nvidia-ctk cdi list")) {
          return { ok: true, stdout: "nvidia.com/gpu=0\n", stderr: "", exitCode: 0 };
        }
        if (argv[0] === "podman" && argv[1] === "--version") {
          opts.onPodmanCall?.();
          return {
            ok: opts.podmanOk ?? true,
            stdout: opts.podmanStdout ?? "",
            stderr: opts.podmanOk === false ? "podman not found" : "",
            exitCode: opts.podmanOk === false ? 127 : 0,
          };
        }
        return { ok: true, stdout: "", stderr: "", exitCode: 0 };
      },
    });
  };

  // 1. Podman 4.9.3 + cdiVersion 0.8.0 -> fails cleanly with cdi_version probe + actionable hint
  const cuda08 = makeCuda({
    cdiText: "cdiVersion: 0.8.0\nkind: nvidia.com/gpu\n",
    podmanStdout: "podman version 4.9.3\n",
  });
  const rep08 = await cuda08.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(rep08);
  assert.equal(rep08.ok, false);
  assert.equal(rep08.probes.cdi_version, "incompatible (0.8.0 with podman 4.9.3)");
  assert.match(rep08.detail ?? "", /0\.5\.0/);
  assert.match(rep08.detail ?? "", /additionalGids/);
  assert.match(rep08.detail ?? "", /Podman >= 5\.0/i);
  assert.match(rep08.detail ?? "", /Docker/i);

  // 2. Podman 4.9.3 + cdiVersion 1.0.0 -> fails cleanly
  const cuda10 = makeCuda({
    cdiText: 'cdiVersion: "1.0.0"\nkind: nvidia.com/gpu\n',
    podmanStdout: "podman version 4.9.3\n",
  });
  const rep10 = await cuda10.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(rep10);
  assert.equal(rep10.ok, false);
  assert.equal(rep10.probes.cdi_version, "incompatible (1.0.0 with podman 4.9.3)");
  assert.match(rep10.detail ?? "", /0\.5\.0/);

  // 3. Podman 4.9.3 + cdiVersion 0.6.0 with additionalGids: -> fails cleanly
  const cuda06Gids = makeCuda({
    cdiText: [
      "cdiVersion: 0.6.0",
      "kind: nvidia.com/gpu",
      "containerEdits:",
      "  additionalGids:",
      "    - 44",
    ].join("\n"),
    podmanStdout: "podman version 4.9.3\n",
  });
  const rep06Gids = await cuda06Gids.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(rep06Gids);
  assert.equal(rep06Gids.ok, false);
  assert.equal(rep06Gids.probes.cdi_version, "incompatible (0.6.0 with podman 4.9.3)");
  assert.match(rep06Gids.detail ?? "", /additionalGids/);

  // 4. Podman 4.9.3 + cdiVersion 0.5.0 -> passes with cdi_version probe recorded (unless leftover additionalGids remains)
  const cuda05 = makeCuda({
    cdiText: "cdiVersion: 0.5.0\nkind: nvidia.com/gpu\n",
    podmanStdout: "podman version 4.9.3\n",
  });
  const rep05 = await cuda05.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(rep05);
  assert.equal(rep05.ok, true);
  assert.equal(rep05.probes.cdi_version, "0.5.0");

  const cuda05Gids = makeCuda({
    cdiText: "cdiVersion: 0.5.0\ncontainerEdits:\n  additionalGids:\n    - 44\n",
    podmanStdout: "podman version 4.9.3\n",
  });
  const rep05Gids = await cuda05Gids.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(rep05Gids);
  assert.equal(rep05Gids.ok, false);
  assert.equal(rep05Gids.probes.cdi_version, "incompatible (0.5.0 with podman 4.9.3)");
  assert.match(rep05Gids.detail ?? "", /additionalGids/);

  // 4b. Multi-path CDI: /etc/cdi/nvidia.yaml is 0.5.0 clean, but /var/run/cdi/nvidia.yaml is 0.8.0 -> fails naming second file
  const cudaMultiPath = makeCuda({
    exists: (p) => p === "/etc/cdi/nvidia.yaml" || p === "/var/run/cdi/nvidia.yaml",
    cdiText: (p) =>
      p === "/etc/cdi/nvidia.yaml"
        ? "cdiVersion: 0.5.0\nkind: nvidia.com/gpu\n"
        : p === "/var/run/cdi/nvidia.yaml"
          ? "cdiVersion: 0.8.0\nkind: nvidia.com/gpu\n"
          : null,
    podmanStdout: "podman version 4.9.3\n",
  });
  const repMultiPath = await cudaMultiPath.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(repMultiPath);
  assert.equal(repMultiPath.ok, false);
  assert.equal(repMultiPath.probes.cdi_spec, "/var/run/cdi/nvidia.yaml");
  assert.equal(repMultiPath.probes.cdi_version, "incompatible (0.8.0 with podman 4.9.3)");
  assert.match(repMultiPath.detail ?? "", /\/var\/run\/cdi\/nvidia\.yaml/);

  // 5. Podman 5.2.0 + cdiVersion 0.8.0 (with additionalGids) -> passes with cdi_version probe recorded
  const cudaPodman5 = makeCuda({
    cdiText: "cdiVersion: 0.8.0\ncontainerEdits:\n  additionalGids:\n    - 44\n",
    podmanStdout: "podman version 5.2.0\n",
  });
  const repPodman5 = await cudaPodman5.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(repPodman5);
  assert.equal(repPodman5.ok, true);
  assert.equal(repPodman5.probes.cdi_version, "0.8.0");

  // 6. Docker + cdiVersion 0.8.0 -> passes cleanly without invoking podman --version
  let podmanCalledForDocker = false;
  const cudaDocker = makeCuda({
    cdiText: "cdiVersion: 0.8.0\ncontainerEdits:\n  additionalGids:\n    - 44\n",
    podmanStdout: "podman version 4.9.3\n",
    onPodmanCall: () => {
      podmanCalledForDocker = true;
    },
  });
  const repDocker = await cudaDocker.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "docker",
  });
  assert.ok(repDocker);
  assert.equal(repDocker.ok, true);
  assert.equal(podmanCalledForDocker, false);
  assert.equal(repDocker.probes.cdi_version, "0.8.0");

  // 7. Unreadable / throwing readFile or unmocked/failing podman --version -> falls back gracefully
  const cudaUnreadable = makeCuda({
    cdiText: null,
    podmanStdout: "podman version 4.9.3\n",
  });
  const repUnreadable = await cudaUnreadable.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(repUnreadable);
  assert.equal(repUnreadable.ok, true);
  assert.equal(repUnreadable.probes.cdi_version, undefined);

  const cudaThrowingRead = makeCuda({
    cdiText: () => {
      throw new Error("EACCES");
    },
    podmanStdout: "podman version 4.9.3\n",
  });
  const repThrowingRead = await cudaThrowingRead.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(repThrowingRead);
  assert.equal(repThrowingRead.ok, true);

  const cudaUnmockedPodman = makeCuda({
    cdiText: "cdiVersion: 0.8.0\nkind: nvidia.com/gpu\n",
    podmanStdout: "",
    podmanOk: true,
  });
  const repUnmockedPodman = await cudaUnmockedPodman.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(repUnmockedPodman);
  assert.equal(repUnmockedPodman.ok, true);

  const cudaFailedPodman = makeCuda({
    cdiText: "cdiVersion: 0.8.0\nkind: nvidia.com/gpu\n",
    podmanOk: false,
  });
  const repFailedPodman = await cudaFailedPodman.selfTest?.({
    wallId: "wall-container",
    wallBoundary: "container",
    containerEngine: "podman",
  });
  assert.ok(repFailedPodman);
  assert.equal(repFailedPodman.ok, true);

  // 8. Default fs readFile reads a real CDI file on disk and bounds oversized files cleanly
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-cdi-compat-"));
  try {
    const cdiFile = path.join(tmpDir, "nvidia.yaml");
    await fs.writeFile(cdiFile, "cdiVersion: 0.8.0\nkind: nvidia.com/gpu\n", "utf8");
    const cudaRealFs = createCudaDevicePlugin({
      cdiPaths: [cdiFile],
      execProbe: async (argv) => {
        const cmd = argv.join(" ");
        if (cmd.includes("--query-gpu=")) {
          return { ok: true, stdout: gpuCsv, stderr: "", exitCode: 0 };
        }
        if (cmd.startsWith("nvidia-ctk cdi list")) {
          return { ok: true, stdout: "nvidia.com/gpu=0\n", stderr: "", exitCode: 0 };
        }
        if (argv[0] === "podman" && argv[1] === "--version") {
          return { ok: true, stdout: "podman version 4.9.3\n", stderr: "", exitCode: 0 };
        }
        return { ok: true, stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const repRealFs = await cudaRealFs.selfTest?.({
      wallId: "wall-container",
      wallBoundary: "container",
      containerEngine: "podman",
    });
    assert.ok(repRealFs);
    assert.equal(repRealFs.ok, false);
    assert.equal(repRealFs.probes.cdi_version, "incompatible (0.8.0 with podman 4.9.3)");
    assert.ok((repRealFs.detail ?? "").includes(cdiFile));

    // Oversized file (> 1 MiB) is skipped gracefully by defaultReadFile
    await fs.writeFile(cdiFile, `cdiVersion: 0.8.0\n#${"a".repeat(1024 * 1024 + 64)}\n`, "utf8");
    const repHuge = await cudaRealFs.selfTest?.({
      wallId: "wall-container",
      wallBoundary: "container",
      containerEngine: "podman",
    });
    assert.ok(repHuge);
    assert.equal(repHuge.ok, true);
    assert.equal(repHuge.probes.cdi_version, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
