import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { RUNTIME_MOUNT_PREFIXES } from "@thermite/core/api";
import type {
  PreparedRuntimeArtifact,
  RuntimeArtifactInfo,
  RuntimeArtifactProvider,
} from "@thermite/core/plugin";
import {
  bootRunnerDaemon,
  buildContainerArgs,
  type ContainerExecRunner,
  createBuiltinDevicePlugins,
  createHostTestWallPlugin,
  createRunnerWorker,
  createRuntimeProvisioner,
  discoverInstalledArtifactPlugins,
  loadRunnerArtifactPlugin,
  parseRunnerConfig,
  type RunnerBus,
  type RunnerHeartbeat,
  type RunnerJobResult,
  type RunnerLiveChunk,
  type RunnerRuntimePolicy,
} from "../src/index.ts";

const DIGEST_ML = `sha256:${"a".repeat(64)}`;
const DIGEST_S3 = `sha256:${"b".repeat(64)}`;
const VOL_ML = "thermite-art-ml-aaaaaaaaaaaaaaaa";
const VOL_S3 = "thermite-art-s3-bbbbbbbbbbbbbbbb";

type MockCall = {
  argv: readonly string[];
  stdin?: string | Uint8Array;
  env?: Readonly<Record<string, string | undefined>>;
};

