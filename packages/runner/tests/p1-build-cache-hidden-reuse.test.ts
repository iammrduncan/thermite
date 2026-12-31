import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  isSafeBuildCacheVolumeName,
  type WallCacheMount,
  type ZoneSpec,
} from "@thermite/core/plugin";
import {
  buildCacheVolumeName,
  buildContainerArgs,
  buildContainerCreateArgs,
  type ContainerExecRunner,
  createHostTestWallPlugin,
  createHostWallPlugin,
  createRunnerWorker,
  createRuntimeProvisioner,
  createWallContainerPlugin,
  hashDockerfileContext,
  parseDockerfileContextSources,
  parseDockerignore,
  type RunnerBus,
  type RunnerLiveChunk,
  validateCacheMount,
} from "../src/index.ts";

const execFileAsync = promisify(execFile);

function createMemoryBus() {
  const live: RunnerLiveChunk[] = [];
  const bus: RunnerBus = {
    transport: "memory",
    pullJob: async () => null,
    publishJobResult: async () => {},
    publishLive: async (_jobId, chunk) => {
      live.push(chunk);
    },
    publishHeartbeat: async () => {},
    subscribeCancel: async () => ({ unsubscribe() {} }),
    close: async () => {},
  };
  return { bus, live };
}

type MockContainerState = {
  volumes: Map<string, { labels: Record<string, string>; sizeBytes: number }>;
  containers: Map<
    string,
    { createArgs: readonly string[]; started: boolean; removed: boolean; killed: boolean }
  >;
  execCalls: Array<{ containerName: string; argv: readonly string[] }>;
  allCalls: Array<{ argv: readonly string[] }>;
};

