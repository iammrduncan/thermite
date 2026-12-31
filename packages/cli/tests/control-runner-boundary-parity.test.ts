import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  type CampaignManifest,
  type MachineState,
  parseCampaignYaml,
  SAFE_BUILD_CACHE_VOLUME_RE,
} from "@thermite/core";
import type { RuntimeArtifactProvider } from "@thermite/core/plugin";
import {
  buildCacheVolumeName,
  type ContainerExecRunner,
  createRunnerWorker,
  createRuntimeProvisioner,
  createWallContainerPlugin,
  type RunnerBus,
  type RunnerJobDispatch,
} from "@thermite/runner";
import {
  buildCacheVolumeNameForEpoch,
  buildJobCacheMounts,
  buildJobSecurityEnvelope,
} from "../../control/src/runtime.ts";

const memBus = (): RunnerBus => ({
  transport: "memory",
  pullJob: async () => null,
  publishJobResult: async () => {},
  publishLive: async () => {},
  publishHeartbeat: async () => {},
  subscribeCancel: async () => ({ unsubscribe() {} }),
  close: async () => {},
});

const okRes = (stdout = "", exitCode = 0, stderr = "") => ({
  exitCode,
  signal: null,
  stdout,
  stderr,
  timedOut: false,
  cancelled: false,
});