function createMockVolumeEngine() {
  const volumes = new Map<string, Record<string, string>>();
  const calls: MockCall[] = [];

  const execRunner: ContainerExecRunner = async (argv, opts) => {
    calls.push({ argv: [...argv], stdin: opts?.stdin, env: opts?.env });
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
    if (sub === "--version") {
      return {
        exitCode: 0,
        signal: null,
        stdout: "podman version 5.2.0\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "volume" && sub2 === "create") {
      const volName = argv[argv.length - 1] ?? "";
      const labels: Record<string, string> = {};
      for (let i = 0; i < argv.length; i += 1) {
        const kv = argv[i] === "--label" ? argv[i + 1] : undefined;
        if (kv) {
          const eq = kv.indexOf("=");
          if (eq > 0) labels[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      }
      volumes.set(volName, labels);
      return {
        exitCode: 0,
        signal: null,
        stdout: `${volName}\n`,
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "volume" && sub2 === "rm") {
      const volName = argv[argv.length - 1] ?? "";
      if (volumes.delete(volName)) {
        return {
          exitCode: 0,
          signal: null,
          stdout: `${volName}\n`,
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      return {
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "no such volume",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "run") {
      opts?.onChunk?.({ stream: "stdout", data: "staged-ok\n", atMs: Date.now() });
      return {
        exitCode: 0,
        signal: null,
        stdout: "staged-ok\n",
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    return {
      exitCode: 1,
      signal: null,
      stdout: "",
      stderr: `unexpected: ${argv.join(" ")}`,
      timedOut: false,
      cancelled: false,
    };
  };

  return { volumes, calls, execRunner };
}

function createMemoryBus() {
  const heartbeats: RunnerHeartbeat[] = [];
  const results: RunnerJobResult[] = [];
  const liveChunks: RunnerLiveChunk[] = [];
  const bus: RunnerBus = {
    transport: "memory",
    pullJob: async (timeoutMs = 20) => {
      await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 20)));
      return null;
    },
    publishJobResult: async (r) => {
      results.push(r);
    },
    publishLive: async (_jobId, c) => {
      liveChunks.push(c);
    },
    publishHeartbeat: async (hb) => {
      heartbeats.push(hb);
    },
    subscribeCancel: async () => () => {},
    close: async () => {},
  };
  return { bus, heartbeats, results, liveChunks };
}

test("buildContainerArgs supports validated named read-only volume mounts and rejects unsafe volume names", () => {
  const baseSpec = {
    runId: "run_vol",
    laneId: "lane_1",
    workspaceDir: "/tmp/ws",
    scratchDir: "/tmp/scratch",
    limits: { memoryMb: 512, diskMb: 256 },
  };
  const args = buildContainerArgs(
    {
      ...baseSpec,
      readOnlyMounts: [
        { kind: "volume", source: VOL_ML, target: "/models/qwen" },
        { kind: "bind", source: "/var/lib/data", target: "/data/bench" },
        { source: "/opt/legacy", target: "/artifacts/legacy" },
      ],
    },
    ["true"],
    { engine: "podman", image: "alpine:3.20", containerName: "thermite-vol-test" },
  );
  assert.ok(args.includes(`${VOL_ML}:/models/qwen:ro`));
  assert.ok(args.includes("/var/lib/data:/data/bench:ro"));
  assert.ok(args.includes("/opt/legacy:/artifacts/legacy:ro"));

  for (const badVol of [
    "other-volume",
    "/host/path",
    "thermite-art-../escape",
    "thermite-art-UPPER",
    "thermite-art-foo:bar",
    "thermite-art-",
  ]) {
    assert.throws(
      () =>
        buildContainerArgs(
          {
            ...baseSpec,
            readOnlyMounts: [{ kind: "volume", source: badVol, target: "/models/bad" }],
          },
          ["true"],
          { engine: "podman", image: "alpine:3.20", containerName: "thermite-vol-bad" },
        ),
      /Invalid container read-only volume name/,
      `Expected volume name "${badVol}" to be rejected`,
    );
  }
});

test("container_volume staging isolates helper mounts, enforces SAFE_VOLUME_NAME_RE, writes zero host artifact files, and prunes via volume rm", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-vol-stage-"));
  const workRoot = path.join(dir, "work");
  try {
    const eng = createMockVolumeEngine();
    const stagedVolumes = new Map<string, { slug: string; sizeBytes: number }>();
    let releaseCalled = 0;

    const mlProvider: RuntimeArtifactProvider = {
      id: "machinelearning-models",
      version: "1.0.0",
      schemes: ["hf"],
      mountPrefixes: ["/models/"],
      storageTargets: ["container_volume", "runner_host"],
      listArtifacts: async () =>
        [...stagedVolumes.entries()].map(
          ([vol, meta]): RuntimeArtifactInfo => ({
            name: meta.slug,
            kind: "volume",
            sizeBytes: meta.sizeBytes,
            available: true,
            provider: "machinelearning-models",
            source: "cached",
            digest: DIGEST_ML,
            storageTarget: "container_volume",
            storage: "container_volume",
            managed: true,
            tags: [vol],
          }),
        ),
      resolveArtifact: async () => null,
      getCacheStats: async () => ({
        usedBytes: [...stagedVolumes.values()].reduce((s, v) => s + v.sizeBytes, 0),
        limitBytes: 200 * 1024 * 1024 * 1024,
      }),
      prepareArtifact: async (req, ctx): Promise<PreparedRuntimeArtifact> => {
        assert.equal(req.storageTarget, "container_volume");
        assert.equal(req.containerEngine, "podman");
        assert.equal(req.prepToken, "thm_ml_ephemeral_token");
        ctx.onProgress?.({
          artifact: req.mount.artifact,
          stage: "downloading",
          bytesDone: 512,
          bytesTotal: 1024,
          rateBps: 512,
        });
        assert.ok(ctx.stageIntoVolume);
        await ctx.stageIntoVolume({
          volumeName: VOL_ML,
          labels: {
            "com.usethermite.artifact.provider": "machinelearning-models",
            "com.usethermite.artifact.slug": req.mount.artifact,
            "com.usethermite.artifact.digest": DIGEST_ML,
          },
          helperImage: "docker.io/library/node:22-alpine",
          argv: ["node", "-e", "process.exit(0)"],
          stdinJson: JSON.stringify({ prepToken: req.prepToken, slug: req.mount.artifact }),
        });
        stagedVolumes.set(VOL_ML, { slug: req.mount.artifact, sizeBytes: 1024 });
        return {
          kind: "volume",
          volumeName: VOL_ML,
          digest: DIGEST_ML,
          revision: "abcdef1234567890",
          cacheHit: false,
          env: { HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" },
          release: async () => {
            releaseCalled += 1;
          },
        };
      },
      pruneCache: async (pruneOpts) => {
        assert.equal(
          typeof pruneOpts?.removeVolume,
          "function",
          "pruneCache must receive removeVolume from RuntimeProvisioner",
        );
        const prunedRefs: string[] = [];
        const skippedActiveRefs: string[] = [];
        let reclaimedBytes = 0;
        for (const [vol, meta] of [...stagedVolumes.entries()]) {
          if (pruneOpts?.slug && pruneOpts.slug !== meta.slug) continue;
          try {
            await pruneOpts?.removeVolume?.(vol);
            stagedVolumes.delete(vol);
            prunedRefs.push(vol);
            reclaimedBytes += meta.sizeBytes;
          } catch {
            skippedActiveRefs.push(vol);
          }
        }
        return {
          reclaimedBytes,
          cacheUsedBytes: [...stagedVolumes.values()].reduce((s, v) => s + v.sizeBytes, 0),
          prunedRefs,
          ...(skippedActiveRefs.length ? { skippedActiveRefs } : {}),
        };
      },
    };

    const prov = createRuntimeProvisioner({
      workRoot,
      machineId: "gpu-vol-01",
      engine: "podman",
      execRunner: eng.execRunner,
      artifactProviders: [mlProvider],
    });

    const caps = await prov.getCapabilities();
    assert.equal(caps.artifactStorage, "container_volume");
    assert.equal(caps.artifactStorageLocked, false);
    assert.equal(caps.artifactCacheLimitBytes, 200 * 1024 * 1024 * 1024);
    assert.deepEqual(caps.artifactProviders, ["machinelearning-models"]);

    const lines: string[] = [];
    const prepared = await prov.prepare({
      jobId: "job-vol-1",
      runtime: {
        artifactPrepToken: "thm_ml_ephemeral_token",
        mounts: [
          {
            artifact: "ml/qwen-7b",
            provider: "machinelearning-models",
            source: "hf:Qwen/Qwen2.5-7B-Instruct-GGUF",
            target: "/models/qwen-7b",
            env: "MODEL_PATH",
          },
        ],
      },
      onLine: (_s, line) => lines.push(line),
    });

    // Verify volume mount + env + progress lines
    assert.deepEqual(prepared.mounts, [
      { kind: "volume", source: VOL_ML, target: "/models/qwen-7b" },
    ]);
    assert.equal(prepared.env.MODEL_PATH, "/models/qwen-7b");
    assert.equal(prepared.env.HF_HUB_OFFLINE, "1");
    assert.equal(prepared.env.TRANSFORMERS_OFFLINE, "1");
    assert.ok(
      lines.some(
        (l) =>
          l.includes("stage=prepare_artifacts") && l.includes("storageTarget=container_volume"),
      ),
    );
    assert.ok(
      lines.some((l) => l.includes("artifactStage=downloading") && l.includes("bytesDone=512")),
    );

    // Verify helper container mounted ONLY the named volume /stage:rw (zero host bind mounts!) and token via stdin only
    const runCall = eng.calls.find((c) => c.argv[1] === "run");
    assert.ok(runCall);
    const vFlags = runCall.argv.reduce<string[]>((acc, tok, idx) => {
      const next = tok === "-v" ? runCall.argv[idx + 1] : undefined;
      if (next) acc.push(next);
      return acc;
    }, []);
    assert.deepEqual(vFlags, [`${VOL_ML}:/stage:rw`]);
    assert.equal(runCall.argv.join(" ").includes("thm_ml_ephemeral_token"), false);
    assert.ok(String(runCall.stdin ?? "").includes("thm_ml_ephemeral_token"));

    // Zero host artifact files written under workRoot/artifacts
    const artifactsDirExists = await fs
      .access(path.join(workRoot, "artifacts"))
      .then(() => true)
      .catch(() => false);
    assert.equal(artifactsDirExists, false);

    // Invalid volume name rejected in stageIntoVolume and removeVolume
    await assert.rejects(
      () =>
        prov.stageIntoVolume({
          volumeName: "not-thermite-vol",
          labels: {},
          helperImage: "alpine:3.20",
          argv: ["true"],
        }),
      /Invalid artifact volume name/,
    );
    await assert.rejects(() => prov.removeVolume("bad-vol"), /Invalid artifact volume name/);

    // Active ref blocks volume rm & artifact prune while prepared is active!
    await assert.rejects(() => prov.removeVolume(VOL_ML), /active artifact volume/i);
    const blockedPrune = await prov.pruneCache({ scope: "artifacts", all: true });
    assert.equal(blockedPrune.prunedRefs.length, 0);
    assert.deepEqual(blockedPrune.skippedActiveRefs, [VOL_ML]);
    assert.ok(eng.volumes.has(VOL_ML));

    // Releasing prepared (even though no custom OCI image was set -> skipImage/default-image path!) releases refs!
    await prepared.release();
    assert.equal(releaseCalled, 1);

    const okPrune = await prov.pruneCache({ scope: "artifacts", all: true });
    assert.deepEqual(okPrune.prunedRefs, [VOL_ML]);
    assert.equal(okPrune.reclaimedBytes, 1024);
    assert.equal(eng.volumes.has(VOL_ML), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runner_host CAS isolation + skipImage ref-count release() fix + rollback on partial mount failure", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-host-cas-"));
  const workRoot = path.join(dir, "work");
  try {
    const providerId = "local-cas-provider";
    const snapshotDir = path.join(workRoot, "artifacts", providerId, "snapshots", "a1");
    await fs.mkdir(snapshotDir, { recursive: true });
    await fs.writeFile(path.join(snapshotDir, "manifest.json"), '{"schemaVersion":1}\n', "utf8");

    let activeCount = 0;
    let totalReleases = 0;
    const provider: RuntimeArtifactProvider = {
      id: providerId,
      version: "1.0.0",
      listArtifacts: async () => [
        {
          name: "datasets/bench-a",
          kind: "dir",
          sizeBytes: 2048,
          available: true,
          provider: providerId,
          storageTarget: "runner_host",
          managed: true,
        },
      ],
      resolveArtifact: async () => null,
      prepareArtifact: async (req) => {
        if (req.mount.artifact === "datasets/fail-second") {
          throw new Error("simulated second mount failure");
        }
        assert.equal(req.storageTarget, "runner_host");
        activeCount += 1;
        let done = false;
        return {
          kind: "dir",
          hostPath: snapshotDir,
          digest: DIGEST_ML,
          cacheHit: true,
          release: async () => {
            if (done) return;
            done = true;
            activeCount -= 1;
            totalReleases += 1;
          },
        };
      },
    };

    const prov = createRuntimeProvisioner({
      workRoot,
      wallBoundary: "app",
      artifactProviders: [provider],
      policy: { maxCacheGb: 40, maxArtifactCacheGb: 150 },
    });

    assert.equal(
      prov.getArtifactCacheDir(providerId),
      path.join(workRoot, "artifacts", providerId),
    );
    assert.throws(() => prov.getArtifactCacheDir("../escape"), /Invalid artifact provider id/);

    const caps = await prov.getCapabilities({ wallBoundary: "app" });
    assert.equal(caps.artifactStorage, "runner_host");
    assert.equal(caps.cacheLimitBytes, 40 * 1024 * 1024 * 1024);
    assert.equal(caps.artifactCacheLimitBytes, 150 * 1024 * 1024 * 1024);

    // 1. skipImage: true MUST still release artifact refs in PreparedRuntime.release()!
    const prep = await prov.prepare({
      jobId: "job-host-1",
      skipImage: true,
      runtime: {
        mounts: [
          {
            artifact: "datasets/bench-a",
            provider: providerId,
            target: "/data/bench-a",
            env: "BENCH_DIR",
          },
        ],
      },
    });
    assert.equal(activeCount, 1);
    assert.equal(prep.env.BENCH_DIR, await fs.realpath(snapshotDir));
    const listedWhileActive = await prov.listArtifacts();
    assert.equal(listedWhileActive[0]?.activeRuns, 1);

    await prep.release();
    // Idempotent second release does not double-decrement
    await prep.release();
    assert.equal(activeCount, 0);
    assert.equal(totalReleases, 1);

    // 2. Failure on mount #2 MUST roll back and release mount #1 immediately!
    await assert.rejects(
      () =>
        prov.prepare({
          jobId: "job-host-rollback",
          skipImage: true,
          runtime: {
            mounts: [
              { artifact: "datasets/bench-a", provider: providerId, target: "/data/bench-a" },
              { artifact: "datasets/fail-second", provider: providerId, target: "/data/fail" },
            ],
          },
        }),
      /simulated second mount failure/,
    );
    assert.equal(activeCount, 0);
    assert.equal(totalReleases, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("listArtifacts() serves < 5 ms in-memory cache with >= 60 s TTL and <= 200 cap", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-art-cache-"));
  try {
    let clock = 1_700_000_000_000;
    let providerCalls = 0;

    const slowManyProvider: RuntimeArtifactProvider = {
      id: "bulk-provider",
      version: "1.0.0",
      listArtifacts: async () => {
        providerCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        const items: RuntimeArtifactInfo[] = [];
        for (let i = 0; i < 260; i += 1) {
          items.push({
            name: `bulk/item-${String(i).padStart(3, "0")}`,
            kind: "file",
            sizeBytes: 100 + i,
            available: true,
            managed: i >= 250,
            lastUsedAt: i,
          });
        }
        return items;
      },
      resolveArtifact: async () => null,
    };

    const prov = createRuntimeProvisioner({
      workRoot: dir,
      wallBoundary: "app",
      artifactProviders: [slowManyProvider],
      now: () => clock,
    });

    // Warm cache (initial call)
    const initial = await prov.listArtifacts();
    assert.equal(providerCalls, 1);
    assert.equal(initial.length, 200, "listArtifacts must be capped at <= 200 items");
    // Managed items (250..259) MUST be prioritized and retained inside the 200 cap!
    assert.ok(initial.some((a) => a.name === "bulk/item-259"));

    // Subsequent calls inside 60s TTL MUST hit in-memory cache in < 5 ms with zero provider calls
    clock += 30_000;
    const t0 = performance.now();
    for (let i = 0; i < 10; i += 1) {
      const cached = await prov.listArtifacts();
      assert.equal(cached.length, 200);
    }
    const elapsedMs = performance.now() - t0;
    assert.equal(providerCalls, 1);
    assert.ok(
      elapsedMs < 5,
      `10 cached listArtifacts() calls took ${elapsedMs.toFixed(2)}ms (>= 5ms)`,
    );

    // Past 60s TTL: returns cached list immediately (< 5 ms) and refreshes asynchronously in background
    clock += 35_000;
    const t1 = performance.now();
    const staleWhileRevalidate = await prov.listArtifacts();
    const swrMs = performance.now() - t1;
    assert.equal(staleWhileRevalidate.length, 200);
    assert.ok(swrMs < 5, `stale-while-revalidate call took ${swrMs.toFixed(2)}ms (>= 5ms)`);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(providerCalls, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("artifact_op handles prewarm, verify, prune, scan, set_storage_target, active-job CONFLICT, and lockArtifactStorage FORBIDDEN", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-art-op-"));
  const workRoot = path.join(dir, "work");
  try {
    const eng = createMockVolumeEngine();
    const { bus, liveChunks, heartbeats } = createMemoryBus();
    let scanCalls = 0;
    const persistedPolicies: RunnerRuntimePolicy[] = [];
    const providerStorageUpdates: Array<"container_volume" | "runner_host"> = [];
    let scanObservedStorage: "container_volume" | "runner_host" = "container_volume";
    const stored = new Map<string, { digest: string; sizeBytes: number }>();

    const provider: RuntimeArtifactProvider = {
      id: "demo-artifacts",
      version: "1.0.0",
      listArtifacts: async () =>
        [...stored.entries()].map(([name, m]) => ({
          name,
          kind: "volume" as const,
          sizeBytes: m.sizeBytes,
          digest: m.digest,
          available: true,
          managed: true,
        })),
      resolveArtifact: async () => null,
      setStorageTarget: async (target) => {
        providerStorageUpdates.push(target);
        scanObservedStorage = target;
      },
      scan: async () => {
        scanCalls += 1;
        return [...stored.entries()].map(([name, m]) => ({
          name,
          kind: "volume" as const,
          sizeBytes: m.sizeBytes,
          digest: m.digest,
          storageTarget: scanObservedStorage,
          available: true,
          managed: true,
        }));
      },
      prepareArtifact: async (req, ctx) => {
        ctx.onProgress?.({
          artifact: req.mount.artifact,
          stage: "downloading",
          bytesDone: 4096,
          bytesTotal: 4096,
          digest: DIGEST_ML,
        });
        stored.set(req.mount.artifact, { digest: DIGEST_ML, sizeBytes: 4096 });
        return {
          kind: "volume",
          volumeName: VOL_ML,
          digest: DIGEST_ML,
          cacheHit: false,
          release: async () => {},
        };
      },
      pruneCache: async (opts) => {
        const prunedRefs: string[] = [];
        let reclaimedBytes = 0;
        for (const [slug, m] of [...stored.entries()]) {
          if (opts?.slug && opts.slug !== slug) continue;
          stored.delete(slug);
          prunedRefs.push(slug);
          reclaimedBytes += m.sizeBytes;
        }
        return { reclaimedBytes, cacheUsedBytes: 0, prunedRefs };
      },
      getCacheStats: async () => ({
        usedBytes: [...stored.values()].reduce((s, m) => s + m.sizeBytes, 0),
        limitBytes: 200 * 1024 * 1024 * 1024,
      }),
    };

    const provisioner = createRuntimeProvisioner({
      workRoot,
      machineId: "gpu-op-01",
      engine: "podman",
      execRunner: eng.execRunner,
      artifactProviders: [provider],
      policy: { artifactStorage: "container_volume" },
      persistPolicy: async (next) => {
        persistedPolicies.push(next);
      },
    });

    const worker = createRunnerWorker({
      machineId: "gpu-op-01",
      bus,
      wall: createHostTestWallPlugin(),
      workRoot,
      devicePlugins: createBuiltinDevicePlugins(),
      runtimeProvisioner: provisioner,
    });

    // 1. prewarm over JOBS streams LIVE progress and updates artifacts
    const prewarmRes = await worker.processOne({
      job: {
        jobId: "op-prewarm-1",
        runId: "system",
        kind: "artifact_op",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        artifactOp: {
          providerId: "demo-artifacts",
          op: "prewarm",
          params: { artifact: "ml/demo-v1", source: "hf:demo/v1", target: "/models/demo-v1" },
          prepToken: "thm_ml_scoped",
        },
      },
      ack: async () => {},
    });
    assert.equal(prewarmRes.outcome, "ok");
    assert.equal(prewarmRes.artifactOpData?.artifact, "ml/demo-v1");
    assert.equal(prewarmRes.artifactOpData?.digest, DIGEST_ML);
    assert.ok(liveChunks.some((c) => c.data.includes("stage=prepare_artifacts")));

    // 2. verify succeeds on matching digest and fails on mismatch
    const verifyOk = await worker.processOne({
      job: {
        jobId: "op-verify-ok",
        runId: "system",
        kind: "artifact_op",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        artifactOp: {
          providerId: "demo-artifacts",
          op: "verify",
          params: { artifact: "ml/demo-v1", expectedDigest: DIGEST_ML },
        },
      },
      ack: async () => {},
    });
    assert.equal(verifyOk.outcome, "ok");
    assert.equal(verifyOk.artifactOpData?.verified, true);

    const verifyBad = await worker.processOne({
      job: {
        jobId: "op-verify-bad",
        runId: "system",
        kind: "artifact_op",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        artifactOp: {
          providerId: "demo-artifacts",
          op: "verify",
          params: { artifact: "ml/demo-v1", expectedDigest: DIGEST_S3 },
        },
      },
      ack: async () => {},
    });
    assert.equal(verifyBad.outcome, "invalid");
    assert.match(verifyBad.error ?? "", /Digest mismatch/);

    // 3. scan refreshes inventory
    const scanRes = await worker.processOne({
      job: {
        jobId: "op-scan-1",
        runId: "system",
        kind: "artifact_op",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        artifactOp: { providerId: "demo-artifacts", op: "scan", params: {} },
      },
      ack: async () => {},
    });
    assert.equal(scanRes.outcome, "ok");
    assert.equal(scanCalls, 1);

    // 4. set_storage_target rejects with CONFLICT when activeRefs > 0
    const activeMount = await provisioner.prepare({
      jobId: "job-hold-ref",
      runtime: {
        mounts: [{ artifact: "ml/demo-v1", provider: "demo-artifacts", target: "/models/demo-v1" }],
      },
    });
    const conflictRes = await worker.processOne({
      job: {
        jobId: "op-storage-conflict",
        runId: "system",
        kind: "artifact_op",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        artifactOp: {
          providerId: "core",
          op: "set_storage_target",
          params: { artifactStorage: "runner_host" },
        },
      },
      ack: async () => {},
    });
    assert.equal(conflictRes.outcome, "invalid");
    assert.equal(conflictRes.errorCode, "CONFLICT");
    assert.equal(persistedPolicies.length, 0);
    await activeMount.release();

    // 5. set_storage_target succeeds once idle, persists policy, updates capabilities & heartbeats
    const switchRes = await worker.processOne({
      job: {
        jobId: "op-storage-ok",
        runId: "system",
        kind: "artifact_op",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        artifactOp: {
          providerId: "core",
          op: "set_storage_target",
          params: { artifactStorage: "runner_host" },
        },
      },
      ack: async () => {},
    });
    assert.equal(switchRes.outcome, "ok");
    assert.equal(switchRes.artifactOpData?.previousStorage, "container_volume");
    assert.equal(switchRes.artifactOpData?.artifactStorage, "runner_host");
    assert.equal(persistedPolicies.length, 1);
    assert.equal(persistedPolicies[0]?.artifactStorage, "runner_host");
    assert.deepEqual(providerStorageUpdates, ["runner_host"]);
    assert.equal(switchRes.artifacts?.[0]?.storageTarget, "runner_host");
    const hb = await worker.emitHeartbeat();
    assert.equal(heartbeats.length, 1);
    assert.equal(hb.runtimeCapabilities?.artifactStorage, "runner_host");

    // 6. prune via artifact_op reclaims bytes
    const pruneRes = await worker.processOne({
      job: {
        jobId: "op-prune-1",
        runId: "system",
        kind: "artifact_op",
        deviceIds: [],
        deadlineAt: Date.now() + 10_000,
        artifactOp: { providerId: "demo-artifacts", op: "prune", params: { all: true } },
      },
      ack: async () => {},
    });
    assert.equal(pruneRes.outcome, "ok");
    assert.equal(pruneRes.cacheReclaimedBytes, 4096);

    // 7. lockArtifactStorage: true refuses set_storage_target with FORBIDDEN
    const lockedProv = createRuntimeProvisioner({
      workRoot,
      machineId: "gpu-locked",
      engine: "podman",
      execRunner: eng.execRunner,
      policy: { artifactStorage: "container_volume", lockArtifactStorage: true },
    });
    const lockedRes = await lockedProv.runArtifactOp({
      jobId: "op-locked",
      providerId: "core",
      op: "set_storage_target",
      params: { artifactStorage: "runner_host" },
    });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.code, "FORBIDDEN");
    assert.match(lockedRes.detail ?? "", /lockArtifactStorage/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("synthetic second mock provider (artifact-s3) proves 100% Core domain-agnosticism with zero Core changes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-s3-prov-"));
  const workRoot = path.join(dir, "work");
  try {
    const eng = createMockVolumeEngine();
    const s3CacheDir = path.join(workRoot, "artifacts", "artifact-s3", "corpus-v1");
    await fs.mkdir(s3CacheDir, { recursive: true });
    await fs.writeFile(path.join(s3CacheDir, "shards.parquet"), "PAR1", "utf8");

    const s3Provider: RuntimeArtifactProvider = {
      id: "artifact-s3",
      version: "1.0.0",
      schemes: ["s3"],
      mountPrefixes: ["/buckets/"],
      storageTargets: ["container_volume", "runner_host"],
      listArtifacts: async () => [
        {
          name: "s3/corpus-v1",
          kind: "dir",
          sizeBytes: 4,
          available: true,
          provider: "artifact-s3",
          source: "cached",
          revision: "v42",
          digest: DIGEST_S3,
          storageTarget: "runner_host",
          managed: true,
        },
      ],
      resolveArtifact: async (name) =>
        name === "s3/corpus-v1" ? { hostPath: s3CacheDir, kind: "dir" } : null,
      prepareArtifact: async (req, ctx) => {
        if (req.storageTarget === "container_volume") {
          assert.ok(ctx.stageIntoVolume);
          await ctx.stageIntoVolume({
            volumeName: VOL_S3,
            labels: { "com.usethermite.artifact.provider": "artifact-s3" },
            helperImage: "docker.io/library/alpine:3.20",
            argv: ["sh", "-c", "true"],
          });
          return {
            kind: "volume",
            volumeName: VOL_S3,
            digest: DIGEST_S3,
            revision: req.mount.revision ?? "v42",
            cacheHit: false,
            env: { S3_OFFLINE: "1" },
            release: async () => {},
          };
        }
        return {
          kind: "dir",
          hostPath: s3CacheDir,
          digest: DIGEST_S3,
          revision: req.mount.revision ?? "v42",
          cacheHit: true,
          env: { S3_OFFLINE: "1" },
          release: async () => {},
        };
      },
    };

    const prov = createRuntimeProvisioner({
      workRoot,
      machineId: "data-node-01",
      engine: "podman",
      execRunner: eng.execRunner,
      artifactProviders: [s3Provider],
    });

    // Core RUNTIME_MOUNT_PREFIXES single source is used + provider-declared /buckets/ prefix accepted!
    assert.ok(RUNTIME_MOUNT_PREFIXES.includes("/artifacts/"));
    const lines: string[] = [];

    // Scheme-based dispatch (omitting mount.provider!) routes s3:// to artifact-s3 automatically
    const volPrep = await prov.prepare({
      jobId: "job-s3-vol",
      runtime: {
        mounts: [
          {
            artifact: "s3/corpus-v1",
            source: "s3://corp-bucket/corpus-v1",
            revision: "v42",
            target: "/buckets/corpus-v1",
            env: "CORPUS_DIR",
          },
        ],
      },
      onLine: (_s, line) => lines.push(line),
    });
    assert.deepEqual(volPrep.mounts, [
      { kind: "volume", source: VOL_S3, target: "/buckets/corpus-v1" },
    ]);
    assert.equal(volPrep.env.CORPUS_DIR, "/buckets/corpus-v1");
    assert.equal(volPrep.env.S3_OFFLINE, "1");
    assert.ok(
      lines.some((l) => l.includes("provider=artifact-s3") && l.includes("artifact=s3/corpus-v1")),
    );
    await volPrep.release();

    // Switching to runner_host mounts the S3 cache dir cleanly
    const sw = await prov.runArtifactOp({
      jobId: "op-s3-host",
      providerId: "core",
      op: "set_storage_target",
      params: { artifactStorage: "runner_host" },
    });
    assert.equal(sw.ok, true);
    const hostPrep = await prov.prepare({
      jobId: "job-s3-host",
      skipImage: true,
      runtime: {
        mounts: [
          {
            artifact: "s3/corpus-v1",
            provider: "artifact-s3",
            target: "/buckets/corpus-v1",
            env: "CORPUS_DIR",
          },
        ],
      },
    });
    assert.equal(hostPrep.env.CORPUS_DIR, await fs.realpath(s3CacheDir));
    await hostPrep.release();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("loadRunnerArtifactPlugin & bootRunnerDaemon load artifactPlugins, persist runtimePolicy atomically, and join.sh is manifest-driven", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-art-loader-"));
  const pluginsDir = path.join(dir, "plugins");
  const pluginSrcDir = path.join(pluginsDir, "artifact-mock", "src");
  const configDir = path.join(dir, "cfg");
  await fs.mkdir(pluginSrcDir, { recursive: true });
  await fs.mkdir(configDir, { recursive: true });

  const prevPluginsDir = process.env.THERMITE_PLUGINS_DIR;
  try {
    await fs.writeFile(
      path.join(pluginSrcDir, "runner-adapter.ts"),
      `export function createRunnerArtifactProvider(ctx) {
        return {
          id: "artifact-mock",
          version: "1.0.0",
          listArtifacts: async () => [{
            name: "mock/from-loader",
            kind: "dir",
            available: true,
            provider: "artifact-mock",
            tags: [String(ctx.settings.region ?? "default")],
          }],
          resolveArtifact: async () => null,
        };
      }\n`,
      "utf8",
    );

    const loaded = await loadRunnerArtifactPlugin(
      "artifact-mock",
      {
        workRoot: path.join(dir, "work"),
        artifactCacheDir: path.join(dir, "work", "artifacts", "artifact-mock"),
        machineId: "m-loader-1",
        controlUrl: "http://127.0.0.1:8800",
        storageTarget: "runner_host",
        wallBoundary: "app",
        maxArtifactCacheGb: 200,
        minFreeDiskGb: 10,
        settings: { region: "us-east-1" },
        policy: {},
      },
      { THERMITE_PLUGINS_DIR: pluginsDir },
    );
    assert.ok(loaded);
    assert.equal(loaded.id, "artifact-mock");
    const items = await loaded.listArtifacts();
    assert.deepEqual(items[0]?.tags, ["us-east-1"]);

    // Verify bootRunnerDaemon loads artifactPlugins from runner.json and reports them in heartbeat
    process.env.THERMITE_PLUGINS_DIR = pluginsDir;
    const kp = createUser();
    await fs.writeFile(
      path.join(configDir, "runner.nk"),
      `${new TextDecoder().decode(kp.getSeed())}\n`,
      { mode: 0o600 },
    );
    await fs.writeFile(
      path.join(configDir, "runner.json"),
      JSON.stringify(
        {
          machineId: "m-daemon-art",
          controlUrl: "http://127.0.0.1:8800",
          natsUrl: "nats://127.0.0.1:4222",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          artifactPlugins: ["artifact-mock"],
          pluginSettings: { "artifact-mock": { region: "eu-west-1" } },
          runtimePolicy: { artifactStorage: "runner_host", maxArtifactCacheGb: 120 },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const { bus, heartbeats } = createMemoryBus();
    const handle = await bootRunnerDaemon({
      configDir,
      bus,
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      heartbeatIntervalMs: 60_000,
      pollTimeoutMs: 50,
    });
    try {
      const hb = heartbeats[0];
      assert.ok(hb);
      assert.deepEqual(hb.runtimeCapabilities?.artifactProviders, ["artifact-mock"]);
      assert.equal(hb.runtimeCapabilities?.artifactStorage, "runner_host");
      assert.equal(hb.runtimeCapabilities?.artifactCacheLimitBytes, 120 * 1024 * 1024 * 1024);
      assert.equal(hb.artifacts?.[0]?.name, "mock/from-loader");
      assert.deepEqual(hb.artifacts?.[0]?.tags, ["eu-west-1"]);
    } finally {
      await handle.stop();
    }

    // Verify join.sh stages plugins via plugin.json manifest (no hardcoded plugin list!)
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
    const joinSh = await fs.readFile(path.join(repoRoot, "join.sh"), "utf8");
    assert.equal(
      joinSh.includes("for _plugin in p2p-webrtc net-wireguard device-rocm device-vulkan"),
      false,
      "join.sh must not hardcode the runner plugin list",
    );
    assert.match(joinSh, /plugins\/\*\/plugin\.json/);
    assert.match(joinSh, /com\.usethermite/);
  } finally {
    if (prevPluginsDir === undefined) delete process.env.THERMITE_PLUGINS_DIR;
    else process.env.THERMITE_PLUGINS_DIR = prevPluginsDir;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runtime provisioner prefers runner opts.controlUrl over loopback rt.controlUrl and passes rt.prepareTimeoutMs to stageIntoVolume", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-art-ctrl-url-"));
  const workRoot = path.join(dir, "work");
  try {
    const seenControlUrls: Array<string | undefined> = [];
    const seenRunTimeouts: Array<number | undefined> = [];

    const mockExec: ContainerExecRunner = async (argv, execOpts) => {
      if (argv[1] === "run") {
        seenRunTimeouts.push(execOpts?.timeoutMs);
      }
      return {
        stdout: "",
        stderr: "",
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
      };
    };

    const provider: RuntimeArtifactProvider = {
      id: "machinelearning-models",
      version: "1.0.0",
      mountPrefixes: ["/models/"],
      storageTargets: ["container_volume", "runner_host"],
      listArtifacts: async () => [],
      resolveArtifact: async () => null,
      prepareArtifact: async (req, ctx) => {
        seenControlUrls.push(req.controlUrl);
        await ctx.stageIntoVolume?.({
          volumeName: VOL_ML,
          labels: { "com.usethermite.artifact.provider": "machinelearning-models" },
          helperImage: "docker.io/library/node:22-alpine",
          argv: ["node", "-e", "process.exit(0)"],
          stdinJson: "{}",
        });
        return {
          kind: "volume",
          volumeName: VOL_ML,
          digest: DIGEST_ML,
          cacheHit: false,
          release: async () => {},
        };
      },
    };

    const prov = createRuntimeProvisioner({
      workRoot,
      machineId: "gpu-remote-01",
      engine: "podman",
      controlUrl: "https://control.example.org",
      execRunner: mockExec,
      artifactProviders: [provider],
    });

    const prep = await prov.prepare({
      jobId: "job-remote-url",
      runtime: {
        controlUrl: "http://127.0.0.1:8800",
        prepareTimeoutMs: 1_800_000,
        mounts: [
          {
            artifact: "ml/remote-test",
            provider: "machinelearning-models",
            target: "/models/remote-test",
            source: "hf:Org/Remote",
          },
        ],
      },
    });
    await prep.release();

    assert.deepEqual(seenControlUrls, ["https://control.example.org"]);
    assert.deepEqual(seenRunTimeouts, [1_800_000]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("stageIntoVolume uses --ignore on podman volume create and tolerates already-existing volumes on retry", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-art-vol-exists-"));
  const workRoot = path.join(dir, "work");
  try {
    const createCalls: string[][] = [];
    let runCalls = 0;

    const mockExec: ContainerExecRunner = async (argv) => {
      if (argv[1] === "volume" && argv[2] === "create") {
        createCalls.push([...argv]);
        return {
          stdout: "",
          stderr: `Error: volume with name ${VOL_ML} already exists: volume already exists`,
          exitCode: 125,
          signal: null,
          timedOut: false,
          cancelled: false,
        };
      }
      if (argv[1] === "run") {
        runCalls += 1;
      }
      return {
        stdout: "",
        stderr: "",
        exitCode: 0,
        signal: null,
        timedOut: false,
        cancelled: false,
      };
    };

    const prov = createRuntimeProvisioner({
      workRoot,
      machineId: "gpu-retry-01",
      engine: "podman",
      execRunner: mockExec,
    });

    await prov.stageIntoVolume({
      volumeName: VOL_ML,
      labels: { "com.usethermite.artifact.provider": "machinelearning-models" },
      helperImage: "docker.io/library/node:22-alpine",
      argv: ["node", "-e", "process.exit(0)"],
      stdinJson: "{}",
    });

    assert.equal(createCalls.length, 1);
    assert.ok(createCalls[0]?.includes("--ignore"), "podman volume create must pass --ignore");
    assert.equal(runCalls, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("discoverInstalledArtifactPlugins, live set_artifact_plugins hot-load/unload/guards & restart persistence (REQ-193)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-art-live-"));
  const pluginsDir = path.join(dir, "plugins");
  const configDir = path.join(dir, "cfg");
  await fs.mkdir(configDir, { recursive: true });
  const writePlugin = async (slug: string, ext: Record<string, unknown>, adapterBody?: string) => {
    const pDir = path.join(pluginsDir, slug);
    await fs.mkdir(path.join(pDir, "src"), { recursive: true });
    await fs.writeFile(
      path.join(pDir, "plugin.json"),
      JSON.stringify({
        name: slug,
        version: "1.0.0",
        description: `Plugin ${slug}`,
        extensions: { "com.usethermite": { minThermite: "1.0.0", ...ext } },
      }),
      "utf8",
    );
    if (adapterBody) {
      await fs.writeFile(path.join(pDir, "src", "runner-adapter.ts"), adapterBody, "utf8");
    }
  };

  const prevPluginsDir = process.env.THERMITE_PLUGINS_DIR;
  try {
    await writePlugin(
      "artifact-alpha",
      { runner: "./src/runner-adapter.ts", category: "artifacts" },
      `export function createRunnerArtifactProvider() {
        return {
          id: "artifact-alpha",
          version: "1.0.0",
          mountPrefixes: ["/alpha/"],
          listArtifacts: async () => [{ name: "alpha/item", kind: "dir", available: true, provider: "artifact-alpha" }],
          resolveArtifact: async () => null,
        };
      }\n`,
    );
    await writePlugin(
      "artifact-beta",
      { runner: "./src/runner-adapter.ts", provides: ["artifact_provider"] },
      `export function createRunnerArtifactProvider() {
        return {
          id: "artifact-beta",
          version: "1.0.0",
          mountPrefixes: ["/beta/"],
          listArtifacts: async () => [{ name: "beta/item", kind: "dir", available: true, provider: "artifact-beta" }],
          resolveArtifact: async () => null,
        };
      }\n`,
    );
    await writePlugin(
      "device-rocm",
      { runner: "./src/runner-adapter.ts", category: "device" },
      `throw new Error("discovery must never execute plugin code");\n`,
    );
    await writePlugin("control-only-art", { category: "artifacts", control: "./src/index.ts" });

    assert.deepEqual(discoverInstalledArtifactPlugins({ THERMITE_PLUGINS_DIR: pluginsDir }), [
      "artifact-alpha",
      "artifact-beta",
    ]);

    // 1. Provisioner unit: hot-load, reuse unchanged instance, invalid/not_found/conflict/locked guards
    let betaLoads = 0;
    let alphaLoads = 0;
    let persisted: RunnerRuntimePolicy | undefined;
    const makeProv = (id: string, mountPrefix: string): RuntimeArtifactProvider => ({
      id,
      version: "1.0.0",
      mountPrefixes: [mountPrefix],
      listArtifacts: async () => [{ name: `${id}/a`, kind: "dir", available: true, provider: id }],
      resolveArtifact: async () => null,
      prepareArtifact: async () => ({
        kind: "dir",
        hostPath: dir,
        release: async () => {},
      }),
    });
    const alphaInst = makeProv("artifact-alpha", "/alpha/");
    const prov = createRuntimeProvisioner({
      workRoot: path.join(dir, "work-unit"),
      machineId: "m-unit",
      wallBoundary: "app",
      artifactProviders: [alphaInst],
      availableArtifactProviders: ["artifact-alpha", "artifact-beta"],
      persistPolicy: async (next) => {
        persisted = next;
      },
      loadArtifactProvider: async (slug) => {
        if (slug === "artifact-alpha") {
          alphaLoads += 1;
          return makeProv("artifact-alpha", "/alpha/");
        }
        if (slug === "artifact-beta") {
          betaLoads += 1;
          return makeProv("artifact-beta", "/beta/");
        }
        return undefined;
      },
    });
    const caps0 = await prov.getCapabilities({ wallBoundary: "app" });
    assert.deepEqual(caps0.artifactProviders, ["artifact-alpha"]);
    assert.deepEqual(caps0.availableArtifactProviders, ["artifact-alpha", "artifact-beta"]);
    assert.equal(caps0.artifactPluginsLocked, false);

    // Invalid slug -> INVALID_INPUT
    const badSlug = await prov.runArtifactOp({
      jobId: "op-bad",
      op: "set_artifact_plugins",
      params: { artifactPlugins: ["../evil"] },
    });
    assert.equal(badSlug.ok, false);
    assert.equal(badSlug.code, "INVALID_INPUT");

    // Uninstalled slug -> NOT_FOUND without mutating active providers
    const missing = await prov.runArtifactOp({
      jobId: "op-miss",
      op: "set_artifact_plugins",
      params: { artifactPlugins: ["artifact-alpha", "artifact-missing"] },
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "NOT_FOUND");
    assert.deepEqual((await prov.getCapabilities({ wallBoundary: "app" })).artifactProviders, [
      "artifact-alpha",
    ]);

    // Enable beta while keeping alpha -> loads beta once, reuses alpha (0 reloads)
    const added = await prov.runArtifactOp({
      jobId: "op-add",
      op: "set_artifact_plugins",
      params: { artifactPlugins: ["artifact-alpha", "artifact-beta"] },
    });
    assert.equal(added.ok, true);
    assert.equal(alphaLoads, 0);
    assert.equal(betaLoads, 1);
    assert.deepEqual(added.artifactPlugins, ["artifact-alpha", "artifact-beta"]);
    assert.deepEqual(added.previousArtifactPlugins, ["artifact-alpha"]);
    assert.deepEqual(persisted?.artifactPlugins, ["artifact-alpha", "artifact-beta"]);
    assert.equal(added.artifacts?.length, 2);

    // Active mount -> 409 CONFLICT
    const prepared = await prov.prepare({
      jobId: "job-hold",
      skipImage: true,
      runtime: {
        mounts: [
          {
            artifact: "artifact-beta/a",
            target: "/beta/a",
            provider: "artifact-beta",
            source: "demo://a",
          },
        ],
      },
    });
    try {
      const busy = await prov.runArtifactOp({
        jobId: "op-busy",
        op: "set_artifact_plugins",
        params: { artifactPlugins: [] },
      });
      assert.equal(busy.ok, false);
      assert.equal(busy.code, "CONFLICT");
    } finally {
      await prepared.release();
    }

    // Locked policy -> 403 FORBIDDEN
    const lockedProv = createRuntimeProvisioner({
      workRoot: path.join(dir, "work-locked"),
      machineId: "m-locked",
      wallBoundary: "app",
      policy: { lockArtifactPlugins: true },
    });
    assert.equal(
      (await lockedProv.getCapabilities({ wallBoundary: "app" })).artifactPluginsLocked,
      true,
    );
    const lockedRes = await lockedProv.runArtifactOp({
      jobId: "op-lock",
      op: "set_artifact_plugins",
      params: { artifactPlugins: [] },
    });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.code, "FORBIDDEN");

    // 2. Full bootRunnerDaemon + live swap + legacy top-level cleanup + restart persistence
    process.env.THERMITE_PLUGINS_DIR = pluginsDir;
    const kp = createUser();
    await fs.writeFile(
      path.join(configDir, "runner.nk"),
      `${new TextDecoder().decode(kp.getSeed())}\n`,
      { mode: 0o600 },
    );
    await fs.writeFile(
      path.join(configDir, "runner.json"),
      JSON.stringify(
        {
          machineId: "m-live-art",
          controlUrl: "http://127.0.0.1:8800",
          natsUrl: "nats://127.0.0.1:4222",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          artifactPlugins: ["artifact-alpha"],
          runtimePolicy: { artifactStorage: "runner_host" },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const makeQueueBus = () => {
      const queue: Array<Awaited<ReturnType<RunnerBus["pullJob"]>>> = [];
      const heartbeats: RunnerHeartbeat[] = [];
      const results: RunnerJobResult[] = [];
      const bus: RunnerBus = {
        transport: "memory",
        async pullJob() {
          const next = queue.shift();
          if (!next) {
            await new Promise((r) => setTimeout(r, 15));
            return null;
          }
          return next;
        },
        async publishJobResult(res) {
          results.push(res);
        },
        async publishLive() {},
        async publishHeartbeat(hb) {
          heartbeats.push(hb);
        },
        async subscribeCancel() {
          return () => {};
        },
        async close() {},
      };
      return { bus, queue, heartbeats, results };
    };

    const q1 = makeQueueBus();
    const h1 = await bootRunnerDaemon({
      configDir,
      bus: q1.bus,
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      heartbeatIntervalMs: 60_000,
      pollTimeoutMs: 25,
    });
    try {
      assert.deepEqual(q1.heartbeats[0]?.runtimeCapabilities?.artifactProviders, [
        "artifact-alpha",
      ]);
      assert.deepEqual(q1.heartbeats[0]?.runtimeCapabilities?.availableArtifactProviders, [
        "artifact-alpha",
        "artifact-beta",
      ]);

      // Disable all plugins live over artifact_op
      q1.queue.push({
        job: {
          jobId: "op-disable-all",
          runId: "system",
          kind: "artifact_op",
          deviceIds: [],
          deadlineAt: Date.now() + 30_000,
          artifactOp: {
            providerId: "core",
            op: "set_artifact_plugins",
            params: { artifactPlugins: [] },
          },
        },
        ack: async () => {},
        nak: async () => {},
        inProgress: async () => {},
      } as never);

      const deadline = Date.now() + 5_000;
      while (q1.results.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(q1.results[0]?.outcome, "ok");
      assert.deepEqual(q1.results[0]?.runtimeCapabilities?.artifactProviders, []);
      assert.deepEqual(q1.results[0]?.artifacts, []);
      assert.ok(q1.heartbeats.length >= 2, "must emit immediate heartbeat on set_artifact_plugins");
      assert.deepEqual(q1.heartbeats.at(-1)?.runtimeCapabilities?.artifactProviders, []);

      // Verify runner.json deleted legacy top-level artifactPlugins and persisted runtimePolicy.artifactPlugins: []
      const rawCfg = await fs.readFile(path.join(configDir, "runner.json"), "utf8");
      const rawObj = JSON.parse(rawCfg) as Record<string, unknown>;
      assert.equal(Object.hasOwn(rawObj, "artifactPlugins"), false);
      const parsedCfg = parseRunnerConfig(rawCfg, "runner.json");
      assert.deepEqual(parsedCfg.runtimePolicy?.artifactPlugins, []);
    } finally {
      await h1.stop();
    }

    // Restart runner daemon: removed plugin MUST stay removed across restart!
    const q2 = makeQueueBus();
    const h2 = await bootRunnerDaemon({
      configDir,
      bus: q2.bus,
      wall: createHostTestWallPlugin(),
      devicePlugins: createBuiltinDevicePlugins(),
      heartbeatIntervalMs: 60_000,
      pollTimeoutMs: 25,
    });
    try {
      assert.deepEqual(q2.heartbeats[0]?.runtimeCapabilities?.artifactProviders, []);
      assert.deepEqual(q2.heartbeats[0]?.runtimeCapabilities?.availableArtifactProviders, [
        "artifact-alpha",
        "artifact-beta",
      ]);
    } finally {
      await h2.stop();
    }

    // parseRunnerConfig preserves lockArtifactPlugins
    const lockedCfg = parseRunnerConfig(
      JSON.stringify({
        machineId: "m-1",
        controlUrl: "http://127.0.0.1:8800",
        natsUrl: "nats://127.0.0.1:4222",
        runtimePolicy: { lockArtifactPlugins: true, artifactPlugins: [] },
      }),
      "runner.json",
    );
    assert.equal(lockedCfg.runtimePolicy?.lockArtifactPlugins, true);
    assert.deepEqual(lockedCfg.runtimePolicy?.artifactPlugins, []);
  } finally {
    if (prevPluginsDir === undefined) delete process.env.THERMITE_PLUGINS_DIR;
    else process.env.THERMITE_PLUGINS_DIR = prevPluginsDir;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("runtime provisioner serializes concurrent policy ops and guards activeRefs TOCTOU races", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-policy-race-"));
  try {
    const persistedHistory: RunnerRuntimePolicy[] = [];
    let releaseBetaLoad!: () => void;
    const betaLoadStarted = new Promise<void>((resolve) => {
      releaseBetaLoad = resolve;
    });
    let continueBetaLoad!: () => void;
    const betaGate = new Promise<void>((resolve) => {
      continueBetaLoad = resolve;
    });

    const makeProv = (id: string, prefix: string): RuntimeArtifactProvider => ({
      id,
      version: "1.0.0",
      mountPrefixes: [prefix],
      listArtifacts: async () => [],
      resolveArtifact: async () => null,
      prepareArtifact: async () => {
        const hostPath = path.join(dir, id, "data");
        await fs.mkdir(hostPath, { recursive: true });
        return { kind: "dir", hostPath, release: async () => {} };
      },
    });

    const prov = createRuntimeProvisioner({
      workRoot: path.join(dir, "work"),
      machineId: "m-race",
      wallBoundary: "app",
      policy: { artifactStorage: "runner_host" },
      artifactProviders: [makeProv("artifact-alpha", "/alpha/")],
      availableArtifactProviders: ["artifact-alpha", "artifact-beta"],
      persistPolicy: async (next) => {
        await new Promise((r) => setTimeout(r, 15));
        persistedHistory.push({ ...next });
      },
      loadArtifactProvider: async (slug) => {
        if (slug === "artifact-beta") {
          releaseBetaLoad();
          await betaGate;
          return makeProv("artifact-beta", "/beta/");
        }
        return undefined;
      },
    });

    // 1. Concurrent set_artifact_plugins + set_storage_target serialize without losing either field
    const pPlugins = prov.runArtifactOp({
      jobId: "op-plugins-1",
      op: "set_artifact_plugins",
      params: { artifactPlugins: ["artifact-alpha", "artifact-beta"] },
    });
    await betaLoadStarted;
    const pStorage = prov.runArtifactOp({
      jobId: "op-storage-1",
      op: "set_storage_target",
      params: { artifactStorage: "runner_host" },
    });
    continueBetaLoad();
    const [resPlugins, resStorage] = await Promise.all([pPlugins, pStorage]);
    assert.equal(resPlugins.ok, true);
    assert.equal(resStorage.ok, true);
    const finalPolicy = persistedHistory.at(-1);
    assert.deepEqual(finalPolicy?.artifactPlugins, ["artifact-alpha", "artifact-beta"]);
    assert.equal(finalPolicy?.artifactStorage, "runner_host");

    // 2. TOCTOU activeRefs guard: if a job mounts an artifact while loadArtifactProvider awaits,
    //    set_artifact_plugins must fail with 409 CONFLICT and NOT mutate policy or providers.
    let releaseGamma!: () => void;
    let gammaEntered!: () => void;
    const gammaStarted = new Promise<void>((r) => {
      gammaEntered = r;
    });
    const gammaGate = new Promise<void>((r) => {
      releaseGamma = r;
    });
    let toctouPersisted = 0;
    const prov2 = createRuntimeProvisioner({
      workRoot: path.join(dir, "work-2"),
      machineId: "m-toctou",
      wallBoundary: "app",
      artifactProviders: [makeProv("artifact-alpha", "/data/")],
      availableArtifactProviders: ["artifact-alpha", "artifact-gamma"],
      persistPolicy: async () => {
        toctouPersisted += 1;
      },
      loadArtifactProvider: async (slug) => {
        if (slug === "artifact-gamma") {
          gammaEntered();
          await gammaGate;
          return makeProv("artifact-gamma", "/models/");
        }
        return undefined;
      },
    });
    const pendingSwap = prov2.runArtifactOp({
      jobId: "op-toctou",
      op: "set_artifact_plugins",
      params: { artifactPlugins: ["artifact-gamma"] },
    });
    await gammaStarted;
    const prepared = await prov2.prepare({
      jobId: "job-toctou",
      skipImage: true,
      runtime: {
        mounts: [
          {
            artifact: "artifact-alpha/x",
            target: "/data/x",
            provider: "artifact-alpha",
            source: "demo://x",
          },
        ],
      },
    });
    try {
      releaseGamma();
      const swapRes = await pendingSwap;
      assert.equal(swapRes.ok, false);
      assert.equal(swapRes.code, "CONFLICT");
      assert.equal(toctouPersisted, 0, "must not persist policy when activeRefs appeared mid-load");
      assert.deepEqual((await prov2.getCapabilities({ wallBoundary: "app" })).artifactProviders, [
        "artifact-alpha",
      ]);
    } finally {
      await prepared.release();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
