import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { isValidSafeVolumeName } from "@thermite/core/api";
import type { RuntimeArtifactVolumeStageSpec } from "@thermite/core/plugin";
import { createCasCache } from "../src/cas-cache.ts";
import { downloadFileWithVerify } from "../src/fetcher.ts";
import { createRunnerArtifactProvider } from "../src/runner-adapter.ts";
import { scanLocalModels } from "../src/scanner.ts";
import { volumeNameForDigest } from "../src/volume-staging.ts";

const PUBLIC_IP = "203.0.113.10";
const COMMIT_A = "abcdef0123456789abcdef0123456789abcdef01";
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

describe("machinelearning-models runner fetcher, CAS cache, volume staging & local scanner", () => {
  test("fetcher supports Range resume, streaming SHA-256, and rejects corrupted/truncated payloads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-fetch-"));
    try {
      const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ");
      const digest = sha256(payload);
      const partPath = join(dir, "staging", "model.part");
      await mkdir(join(dir, "staging"), { recursive: true });
      // Pre-seed partial first 10 bytes to prove Range resume!
      await writeFile(partPath, payload.subarray(0, 10));

      let sawRange: string | null = null;
      const rangeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        const hdrs = new Headers(init?.headers);
        sawRange = hdrs.get("range");
        if (sawRange === "bytes=10-") {
          const rest = payload.subarray(10);
          return new Response(rest, {
            status: 206,
            headers: {
              "content-length": String(rest.byteLength),
              "content-range": `bytes 10-${payload.byteLength - 1}/${payload.byteLength}`,
            },
          });
        }
        return new Response(payload, {
          status: 200,
          headers: { "content-length": String(payload.byteLength) },
        });
      }) as typeof fetch;

      const progressEvents: number[] = [];
      const res = await downloadFileWithVerify({
        url: "https://cdn-lfs.hf.co/model.gguf",
        destPartPath: partPath,
        expectedSha256: digest,
        expectedSize: payload.byteLength,
        fetch: rangeFetch,
        resolveHost: async () => [PUBLIC_IP],
        onProgress: (p) => progressEvents.push(p.bytesDownloaded),
      });
      assert.equal(sawRange, "bytes=10-");
      assert.equal(res.resumed, true);
      assert.equal(res.sha256, digest);
      assert.equal(res.sizeBytes, payload.byteLength);
      assert.ok(progressEvents.length >= 1);
      assert.deepEqual(await readFile(partPath), payload);

      // Corrupted SHA-256 deletes .part and throws
      const badPart = join(dir, "staging", "bad.part");
      await assert.rejects(
        () =>
          downloadFileWithVerify({
            url: "https://cdn-lfs.hf.co/bad.gguf",
            destPartPath: badPart,
            expectedSha256: "f".repeat(64),
            expectedSize: payload.byteLength,
            fetch: rangeFetch,
            resolveHost: async () => [PUBLIC_IP],
          }),
        /SHA-256 checksum mismatch/,
      );
      await assert.rejects(() => stat(badPart));

      // Truncated size mismatch deletes .part and throws
      const truncPart = join(dir, "staging", "trunc.part");
      await assert.rejects(
        () =>
          downloadFileWithVerify({
            url: "https://cdn-lfs.hf.co/trunc.gguf",
            destPartPath: truncPart,
            expectedSha256: digest,
            expectedSize: payload.byteLength + 100,
            fetch: rangeFetch,
            resolveHost: async () => [PUBLIC_IP],
          }),
        /size mismatch/,
      );
      await assert.rejects(() => stat(truncPart));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CAS cache stores sharded blobs, materializes immutable manifest.json snapshots, and protects activeRefs on prune", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-cas-"));
    try {
      const cas = createCasCache({ cacheDir: dir, maxCacheGb: 200, minFreeDiskGb: 0 });
      const weights = Buffer.from("gguf-fake-weight-bytes-123456");
      const wSha = sha256(weights);
      const partPath = cas.makeStagingPartPath("job-1", "model.gguf");
      await cas.ensureDirs();
      await writeFile(partPath, weights);

      const blobPath = await cas.commitBlobFromPart(partPath, wSha);
      assert.ok(blobPath.includes(join("blobs", "sha256", wSha.slice(0, 2), wSha)));

      const { hostPath } = await cas.materializeSnapshot({
        slug: "ml/qwen-test",
        digest: `sha256:${wSha}`,
        sourceKind: "huggingface",
        repoId: "Qwen/Test-GGUF",
        revision: "main",
        commitSha: COMMIT_A,
        format: "gguf",
        hasPickleWeights: false,
        pinned: false,
        files: [{ path: "model.gguf", sizeBytes: weights.byteLength, sha256: wSha }],
      });

      const manifest = JSON.parse(await readFile(join(hostPath, "manifest.json"), "utf8")) as {
        schemaVersion: number;
        artifact: string;
        commitSha: string;
        files: Array<{ path: string; sha256: string }>;
      };
      assert.equal(manifest.schemaVersion, 1);
      assert.equal(manifest.artifact, "ml/qwen-test");
      assert.equal(manifest.commitSha, COMMIT_A);
      assert.equal(manifest.files[0]?.sha256, wSha);

      const verifyOk = await cas.verifySnapshot("ml/qwen-test");
      assert.equal(verifyOk.ok, true);
      assert.equal(verifyOk.checkedFiles, 1);

      // Acquire active run ref -> prune MUST skip active snapshot!
      const release = cas.acquireRef("ml/qwen-test", `sha256:${wSha}`);
      const blocked = await cas.prune({ all: true });
      assert.deepEqual(blocked.prunedRefs, []);
      assert.deepEqual(blocked.skippedActiveRefs, ["ml/qwen-test"]);
      assert.equal(await cas.hasBlob(wSha), true);

      // Release ref -> prune removes snapshot and GCs unreferenced blob!
      await release();
      await release(); // idempotent double-release
      const pruned = await cas.prune({ all: true });
      assert.deepEqual(pruned.prunedRefs, ["ml/qwen-test"]);
      assert.equal(await cas.hasBlob(wSha), false);
    } finally {
      await chmod(dir, 0o755).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runner-adapter container_volume mode passes prepToken only via stdinJson, never argv, enforces activeRefs, and keeps listArtifacts < 5ms", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-vol-"));
    try {
      const stagedCalls: RuntimeArtifactVolumeStageSpec[] = [];
      const removedVolumes: string[] = [];
      const fakePrepToken = `thm_ml_${"c".repeat(48)}`;
      const modelBytes = Buffer.from("model-bytes-volume-stage");
      const modelSha = sha256(modelBytes);
      let brokerManifestCalls = 0;

      const provider = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-container-1",
        storageTarget: "container_volume",
        maxArtifactCacheGb: 200,
        minFreeDiskGb: 0,
        resolveHost: async () => [PUBLIC_IP],
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const u = String(input);
          if (u.endsWith("/v1/plugins/machinelearning-models/broker/manifest")) {
            brokerManifestCalls += 1;
            assert.equal(
              new Headers(init?.headers).get("authorization"),
              `Bearer ${fakePrepToken}`,
            );
            return new Response(
              JSON.stringify({
                sourceKind: "huggingface",
                repoId: "Org/Demo",
                revision: COMMIT_A,
                commitSha: COMMIT_A,
                format: "gguf",
                hasPickleWeights: false,
                totalBytes: modelBytes.byteLength,
                manifestDigest: `sha256:${modelSha}`,
                files: [
                  {
                    path: "demo.gguf",
                    sizeBytes: modelBytes.byteLength,
                    sha256: modelSha,
                    isLfs: true,
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          // Direct HF API call must NOT happen when prepToken + controlUrl are present!
          return new Response("Unauthorized", { status: 401 });
        }) as typeof fetch,
        stageIntoVolume: async (spec) => {
          stagedCalls.push(spec);
        },
      });

      assert.equal(provider.id, "machinelearning-models");
      assert.deepEqual(provider.mountPrefixes, ["/models/"]);

      assert.ok(provider.prepareArtifact && provider.pruneCache);
      const prepared = await provider.prepareArtifact(
        {
          jobId: "job-vol-1",
          storageTarget: "container_volume",
          controlUrl: "https://control.example.org",
          prepToken: fakePrepToken,
          mount: {
            artifact: "ml/demo-vol",
            target: "/models/demo-vol",
            env: "MODEL_PATH",
            provider: "machinelearning-models",
            source: "hf:Org/Demo",
            revision: COMMIT_A,
          },
        },
        { signal: new AbortController().signal },
      );

      assert.ok(prepared);
      assert.equal(prepared.kind, "volume");
      assert.ok(prepared.volumeName && isValidSafeVolumeName(prepared.volumeName));
      assert.equal(prepared.env?.HF_HUB_OFFLINE, "1");
      assert.equal(prepared.env?.TRANSFORMERS_OFFLINE, "1");
      assert.equal(prepared.env?.MODEL_PATH, "/models/demo-vol");
      assert.equal(stagedCalls.length, 1);
      assert.equal(brokerManifestCalls, 1);

      // Security invariant: prepToken NEVER in argv or env, ONLY in stdinJson!
      const stageSpec = stagedCalls[0];
      assert.ok(stageSpec);
      assert.equal(stageSpec.argv.join(" ").includes(fakePrepToken), false);
      assert.equal(JSON.stringify(stageSpec.env ?? {}).includes(fakePrepToken), false);
      assert.ok(stageSpec.stdinJson?.includes(fakePrepToken));
      // HIGH-07: newly staged volumes carry thermite.managed=true + metadata labels for startup rediscovery
      assert.equal(stageSpec.labels["thermite.managed"], "true");
      assert.equal(stageSpec.labels["com.usethermite.artifact.provider"], "machinelearning-models");
      assert.equal(stageSpec.labels["com.usethermite.artifact.format"], "gguf");
      assert.equal(stageSpec.labels["com.usethermite.artifact.revision"], COMMIT_A);
      assert.equal(stageSpec.labels["com.usethermite.artifact.hasPickleWeights"], "false");
      assert.ok(stageSpec.labels["com.usethermite.artifact.verifiedAt"]);

      // Verify deterministic volume naming
      assert.equal(
        volumeNameForDigest(`sha256:${modelSha}`),
        `thermite-art-ml-${modelSha.slice(0, 16)}`,
      );

      // Active run ref blocks volume rm!
      const blockedPrune = await provider.pruneCache({ all: true });
      assert.deepEqual(blockedPrune.skippedActiveRefs, ["ml/demo-vol"]);
      assert.equal(removedVolumes.length, 0);

      // Fast < 5 ms in-memory listArtifacts()
      const t0 = performance.now();
      const listed = await provider.listArtifacts();
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 5, `listArtifacts took ${elapsedMs}ms`);
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.kind, "volume");

      // Release -> prune calls pruneOpts.removeVolume cleanly (even without ctx.removeVolume at boot!)
      await prepared.release();
      const okPrune = await provider.pruneCache({
        all: true,
        removeVolume: async (name) => {
          removedVolumes.push(name);
        },
      });
      assert.deepEqual(okPrune.prunedRefs, ["ml/demo-vol"]);
      assert.deepEqual(removedVolumes, [prepared.volumeName]);

      // Live setStorageTarget switches mode cleanly without restart
      assert.ok(provider.setStorageTarget);
      await provider.setStorageTarget("runner_host");
      const statsAfterSwitch = await provider.getCacheStats?.();
      assert.equal(statsAfterSwitch?.usedBytes, 0);
      await provider.setStorageTarget("container_volume");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runner-adapter runner_host mode downloads, verifies, materializes immutable snapshot, serves cache hits & honors activeRefs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-host-"));
    try {
      const payload = Buffer.from("host-cas-safetensors-weights-payload");
      const fileSha = sha256(payload);
      let downloadCalls = 0;

      const provider = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-host-1",
        storageTarget: "runner_host",
        maxArtifactCacheGb: 200,
        minFreeDiskGb: 0,
        resolveHost: async () => [PUBLIC_IP],
        fetch: (async (input: string | URL | Request) => {
          const u = String(input);
          if (u.includes("/api/models/Org/HostModel/revision/")) {
            return new Response(JSON.stringify({ sha: COMMIT_A, gated: false }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (u.includes(`/api/models/Org/HostModel/tree/${COMMIT_A}`)) {
            return new Response(
              JSON.stringify([
                {
                  type: "file",
                  path: "model.safetensors",
                  size: payload.byteLength,
                  lfs: { oid: fileSha, size: payload.byteLength },
                },
              ]),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (u.includes("/Org/HostModel/resolve/")) {
            downloadCalls += 1;
            return new Response(payload, {
              status: 200,
              headers: { "content-length": String(payload.byteLength) },
            });
          }
          return new Response("Not Found", { status: 404 });
        }) as typeof fetch,
      });

      assert.ok(provider.prepareArtifact && provider.pruneCache);
      const prep1 = await provider.prepareArtifact(
        {
          jobId: "job-host-1",
          storageTarget: "runner_host",
          mount: {
            artifact: "ml/host-model",
            target: "/models/host-model",
            env: "MODEL_PATH",
            provider: "machinelearning-models",
            source: "hf:Org/HostModel",
            revision: COMMIT_A,
          },
        },
        { signal: new AbortController().signal },
      );

      assert.ok(prep1?.hostPath);
      assert.equal(prep1.kind, "dir");
      assert.equal(prep1.cacheHit, false);
      assert.equal(downloadCalls, 1);
      assert.equal(prep1.env?.HF_HUB_OFFLINE, "1");
      assert.equal(prep1.env?.TRANSFORMERS_OFFLINE, "1");
      assert.deepEqual(await readFile(join(prep1.hostPath, "model.safetensors")), payload);

      // Second prepare hits CAS snapshot with zero re-downloads
      const prep2 = await provider.prepareArtifact(
        {
          jobId: "job-host-2",
          storageTarget: "runner_host",
          mount: {
            artifact: "ml/host-model",
            target: "/models/host-model",
            provider: "machinelearning-models",
            source: "hf:Org/HostModel",
            revision: COMMIT_A,
          },
        },
        { signal: new AbortController().signal },
      );
      assert.ok(prep2);
      assert.equal(prep2.cacheHit, true);
      assert.equal(downloadCalls, 1);

      // Active ref blocks prune until both releases complete
      await prep1.release();
      const blocked = await provider.pruneCache({ all: true });
      assert.deepEqual(blocked.skippedActiveRefs, ["ml/host-model"]);

      await prep2.release();
      const pruned = await provider.pruneCache({ all: true });
      assert.deepEqual(pruned.prunedRefs, ["ml/host-model"]);
    } finally {
      await chmod(dir, 0o755).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("local disk scanner recognizes HF hub, safetensors, GGUF, Ollama, flags pickle weights, refuses symlink escape, and emits zero host paths", async () => {
    const base = await mkdtemp(join(tmpdir(), "th-ml-scan-"));
    const outside = await mkdtemp(join(tmpdir(), "th-ml-outside-"));
    try {
      const scanRoot = join(base, "models-root");
      const hfHub = join(base, "hf-home", "hub");
      const ollamaRoot = join(base, "ollama-models");

      // 1. HF Hub snapshot
      const hfSnap = join(hfHub, "models--Qwen--Qwen2.5-7B", "snapshots", COMMIT_A);
      await mkdir(hfSnap, { recursive: true });
      await writeFile(join(hfSnap, "config.json"), "{}");
      await writeFile(join(hfSnap, "model.safetensors"), Buffer.alloc(128));

      // 2. Safetensors directory + standalone GGUF + legacy pickle .bin
      const stDir = join(scanRoot, "my-safetensors");
      await mkdir(stDir, { recursive: true });
      await writeFile(join(stDir, "config.json"), "{}");
      await writeFile(join(stDir, "weights.safetensors"), Buffer.alloc(256));
      await writeFile(join(scanRoot, "llama-q4.gguf"), Buffer.alloc(512));
      await writeFile(join(scanRoot, "legacy-model.bin"), Buffer.alloc(64));

      // 3. Symlink escaping scanRoot MUST be refused!
      const secretOutsideFile = join(outside, "escaped.gguf");
      await writeFile(secretOutsideFile, Buffer.alloc(1024));
      await symlink(secretOutsideFile, join(scanRoot, "escape-link.gguf"));

      // 4. Ollama manifest + blob
      const ollamaBlob = Buffer.from("ollama-gguf-blob");
      const ollamaDigest = `sha256:${sha256(ollamaBlob)}`;
      await mkdir(join(ollamaRoot, "blobs"), { recursive: true });
      await mkdir(join(ollamaRoot, "manifests", "registry.ollama.ai", "library", "qwen2.5"), {
        recursive: true,
      });
      await writeFile(join(ollamaRoot, "blobs", ollamaDigest.replace(":", "-")), ollamaBlob);
      await writeFile(
        join(ollamaRoot, "manifests", "registry.ollama.ai", "library", "qwen2.5", "7b"),
        JSON.stringify({
          layers: [
            {
              mediaType: "application/vnd.ollama.image.model",
              digest: ollamaDigest,
              size: ollamaBlob.byteLength,
            },
          ],
        }),
      );

      const res = await scanLocalModels({
        scanRoots: [scanRoot, hfHub, ollamaRoot],
      });

      const names = res.artifacts.map((a) => a.name);
      assert.ok(names.some((n) => n.includes("qwen-qwen2.5-7b")));
      assert.ok(names.some((n) => n.includes("my-safetensors")));
      assert.ok(names.some((n) => n.includes("llama-q4")));
      assert.ok(names.some((n) => n.includes("ollama-")));
      assert.equal(
        names.some((n) => n.includes("escape-link")),
        false,
      );

      // Legacy pickle .bin flagged with hasPickleWeights: true
      const pickleItem = res.artifacts.find((a) => a.name.includes("legacy-model"));
      assert.ok(pickleItem);
      assert.equal(pickleItem.hasPickleWeights, true);
      assert.equal(pickleItem.format, "pickle_legacy");

      // ZERO raw host paths anywhere in serialized RuntimeArtifactInfo!
      const serialized = JSON.stringify(res.artifacts);
      assert.equal(serialized.includes(base), false);
      assert.equal(serialized.includes(outside), false);
      assert.equal(serialized.includes("/tmp"), false);
      for (const a of res.artifacts) {
        assert.ok(a.name.startsWith("ml/local/"));
        assert.equal(a.storageTarget, "runner_host");
      }
    } finally {
      await rm(base, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("runner-adapter prefers runner ctx.controlUrl over loopback req.controlUrl, stages public HF repos without container broker DNS, pre-resolves gated repos on runner host, and reports fetch cause", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-remote-"));
    try {
      const fakePrepToken = `thm_ml_${"d".repeat(48)}`;
      const modelBytes = Buffer.from("public-hf-weights-payload");
      const modelSha = sha256(modelBytes);
      const seenBrokerUrls: string[] = [];
      const stagedSpecs: RuntimeArtifactVolumeStageSpec[] = [];

      // 1. Public HF repo: ctx.controlUrl MUST beat loopback req.controlUrl,
      //    helper image MUST be fully qualified docker.io/library/node:22-alpine,
      //    and public repo staging MUST NOT require container-to-Control broker DNS.
      const publicProvider = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-remote-1",
        controlUrl: "https://control.example.org",
        storageTarget: "container_volume",
        resolveHost: async () => [PUBLIC_IP],
        fetch: (async (input: string | URL | Request) => {
          const u = String(input);
          if (u.endsWith("/v1/plugins/machinelearning-models/broker/manifest")) {
            seenBrokerUrls.push(u);
            return new Response(
              JSON.stringify({
                sourceKind: "huggingface",
                repoId: "Org/PublicRepo",
                revision: COMMIT_A,
                commitSha: COMMIT_A,
                gated: false,
                format: "gguf",
                hasPickleWeights: false,
                totalBytes: modelBytes.byteLength,
                manifestDigest: `sha256:${modelSha}`,
                files: [
                  {
                    path: "weights/my model.gguf",
                    sizeBytes: modelBytes.byteLength,
                    sha256: modelSha,
                    isLfs: true,
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          throw new Error(`Unexpected fetch URL: ${u}`);
        }) as typeof fetch,
        stageIntoVolume: async (spec) => {
          stagedSpecs.push(spec);
        },
      });

      const pubPrep = await publicProvider.prepareArtifact?.(
        {
          jobId: "job-pub-1",
          storageTarget: "container_volume",
          controlUrl: "http://127.0.0.1:8800",
          prepToken: fakePrepToken,
          mount: {
            artifact: "ml/public-demo",
            target: "/models/public-demo",
            provider: "machinelearning-models",
            source: "hf:Org/PublicRepo",
            revision: COMMIT_A,
          },
        },
        { signal: new AbortController().signal },
      );
      assert.ok(pubPrep);
      await pubPrep.release();

      assert.deepEqual(seenBrokerUrls, [
        "https://control.example.org/v1/plugins/machinelearning-models/broker/manifest",
      ]);
      assert.equal(stagedSpecs.length, 1);
      assert.equal(stagedSpecs[0]?.helperImage, "docker.io/library/node:22-alpine");
      const pubStdin = JSON.parse(stagedSpecs[0]?.stdinJson ?? "{}") as {
        useBrokerResolve?: boolean;
        controlUrl?: string;
        prepToken?: string;
        files?: Array<{ path: string; directUrl?: string }>;
      };
      assert.equal(pubStdin.useBrokerResolve, false);
      assert.equal(pubStdin.controlUrl, undefined);
      assert.equal(pubStdin.prepToken, undefined);
      assert.equal(
        pubStdin.files?.[0]?.directUrl,
        `https://huggingface.co/Org/PublicRepo/resolve/${COMMIT_A}/weights/my%20model.gguf`,
      );

      // 2. Gated HF repo: runner host pre-resolves CDN redirect / inline via Control broker
      //    so helper container still never needs Tailscale/P2P DNS to reach Control!
      const gatedStages: RuntimeArtifactVolumeStageSpec[] = [];
      let brokerResolveCalls = 0;
      const gatedProvider = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-remote-2",
        controlUrl: "https://control.example.org",
        storageTarget: "container_volume",
        resolveHost: async () => [PUBLIC_IP],
        fetch: (async (input: string | URL | Request) => {
          const u = String(input);
          if (
            u === "https://control.example.org/v1/plugins/machinelearning-models/broker/manifest"
          ) {
            return new Response(
              JSON.stringify({
                sourceKind: "huggingface",
                repoId: "Org/GatedRepo",
                revision: COMMIT_A,
                commitSha: COMMIT_A,
                gated: true,
                format: "gguf",
                hasPickleWeights: false,
                totalBytes: modelBytes.byteLength,
                manifestDigest: `sha256:${modelSha}`,
                files: [
                  {
                    path: "gated.gguf",
                    sizeBytes: modelBytes.byteLength,
                    sha256: modelSha,
                    isLfs: true,
                  },
                ],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (
            u === "https://control.example.org/v1/plugins/machinelearning-models/broker/resolve"
          ) {
            brokerResolveCalls += 1;
            return new Response(
              JSON.stringify({
                mode: "redirect",
                url: "https://us.aws.cdn.hf.co/xet-bridge-us/signed-gated-file",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          throw new Error(`Unexpected fetch URL: ${u}`);
        }) as typeof fetch,
        stageIntoVolume: async (spec) => {
          gatedStages.push(spec);
        },
      });

      const gatedPrep = await gatedProvider.prepareArtifact?.(
        {
          jobId: "job-gated-1",
          storageTarget: "container_volume",
          controlUrl: "http://127.0.0.1:8800",
          prepToken: fakePrepToken,
          mount: {
            artifact: "ml/gated-demo",
            target: "/models/gated-demo",
            provider: "machinelearning-models",
            source: "hf:Org/GatedRepo",
            revision: COMMIT_A,
          },
        },
        { signal: new AbortController().signal },
      );
      assert.ok(gatedPrep);
      await gatedPrep.release();
      assert.equal(brokerResolveCalls, 1);
      const gatedStdin = JSON.parse(gatedStages[0]?.stdinJson ?? "{}") as {
        useBrokerResolve?: boolean;
        prepToken?: string;
        files?: Array<{ directUrl?: string }>;
      };
      assert.equal(gatedStdin.useBrokerResolve, false);
      assert.equal(gatedStdin.prepToken, undefined);
      assert.equal(
        gatedStdin.files?.[0]?.directUrl,
        "https://us.aws.cdn.hf.co/xet-bridge-us/signed-gated-file",
      );

      // 3. Network failure includes underlying cause instead of bare "fetch failed"
      const failingProvider = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-remote-3",
        controlUrl: "https://control.example.org",
        storageTarget: "container_volume",
        fetch: (async () => {
          const cause = Object.assign(new Error("connect ECONNREFUSED 203.0.113.10:443"), {
            code: "ECONNREFUSED",
          });
          throw new TypeError("fetch failed", { cause });
        }) as typeof fetch,
        stageIntoVolume: async () => {},
      });
      const prepareFail = failingProvider.prepareArtifact;
      assert.ok(prepareFail);
      await assert.rejects(
        () =>
          prepareFail(
            {
              jobId: "job-fail-cause",
              storageTarget: "container_volume",
              prepToken: fakePrepToken,
              mount: {
                artifact: "ml/fail-demo",
                target: "/models/fail-demo",
                provider: "machinelearning-models",
                source: "hf:Org/FailRepo",
                revision: COMMIT_A,
              },
            },
            { signal: new AbortController().signal },
          ),
        /ECONNREFUSED/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("HIGH-07 & MED-08: container_volume rediscovers pre-existing OCI volumes on fresh runner restart, supports prune, stamps metadata labels, and emits progress once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-rediscover-"));
    try {
      const digestA = `sha256:${"a".repeat(64)}`;
      const digestB = `sha256:${"b".repeat(64)}`;
      const volA = volumeNameForDigest(digestA);
      const volB = volumeNameForDigest(digestB);
      const liveOciVolumes = new Map<string, Record<string, string>>([
        [
          volA,
          {
            "thermite.managed": "true",
            "com.usethermite.artifact.provider": "machinelearning-models",
            "com.usethermite.artifact.slug": "ml/preexisting-v2",
            "com.usethermite.artifact.digest": digestA,
            "com.usethermite.artifact.sizeBytes": "4096",
            "com.usethermite.artifact.format": "gguf",
            "com.usethermite.artifact.revision": COMMIT_A,
            "com.usethermite.artifact.hasPickleWeights": "false",
            "com.usethermite.artifact.verifiedAt": "2026-12-05T00:00:00.000Z",
          },
        ],
        [
          // Pre-upgrade volume carrying only the original 4 labels (no thermite.managed/format/verifiedAt)
          volB,
          {
            "com.usethermite.artifact.provider": "machinelearning-models",
            "com.usethermite.artifact.slug": "ml/preexisting-legacy",
            "com.usethermite.artifact.digest": digestB,
            "com.usethermite.artifact.sizeBytes": "2048",
          },
        ],
      ]);

      let listVolumesCalls = 0;
      const removedVolumes: string[] = [];

      // Simulate a brand-new runner startup (fresh empty in-memory VolumeInventory!)
      const restartedProvider = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-restart-1",
        storageTarget: "container_volume",
        listVolumes: async () => {
          listVolumesCalls += 1;
          return [...liveOciVolumes.entries()].map(([name, labels]) => ({ name, labels }));
        },
        removeVolume: async (name) => {
          removedVolumes.push(name);
          liveOciVolumes.delete(name);
        },
      });

      // Very first heartbeat listArtifacts() MUST return both previously staged volumes!
      const firstHeartbeatList = await restartedProvider.listArtifacts();
      assert.equal(listVolumesCalls, 1);
      assert.equal(firstHeartbeatList.length, 2);
      const itemA = firstHeartbeatList.find((a) => a.name === "ml/preexisting-v2");
      const itemB = firstHeartbeatList.find((a) => a.name === "ml/preexisting-legacy");
      assert.ok(itemA && itemB);
      assert.equal(itemA.digest, digestA);
      assert.equal(itemA.format, "gguf");
      assert.equal(itemA.revision, COMMIT_A);
      assert.equal(itemA.sizeBytes, 4096);
      assert.equal(itemB.digest, digestB);
      assert.equal(itemB.sizeBytes, 2048);

      // prepareArtifact hits rediscovered cache with zero re-stage AND emits progress via onProgress ONLY (not double onLine!)
      const progressEvents: string[] = [];
      const lineEvents: string[] = [];
      const prepHit = await restartedProvider.prepareArtifact?.(
        {
          jobId: "job-hit-after-restart",
          storageTarget: "container_volume",
          mount: {
            artifact: "ml/preexisting-v2",
            target: "/models/preexisting-v2",
            provider: "machinelearning-models",
            digest: digestA,
          },
        },
        {
          signal: new AbortController().signal,
          onProgress: (p) => progressEvents.push(p.stage),
          onLine: (line) => lineEvents.push(line),
        },
      );
      assert.ok(prepHit);
      assert.equal(prepHit.cacheHit, true);
      assert.equal(prepHit.volumeName, volA);
      assert.deepEqual(progressEvents, ["cached"]);
      assert.deepEqual(
        lineEvents,
        [],
        "emitProgress must not double-emit to onLine when onProgress is provided",
      );
      await prepHit.release();

      // pruneCache can reclaim pre-restart volumes cleanly!
      const pruned = await restartedProvider.pruneCache?.({ all: true });
      assert.ok(pruned);
      assert.equal(pruned.reclaimedBytes, 6144);
      assert.deepEqual([...removedVolumes].sort(), [volA, volB].sort());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
