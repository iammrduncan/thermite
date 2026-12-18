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

  test("container_volume hides in-flight staging volumes from listArtifacts/scan, coalesces concurrent prepareArtifact calls, and tracks independent ref counts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-inflight-vol-"));
    try {
      const payload = Buffer.from("concurrent-volume-weights-payload");
      const fileSha = sha256(payload);
      const liveOciVolumes = new Map<string, Record<string, string>>();
      const removedVolumes: string[] = [];
      let stageCalls = 0;
      let manifestCalls = 0;
      let releaseStage!: () => void;
      let markStageStarted!: () => void;
      const stageStarted = new Promise<void>((resolve) => {
        markStageStarted = resolve;
      });
      const stageGate = new Promise<void>((resolve) => {
        releaseStage = resolve;
      });

      const provider = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-inflight-1",
        storageTarget: "container_volume",
        resolveHost: async () => [PUBLIC_IP],
        fetch: (async (input: string | URL | Request) => {
          const u = String(input);
          if (u.includes("/api/models/Org/Concurrent/revision/")) {
            manifestCalls += 1;
            return new Response(JSON.stringify({ sha: COMMIT_A, gated: false }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (u.includes(`/api/models/Org/Concurrent/tree/${COMMIT_A}`)) {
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
          return new Response("Not Found", { status: 404 });
        }) as typeof fetch,
        listVolumes: async () =>
          [...liveOciVolumes.entries()].map(([name, labels]) => ({ name, labels })),
        removeVolume: async (name) => {
          removedVolumes.push(name);
          liveOciVolumes.delete(name);
        },
        stageIntoVolume: async (spec) => {
          stageCalls += 1;
          // OCI engines create the volume with labels BEFORE download finishes!
          liveOciVolumes.set(spec.volumeName, { ...spec.labels });
          markStageStarted();
          await stageGate;
        },
      });

      assert.ok(provider.prepareArtifact && provider.pruneCache && provider.scan);
      const mount = {
        artifact: "ml/concurrent-vol",
        target: "/models/concurrent-vol",
        provider: "machinelearning-models",
        source: "hf:Org/Concurrent",
        revision: COMMIT_A,
      } as const;

      const p1Stages: string[] = [];
      const p2Stages: string[] = [];
      const call1 = provider.prepareArtifact(
        { jobId: "job-prewarm-1", storageTarget: "container_volume", mount },
        {
          signal: new AbortController().signal,
          onProgress: (p) => p1Stages.push(p.stage),
        },
      );

      await stageStarted;

      // Heartbeat / TTL scan MUST NOT expose half-downloaded volume as cached!
      const scannedMidDownload = await provider.scan();
      assert.deepEqual(scannedMidDownload, []);
      assert.deepEqual(await provider.listArtifacts(), []);

      // Concurrent prune MUST NOT remove an actively staging volume!
      const midPrune = await provider.pruneCache({ all: true });
      assert.equal(removedVolumes.length, 0);
      assert.deepEqual(midPrune.skippedActiveRefs, ["ml/concurrent-vol"]);

      // Second caller joins the same in-flight download; third caller aborts mid-flight.
      const call2 = provider.prepareArtifact(
        { jobId: "job-worker-2", storageTarget: "container_volume", mount },
        {
          signal: new AbortController().signal,
          onProgress: (p) => p2Stages.push(p.stage),
        },
      );
      const ac3 = new AbortController();
      const call3 = provider.prepareArtifact(
        { jobId: "job-worker-3", storageTarget: "container_volume", mount },
        { signal: ac3.signal },
      );
      ac3.abort(new Error("caller-3-cancelled"));
      await assert.rejects(call3, /caller-3-cancelled|abort/i);

      // Only one staging operation & one manifest resolve should be running!
      assert.equal(stageCalls, 1);
      assert.equal(manifestCalls, 1);

      releaseStage();
      const [prep1, prep2] = await Promise.all([call1, call2]);
      assert.ok(prep1 && prep2);
      assert.equal(stageCalls, 1);
      assert.equal(prep1.kind, "volume");
      assert.equal(prep2.kind, "volume");
      assert.equal(prep1.volumeName, prep2.volumeName);
      assert.ok(p1Stages.includes("cached"));
      assert.ok(p2Stages.includes("cached"));

      // NOW heartbeat lists it with activeRuns === 2.
      const afterComplete = await provider.listArtifacts();
      assert.equal(afterComplete.length, 1);
      assert.equal(afterComplete[0]?.name, "ml/concurrent-vol");
      assert.equal(afterComplete[0]?.activeRuns, 2);

      // Releasing only call1 must keep call2 protected from prune.
      await prep1.release();
      const blockedPrune = await provider.pruneCache({ all: true });
      assert.deepEqual(blockedPrune.skippedActiveRefs, ["ml/concurrent-vol"]);
      assert.equal(removedVolumes.length, 0);

      // Releasing call2 allows prune to remove the volume cleanly.
      await prep2.release();
      const finalPrune = await provider.pruneCache({ all: true });
      assert.deepEqual(finalPrune.prunedRefs, ["ml/concurrent-vol"]);
      assert.equal(removedVolumes.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("container_volume keeps failed or crashed partial volumes unverified across restarts, resumes on retry, and prunes orphaned partials", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-crash-vol-"));
    try {
      const payload = Buffer.from("partial-crash-recovery-weights");
      const fileSha = sha256(payload);
      const liveOciVolumes = new Map<string, Record<string, string>>();
      const removedVolumes: string[] = [];

      const makeFetch = () =>
        (async (input: string | URL | Request) => {
          const u = String(input);
          if (u.includes("/api/models/Org/CrashModel/revision/")) {
            return new Response(JSON.stringify({ sha: COMMIT_A, gated: false }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (u.includes(`/api/models/Org/CrashModel/tree/${COMMIT_A}`)) {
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
          return new Response("Not Found", { status: 404 });
        }) as typeof fetch;

      const mount = {
        artifact: "ml/crash-vol",
        target: "/models/crash-vol",
        provider: "machinelearning-models",
        source: "hf:Org/CrashModel",
        revision: COMMIT_A,
      } as const;

      // Run 1: volume is created with labels, then staging fails mid-download!
      const provider1 = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-crash-1",
        storageTarget: "container_volume",
        resolveHost: async () => [PUBLIC_IP],
        fetch: makeFetch(),
        listVolumes: async () =>
          [...liveOciVolumes.entries()].map(([name, labels]) => ({ name, labels })),
        stageIntoVolume: async (spec) => {
          liveOciVolumes.set(spec.volumeName, { ...spec.labels });
          throw new Error("Artifact volume staging failed: network timeout");
        },
      });

      assert.ok(provider1.prepareArtifact && provider1.scan);
      const prepare1 = provider1.prepareArtifact;
      const scan1 = provider1.scan;
      await assert.rejects(
        () =>
          prepare1(
            { jobId: "job-crash-1", storageTarget: "container_volume", mount },
            { signal: new AbortController().signal },
          ),
        /network timeout/,
      );
      assert.equal(liveOciVolumes.size, 1);
      assert.deepEqual(await scan1(), []);
      assert.deepEqual(await provider1.listArtifacts(), []);

      // Run 2 (simulated runner restart on same workRoot): MUST NOT hydrate the partial volume!
      let retryStageCalls = 0;
      const provider2 = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-crash-1",
        storageTarget: "container_volume",
        resolveHost: async () => [PUBLIC_IP],
        fetch: makeFetch(),
        listVolumes: async () =>
          [...liveOciVolumes.entries()].map(([name, labels]) => ({ name, labels })),
        removeVolume: async (name) => {
          removedVolumes.push(name);
          liveOciVolumes.delete(name);
        },
        stageIntoVolume: async (spec) => {
          retryStageCalls += 1;
          liveOciVolumes.set(spec.volumeName, { ...spec.labels });
        },
      });

      assert.deepEqual(await provider2.listArtifacts(), []);

      // Retry MUST run stageIntoVolume (resume & verify) instead of serving a bogus cache hit!
      assert.ok(provider2.prepareArtifact);
      const recovered = await provider2.prepareArtifact(
        { jobId: "job-retry-2", storageTarget: "container_volume", mount },
        { signal: new AbortController().signal },
      );
      assert.ok(recovered);
      assert.equal(retryStageCalls, 1);
      assert.equal(recovered.cacheHit, false);
      assert.equal((await provider2.listArtifacts()).length, 1);
      await recovered.release();

      // Run 3: Verify pruneCache({ all: true }) reclaims an orphaned partial volume on disk.
      const provider3 = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-crash-1",
        storageTarget: "container_volume",
        resolveHost: async () => [PUBLIC_IP],
        fetch: makeFetch(),
        listVolumes: async () =>
          [...liveOciVolumes.entries()].map(([name, labels]) => ({ name, labels })),
        removeVolume: async (name) => {
          removedVolumes.push(name);
          liveOciVolumes.delete(name);
        },
        stageIntoVolume: async (spec) => {
          liveOciVolumes.set(spec.volumeName, { ...spec.labels });
          throw new Error("aborted mid-stream");
        },
      });
      assert.ok(provider3.prepareArtifact && provider3.pruneCache);
      const prepare3 = provider3.prepareArtifact;
      const prune3 = provider3.pruneCache;
      await prune3({ all: true });
      assert.equal(liveOciVolumes.size, 0);
      await assert.rejects(
        () =>
          prepare3(
            { jobId: "job-orphan-3", storageTarget: "container_volume", mount },
            { signal: new AbortController().signal },
          ),
        /aborted mid-stream/,
      );
      assert.equal(liveOciVolumes.size, 1);
      const orphanPrune = await prune3({ all: true });
      assert.deepEqual(orphanPrune.prunedRefs, ["ml/crash-vol"]);
      assert.equal(liveOciVolumes.size, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("container_volume owner-cancel failover lets a coalesced waiter resume staging cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-failover-vol-"));
    try {
      const payload = Buffer.from("owner-cancel-failover-weights");
      const fileSha = sha256(payload);
      const liveOciVolumes = new Map<string, Record<string, string>>();
      let markOwnerStarted!: () => void;
      const ownerStarted = new Promise<void>((resolve) => {
        markOwnerStarted = resolve;
      });
      let ownerStageCalls = 0;
      let waiterStageCalls = 0;

      const provider = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-failover-1",
        storageTarget: "container_volume",
        resolveHost: async () => [PUBLIC_IP],
        fetch: (async (input: string | URL | Request) => {
          const u = String(input);
          if (u.includes("/api/models/Org/Failover/revision/")) {
            return new Response(JSON.stringify({ sha: COMMIT_A, gated: false }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (u.includes(`/api/models/Org/Failover/tree/${COMMIT_A}`)) {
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
          return new Response("Not Found", { status: 404 });
        }) as typeof fetch,
        listVolumes: async () =>
          [...liveOciVolumes.entries()].map(([name, labels]) => ({ name, labels })),
      });

      const mount = {
        artifact: "ml/failover-vol",
        target: "/models/failover-vol",
        provider: "machinelearning-models",
        source: "hf:Org/Failover",
        revision: COMMIT_A,
      } as const;

      assert.ok(provider.prepareArtifact);
      const prepareFailover = provider.prepareArtifact;
      const ownerAc = new AbortController();
      const ownerCall = prepareFailover(
        { jobId: "job-owner-1", storageTarget: "container_volume", mount },
        {
          signal: ownerAc.signal,
          // Mirrors runtime-provisioner.ts: prepCtx.stageIntoVolume binds the caller's signal!
          stageIntoVolume: (spec) => {
            ownerStageCalls += 1;
            liveOciVolumes.set(spec.volumeName, { ...spec.labels });
            markOwnerStarted();
            return new Promise<void>((_resolve, reject) => {
              ownerAc.signal.addEventListener(
                "abort",
                () => reject(new Error("Artifact volume staging failed: cancelled")),
                { once: true },
              );
            });
          },
        },
      );

      await ownerStarted;

      const waiterCall = prepareFailover(
        { jobId: "job-waiter-2", storageTarget: "container_volume", mount },
        {
          signal: new AbortController().signal,
          stageIntoVolume: async (spec) => {
            waiterStageCalls += 1;
            liveOciVolumes.set(spec.volumeName, { ...spec.labels });
          },
        },
      );

      // Give microtasks a turn: waiter MUST coalesce on owner instead of starting a second stage!
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(waiterStageCalls, 0);

      ownerAc.abort(new Error("owner-cancelled"));
      await assert.rejects(ownerCall, /cancelled|abort/i);

      const waiterRes = await waiterCall;
      assert.ok(waiterRes);
      assert.equal(ownerStageCalls, 1);
      assert.equal(waiterStageCalls, 1);
      assert.equal(waiterRes.kind, "volume");
      await waiterRes.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runner_host mode coalesces concurrent prepareArtifact calls and isolates single-caller aborts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "th-ml-host-sf-"));
    try {
      const payload = Buffer.from("host-single-flight-weights-payload");
      const fileSha = sha256(payload);
      let downloadCalls = 0;
      let releaseDownload!: () => void;
      let markDownloadStarted!: () => void;
      const downloadStarted = new Promise<void>((resolve) => {
        markDownloadStarted = resolve;
      });
      const downloadGate = new Promise<void>((resolve) => {
        releaseDownload = resolve;
      });

      const provider = createRunnerArtifactProvider({
        workRoot: dir,
        machineId: "m-host-sf",
        storageTarget: "runner_host",
        minFreeDiskGb: 0,
        resolveHost: async () => [PUBLIC_IP],
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const u = String(input);
          if (u.includes("/api/models/Org/HostSF/revision/")) {
            return new Response(JSON.stringify({ sha: COMMIT_A, gated: false }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (u.includes(`/api/models/Org/HostSF/tree/${COMMIT_A}`)) {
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
          if (u.includes("/Org/HostSF/resolve/")) {
            downloadCalls += 1;
            markDownloadStarted();
            await new Promise<void>((resolve, reject) => {
              const onAbort = () => reject(init?.signal?.reason ?? new Error("fetch aborted"));
              if (init?.signal?.aborted) {
                onAbort();
                return;
              }
              init?.signal?.addEventListener("abort", onAbort, { once: true });
              void downloadGate.then(() => {
                init?.signal?.removeEventListener("abort", onAbort);
                resolve();
              });
            });
            return new Response(payload, {
              status: 200,
              headers: { "content-length": String(payload.byteLength) },
            });
          }
          return new Response("Not Found", { status: 404 });
        }) as typeof fetch,
      });

      const mount = {
        artifact: "ml/host-sf",
        target: "/models/host-sf",
        provider: "machinelearning-models",
        source: "hf:Org/HostSF",
        revision: COMMIT_A,
      } as const;

      assert.ok(provider.prepareArtifact && provider.pruneCache);
      const prepareHost = provider.prepareArtifact;
      const pruneHost = provider.pruneCache;
      const ac1 = new AbortController();
      const c1 = prepareHost(
        { jobId: "job-hsf-1", storageTarget: "runner_host", mount },
        { signal: ac1.signal },
      );
      await downloadStarted;

      const c2 = prepareHost(
        { jobId: "job-hsf-2", storageTarget: "runner_host", mount },
        { signal: new AbortController().signal },
      );
      const c3 = prepareHost(
        { jobId: "job-hsf-3", storageTarget: "runner_host", mount },
        { signal: new AbortController().signal },
      );

      // Even aborting the FIRST caller in runner_host mode must NOT abort the shared download for c2/c3!
      ac1.abort(new Error("caller-1-aborted"));
      await assert.rejects(c1, /caller-1-aborted|abort/i);

      releaseDownload();
      const [r2, r3] = await Promise.all([c2, c3]);
      assert.ok(r2 && r3);
      assert.equal(downloadCalls, 1);
      assert.equal(r2.hostPath, r3.hostPath);

      await r2.release();
      const blocked = await pruneHost({ all: true });
      assert.deepEqual(blocked.skippedActiveRefs, ["ml/host-sf"]);
      await r3.release();
      const reclaimed = await pruneHost({ all: true });
      assert.deepEqual(reclaimed.prunedRefs, ["ml/host-sf"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
