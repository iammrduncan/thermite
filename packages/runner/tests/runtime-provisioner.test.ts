import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { RuntimeArtifactProvider } from "@thermite/core/plugin";
import {
  type ContainerExecRunner,
  createRuntimeProvisioner,
  matchImageGlob,
} from "../src/index.ts";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const DIGEST_C = `sha256:${"c".repeat(64)}`;

type MockImage = { id: string; size: number; repoDigests: string[] };

function createMockContainerEngine(initial?: Record<string, MockImage>) {
  const images = new Map<string, MockImage>(Object.entries(initial ?? {}));
  const calls: Array<{ argv: readonly string[]; env?: Record<string, string | undefined> }> = [];

  const execRunner: ContainerExecRunner = async (argv, opts) => {
    calls.push({ argv: [...argv], env: opts?.env ? { ...opts.env } : undefined });
    if (opts?.signal?.aborted) {
      return {
        exitCode: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        killedFor: "cancelled",
        timedOut: false,
        cancelled: true,
      };
    }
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
    if (sub === "image" && sub2 === "inspect") {
      const ref = argv[argv.length - 1] ?? "";
      const img = images.get(ref);
      if (!img) {
        return {
          exitCode: 125,
          signal: null,
          stdout: "",
          stderr: `Error: image ${ref} not known`,
          timedOut: false,
          cancelled: false,
        };
      }
      return {
        exitCode: 0,
        signal: null,
        stdout: `${img.id}|${img.size}|${img.repoDigests.join(",")}\n`,
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "pull") {
      const ref = argv[argv.length - 1] ?? "";
      opts?.onChunk?.({ stream: "stdout", data: `Trying to pull ${ref}...\n`, atMs: Date.now() });
      const digest = ref.includes("@sha256:") ? ref.slice(ref.indexOf("sha256:")) : DIGEST_A;
      const repo = ref.split(":")[0]?.split("@")[0] ?? ref;
      images.set(ref, { id: digest, size: 500_000_000, repoDigests: [`${repo}@${digest}`] });
      return {
        exitCode: 0,
        signal: null,
        stdout: `Pulled ${ref}\n`,
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "build") {
      const tIdx = argv.indexOf("-t");
      const tag = tIdx >= 0 ? (argv[tIdx + 1] ?? "") : "";
      opts?.onChunk?.({
        stream: "stdout",
        data: `STEP 1/2: FROM ubuntu:24.04\n`,
        atMs: Date.now(),
      });
      const digest = images.size % 2 === 0 ? DIGEST_B : DIGEST_C;
      images.set(tag, { id: digest, size: 800_000_000, repoDigests: [] });
      return {
        exitCode: 0,
        signal: null,
        stdout: `Successfully tagged ${tag}\n`,
        stderr: "",
        timedOut: false,
        cancelled: false,
      };
    }
    if (sub === "rmi") {
      const ref = argv[argv.length - 1] ?? "";
      if (images.delete(ref)) {
        return {
          exitCode: 0,
          signal: null,
          stdout: `Untagged: ${ref}\n`,
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      for (const [k, v] of images) {
        if (v.id === ref || v.repoDigests.includes(ref)) {
          images.delete(k);
          return {
            exitCode: 0,
            signal: null,
            stdout: `Deleted: ${ref}\n`,
            stderr: "",
            timedOut: false,
            cancelled: false,
          };
        }
      }
      return {
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "no such image",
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

  return { images, calls, execRunner };
}

test("RuntimeProvisioner enforces imagePolicyMode allowlist, requireDigestPin, and allowDockerfileBuild", async () => {
  assert.equal(matchImageGlob("ghcr.io/acme/cuda:12.8", "ghcr.io/acme/*"), true);
  assert.equal(matchImageGlob("docker.io/evil/img:latest", "ghcr.io/acme/*"), false);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-policy-"));
  try {
    const eng = createMockContainerEngine();
    const restricted = createRuntimeProvisioner({
      workRoot: dir,
      machineId: "gpu-node-01",
      engine: "podman",
      execRunner: eng.execRunner,
      policy: {
        imagePolicyMode: "allowlist",
        allowedImages: ["ghcr.io/acme/*", "nvcr.io/nvidia/*"],
        requireDigestPin: true,
        allowDockerfileBuild: false,
      },
    });

    await assert.rejects(
      () => restricted.prepare({ jobId: "j1", runtime: { image: "docker.io/custom/foo:latest" } }),
      /Runtime image 'docker\.io\/custom\/foo:latest' is blocked by gpu-node-01 allowedImages policy/,
    );
    await assert.rejects(
      () => restricted.prepare({ jobId: "j2", runtime: { image: "ghcr.io/acme/cuda:12.8" } }),
      /must be pinned with @sha256:/,
    );
    await assert.rejects(
      () =>
        restricted.prepare({
          jobId: "j3",
          runtime: { dockerfileBytes: "FROM ubuntu:24.04\nRUN true\n" },
        }),
      /allowDockerfileBuild: false/,
    );

    const pinned = `ghcr.io/acme/cuda@${DIGEST_A}`;
    const ok = await restricted.prepare({ jobId: "j4", runtime: { image: pinned } });
    assert.equal(ok.image, pinned);
    assert.equal(ok.imageDigest, DIGEST_A);
    assert.equal(ok.cacheHit, false);
    await ok.release();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("RuntimeProvisioner pulls on miss, reuses on hit, builds Dockerfile in zero-secret isolated temp dir with content-addressed caching", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-build-"));
  const ws = path.join(dir, "ws");
  await fs.mkdir(ws, { recursive: true });
  await fs.writeFile(path.join(ws, "main.c"), "int main() { return 0; }\n", "utf8");
  await fs.writeFile(path.join(ws, "deps.txt"), "zlib==1.3\n", "utf8");

  const prevSecret = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-openai-sentinel-never-reach-build";
  try {
    const eng = createMockContainerEngine();
    let clock = 1_700_000_000_000;
    const prov = createRuntimeProvisioner({
      workRoot: path.join(dir, "work"),
      machineId: "gpu-node-01",
      engine: "podman",
      execRunner: eng.execRunner,
      arch: "x64",
      now: () => (clock += 100),
    });

    // 1. OCI image pull (miss) -> streams [prepare_runtime] lines -> second prepare is cache hit
    const lines1: string[] = [];
    const p1 = await prov.prepare({
      jobId: "j-img-1",
      runtime: { image: "ghcr.io/acme/cuda:12.8" },
      onLine: (_s, line) => lines1.push(line),
    });
    assert.equal(p1.cacheHit, false);
    assert.equal(p1.imageDigest, DIGEST_A);
    assert.equal(p1.image, `ghcr.io/acme/cuda@${DIGEST_A}`);
    assert.ok(lines1.some((l) => l.startsWith("[prepare_runtime] stage=preparing")));
    assert.ok(lines1.some((l) => l.startsWith("[prepare_runtime] stage=pulling")));
    assert.ok(lines1.some((l) => l.includes("Trying to pull ghcr.io/acme/cuda:12.8")));
    assert.ok(lines1.some((l) => l.startsWith("[prepare_runtime] stage=ready")));
    await p1.release();

    const lines2: string[] = [];
    const p2 = await prov.prepare({
      jobId: "j-img-2",
      runtime: { image: "ghcr.io/acme/cuda:12.8" },
      onLine: (_s, line) => lines2.push(line),
    });
    assert.equal(p2.cacheHit, true);
    assert.equal(
      lines2.some((l) => l.startsWith("[prepare_runtime] stage=preparing")),
      false,
      "image cache hit must check local cache BEFORE emitting spurious stage=preparing",
    );
    assert.ok(lines2.some((l) => l.startsWith("[prepare_runtime] stage=cached")));
    assert.ok(lines2.some((l) => l.startsWith("[prepare_runtime] stage=ready")));
    assert.equal(
      eng.calls.filter((c) => c.argv[1] === "pull").length,
      1,
      "cache hit must NOT invoke pull a second time",
    );
    await p2.release();

    // 2. Dockerfile build uses isolated scrubbed env (no OPENAI_API_KEY) and narrowed content-addressed tag
    const df = "FROM ubuntu:24.04\nARG ZIG_VER=0.14\nCOPY deps.txt /deps.txt\nRUN echo ok\n";
    const buildLines: string[] = [];
    const b1 = await prov.prepare({
      jobId: "j-df-1",
      workspaceDir: ws,
      runtime: {
        dockerfile: ".thermite/Dockerfile",
        dockerfileBytes: df,
        buildArgs: { ZIG_VER: "0.14" },
      },
      onLine: (_s, line) => buildLines.push(line),
    });
    assert.equal(b1.cacheHit, false);
    assert.match(b1.image ?? "", /^localhost\/thermite-rt:[a-f0-9]{16}$/);
    assert.ok(buildLines.some((l) => l.startsWith("[prepare_runtime] stage=building")));
    const buildCall = eng.calls.find((c) => c.argv[1] === "build");
    assert.ok(buildCall);
    assert.ok(buildCall.argv.includes("--pull=missing"));
    assert.ok(buildCall.argv.includes("--build-arg"));
    assert.ok(buildCall.argv.includes("ZIG_VER=0.14"));
    assert.equal(
      buildCall.env?.OPENAI_API_KEY,
      undefined,
      "podman build env MUST scrub host secrets",
    );
    await b1.release();

    // Editing unrelated source file (not referenced by COPY/ADD) stays a cache hit with identical tag
    await fs.writeFile(path.join(ws, "main.c"), "int main() { return 1; }\n", "utf8");
    const buildHitLines: string[] = [];
    const b2 = await prov.prepare({
      jobId: "j-df-2",
      workspaceDir: ws,
      runtime: {
        dockerfile: ".thermite/Dockerfile",
        dockerfileBytes: df,
        buildArgs: { ZIG_VER: "0.14" },
      },
      onLine: (_s, line) => buildHitLines.push(line),
    });
    assert.equal(b2.cacheHit, true);
    assert.equal(b2.image, b1.image);
    assert.equal(
      buildHitLines.some((l) => l.startsWith("[prepare_runtime] stage=preparing")),
      false,
      "Dockerfile cache hit must check local cache BEFORE emitting spurious stage=preparing",
    );
    assert.ok(buildHitLines.some((l) => l.startsWith("[prepare_runtime] stage=cached")));
    assert.ok(buildHitLines.some((l) => l.startsWith("[prepare_runtime] stage=ready")));
    await b2.release();

    // Mutating COPY-referenced context file invalidates content-addressed tag and triggers rebuild
    await fs.writeFile(path.join(ws, "deps.txt"), "zlib==1.3.1\n", "utf8");
    const b3 = await prov.prepare({
      jobId: "j-df-3",
      workspaceDir: ws,
      runtime: {
        dockerfile: ".thermite/Dockerfile",
        dockerfileBytes: df,
        buildArgs: { ZIG_VER: "0.14" },
      },
    });
    assert.equal(b3.cacheHit, false);
    assert.notEqual(b3.image, b1.image);
    await b3.release();

    // AbortSignal cancels pull cleanly
    const ac = new AbortController();
    ac.abort("user_cancel");
    await assert.rejects(
      () =>
        prov.prepare({
          jobId: "j-abort",
          runtime: { image: "ghcr.io/acme/new-image:1.0" },
          signal: ac.signal,
        }),
      /cancelled/i,
    );
  } finally {
    if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevSecret;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("RuntimeProvisioner resolves named :ro artifacts without leaking host paths and prunes LRU cache safely skipping active images", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-art-"));
  const secretHostDir = path.join(dir, "private-srv-secret-mount-path");
  const modelDir = path.join(secretHostDir, "llama-3");
  const manifestFile = path.join(secretHostDir, "bench.json");
  await fs.mkdir(modelDir, { recursive: true });
  await fs.writeFile(manifestFile, '{"v":1}\n', "utf8");

  try {
    const provider: RuntimeArtifactProvider = {
      id: "artifact-plugin-test",
      version: "1.0.0",
      listArtifacts: async () => [
        { name: "datasets/from-plugin", kind: "file", sizeBytes: 8, available: true },
      ],
      resolveArtifact: async (name) =>
        name === "datasets/from-plugin" ? { hostPath: manifestFile, kind: "file" } : null,
    };
    const eng = createMockContainerEngine();
    let clock = 1_700_000_000_000;
    const prov = createRuntimeProvisioner({
      workRoot: path.join(dir, "work"),
      machineId: "gpu-node-01",
      engine: "podman",
      execRunner: eng.execRunner,
      artifactProviders: [provider],
      now: () => (clock += 1_000),
      policy: {
        maxCacheGb: 40,
        artifacts: {
          "models/llama-3": modelDir,
          "datasets/missing-on-disk": path.join(secretHostDir, "does-not-exist"),
        },
      },
    });

    // listArtifacts returns strictly logical metadata — NEVER host paths!
    const listed = await prov.listArtifacts();
    const serialized = JSON.stringify(listed);
    assert.equal(serialized.includes("private-srv-secret-mount-path"), false);
    assert.deepEqual(
      listed.map((a) => ({ name: a.name, kind: a.kind, available: a.available })),
      [
        { name: "datasets/from-plugin", kind: "file", available: true },
        { name: "datasets/missing-on-disk", kind: "dir", available: false },
        { name: "models/llama-3", kind: "dir", available: true },
      ],
    );

    // Mounts resolve via realpath + env bindings; optional missing mount is skipped cleanly
    const prep = await prov.prepare({
      jobId: "j-art-ok",
      runtime: {
        image: "ghcr.io/acme/img-active:1",
        mounts: [
          { artifact: "models/llama-3", target: "/models/llama-3", env: "MODEL_PATH" },
          { artifact: "datasets/from-plugin", target: "/data/bench.json", env: "BENCH_FILE" },
          { artifact: "datasets/optional-none", target: "/data/opt", optional: true },
        ],
      },
    });
    assert.equal(prep.mounts.length, 2);
    assert.deepEqual(prep.mounts[0], {
      source: await fs.realpath(modelDir),
      target: "/models/llama-3",
    });
    assert.deepEqual(prep.mounts[1], {
      source: await fs.realpath(manifestFile),
      target: "/data/bench.json",
    });
    assert.equal(prep.env.MODEL_PATH, "/models/llama-3");
    assert.equal(prep.env.BENCH_FILE, "/data/bench.json");

    // Missing required artifact fails fast WITHOUT leaking host path
    await assert.rejects(
      () =>
        prov.prepare({
          jobId: "j-art-miss",
          runtime: {
            mounts: [{ artifact: "datasets/missing-on-disk", target: "/data/miss" }],
          },
        }),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        assert.match(msg, /missing required read-only artifact 'datasets\/missing-on-disk'/);
        assert.equal(msg.includes("private-srv-secret-mount-path"), false);
        return true;
      },
    );

    // Rejects invalid target mount prefix (/etc, /workspace, ..)
    for (const badTarget of ["/etc/passwd", "/workspace/evil", "/models/../etc/shadow"]) {
      await assert.rejects(
        () =>
          prov.prepare({
            jobId: "j-bad-tgt",
            runtime: { mounts: [{ artifact: "models/llama-3", target: badTarget }] },
          }),
        /Invalid artifact mount target/,
      );
    }

    // Build a second image (unpinned after release) while prep (DIGEST_A) stays ACTIVE!
    const idlePrep = await prov.prepare({
      jobId: "j-idle",
      runtime: { dockerfileBytes: "FROM alpine:3.20\nRUN true\n" },
    });
    await idlePrep.release();

    // pruneCache({ all: true }) MUST skip active DIGEST_A and reclaim only idlePrep!
    const p1 = await prov.pruneCache({ all: true });
    assert.equal(p1.prunedRefs.length, 1);
    assert.equal(p1.prunedRefs[0], idlePrep.image);
    assert.equal(p1.reclaimedBytes, 800_000_000);
    assert.equal(p1.cacheUsedBytes, 500_000_000);

    // Once active prep releases, pruneCache({ all: true }) reclaims it too!
    await prep.release();
    const p2 = await prov.pruneCache({ all: true });
    assert.equal(p2.reclaimedBytes, 500_000_000);
    assert.equal(p2.cacheUsedBytes, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("MED-08 & HIGH-07: RuntimeProvisioner deduplicates consecutive identical [prepare_runtime] stage transitions and lists managed OCI volumes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-dedup-vol-"));
  try {
    const mockVolumes = [
      {
        Name: "thermite-art-ml-1111222233334444",
        Labels: {
          "thermite.managed": "true",
          "com.usethermite.artifact.provider": "machinelearning-models",
          "com.usethermite.artifact.slug": "ml/demo-vol",
          "com.usethermite.artifact.digest": DIGEST_A,
          "com.usethermite.artifact.sizeBytes": "4096",
        },
      },
      {
        Name: "unsafe-foreign-volume",
        Labels: { "thermite.managed": "true" },
      },
    ];
    const execRunner: ContainerExecRunner = async (argv) => {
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
          stdout: "podman 5.2\n",
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      if (sub === "volume" && sub2 === "ls") {
        return {
          exitCode: 0,
          signal: null,
          stdout: `${mockVolumes.map((v) => v.Name).join("\n")}\n`,
          stderr: "",
          timedOut: false,
          cancelled: false,
        };
      }
      if (sub === "volume" && sub2 === "inspect") {
        const requested = new Set(argv.slice(3));
        const matched = mockVolumes.filter((v) => requested.has(v.Name));
        return {
          exitCode: 0,
          signal: null,
          stdout: JSON.stringify(matched),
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

    const dupProvider: RuntimeArtifactProvider = {
      id: "machinelearning-models",
      version: "1.0.0",
      listArtifacts: async () => [],
      resolveArtifact: async () => null,
      prepareArtifact: async (req, ctx) => {
        ctx.onProgress?.({
          artifact: req.mount.artifact,
          stage: "pending",
          bytesDone: 0,
          bytesTotal: 0,
        });
        ctx.onProgress?.({
          artifact: req.mount.artifact,
          stage: "cached",
          bytesDone: 4096,
          bytesTotal: 4096,
          digest: DIGEST_A,
        });
        return {
          kind: "volume",
          volumeName: "thermite-art-ml-1111222233334444",
          digest: DIGEST_A,
          cacheHit: true,
          release: async () => {},
        };
      },
    };

    const prov = createRuntimeProvisioner({
      workRoot: dir,
      machineId: "gpu-dedup-1",
      engine: "podman",
      execRunner,
      artifactProviders: [dupProvider],
    });

    // 1. Consecutive identical [prepare_runtime] stage transitions (pending/cached) must be deduplicated
    const lines: string[] = [];
    const prep = await prov.prepare({
      jobId: "j-dedup-1",
      runtime: {
        mounts: [
          {
            artifact: "ml/demo-vol",
            provider: "machinelearning-models",
            target: "/models/demo-vol",
          },
        ],
      },
      onLine: (_s, line) => lines.push(line),
    });
    await prep.release();
    const pendingLines = lines.filter((l) => l.includes("artifactStage=pending"));
    const cachedLines = lines.filter((l) => l.includes("artifactStage=cached"));
    assert.equal(pendingLines.length, 1, `expected 1 pending line, got ${JSON.stringify(lines)}`);
    assert.equal(cachedLines.length, 1, `expected 1 cached line, got ${JSON.stringify(lines)}`);

    // 2. listVolumes returns validated managed OCI volumes with parsed labels
    const vols = await prov.listVolumes({
      "com.usethermite.artifact.provider": "machinelearning-models",
    });
    assert.equal(vols.length, 1);
    assert.equal(vols[0]?.name, "thermite-art-ml-1111222233334444");
    assert.equal(vols[0]?.labels["com.usethermite.artifact.slug"], "ml/demo-vol");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("RuntimeProvisioner emits [prepare_runtime] stage=ready on skipImage and mount-only prepares", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-skipimg-"));
  const modelDir = path.join(dir, "model");
  await fs.mkdir(modelDir, { recursive: true });
  try {
    const prov = createRuntimeProvisioner({
      workRoot: path.join(dir, "work"),
      machineId: "host-node-01",
      wallBoundary: "app",
      policy: {
        artifacts: { "models/local": modelDir },
      },
    });

    // 1. skipImage: true with image + mounts (e.g. --wall host) must still emit stage=ready
    const skipLines: string[] = [];
    const pSkip = await prov.prepare({
      jobId: "j-skip-1",
      skipImage: true,
      runtime: {
        image: "ghcr.io/acme/ignored-on-host:1",
        mounts: [{ artifact: "models/local", target: "/models/local", env: "MODEL_DIR" }],
      },
      onLine: (_s, line) => skipLines.push(line),
    });
    assert.ok(
      skipLines.some((l) => l.startsWith("[prepare_runtime] stage=ready")),
      `skipImage prepare must emit [prepare_runtime] stage=ready, got ${JSON.stringify(skipLines)}`,
    );
    await pSkip.release();

    // 2. Mount-only prepare (no image/dockerfile) must also emit stage=ready
    const mountOnlyLines: string[] = [];
    const pMount = await prov.prepare({
      jobId: "j-mount-only-1",
      runtime: {
        mounts: [{ artifact: "models/local", target: "/models/local" }],
      },
      onLine: (_s, line) => mountOnlyLines.push(line),
    });
    assert.ok(
      mountOnlyLines.some((l) => l.startsWith("[prepare_runtime] stage=ready")),
      `mount-only prepare must emit [prepare_runtime] stage=ready, got ${JSON.stringify(mountOnlyLines)}`,
    );
    await pMount.release();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