function createParityOciMock(initialImages: Record<string, string> = {}) {
  const volumes = new Map<string, Record<string, string>>();
  const images = new Map<string, string>(Object.entries(initialImages));
  const calls: string[][] = [];
  const containers: string[][] = [];

  const execRunner: ContainerExecRunner = async (argv) => {
    calls.push([...argv]);
    const [bin, sub, sub2] = argv;
    if (bin !== "podman" && bin !== "docker") return okRes("", 127, "not found");
    if (sub === "info") return okRes(`${bin} info ok\n`);
    if (sub === "volume" && sub2 === "create") {
      const name = argv[argv.length - 1] ?? "";
      if (!volumes.has(name)) {
        const labels: Record<string, string> = {};
        for (let i = 0; i < argv.length; i += 1) {
          const kv = argv[i] === "--label" ? argv[i + 1] : undefined;
          const eq = kv ? kv.indexOf("=") : -1;
          if (kv && eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        volumes.set(name, labels);
      }
      return okRes(`${name}\n`);
    }
    if (sub === "volume" && sub2 === "inspect") {
      const rows = argv
        .slice(3)
        .map((n) =>
          volumes.has(n) ? { Name: n, Labels: volumes.get(n), UsageData: { Size: 1024 } } : null,
        )
        .filter(Boolean);
      return rows.length > 0 ? okRes(JSON.stringify(rows)) : okRes("[]", 1, "no such volume");
    }
    if (sub === "image" && sub2 === "inspect") {
      const ref = argv[argv.length - 1] ?? "";
      const id = images.get(ref);
      return id ? okRes(`${id}|1024|\n`) : okRes("", 125, `image ${ref} not known`);
    }
    if (sub === "create" || sub === "run") {
      containers.push([...argv]);
      return okRes("ok\n");
    }
    return okRes();
  };

  return { volumes, images, calls, containers, execRunner };
}

test("Control <-> Runner cross-package parity: cache volumeName byte-for-byte, hiddenArtifactMounts on-demand staging, stripCache, and RUNTIME_PREPARE_REQUIRED", async () => {
  // 1. Byte-for-byte cache volumeName parity across Control and Runner for all domains & edge-case inputs
  const cases: ReadonlyArray<readonly [string, number | string, string]> = [
    ["run_alpha_1", 1, "default"],
    ["run-with-dots..and/slashes", 7, "ccache-slot"],
    ["r".repeat(64), "epoch-999999999999", "very-long-slot-name"],
    ["UPPER_Case_Run", 0, "cargo"],
  ];
  for (const [runId, epoch, slot] of cases) {
    const ctrlW = buildCacheVolumeNameForEpoch(runId, epoch, slot, "w");
    const runW = buildCacheVolumeName(runId, epoch, slot, "worker");
    const ctrlJ = buildCacheVolumeNameForEpoch(runId, epoch, slot, "j");
    const runJ = buildCacheVolumeName(runId, epoch, slot, "judge");
    assert.equal(ctrlW, runW, `worker volumeName mismatch for ${runId}/${epoch}/${slot}`);
    assert.equal(ctrlJ, runJ, `judge volumeName mismatch for ${runId}/${epoch}/${slot}`);
    assert.notEqual(ctrlW, ctrlJ);
    assert.match(ctrlW, SAFE_BUILD_CACHE_VOLUME_RE);
    assert.match(ctrlJ, SAFE_BUILD_CACHE_VOLUME_RE);
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-ctrl-runner-parity-"));
  try {
    const pinnedTag = "localhost/thermite-rt:0123456789abcdef";
    const missingTag = "localhost/thermite-rt:fedcba9876543210";
    const mock = createParityOciMock({
      [pinnedTag]: `sha256:${"a".repeat(64)}`,
      "alpine:3.20": `sha256:${"b".repeat(64)}`,
    });
    const stagedCalls: Array<{ provider: string; artifact: string; prepToken?: string }> = [];
    const mkProvider = (id: string): RuntimeArtifactProvider => ({
      id,
      version: "1.0.0",
      listArtifacts: async () => [],
      resolveArtifact: async () => null,
      async prepareArtifact(req) {
        stagedCalls.push({
          provider: id,
          artifact: req.mount.artifact,
          ...(req.prepToken ? { prepToken: req.prepToken } : {}),
        });
        const vol = `thermite-art-${id}-${req.mount.artifact.replace(/[^a-z0-9]/gi, "")}`;
        return {
          kind: "volume",
          volumeName: vol,
          cacheHit: true,
          release: async () => {},
        };
      },
    });

    const worker = createRunnerWorker({
      machineId: "m-parity",
      bus: memBus(),
      wall: createWallContainerPlugin({ engine: "podman", execRunner: mock.execRunner }),
      devicePlugins: [],
      runtimeProvisioner: createRuntimeProvisioner({
        workRoot: path.join(tmp, "work"),
        machineId: "m-parity",
        engine: "podman",
        execRunner: mock.execRunner,
        artifactProviders: [mkProvider("prov-a"), mkProvider("prov-b")],
      }),
      workRoot: path.join(tmp, "work"),
    });

    const isoMachine: MachineState = {
      machineId: "m-parity",
      status: "online",
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
      wallBoundary: "container",
      wallPassed: true,
      degraded: false,
      telemetry: [],
      infraCrashStreak: 0,
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
      activeJobs: [],
      enrolledAt: 1000,
    };

    const plainMf = parseCampaignYaml(
      'name: parity-cache\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nruntime:\n  image: alpine:3.20\n  build_cache:\n    enabled: true\n    env: { CCACHE_DIR: /var/cache/thermite/ccache }\ngoals: [{ id: g1, run: "true" }]\n',
    ).manifest as CampaignManifest;

    // 2. Control buildJobCacheMounts -> Runner accepts matching worker_preview and judge volumes, rejects domain swap
    const workerCaches = buildJobCacheMounts(plainMf, "run-parity", 3, false, {
      executionRole: "worker_preview",
    });
    const judgeCaches = buildJobCacheMounts(plainMf, "run-parity", 3, false, {
      executionRole: "judge",
    });
    assert.equal(workerCaches.length, 1);
    assert.equal(judgeCaches.length, 1);

    const wRes = await worker.processOne({
      job: {
        jobId: "j-parity-w",
        runId: "run-parity",
        kind: "worker_preview",
        executionRole: "worker_preview",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        command: ["true"],
        runtime: { image: "alpine:3.20" },
        cacheMounts: workerCaches,
      },
      ack: async () => {},
    });
    assert.equal(wRes.outcome, "ok", JSON.stringify(wRes));
    assert.equal(
      mock.volumes.get(workerCaches[0]?.volumeName ?? "")?.["thermite.cache_domain"],
      "worker",
    );

    const jRes = await worker.processOne({
      job: {
        jobId: "j-parity-j",
        runId: "run-parity",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        command: ["true"],
        runtime: { image: "alpine:3.20" },
        cacheMounts: judgeCaches,
      },
      ack: async () => {},
    });
    assert.equal(jRes.outcome, "ok", JSON.stringify(jRes));
    assert.equal(
      mock.volumes.get(judgeCaches[0]?.volumeName ?? "")?.["thermite.cache_domain"],
      "judge",
    );

    const swapRes = await worker.processOne({
      job: {
        jobId: "j-parity-swap",
        runId: "run-parity",
        kind: "worker_preview",
        executionRole: "worker_preview",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        command: ["true"],
        runtime: { image: "alpine:3.20" },
        cacheMounts: judgeCaches,
      },
      ack: async () => {},
    });
    assert.equal(swapRes.outcome, "invalid");
    assert.equal(swapRes.errorCode, "FORBIDDEN");

    // 3. Control buildJobSecurityEnvelope -> Runner executes hiddenArtifactMounts with per-provider tokens & stripped cache/env
    const hiddenMf = parseCampaignYaml(
      'name: parity-hid\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\nruntime:\n  dockerfile_inline: "FROM alpine:3.20"\n  build_cache:\n    enabled: true\n    env: { CCACHE_DIR: /var/cache/thermite/ccache }\n  mounts: [{ artifact: pub-ds, target: /data/pub, provider: prov-a }]\njudge:\n  hidden:\n    mounts: [{ artifact: hid-ds, target: /data/hid, provider: prov-b }]\ngoals: [{ id: g1, run: "true" }]\n',
    ).manifest as CampaignManifest;

    const envHit = await buildJobSecurityEnvelope({
      jobId: "j-parity-hid",
      runId: "run-parity",
      judgeEpoch: 3,
      manifest: hiddenMf,
      snapshot: {
        snapshotId: "snap-1",
        dir: tmp,
        digest: "sha256:snap",
        manifest: hiddenMf,
        dockerfileBytes: "FROM alpine:3.20\n",
        hiddenCases: {},
        visibleCases: {},
        cleanup: async () => {},
      },
      preparedImage: pinnedTag,
      targetMachine: isoMachine,
      executionRole: "judge",
      isCleanRoom: false,
      includeHidden: true,
      timeoutMs: 15_000,
      controlBaseUrl: "http://127.0.0.1:8800",
      issueArtifactPrepToken: async (pid) => `tok-${pid}`,
    });
    assert.equal(envHit.ok, true);
    if (!envHit.ok) return;

    const hidJob: RunnerJobDispatch = {
      jobId: "j-parity-hid",
      runId: "run-parity",
      kind: "experiment",
      executionRole: "judge",
      deviceIds: [],
      deadlineAt: Date.now() + 15_000,
      command: ["true"],
      ...(envHit.runtime ? { runtime: envHit.runtime } : {}),
      ...(envHit.cacheMounts.length ? { cacheMounts: envHit.cacheMounts } : {}),
    };
    const hidRes = await worker.processOne({ job: hidJob, ack: async () => {} });
    assert.equal(hidRes.outcome, "ok", JSON.stringify(hidRes));
    assert.deepEqual(stagedCalls, [
      { provider: "prov-a", artifact: "pub-ds", prepToken: "tok-prov-a" },
      { provider: "prov-b", artifact: "hid-ds", prepToken: "tok-prov-b" },
    ]);
    const lastRunArgs = mock.containers[mock.containers.length - 1] ?? [];
    assert.ok(lastRunArgs.includes("thermite-art-prov-a-pubds:/data/pub:ro"));
    assert.ok(lastRunArgs.includes("thermite-art-prov-b-hidds:/data/hid:ro"));
    assert.equal(
      lastRunArgs.some((a) => a.includes("thermite-bcache-") || a.startsWith("CCACHE_DIR=")),
      false,
      "hidden-input judge job must mount zero build caches and strip buildCache.env",
    );

    // 4. Control envelope carrying evicted/cold localhost/thermite-rt:* tag -> Runner returns RUNTIME_PREPARE_REQUIRED without remote pull
    const envMiss = await buildJobSecurityEnvelope({
      jobId: "j-parity-miss",
      runId: "run-parity",
      judgeEpoch: 3,
      manifest: hiddenMf,
      snapshot: {
        snapshotId: "snap-1",
        dir: tmp,
        digest: "sha256:snap",
        manifest: hiddenMf,
        dockerfileBytes: "FROM alpine:3.20\n",
        hiddenCases: {},
        visibleCases: {},
        cleanup: async () => {},
      },
      preparedImage: missingTag,
      targetMachine: isoMachine,
      executionRole: "judge",
      isCleanRoom: false,
      includeHidden: true,
      timeoutMs: 15_000,
      controlBaseUrl: "http://127.0.0.1:8800",
      issueArtifactPrepToken: async (pid) => `tok-${pid}`,
    });
    assert.equal(envMiss.ok, true);
    if (!envMiss.ok) return;

    const missRes = await worker.processOne({
      job: {
        jobId: "j-parity-miss",
        runId: "run-parity",
        kind: "experiment",
        executionRole: "judge",
        deviceIds: [],
        deadlineAt: Date.now() + 15_000,
        command: ["true"],
        ...(envMiss.runtime ? { runtime: envMiss.runtime } : {}),
      },
      ack: async () => {},
    });
    assert.equal(missRes.outcome, "crash_infra");
    assert.equal(missRes.errorCode, "RUNTIME_PREPARE_REQUIRED");
    assert.equal(
      mock.calls.some((c) => c[1] === "pull"),
      false,
      "cold localhost/thermite-rt:* tag must never trigger a remote OCI pull",
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