function createMockOciEngine(opts?: {
  failStepIndex?: number;
  timeoutStepIndex?: number;
  defaultVolumeSizeBytes?: number;
}) {
  const state: MockContainerState = {
    volumes: new Map(),
    containers: new Map(),
    execCalls: [],
    allCalls: [],
  };
  let execStepNum = 0;

  const execRunner: ContainerExecRunner = async (argv, execOpts) => {
    state.allCalls.push({ argv: [...argv] });
    const [bin, sub, sub2] = argv;
    if (bin !== "podman") {
      return {
        exitCode: 127,
        signal: null,
        stdout: "",
        stderr: "not found",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "info") {
      return {
        exitCode: 0,
        signal: null,
        stdout: "podman info ok\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "volume" && sub2 === "create") {
      const volName = argv[argv.length - 1] ?? "";
      if (!state.volumes.has(volName)) {
        const labels: Record<string, string> = {};
        for (let i = 0; i < argv.length; i += 1) {
          const kv = argv[i] === "--label" ? argv[i + 1] : undefined;
          if (kv) {
            const eq = kv.indexOf("=");
            if (eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
          }
        }
        state.volumes.set(volName, {
          labels,
          sizeBytes: opts?.defaultVolumeSizeBytes ?? 1_000_000_000,
        });
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: `${volName}\n`,
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "volume" && sub2 === "ls") {
      const filters: Array<[string, string]> = [];
      for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === "--filter") {
          const raw = argv[i + 1] ?? "";
          if (raw.startsWith("label=")) {
            const kv = raw.slice("label=".length);
            const eq = kv.indexOf("=");
            if (eq > 0) filters.push([kv.slice(0, eq), kv.slice(eq + 1)]);
          }
        }
      }
      const matched = [...state.volumes.entries()]
        .filter(([, meta]) => filters.every(([k, v]) => meta.labels[k] === v))
        .map(([name]) => name);
      return {
        exitCode: 0,
        signal: null,
        stdout: matched.length ? `${matched.join("\n")}\n` : "",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "volume" && sub2 === "inspect") {
      const names = argv.slice(3);
      const rows = names
        .map((name) => {
          const meta = state.volumes.get(name);
          if (!meta) return null;
          return { Name: name, Labels: meta.labels, UsageData: { Size: meta.sizeBytes } };
        })
        .filter(Boolean);
      return {
        exitCode: rows.length > 0 ? 0 : 1,
        signal: null,
        stdout: JSON.stringify(rows),
        stderr: rows.length > 0 ? "" : "no such volume",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "volume" && sub2 === "rm") {
      const volName = argv[argv.length - 1] ?? "";
      const existed = state.volumes.delete(volName);
      return {
        exitCode: existed ? 0 : 1,
        signal: null,
        stdout: existed ? `${volName}\n` : "",
        stderr: existed ? "" : "no such volume",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "create") {
      const nameIdx = argv.indexOf("--name");
      const name = nameIdx >= 0 ? (argv[nameIdx + 1] ?? "") : "";
      state.containers.set(name, {
        createArgs: [...argv],
        started: false,
        removed: false,
        killed: false,
      });
      return {
        exitCode: 0,
        signal: null,
        stdout: `${name}\n`,
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "start") {
      const name = argv[2] ?? "";
      const rec = state.containers.get(name);
      if (rec) rec.started = true;
      return {
        exitCode: 0,
        signal: null,
        stdout: `${name}\n`,
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "exec") {
      let i = 2;
      while (i < argv.length) {
        if (argv[i] === "-w" || argv[i] === "-e") {
          i += 2;
        } else {
          break;
        }
      }
      const containerName = argv[i] ?? "";
      const cmd = argv.slice(i + 1);
      const stepIdx = execStepNum;
      execStepNum += 1;
      state.execCalls.push({ containerName, argv: cmd });
      if (opts?.timeoutStepIndex === stepIdx) {
        return {
          exitCode: null,
          signal: "SIGKILL",
          stdout: "",
          stderr: "step timed out\n",
          killedFor: "timeout",
          timedOut: true,
          cancelled: false,
        };
      }
      if (opts?.failStepIndex === stepIdx) {
        execOpts?.onChunk?.({ stream: "stderr", data: "error: build failed\n", atMs: Date.now() });
        return {
          exitCode: 1,
          signal: null,
          stdout: "",
          stderr: "error: build failed\n",
          timedOut: false,
          cancelled: false,
        };
      }
      const out = `step-${stepIdx}-ok\n{"score":${stepIdx + 1}}\n`;
      execOpts?.onChunk?.({ stream: "stdout", data: out, atMs: Date.now() });
      return {
        exitCode: 0,
        signal: null,
        stdout: out,
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "kill") {
      const name = argv[2] ?? "";
      const rec = state.containers.get(name);
      if (rec) rec.killed = true;
      return {
        exitCode: 0,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "rm") {
      const name = argv[argv.length - 1] ?? "";
      const rec = state.containers.get(name);
      if (rec) rec.removed = true;
      return {
        exitCode: 0,
        signal: null,
        stdout: `${name}\n`,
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
  };

  return { state, execRunner };
}

test("REQ-093: wall/container strictly enforces thermite-bcache-* isolation and rejects thermite-art-* and restricted targets", () => {
  const volName = buildCacheVolumeName("run_42", 2);
  assert.equal(isSafeBuildCacheVolumeName(volName), true);
  assert.match(volName, /^thermite-bcache-/);

  const baseSpec: ZoneSpec = {
    runId: "run_42",
    laneId: "lane_0",
    workspaceDir: "/var/tmp/ws",
    scratchDir: "/var/tmp/scratch",
    readOnlyMounts: [
      { kind: "volume", source: "thermite-art-ml-11112222", target: "/models/qwen" },
    ],
    cacheMounts: [
      { volumeName: volName, mountPath: "/cache/ccache" },
      { volumeName: buildCacheVolumeName("run_42", 2, "zig"), mountPath: "/cache/zig" },
    ],
    limits: { memoryMb: 2048, diskMb: 512 },
  };

  const runArgs = buildContainerArgs(baseSpec, ["make", "all"], {
    engine: "podman",
    image: "alpine:3.20",
    containerName: "thermite-cache-1",
  });
  assert.ok(runArgs.includes(`${volName}:/cache/ccache:rw`));
  assert.ok(runArgs.includes("thermite-art-ml-11112222:/models/qwen:ro"));

  const createArgs = buildContainerCreateArgs(baseSpec, {
    engine: "podman",
    image: "alpine:3.20",
    containerName: "thermite-cache-2",
  });
  assert.equal(createArgs[0], "create");
  assert.ok(createArgs.includes("--network=none"));
  assert.ok(createArgs.includes("--read-only"));
  assert.ok(createArgs.includes("--cap-drop=ALL"));
  assert.ok(createArgs.includes("--security-opt=no-new-privileges"));
  assert.ok(createArgs.includes(`${volName}:/cache/ccache:rw`));

  // Rejects shared :ro ML artifact volumes (thermite-art-*) and unsafe volume names
  for (const badVol of [
    "thermite-art-ml-11112222",
    "thermite-art-model",
    "other-volume",
    "thermite-bcache-UPPER",
    "thermite-bcache-foo..bar",
    "thermite-bcache-foo:bar",
    "thermite-bcache-",
  ]) {
    assert.throws(
      () => validateCacheMount({ volumeName: badVol, mountPath: "/cache/ccache" }),
      /Invalid container build-cache volume name/,
      `expected volume "${badVol}" to be rejected`,
    );
  }

  // Rejects forbidden mount targets (/workspace, /judge-hidden, /judge, /models, /etc, /, traversal)
  for (const badTarget of [
    "/",
    "/workspace",
    "/workspace/build",
    "/judge-hidden",
    "/judge-hidden/cache",
    "/judge/sub",
    "/models/override",
    "/etc/cache",
    "/cache/../workspace",
    "relative/cache",
    "/cache:rw",
  ]) {
    assert.throws(
      () => validateCacheMount({ volumeName: volName, mountPath: badTarget }),
      /Invalid container build-cache|Forbidden build-cache mount path/,
      `expected mountPath "${badTarget}" to be rejected`,
    );
  }

  // Rejects collision with custom readOnlyMounts target and duplicate cache mount paths
  assert.throws(
    () =>
      buildContainerArgs(
        {
          ...baseSpec,
          readOnlyMounts: [{ kind: "bind", source: "/srv/secret", target: "/opt/hidden" }],
          cacheMounts: [{ volumeName: volName, mountPath: "/opt/hidden/sub" }],
        },
        ["true"],
        { engine: "podman", image: "alpine:3.20", containerName: "c-col" },
      ),
    /conflicts with restricted mount/,
  );
  assert.throws(
    () =>
      buildContainerArgs(
        {
          ...baseSpec,
          cacheMounts: [
            { volumeName: volName, mountPath: "/cache/ccache" },
            {
              volumeName: buildCacheVolumeName("run_42", 2, "alt"),
              mountPath: "/cache/ccache/",
            },
          ],
        },
        ["true"],
        { engine: "podman", image: "alpine:3.20", containerName: "c-dup" },
      ),
    /Duplicate build-cache mount path/,
  );
});

test("REQ-093: non-container host wall isolates cacheMounts in per-zone scratch subdirs and never shares across runs/epochs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-host-bcache-"));
  try {
    const hostWall = createHostWallPlugin();
    const vol1 = buildCacheVolumeName("run-a", 0);
    const vol2 = buildCacheVolumeName("run-a", 1);

    // Rejects thermite-art-* even on host wall
    await assert.rejects(
      () =>
        hostWall.createZone({
          runId: "run-a",
          laneId: "lane-0",
          workspaceDir: path.join(dir, "ws-bad"),
          scratchDir: path.join(dir, "scr-bad"),
          cacheMounts: [{ volumeName: "thermite-art-ml-1234", mountPath: "/cache/ccache" }],
          limits: { memoryMb: 256, diskMb: 64 },
        }),
      /Invalid container build-cache volume name/,
    );

    const z1 = await hostWall.createZone({
      runId: "run-a",
      laneId: "lane-0",
      workspaceDir: path.join(dir, "ws1"),
      scratchDir: path.join(dir, "scr1"),
      cacheMounts: [{ volumeName: vol1, mountPath: "/cache/ccache" }],
      limits: { memoryMb: 256, diskMb: 64 },
    });
    const r1 = await z1.exec(
      [
        process.execPath,
        "-e",
        'const fs=require("node:fs"); const p=require("node:path"); fs.writeFileSync(p.join(process.env.CCACHE_DIR, "stamp.txt"), "epoch0"); console.log(process.env.CCACHE_DIR);',
      ],
      { env: { CCACHE_DIR: "/cache/ccache" } },
    );
    assert.equal(r1.exitCode, 0, r1.stderr);
    const dir1 = r1.stdout.trim();
    assert.notEqual(dir1, "/cache/ccache");
    assert.ok(
      dir1.startsWith(path.join(dir, "scr1")),
      `expected isolated scratch subdir, got ${dir1}`,
    );
    assert.equal(existsSync(path.join(dir1, "stamp.txt")), true);

    // Second zone (different epoch) gets a distinct isolated scratch dir (no shared state)
    const z2 = await hostWall.createZone({
      runId: "run-a",
      laneId: "lane-0",
      workspaceDir: path.join(dir, "ws2"),
      scratchDir: path.join(dir, "scr2"),
      cacheMounts: [{ volumeName: vol2, mountPath: "/cache/ccache" }],
      limits: { memoryMb: 256, diskMb: 64 },
    });
    const r2 = await z2.exec(
      [
        process.execPath,
        "-e",
        'const fs=require("node:fs"); const p=require("node:path"); console.log(JSON.stringify({ dir: process.env.CCACHE_DIR, leaked: fs.existsSync(p.join(process.env.CCACHE_DIR, "stamp.txt")) }));',
      ],
      { env: { CCACHE_DIR: "/cache/ccache" } },
    );
    assert.equal(r2.exitCode, 0, r2.stderr);
    const parsed2 = JSON.parse(r2.stdout) as { dir: string; leaked: boolean };
    assert.equal(parsed2.leaked, false);
    assert.notEqual(parsed2.dir, dir1);

    await z1.destroy();
    await z2.destroy();
    assert.equal(existsSync(dir1), false, "destroy() must wipe isolated host cache fallback");
    assert.equal(existsSync(parsed2.dir), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("REQ-093: single-container step reuse (1x create + Nx exec + unconditional rm -f) and cleanRoom: true strips all :rw cacheMounts", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-step-reuse-"));
  try {
    const workRoot = path.join(dir, "work");
    const mock = createMockOciEngine();
    const { bus, live } = createMemoryBus();
    const wall = createWallContainerPlugin({ engine: "podman", execRunner: mock.execRunner });
    const provisioner = createRuntimeProvisioner({
      workRoot,
      machineId: "m-reuse",
      engine: "podman",
      execRunner: mock.execRunner,
    });
    const worker = createRunnerWorker({
      machineId: "m-reuse",
      bus,
      wall,
      devicePlugins: [],
      runtimeProvisioner: provisioner,
      workRoot,
    });

    const bcacheVol = buildCacheVolumeName("run-reuse", 1, "default", "judge");
    const cacheMounts: WallCacheMount[] = [
      {
        volumeName: bcacheVol,
        mountPath: "/cache/ccache",
        labels: {
          "thermite.epoch": "1",
          "thermite.cache_domain": "judge",
          "thermite.kind": "spoofed_attempt",
        },
      },
    ];

    // 1. Multi-step warm-cache job reuses ONE container (create + start + 3x exec + rm -f)
    const r1 = await worker.processOne({
      job: {
        jobId: "job-reuse-1",
        runId: "run-reuse",
        laneId: "lane-0",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        cacheMounts,
        runtime: { buildCache: { enabled: true, env: { CCACHE_DIR: "/cache/ccache" } } },
        steps: [
          { id: "build", kind: "build", command: ["make", "-j4"] },
          { id: "check", kind: "check", command: ["ctest"] },
          { id: "goal_1", kind: "goal", command: ["./bench"] },
        ],
      },
      ack: async () => {},
    });
    assert.equal(r1.outcome, "ok", JSON.stringify(r1));
    assert.equal(r1.stepResults?.length, 3);
    assert.equal(
      mock.state.containers.size,
      1,
      "must create EXACTLY ONE container across all 3 steps",
    );
    const firstContainer = [...mock.state.containers.entries()][0];
    assert.ok(firstContainer);
    const [cName, cMeta] = firstContainer;
    assert.equal(cMeta.started, true);
    assert.equal(cMeta.removed, true, "must unconditionally rm -f container in finally");
    assert.ok(cMeta.createArgs.includes("--network=none"));
    assert.ok(cMeta.createArgs.includes("--read-only"));
    assert.ok(cMeta.createArgs.includes("--cap-drop=ALL"));
    assert.ok(cMeta.createArgs.includes("--security-opt=no-new-privileges"));
    assert.ok(cMeta.createArgs.includes(`${bcacheVol}:/cache/ccache:rw`));
    assert.ok(cMeta.createArgs.includes("CCACHE_DIR=/cache/ccache"));
    assert.ok(cMeta.createArgs.includes("THERMITE_BUILD_CACHE_DIR=/cache/ccache"));
    assert.ok(cMeta.createArgs.includes("ZIG_GLOBAL_CACHE_DIR=/cache/ccache/zig"));
    assert.ok(cMeta.createArgs.includes("ZIG_LOCAL_CACHE_DIR=/cache/ccache/zig-local"));
    assert.ok(cMeta.createArgs.includes("CUDA_CACHE_PATH=/cache/ccache/nv"));
    assert.ok(cMeta.createArgs.includes("CARGO_TARGET_DIR=/cache/ccache/cargo-target"));
    assert.ok(cMeta.createArgs.includes("PIP_CACHE_DIR=/cache/ccache/pip"));
    assert.ok(cMeta.createArgs.includes("UV_CACHE_DIR=/cache/ccache/uv"));
    assert.equal(mock.state.execCalls.length, 3);
    assert.ok(mock.state.execCalls.every((c) => c.containerName === cName));

    // Verify labeled OCI volume was created with authoritative thermite.kind=build_cache (spoof blocked)
    const volInfo = mock.state.volumes.get(bcacheVol);
    assert.ok(volInfo);
    assert.equal(volInfo.labels["thermite.managed"], "true");
    assert.equal(volInfo.labels["thermite.kind"], "build_cache");
    assert.equal(volInfo.labels["thermite.run_id"], "run-reuse");
    assert.equal(volInfo.labels["thermite.epoch"], "1");
    assert.equal(volInfo.labels["thermite.cache_domain"], "judge");
    assert.equal(volInfo.labels["thermite.lane"], "lane-0");

    // Verify executionRole stamped on RunnerLiveChunk
    const job1Chunks = live.filter((c) => c.jobId === "job-reuse-1");
    assert.ok(job1Chunks.length > 0);
    assert.ok(job1Chunks.every((c) => c.executionRole === "judge"));

    // 2. cleanRoom: true strips ALL :rw cacheMounts and buildCache env vars!
    const cleanVol = buildCacheVolumeName("run-reuse", 1, "clean-slot");
    const r2 = await worker.processOne({
      job: {
        jobId: "job-cleanroom-1",
        runId: "run-reuse",
        laneId: "lane-0",
        kind: "experiment",
        executionRole: "clean_room",
        cleanRoom: true,
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        cacheMounts: [{ volumeName: cleanVol, mountPath: "/cache/ccache" }],
        runtime: { buildCache: { enabled: true, env: { CCACHE_DIR: "/cache/ccache" } } },
        steps: [
          { id: "build", kind: "build", command: ["make", "clean", "all"] },
          { id: "goal_1", kind: "goal", command: ["./bench"] },
        ],
      },
      ack: async () => {},
    });
    assert.equal(r2.outcome, "ok");
    assert.equal(
      mock.state.volumes.has(cleanVol),
      false,
      "cleanRoom must never create build-cache volume",
    );
    const cleanContainer = [...mock.state.containers.values()][1];
    assert.ok(cleanContainer);
    assert.equal(
      cleanContainer.createArgs.some((a) => a.includes("thermite-bcache-")),
      false,
      "cleanRoom container MUST have ZERO :rw cacheMounts attached",
    );
    assert.equal(
      cleanContainer.createArgs.includes("CCACHE_DIR=/cache/ccache"),
      false,
      "cleanRoom must not inject buildCache env vars",
    );
    assert.equal(
      cleanContainer.createArgs.some(
        (a) =>
          a.startsWith("ZIG_GLOBAL_CACHE_DIR=") ||
          a.startsWith("CUDA_CACHE_PATH=") ||
          a.startsWith("THERMITE_BUILD_CACHE_DIR="),
      ),
      false,
      "cleanRoom must not inject default buildCache env vars",
    );
    assert.equal(cleanContainer.removed, true);

    // 2b. Explicit runtime.env overrides default buildCache env, while buildCache.env overrides both
    const rOverride = await worker.processOne({
      job: {
        jobId: "job-bcache-override",
        runId: "run-reuse",
        laneId: "lane-0",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        cacheMounts: [{ volumeName: bcacheVol, mountPath: "/var/cache/thermite" }],
        runtime: {
          env: {
            ZIG_GLOBAL_CACHE_DIR: "/custom/zig-env",
            CCACHE_DIR: "/custom/ccache-from-runtime-env",
          },
          buildCache: {
            enabled: true,
            env: { CCACHE_DIR: "/var/cache/thermite/custom-ccache" },
          },
        },
        steps: [{ id: "build", kind: "build", command: ["true"] }],
      },
      ack: async () => {},
    });
    assert.equal(rOverride.outcome, "ok");
    const overrideContainer = [...mock.state.containers.values()][2];
    assert.ok(overrideContainer);
    assert.ok(
      overrideContainer.createArgs.includes("ZIG_GLOBAL_CACHE_DIR=/custom/zig-env"),
      "explicit runtime.env must override default build-cache env",
    );
    assert.ok(
      overrideContainer.createArgs.includes("CCACHE_DIR=/var/cache/thermite/custom-ccache"),
      "explicit runtime.buildCache.env must override runtime.env and defaults",
    );
    assert.ok(
      overrideContainer.createArgs.includes("CUDA_CACHE_PATH=/var/cache/thermite/nv"),
      "non-overridden default build-cache env must still be injected",
    );

    // 3. Step timeout triggers kill AND unconditional rm -f in finally
    const timeoutMock = createMockOciEngine({ timeoutStepIndex: 1 });
    const timeoutWorker = createRunnerWorker({
      machineId: "m-timeout",
      bus: createMemoryBus().bus,
      wall: createWallContainerPlugin({ engine: "podman", execRunner: timeoutMock.execRunner }),
      devicePlugins: [],
      workRoot: path.join(dir, "work-to"),
    });
    const rTo = await timeoutWorker.processOne({
      job: {
        jobId: "job-step-timeout",
        runId: "run-to",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        steps: [
          { id: "build", kind: "build", command: ["make"] },
          { id: "goal_1", kind: "goal", command: ["sleep", "999"] },
          { id: "goal_2", kind: "goal", command: ["echo", "skip"] },
        ],
      },
      ack: async () => {},
    });
    assert.equal(rTo.outcome, "timeout");
    assert.equal(timeoutMock.state.containers.size, 1);
    const toRec = [...timeoutMock.state.containers.values()][0];
    assert.ok(toRec);
    assert.equal(toRec.killed, true, "timed-out step must kill step container");
    assert.equal(toRec.removed, true, "timed-out job must still rm -f step container in finally");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("REQ-093: build-cache LRU quota pruning and prune_cache scope='build_cache' (global & per-run) never touch thermite-art-* volumes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-bcache-prune-"));
  try {
    const mock = createMockOciEngine({ defaultVolumeSizeBytes: 600_000_000 }); // 0.6 GB each
    // Seed a shared ML artifact volume that MUST NEVER be touched by build_cache pruning!
    mock.state.volumes.set("thermite-art-ml-keepme01", {
      labels: { "thermite.managed": "true", "com.usethermite.artifact.provider": "ml" },
      sizeBytes: 9_000_000_000,
    });

    let clock = 1_700_000_000_000;
    const workRoot = path.join(dir, "work");
    const provisioner = createRuntimeProvisioner({
      workRoot,
      machineId: "m-prune",
      engine: "podman",
      execRunner: mock.execRunner,
      now: () => (clock += 1_000),
      policy: { maxBuildCacheGb: 1.5 }, // fits 2 x 0.6GB (1.2GB), 3rd (1.8GB) triggers LRU eviction of oldest!
    });

    const v1 = buildCacheVolumeName("run-1", 0);
    const v2 = buildCacheVolumeName("run-2", 0);
    const v3 = buildCacheVolumeName("run-2", 1);

    const prepareBuildCache = provisioner.prepareBuildCache;
    assert.ok(prepareBuildCache);
    const p1 = await prepareBuildCache({
      runId: "run-1",
      laneId: "lane-0",
      epoch: 0,
      cacheMounts: [{ volumeName: v1, mountPath: "/cache/a" }],
    });
    await p1.release();

    // Hold p2 active while preparing p3 -> oldest non-active v1 is evicted, active v2 is kept!
    const p2 = await prepareBuildCache({
      runId: "run-2",
      laneId: "lane-0",
      epoch: 0,
      cacheMounts: [{ volumeName: v2, mountPath: "/cache/a" }],
    });
    const p3 = await prepareBuildCache({
      runId: "run-2",
      laneId: "lane-0",
      epoch: 1,
      cacheMounts: [{ volumeName: v3, mountPath: "/cache/a" }],
    });
    assert.equal(
      mock.state.volumes.has(v1),
      false,
      "oldest inactive build-cache volume must be LRU-evicted",
    );
    assert.equal(mock.state.volumes.has(v2), true, "active build-cache volume must not be evicted");
    assert.equal(mock.state.volumes.has(v3), true);
    assert.equal(
      mock.state.volumes.has("thermite-art-ml-keepme01"),
      true,
      "artifact volume MUST remain untouched",
    );

    // Re-add a run-3 volume and verify per-run cleanup removes ONLY run-3
    const vRun3 = buildCacheVolumeName("run-3", 0);
    const pRun3 = await prepareBuildCache({
      runId: "run-3",
      laneId: "lane-0",
      epoch: 0,
      maxBuildCacheGb: 10,
      cacheMounts: [{ volumeName: vRun3, mountPath: "/cache/a" }],
    });
    await pRun3.release();
    await p2.release();
    await p3.release();

    const worker = createRunnerWorker({
      machineId: "m-prune",
      bus: createMemoryBus().bus,
      wall: createHostTestWallPlugin(),
      devicePlugins: [],
      runtimeProvisioner: provisioner,
      workRoot,
    });

    const perRunRes = await worker.processOne({
      job: {
        jobId: "job-prune-run3",
        runId: "run-3",
        kind: "prune_cache",
        pruneScope: "build_cache",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
      },
      ack: async () => {},
    });
    assert.equal(perRunRes.outcome, "ok");
    assert.equal(perRunRes.cacheReclaimedBytes, 600_000_000);
    assert.equal(mock.state.volumes.has(vRun3), false, "run-3 build cache must be removed");
    assert.equal(mock.state.volumes.has(v2), true, "run-2 build cache must survive run-3 prune");
    assert.equal(mock.state.volumes.has(v3), true);

    // Global build_cache pruneAll clears remaining build_cache volumes without touching thermite-art-*
    const allRes = await worker.processOne({
      job: {
        jobId: "job-prune-all-bcache",
        runId: "system",
        kind: "prune_cache",
        pruneScope: "build_cache",
        pruneAll: true,
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
      },
      ack: async () => {},
    });
    assert.equal(allRes.outcome, "ok");
    assert.equal(allRes.cacheReclaimedBytes, 1_200_000_000);
    assert.equal(mock.state.volumes.has(v2), false);
    assert.equal(mock.state.volumes.has(v3), false);
    assert.equal(mock.state.volumes.has("thermite-art-ml-keepme01"), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("REQ-093: narrowed Dockerfile contextTreeHash stays stable when unrelated source files change and respects .dockerignore", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-df-hash-"));
  try {
    await fs.mkdir(path.join(dir, "src"), { recursive: true });
    await fs.mkdir(path.join(dir, "cmake"), { recursive: true });
    await fs.mkdir(path.join(dir, "deps"), { recursive: true });
    await fs.writeFile(path.join(dir, "src", "kernel.cu"), "__global__ void k() {}\n", "utf8");
    await fs.writeFile(path.join(dir, "requirements.txt"), "numpy==2.0\n", "utf8");
    await fs.writeFile(path.join(dir, "cmake", "flags.cmake"), "set(OPT -O3)\n", "utf8");
    await fs.writeFile(path.join(dir, "deps", "wheel1.whl"), "whl-v1", "utf8");

    // 1. Parser extracts host COPY/ADD sources, skips --from=stage, heredocs, and remote URLs
    const parsed = parseDockerfileContextSources(
      [
        "FROM ubuntu:24.04 AS builder",
        "ARG REQ_FILE=requirements.txt",
        "COPY --chown=1000:1000 $REQ_FILE /app/",
        "COPY \\",
        "  cmake/ \\",
        "  deps/*.whl /opt/deps/",
        "COPY --from=builder /out/bin /usr/local/bin/app",
        "ADD https://example.com/archive.tar.gz /tmp/",
        "COPY <<EOF /etc/motd",
        "COPY . /should-be-ignored-inside-heredoc",
        "EOF",
      ].join("\n"),
    );
    assert.equal(parsed.hasWildcardRoot, false);
    assert.deepEqual(parsed.sources, ["requirements.txt", "cmake", "deps/*.whl"]);

    // 2. Explicit COPY/ADD: editing unrelated src/kernel.cu keeps hash identical; editing referenced input invalidates hash
    const dfTargeted = [
      "FROM ubuntu:24.04",
      "COPY requirements.txt /app/",
      "COPY cmake/ /app/cmake/",
      "COPY deps/*.whl /app/deps/",
      "RUN pip install -r /app/requirements.txt",
    ].join("\n");
    const h1 = await hashDockerfileContext(dir, dfTargeted);
    await fs.writeFile(
      path.join(dir, "src", "kernel.cu"),
      "__global__ void k() { /* edited */ }\n",
      "utf8",
    );
    const h2 = await hashDockerfileContext(dir, dfTargeted);
    assert.equal(
      h2,
      h1,
      "editing unrelated src/kernel.cu MUST NOT invalidate narrowed contextTreeHash",
    );

    await fs.writeFile(path.join(dir, "requirements.txt"), "numpy==2.1\n", "utf8");
    const h3 = await hashDockerfileContext(dir, dfTargeted);
    assert.notEqual(h3, h1, "editing COPY-referenced requirements.txt MUST invalidate hash");

    await fs.writeFile(path.join(dir, "deps", "wheel1.whl"), "whl-v2", "utf8");
    const h4 = await hashDockerfileContext(dir, dfTargeted);
    assert.notEqual(h4, h3, "editing glob-matched deps/*.whl MUST invalidate hash");

    // 3. No host COPY/ADD at all: editing any repo file keeps hash constant
    const dfNoCopy = "FROM nvidia/cuda:12.6-devel-ubuntu24.04\nRUN apt-get update\n";
    const nc1 = await hashDockerfileContext(dir, dfNoCopy);
    await fs.writeFile(path.join(dir, "src", "kernel.cu"), "completely rewritten\n", "utf8");
    const nc2 = await hashDockerfileContext(dir, dfNoCopy);
    assert.equal(nc2, nc1);

    // 4. COPY . /app WITHOUT .dockerignore falls back conservatively -> src edits invalidate hash
    const dfWildcard = "FROM ubuntu:24.04\nCOPY . /app\n";
    const w1 = await hashDockerfileContext(dir, dfWildcard);
    await fs.writeFile(path.join(dir, "src", "kernel.cu"), "wildcard edit 1\n", "utf8");
    const w2 = await hashDockerfileContext(dir, dfWildcard);
    assert.notEqual(w2, w1, "unbounded COPY . without .dockerignore must fall back conservatively");

    // 5. COPY . /app WITH .dockerignore (including negation): ignored src/ edits keep hash stable; negated/unignored edits invalidate
    const igRules = parseDockerignore("src/\n*.tmp\n!src/keep.h\n");
    assert.equal(igRules("src/kernel.cu"), true);
    assert.equal(igRules("src/keep.h"), false);
    assert.equal(igRules("requirements.txt"), false);

    await fs.writeFile(path.join(dir, ".dockerignore"), "src/\n!src/keep.h\n", "utf8");
    await fs.writeFile(path.join(dir, "src", "keep.h"), "#define KEEP 1\n", "utf8");
    const wi1 = await hashDockerfileContext(dir, dfWildcard);
    await fs.writeFile(path.join(dir, "src", "kernel.cu"), "ignored edit under src/\n", "utf8");
    const wi2 = await hashDockerfileContext(dir, dfWildcard);
    assert.equal(wi2, wi1, ".dockerignore-excluded src/kernel.cu edit must keep hash stable");

    await fs.writeFile(path.join(dir, "src", "keep.h"), "#define KEEP 2\n", "utf8");
    const wi3 = await hashDockerfileContext(dir, dfWildcard);
    assert.notEqual(wi3, wi1, "negated !src/keep.h edit must invalidate hash");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("REQ-095: worker_preview refuses hiddenRepo/hiddenMounts, while judge/clean_room fetch hiddenRepo via GIT_CONFIG_COUNT, mount :ro, stamp executionRole, and clean up in finally", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-hidden-role-"));
  let server: http.Server | null = null;
  try {
    // 1. Create a real bare hidden git repo served over local Smart HTTP requiring Bearer token
    const srcRepo = path.join(dir, "hidden-src");
    const bareRepo = path.join(dir, "hidden.git");
    await fs.mkdir(srcRepo, { recursive: true });
    await execFileAsync("git", ["init", "-q"], { cwd: srcRepo });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: srcRepo });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: srcRepo });
    await fs.writeFile(path.join(srcRepo, "secret_eval.txt"), "HIDDEN_BENCH_SENTINEL_42\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: srcRepo });
    await execFileAsync("git", ["commit", "-q", "-m", "hidden suite"], { cwd: srcRepo });
    const hiddenSha = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: srcRepo })
    ).stdout.trim();
    await execFileAsync("git", ["clone", "-q", "--bare", srcRepo, bareRepo]);
    await execFileAsync("git", ["--git-dir", bareRepo, "update-server-info"]);

    const seenAuthHeaders: string[] = [];
    const expectedToken = "thm_hidden_secret_tok_98765";
    server = http.createServer((req, res) => {
      const auth = req.headers.authorization ?? "";
      seenAuthHeaders.push(auth);
      if (auth !== `Bearer ${expectedToken}`) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const rel = reqUrl.pathname.replace(/^\/git\/hidden\.git\//, "");
      if (rel === "info/refs" && reqUrl.searchParams.get("service") === "git-upload-pack") {
        void execFileAsync(
          "git",
          ["upload-pack", "--stateless-rpc", "--advertise-refs", bareRepo],
          {
            encoding: "buffer" as never,
          },
        ).then(({ stdout }) => {
          const pkt = "# service=git-upload-pack\n";
          const header = `${(pkt.length + 4).toString(16).padStart(4, "0")}${pkt}0000`;
          res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
          res.end(Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(stdout)]));
        });
        return;
      }
      if (rel === "git-upload-pack" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (d: Buffer) => chunks.push(d));
        req.on("end", () => {
          const child = execFile(
            "git",
            ["upload-pack", "--stateless-rpc", bareRepo],
            {
              encoding: "buffer" as never,
              maxBuffer: 10 * 1024 * 1024,
            },
            (err, stdout) => {
              if (err) {
                res.writeHead(500);
                res.end(String(err));
                return;
              }
              res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
              res.end(stdout);
            },
          );
          child.stdin?.end(Buffer.concat(chunks));
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    const srv = server;
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const hiddenRepoUrl = `http://127.0.0.1:${port}/git/hidden.git`;

    const { bus, live } = createMemoryBus();
    const seenSpecs: ZoneSpec[] = [];
    const baseWall = createHostTestWallPlugin();
    const spyWall = {
      ...baseWall,
      async createZone(spec: ZoneSpec) {
        seenSpecs.push(spec);
        return baseWall.createZone(spec);
      },
    };
    const hiddenArtifactDir = path.join(dir, "hidden-bundle-asset");
    await fs.mkdir(hiddenArtifactDir, { recursive: true });
    await fs.writeFile(path.join(hiddenArtifactDir, "eval.bin"), "BUNDLE_OK\n", "utf8");

    // 1b. Default host wall (boundary="app", allowHostHiddenInputs unset/false) MUST REFUSE hidden inputs!
    const defaultHostWorker = createRunnerWorker({
      machineId: "m-hidden-default-host",
      bus,
      wall: spyWall,
      devicePlugins: [],
      workRoot: path.join(dir, "work-default-host"),
    });
    const defaultHostRefused = await defaultHostWorker.processOne({
      job: {
        jobId: "job-host-default-refuse",
        runId: "run-hid",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        hiddenRepo: { repoUrl: hiddenRepoUrl, commitRef: hiddenSha, jobToken: expectedToken },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(defaultHostRefused.outcome, "invalid");
    assert.equal(defaultHostRefused.errorCode, "FORBIDDEN");
    assert.match(defaultHostRefused.error ?? "", /allowHostHiddenInputs/);
    assert.equal(seenSpecs.length, 0);
    assert.equal(seenAuthHeaders.length, 0);

    // Explicit runner-local allowHostHiddenInputs: true permits hiddenRepo + logical hiddenArtifactMounts
    const worker = createRunnerWorker({
      machineId: "m-hidden-1",
      bus,
      wall: spyWall,
      devicePlugins: [],
      runtimePolicy: {
        allowHostHiddenInputs: true,
        artifacts: { "hidden/bundle": hiddenArtifactDir },
      },
      workRoot: path.join(dir, "work"),
    });

    // 2. worker_preview MUST REFUSE hiddenRepo and hiddenMounts with FORBIDDEN (zero fetch, zero zone!)
    const prevRefuseRepo = await worker.processOne({
      job: {
        jobId: "job-prev-refuse-repo",
        runId: "run-hid",
        kind: "worker_preview",
        executionRole: "worker_preview",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        hiddenRepo: { repoUrl: hiddenRepoUrl, commitRef: hiddenSha, jobToken: expectedToken },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(prevRefuseRepo.outcome, "invalid");
    assert.equal(prevRefuseRepo.errorCode, "FORBIDDEN");
    assert.match(prevRefuseRepo.error ?? "", /FORBIDDEN: hiddenRepo and hiddenMounts/);
    assert.equal(seenSpecs.length, 0);
    assert.equal(seenAuthHeaders.length, 0, "must never fetch hiddenRepo for worker_preview");

    const prevRefuseMount = await worker.processOne({
      job: {
        jobId: "job-prev-refuse-mount",
        runId: "run-hid",
        kind: "experiment",
        executionRole: "worker_preview",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        hiddenMounts: [
          { kind: "volume", source: "thermite-art-hidden-1", target: "/judge-hidden/bundle" },
        ],
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(prevRefuseMount.outcome, "invalid");
    assert.equal(prevRefuseMount.errorCode, "FORBIDDEN");
    assert.equal(seenSpecs.length, 0);

    // Unset executionRole also fails closed on hiddenRepo
    const unsetRefuse = await worker.processOne({
      job: {
        jobId: "job-unset-refuse",
        runId: "run-hid",
        kind: "experiment",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        hiddenRepo: { repoUrl: hiddenRepoUrl, commitRef: hiddenSha, jobToken: expectedToken },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(unsetRefuse.outcome, "invalid");
    assert.equal(unsetRefuse.errorCode, "FORBIDDEN");

    // 3. worker_preview without hidden inputs succeeds and stamps executionRole="worker_preview" on live chunks
    const prevOk = await worker.processOne({
      job: {
        jobId: "job-prev-ok",
        runId: "run-hid",
        kind: "worker_preview",
        executionRole: "worker_preview",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        command: [process.execPath, "-e", 'console.log("preview-ok")'],
      },
      ack: async () => {},
    });
    assert.equal(prevOk.outcome, "ok");
    const prevChunks = live.filter((c) => c.jobId === "job-prev-ok");
    assert.ok(prevChunks.length >= 1);
    assert.ok(prevChunks.every((c) => c.executionRole === "worker_preview"));

    // 4. Judge job refuses raw kind="bind" hiddenMounts, while logical hiddenArtifactMounts + hiddenRepo succeed and clean up!
    const rawBindRefused = await worker.processOne({
      job: {
        jobId: "job-judge-raw-bind-refused",
        runId: "run-hid",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        hiddenMounts: [{ kind: "bind", source: "/etc/shadow", target: "/judge-hidden/leak" }],
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(rawBindRefused.outcome, "invalid");
    assert.equal(rawBindRefused.errorCode, "FORBIDDEN");
    assert.match(rawBindRefused.error ?? "", /raw host bind hiddenMounts/i);

    const judgeRes = await worker.processOne({
      job: {
        jobId: "job-judge-hidden-ok",
        runId: "run-hid",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        hiddenRepo: { repoUrl: hiddenRepoUrl, commitRef: hiddenSha, jobToken: expectedToken },
        runtime: {
          hiddenArtifactMounts: [{ artifact: "hidden/bundle", target: "/data/hidden-bundle" }],
        },
        command: [
          process.execPath,
          "-e",
          'const fs=require("node:fs"); const p=require("node:path"); console.log(fs.readFileSync(p.join(process.env.THERMITE_HIDDEN_DIR, "secret_eval.txt"), "utf8").trim());',
        ],
      },
      ack: async () => {},
    });
    assert.equal(judgeRes.outcome, "ok", JSON.stringify(judgeRes));
    assert.ok(seenAuthHeaders.length >= 1);
    assert.ok(seenAuthHeaders.every((h) => h === `Bearer ${expectedToken}`));

    const judgeSpec = seenSpecs[seenSpecs.length - 1];
    assert.ok(judgeSpec);
    const hiddenRepoMount = judgeSpec.readOnlyMounts?.find(
      (m) => typeof m !== "string" && m.target === "/judge-hidden",
    );
    assert.ok(hiddenRepoMount && typeof hiddenRepoMount !== "string");
    assert.equal(hiddenRepoMount.kind, "bind");
    assert.notEqual(
      hiddenRepoMount.source,
      judgeSpec.workspaceDir,
      "hidden repo MUST live in a separate directory outside workspaceDir",
    );
    assert.equal(
      existsSync(hiddenRepoMount.source),
      false,
      "hidden repo directory MUST be deleted unconditionally in finally",
    );
    const realHiddenArtifactDir = await fs.realpath(hiddenArtifactDir);
    assert.ok(
      judgeSpec.readOnlyMounts?.some(
        (m) =>
          typeof m !== "string" &&
          m.source === realHiddenArtifactDir &&
          m.target === "/data/hidden-bundle",
      ),
    );
    const judgeChunks = live.filter((c) => c.jobId === "job-judge-hidden-ok");
    assert.ok(judgeChunks.some((c) => c.data.includes("HIDDEN_BENCH_SENTINEL_42")));
    assert.ok(judgeChunks.every((c) => c.executionRole === "judge"));
  } finally {
    const activeServer = server;
    if (activeServer) await new Promise<void>((resolve) => activeServer.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("A4a: shared per-(runId, judgeEpoch) build cache sanitizes names, serializes concurrent multi-lane access, protects active refs from pruning, rejects cross-run labels, and strips cleanRoom mounts", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-a4a-shared-bcache-"));
  try {
    // 1. Naming: partitioned by (runId, judgeEpoch, domain, slot), isolated across runs/epochs/domains/slots
    const sharedVol = buildCacheVolumeName("run-shared", 2, "default", "judge");
    const workerVol = buildCacheVolumeName("run-shared", 2, "default", "worker");
    const sameVolAgain = buildCacheVolumeName("run-shared", 2, "default", "judge");
    const otherRunVol = buildCacheVolumeName("run-other", 2, "default", "judge");
    const otherEpochVol = buildCacheVolumeName("run-shared", 3, "default", "judge");
    const otherSlotVol = buildCacheVolumeName("run-shared", 2, "p1", "judge");
    assert.equal(sharedVol, sameVolAgain);
    assert.notEqual(sharedVol, workerVol);
    assert.notEqual(sharedVol, otherRunVol);
    assert.notEqual(sharedVol, otherEpochVol);
    assert.notEqual(sharedVol, otherSlotVol);
    for (const [rid, ep] of [
      ["run..evil/../../escape", 0],
      ["RUN WITH SPACES & CAPS", "1..2"],
      ["...", "..."],
      [`${"r".repeat(120)}`, 99],
    ] as const) {
      const sanitized = buildCacheVolumeName(rid, ep);
      assert.equal(
        isSafeBuildCacheVolumeName(sanitized),
        true,
        `expected safe build-cache name for (${rid}, ${String(ep)}), got ${sanitized}`,
      );
      assert.equal(sanitized.includes(".."), false);
    }

    // 2. Concurrent multi-lane sharing on one runner:
    //    - serializes overlapping volume create for the same shared volume
    //    - preserves thermite.scope=run_epoch and thermite.lane=shared labels
    //    - ref-counts activeRefs so prune_cache skips shared volume while 1 of 2 lanes is still running
    //    - keeps build-cache.json intact under concurrent prepare/release across runs
    const workRoot = path.join(dir, "work");
    const baseMock = createMockOciEngine({ defaultVolumeSizeBytes: 500_000_000 });
    const volCreateActive = new Map<string, number>();
    const volCreatePeak = new Map<string, number>();
    let releaseLane2Exec!: () => void;
    const lane2ExecGate = new Promise<void>((r) => {
      releaseLane2Exec = r;
    });
    let notifyLane2Entered!: () => void;
    const lane2Entered = new Promise<void>((r) => {
      notifyLane2Entered = r;
    });

    const racingExec: ContainerExecRunner = async (argv, execOpts) => {
      if (argv[0] === "podman" && argv[1] === "volume" && argv[2] === "create") {
        const volName = argv[argv.length - 1] ?? "";
        const cur = (volCreateActive.get(volName) ?? 0) + 1;
        volCreateActive.set(volName, cur);
        volCreatePeak.set(volName, Math.max(volCreatePeak.get(volName) ?? 0, cur));
        await new Promise((r) => setTimeout(r, 35));
        try {
          return await baseMock.execRunner(argv, execOpts);
        } finally {
          volCreateActive.set(volName, (volCreateActive.get(volName) ?? 1) - 1);
        }
      }
      if (argv[0] === "podman" && argv[1] === "exec" && argv.includes("hold-lane-2")) {
        notifyLane2Entered();
        await lane2ExecGate;
      }
      return baseMock.execRunner(argv, execOpts);
    };

    const wall = createWallContainerPlugin({ engine: "podman", execRunner: racingExec });
    const provisioner = createRuntimeProvisioner({
      workRoot,
      machineId: "m-a4a",
      engine: "podman",
      execRunner: racingExec,
      policy: { maxBuildCacheGb: 20 },
    });
    const worker = createRunnerWorker({
      machineId: "m-a4a",
      bus: createMemoryBus().bus,
      wall,
      devicePlugins: [],
      runtimeProvisioner: provisioner,
      workRoot,
    });

    const sharedMount: WallCacheMount = {
      volumeName: sharedVol,
      mountPath: "/var/cache/thermite",
      readOnly: false,
      labels: {
        "thermite.managed": "true",
        "thermite.kind": "build_cache",
        "thermite.run_id": "run-shared",
        "thermite.epoch": "2",
        "thermite.scope": "run_epoch",
        "thermite.cache_domain": "judge",
      },
    };
    const workerMount: WallCacheMount = {
      volumeName: workerVol,
      mountPath: "/var/cache/thermite",
      readOnly: false,
      labels: {
        "thermite.managed": "true",
        "thermite.kind": "build_cache",
        "thermite.run_id": "run-shared",
        "thermite.epoch": "2",
        "thermite.scope": "run_epoch",
        "thermite.cache_domain": "worker",
      },
    };
    const otherRunMount: WallCacheMount = {
      volumeName: otherRunVol,
      mountPath: "/var/cache/thermite",
      readOnly: false,
      labels: {
        "thermite.managed": "true",
        "thermite.kind": "build_cache",
        "thermite.run_id": "run-other",
        "thermite.epoch": "2",
        "thermite.scope": "run_epoch",
        "thermite.cache_domain": "judge",
      },
    };

    const workerPreviewRes = await worker.processOne({
      job: {
        jobId: "job-worker-domain",
        runId: "run-shared",
        laneId: "lane-w",
        kind: "worker_preview",
        executionRole: "worker_preview",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        cacheMounts: [workerMount],
        runtime: { buildCache: { enabled: true } },
        steps: [{ id: "build", kind: "build", command: ["echo", "worker"] }],
      },
      ack: async () => {},
    });
    assert.equal(workerPreviewRes.outcome, "ok", JSON.stringify(workerPreviewRes));
    assert.equal(baseMock.state.volumes.get(workerVol)?.labels["thermite.cache_domain"], "worker");

    const lane1Promise = worker.processOne({
      job: {
        jobId: "job-shared-l1",
        runId: "run-shared",
        laneId: "lane-1",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        cacheMounts: [sharedMount],
        runtime: { buildCache: { enabled: true } },
        steps: [{ id: "build", kind: "build", command: ["echo", "lane-1"] }],
      },
      ack: async () => {},
    });
    const lane2Promise = worker.processOne({
      job: {
        jobId: "job-shared-l2",
        runId: "run-shared",
        laneId: "lane-2",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        cacheMounts: [sharedMount],
        runtime: { buildCache: { enabled: true } },
        steps: [{ id: "build", kind: "build", command: ["echo", "hold-lane-2"] }],
      },
      ack: async () => {},
    });
    const otherRunPromise = worker.processOne({
      job: {
        jobId: "job-other-run",
        runId: "run-other",
        laneId: "lane-1",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        cacheMounts: [otherRunMount],
        runtime: { buildCache: { enabled: true } },
        steps: [{ id: "build", kind: "build", command: ["echo", "other-run"] }],
      },
      ack: async () => {},
    });

    const [r1, rOther] = await Promise.all([lane1Promise, otherRunPromise]);
    assert.equal(r1.outcome, "ok", JSON.stringify(r1));
    assert.equal(rOther.outcome, "ok", JSON.stringify(rOther));
    await lane2Entered;

    // While lane-1 has finished and lane-2 is still running, prune_cache MUST skip the shared volume!
    const midPrune = await provisioner.pruneCache({ scope: "build_cache", runId: "run-shared" });
    assert.ok(
      midPrune.skippedActiveRefs?.includes(sharedVol),
      `expected shared volume to be protected while lane-2 is active: ${JSON.stringify(midPrune)}`,
    );
    assert.equal(baseMock.state.volumes.has(sharedVol), true);

    releaseLane2Exec();
    const r2 = await lane2Promise;
    assert.equal(r2.outcome, "ok", JSON.stringify(r2));

    // Per-volume volume create must never overlap concurrently
    assert.equal(
      volCreatePeak.get(sharedVol),
      1,
      `concurrent volume create calls for ${sharedVol} must serialize (peak=${String(volCreatePeak.get(sharedVol))})`,
    );

    // Both lane-1 and lane-2 containers mounted the exact same shared volume and preserved shared label
    const sharedContainers = [...baseMock.state.containers.values()].filter((c) =>
      c.createArgs.includes(`${sharedVol}:/var/cache/thermite:rw`),
    );
    assert.equal(sharedContainers.length, 2, "both lanes must mount the shared run+epoch volume");
    const volMeta = baseMock.state.volumes.get(sharedVol);
    assert.ok(volMeta);
    assert.equal(volMeta.labels["thermite.run_id"], "run-shared");
    assert.equal(volMeta.labels["thermite.epoch"], "2");
    assert.equal(volMeta.labels["thermite.scope"], "run_epoch");
    assert.equal(volMeta.labels["thermite.cache_domain"], "judge");
    assert.equal(volMeta.labels["thermite.lane"], undefined);

    // build-cache.json preserved BOTH concurrent runs without lost updates
    const cacheJson = JSON.parse(
      await fs.readFile(path.join(workRoot, "build-cache.json"), "utf8"),
    ) as { entries: Record<string, { runId?: string; laneId?: string }> };
    assert.equal(cacheJson.entries[sharedVol]?.runId, "run-shared");
    assert.equal(cacheJson.entries[otherRunVol]?.runId, "run-other");

    // 3. Cross-run build-cache label mismatch MUST fail closed
    const crossRunRes = await worker.processOne({
      job: {
        jobId: "job-cross-run-bad",
        runId: "run-shared",
        laneId: "lane-1",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        cacheMounts: [otherRunMount],
        steps: [{ id: "build", kind: "build", command: ["echo", "should-not-run"] }],
      },
      ack: async () => {},
    });
    assert.equal(crossRunRes.outcome, "crash_infra");
    assert.match(crossRunRes.error ?? "", /cross-run|run_id/i);

    // 4. Clean-room job on the SAME (runId, judgeEpoch) MUST NOT attach the warm shared volume
    const containersBeforeClean = baseMock.state.containers.size;
    const cleanRes = await worker.processOne({
      job: {
        jobId: "job-clean-shared",
        runId: "run-shared",
        laneId: "lane-1",
        kind: "experiment",
        executionRole: "clean_room",
        cleanRoom: true,
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        cacheMounts: [sharedMount],
        runtime: { buildCache: { enabled: true } },
        steps: [{ id: "build", kind: "build", command: ["echo", "clean"] }],
      },
      ack: async () => {},
    });
    assert.equal(cleanRes.outcome, "ok");
    const cleanContainer = [...baseMock.state.containers.values()][containersBeforeClean];
    assert.ok(cleanContainer);
    assert.equal(
      cleanContainer.createArgs.some((a) => a.includes("thermite-bcache-")),
      false,
      "clean_room must never attach shared warm build cache volume",
    );
    assert.equal(
      cleanContainer.createArgs.some((a) => a.startsWith("THERMITE_BUILD_CACHE_DIR=")),
      false,
    );

    // 5. Once all lanes have exited, per-run prune removes sharedVol without touching otherRunVol
    const finalPrune = await provisioner.pruneCache({ scope: "build_cache", runId: "run-shared" });
    assert.ok(finalPrune.prunedRefs.includes(sharedVol));
    assert.equal(baseMock.state.volumes.has(sharedVol), false);
    assert.equal(baseMock.state.volumes.has(otherRunVol), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("hill_climb measure judge leg mounts hiddenRepo at /judge-hidden, exports THERMITE_HIDDEN_DIR, and preserves negative diff metrics while worker_preview fails closed", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-hc-hidden-measure-"));
  let server: http.Server | null = null;
  try {
    const srcRepo = path.join(dir, "hidden-src");
    const bareRepo = path.join(dir, "hidden.git");
    await fs.mkdir(srcRepo, { recursive: true });
    await execFileAsync("git", ["init", "-q"], { cwd: srcRepo });
    await execFileAsync("git", ["config", "user.name", "Test"], { cwd: srcRepo });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: srcRepo });
    await fs.writeFile(path.join(srcRepo, "hidden_metric.json"), '{"offset":-3.25}\n', "utf8");
    await execFileAsync("git", ["add", "."], { cwd: srcRepo });
    await execFileAsync("git", ["commit", "-q", "-m", "hidden fixture"], { cwd: srcRepo });
    const hiddenSha = (
      await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: srcRepo })
    ).stdout.trim();
    await execFileAsync("git", ["clone", "-q", "--bare", srcRepo, bareRepo]);
    await execFileAsync("git", ["--git-dir", bareRepo, "update-server-info"]);

    const expectedToken = "thm_hc_hidden_tok_12345";
    server = http.createServer((req, res) => {
      if ((req.headers.authorization ?? "") !== `Bearer ${expectedToken}`) {
        res.writeHead(401);
        res.end("unauthorized");
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const rel = reqUrl.pathname.replace(/^\/git\/hidden\.git\//, "");
      if (rel === "info/refs" && reqUrl.searchParams.get("service") === "git-upload-pack") {
        void execFileAsync(
          "git",
          ["upload-pack", "--stateless-rpc", "--advertise-refs", bareRepo],
          { encoding: "buffer" as never },
        ).then(({ stdout }) => {
          const pkt = "# service=git-upload-pack\n";
          const header = `${(pkt.length + 4).toString(16).padStart(4, "0")}${pkt}0000`;
          res.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
          res.end(Buffer.concat([Buffer.from(header, "utf8"), Buffer.from(stdout)]));
        });
        return;
      }
      if (rel === "git-upload-pack" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (d: Buffer) => chunks.push(d));
        req.on("end", () => {
          const child = execFile(
            "git",
            ["upload-pack", "--stateless-rpc", bareRepo],
            { encoding: "buffer" as never, maxBuffer: 10 * 1024 * 1024 },
            (err, stdout) => {
              if (err) {
                res.writeHead(500);
                res.end(String(err));
                return;
              }
              res.writeHead(200, { "content-type": "application/x-git-upload-pack-result" });
              res.end(stdout);
            },
          );
          child.stdin?.end(Buffer.concat(chunks));
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    const srv = server;
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    const hiddenRepoUrl = `http://127.0.0.1:${port}/git/hidden.git`;

    const { bus } = createMemoryBus();
    const seenSpecs: ZoneSpec[] = [];
    const baseWall = createHostTestWallPlugin();
    const spyWall = {
      ...baseWall,
      async createZone(spec: ZoneSpec) {
        seenSpecs.push(spec);
        return baseWall.createZone(spec);
      },
    };
    const worker = createRunnerWorker({
      machineId: "m-hc-hidden",
      bus,
      wall: spyWall,
      devicePlugins: [],
      runtimePolicy: { allowHostHiddenInputs: true },
      workRoot: path.join(dir, "work"),
    });

    // 1. worker_preview with hiddenRepo fails closed with FORBIDDEN
    const previewDenied = await worker.processOne({
      job: {
        jobId: "job-hc-prev-denied",
        runId: "run-hc-hid",
        kind: "worker_preview",
        executionRole: "worker_preview",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        hiddenRepo: { repoUrl: hiddenRepoUrl, commitRef: hiddenSha, jobToken: expectedToken },
        command: ["true"],
      },
      ack: async () => {},
    });
    assert.equal(previewDenied.outcome, "invalid");
    assert.equal(previewDenied.errorCode, "FORBIDDEN");
    assert.equal(seenSpecs.length, 0);

    // 2. hill_climb judge measure leg mounts hiddenRepo at /judge-hidden, sets THERMITE_HIDDEN_DIR, and parses negative score
    const measureRes = await worker.processOne({
      job: {
        jobId: "job-hc-judge-measure",
        runId: "run-hc-hid",
        kind: "measure",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 20_000,
        hiddenRepo: { repoUrl: hiddenRepoUrl, commitRef: hiddenSha, jobToken: expectedToken },
        command: [
          process.execPath,
          "-e",
          'const fs=require("node:fs"); const p=require("node:path"); const cfg=JSON.parse(fs.readFileSync(p.join(process.env.THERMITE_HIDDEN_DIR, "hidden_metric.json"), "utf8")); console.log(JSON.stringify({ quality: cfg.offset }));',
        ],
      },
      ack: async () => {},
    });
    assert.equal(measureRes.outcome, "ok", JSON.stringify(measureRes));
    assert.equal(measureRes.metrics?.primary, -3.25);
    assert.equal(measureRes.metrics?.extra?.quality, -3.25);
    assert.ok(
      seenSpecs[0]?.readOnlyMounts?.some(
        (m) => typeof m !== "string" && m.kind === "bind" && m.target === "/judge-hidden",
      ),
    );
  } finally {
    const activeServer = server;
    if (activeServer) await new Promise<void>((resolve) => activeServer.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});
