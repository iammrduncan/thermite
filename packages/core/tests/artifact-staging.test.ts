import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  ARTIFACT_DIGEST_RE,
  ARTIFACT_PROVIDER_ID_RE,
  ArtifactStorageTargetSchema,
  actionToJsonSchema,
  CampaignRuntimeMountSchema,
  CORE_ACTIONS,
  type CoreActionHandlers,
  cliCommandPath,
  compileMcpTools,
  createDoorExecutor,
  type DoorAuditEntry,
  definePluginAction,
  getCoreAction,
  isValidRuntimeMountTarget,
  isValidSafeVolumeName,
  MachineArtifactInfoSchema,
  MachineRuntimeCapabilitiesSchema,
  mcpToolName,
  RUNTIME_MOUNT_PREFIXES,
  RunArtifactSyncPreviewSchema,
  RunRuntimePrepareStateSchema,
  RuntimeCachePruneScopeSchema,
  RuntimePrepareStageSchema,
  SAFE_VOLUME_NAME_RE,
} from "../src/api/index.ts";
import {
  applyCampaignManifestPatch,
  canonicalizeJudgeContract,
  classifyCampaignDiff,
  diffRuntimeMounts,
  parseCampaignYaml,
  patchCampaignYamlTopLevel,
  renderCampaignYaml,
} from "../src/campaign/index.ts";
import { isThermiteError } from "../src/errors.ts";
import { createInitialState, type JobKind, reduce } from "../src/machine/index.ts";
import {
  type BootstrapExtension,
  type BootstrapExtensionTool,
  createPluginHost,
  DEFAULT_PLUGIN_BREAKS,
  type MachineArtifactOpRequest,
  PLUGIN_UI_SLOTS,
  type PluginApi,
  parsePluginManifest,
  type ReadOnlyMount,
  type RuntimeArtifactProvider,
} from "../src/plugin/index.ts";
import { createGrantFromProfile } from "../src/policy/index.ts";

const NOW = 1_765_000_000_000;
const SHA_A = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SHA_B = "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const REV_A = "7a3f9c2e1b8d4a0f6c5e3d2b1a9f8e7d6c5b4a3f";
const REV_B = "11223344556677889900aabbccddeeff00112233";

function makeManifest(name = "artifact-s3", uiSlots?: readonly string[]) {
  return {
    name,
    version: "1.0.0",
    description: "Generic test artifact plugin",
    extensions: {
      "com.usethermite": {
        minThermite: "1.0.0",
        ...(uiSlots ? { uiSlots } : {}),
      },
    },
  };
}

describe("Core Artifact Staging constants, mount prefixes & volume validation", () => {
  it("exports single-source RUNTIME_MOUNT_PREFIXES and SAFE_VOLUME_NAME_RE", () => {
    assert.deepEqual(RUNTIME_MOUNT_PREFIXES, ["/artifacts/", "/data/", "/models/"]);
    assert.equal(SAFE_VOLUME_NAME_RE.test("thermite-art-ml-0123456789abcdef"), true);
    assert.equal(isValidSafeVolumeName("thermite-art-s3_bucket.v1-abc"), true);
    assert.equal(isValidSafeVolumeName("thermite-art-"), false);
    assert.equal(isValidSafeVolumeName("other-volume"), false);
    assert.equal(isValidSafeVolumeName("thermite-art-../escape"), false);
    assert.equal(isValidSafeVolumeName("thermite-art-UPPER"), false);
    assert.equal(isValidSafeVolumeName(`thermite-art-${"a".repeat(97)}`), false);
    assert.equal(ARTIFACT_PROVIDER_ID_RE.test("machinelearning-models"), true);
    assert.equal(ARTIFACT_PROVIDER_ID_RE.test("artifact-s3"), true);
    assert.equal(ARTIFACT_PROVIDER_ID_RE.test("Bad_Provider"), false);
    assert.equal(ARTIFACT_DIGEST_RE.test(SHA_A), true);
    assert.equal(ARTIFACT_DIGEST_RE.test("sha256:nothex"), false);
  });

  it("validates default mount targets and safe provider extraPrefixes while rejecting traversal", () => {
    assert.equal(isValidRuntimeMountTarget("/artifacts/bench"), true);
    assert.equal(isValidRuntimeMountTarget("/data/corpus/v1"), true);
    assert.equal(isValidRuntimeMountTarget("/models/qwen"), true);
    assert.equal(isValidRuntimeMountTarget("/etc/passwd"), false);
    assert.equal(isValidRuntimeMountTarget("/artifacts/../etc/passwd"), false);
    assert.equal(isValidRuntimeMountTarget("/artifacts/"), false);
    assert.equal(isValidRuntimeMountTarget("/weights/llama", ["/weights/"]), true);
    // Unsafe extra prefixes are ignored
    assert.equal(isValidRuntimeMountTarget("/etc/passwd", ["/"]), false);
    assert.equal(isValidRuntimeMountTarget("/etc/passwd", ["/etc/../"]), false);
    assert.equal(isValidRuntimeMountTarget("/bad prefix/x", ["/bad prefix/"]), false);
  });
});

describe("CampaignRuntimeMountSchema, YAML round-trip, patch & Tier 3 diff", () => {
  it("keeps v1 mounts valid, validates additive v2 fields, and enforces .strict()", () => {
    const v1 = CampaignRuntimeMountSchema.parse({
      artifact: "datasets/bench",
      target: "/artifacts/bench",
      env: "BENCH_DIR",
      optional: false,
    });
    assert.equal(v1.artifact, "datasets/bench");

    const v2 = CampaignRuntimeMountSchema.parse({
      artifact: "ml/qwen2.5-7b-q4",
      target: "/models/qwen2.5-7b-q4",
      env: "MODEL_PATH",
      provider: "machinelearning-models",
      source: "hf:Qwen/Qwen2.5-7B-Instruct-GGUF",
      revision: REV_A,
      files: ["*Q4_K_M*.gguf", "config.json"],
      digest: SHA_A,
    });
    assert.equal(v2.provider, "machinelearning-models");
    assert.deepEqual(v2.files, ["*Q4_K_M*.gguf", "config.json"]);
    assert.equal(v2.digest, SHA_A);

    // Reject unknown keys (.strict()), bad digest, bad provider, traversal in files
    assert.equal(CampaignRuntimeMountSchema.safeParse({ ...v2, unknownField: 1 }).success, false);
    assert.equal(
      CampaignRuntimeMountSchema.safeParse({ ...v2, digest: "md5:1234" }).success,
      false,
    );
    assert.equal(
      CampaignRuntimeMountSchema.safeParse({ ...v2, provider: "Bad_ID" }).success,
      false,
    );
    assert.equal(
      CampaignRuntimeMountSchema.safeParse({ ...v2, files: ["../secret.bin"] }).success,
      false,
    );
    assert.equal(
      CampaignRuntimeMountSchema.safeParse({ ...v2, files: ["/abs/path.bin"] }).success,
      false,
    );
    assert.equal(
      CampaignRuntimeMountSchema.safeParse({ ...v2, revision: "main branch" }).success,
      false,
    );
  });

  it("round-trips v2 runtime.mounts through parseCampaignYaml, renderCampaignYaml, and patchCampaignYamlTopLevel", () => {
    const yaml = [
      "name: qwen-quant-bench",
      "mode: hill_climb",
      "device: cuda",
      "run: python bench.py",
      "runtime:",
      "  image: nvcr.io/nvidia/pytorch:24.10-py3@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "  mounts:",
      "    - artifact: ml/qwen2.5-7b-q4",
      "      target: /models/qwen2.5-7b-q4",
      "      env: MODEL_PATH",
      "      provider: machinelearning-models",
      "      source: hf:Qwen/Qwen2.5-7B-Instruct-GGUF",
      `      revision: ${REV_A}`,
      "      files:",
      '        - "*Q4_K_M*.gguf"',
      "        - config.json",
      `      digest: ${SHA_A}`,
    ].join("\n");

    const parsed = parseCampaignYaml(yaml);
    assert.equal(parsed.valid, true, parsed.errors.join("; "));
    assert.ok(parsed.manifest?.runtime?.mounts);
    const m0 = parsed.manifest.runtime.mounts[0];
    assert.equal(m0?.provider, "machinelearning-models");
    assert.equal(m0?.source, "hf:Qwen/Qwen2.5-7B-Instruct-GGUF");
    assert.equal(m0?.revision, REV_A);
    assert.deepEqual(m0?.files, ["*Q4_K_M*.gguf", "config.json"]);
    assert.equal(m0?.digest, SHA_A);

    const rendered = renderCampaignYaml(parsed.manifest);
    const reparsed = parseCampaignYaml(rendered);
    assert.equal(reparsed.valid, true, reparsed.errors.join("; "));
    assert.deepEqual(reparsed.manifest?.runtime?.mounts, parsed.manifest.runtime.mounts);

    // Patch revision + digest + files via applyCampaignManifestPatch & patchCampaignYamlTopLevel
    const patched = applyCampaignManifestPatch(parsed.manifest, {
      runtime: {
        ...parsed.manifest.runtime,
        mounts: [
          {
            artifact: "ml/qwen2.5-7b-q4",
            target: "/models/qwen2.5-7b-q4",
            env: "MODEL_PATH",
            provider: "machinelearning-models",
            source: "hf:Qwen/Qwen2.5-7B-Instruct-GGUF",
            revision: REV_B,
            files: ["*Q8_0*.gguf", "config.json"],
            digest: SHA_B,
          },
          {
            artifact: "s3/eval-set",
            target: "/data/eval-set",
            provider: "artifact-s3",
            source: "s3://benchmarks/eval/v2",
            digest: SHA_A,
          },
        ],
      },
    });
    const patchedYaml = patchCampaignYamlTopLevel(yaml, ["runtime"], patched);
    const reparsedPatched = parseCampaignYaml(patchedYaml);
    assert.equal(reparsedPatched.valid, true, reparsedPatched.errors.join("; "));
    assert.equal(reparsedPatched.manifest?.runtime?.mounts?.length, 2);
    assert.equal(reparsedPatched.manifest?.runtime?.mounts?.[0]?.revision, REV_B);
    assert.equal(reparsedPatched.manifest?.runtime?.mounts?.[1]?.provider, "artifact-s3");
  });

  it("classifies runtime.mounts field changes as Tier 3 judge edits and computes diffRuntimeMounts", () => {
    const base = parseCampaignYaml(
      [
        "name: bench",
        "mode: hill_climb",
        "device: cpu",
        "run: ./bench",
        "runtime:",
        "  mounts:",
        `    - { artifact: ml/model-a, target: /models/a, provider: machinelearning-models, source: "hf:org/a", revision: ${REV_A}, files: ["*.gguf"], digest: "${SHA_A}" }`,
        `    - { artifact: data/old, target: /data/old, provider: artifact-s3, source: "s3://b/old", digest: "${SHA_A}" }`,
      ].join("\n"),
    );
    assert.ok(base.manifest);

    const next = applyCampaignManifestPatch(base.manifest, {
      runtime: {
        ...base.manifest.runtime,
        mounts: [
          {
            artifact: "ml/model-a",
            target: "/models/a",
            provider: "machinelearning-models",
            source: "hf:org/a",
            revision: REV_B,
            files: ["*.safetensors"],
            digest: SHA_B,
          },
          {
            artifact: "data/new",
            target: "/data/new",
            provider: "artifact-s3",
            source: "s3://b/new",
            digest: SHA_B,
          },
        ],
      },
    });

    const diff = classifyCampaignDiff(base.manifest, next, { attemptsCount: 3 });
    assert.equal(diff.tier, "judge");
    assert.equal(diff.epochBumped, true);
    assert.equal(diff.requiresRebaseline, true);
    assert.equal(diff.requiresJudgeConfirmation, true);
    assert.ok(diff.judgeFields.includes("runtime"));
    assert.notEqual(canonicalizeJudgeContract(base.manifest), canonicalizeJudgeContract(next));

    const delta = diffRuntimeMounts(base.manifest.runtime?.mounts, next.runtime?.mounts);
    assert.deepEqual(delta, [
      {
        artifact: "ml/model-a",
        kind: "modified",
        provider: "machinelearning-models",
        prevDigest: SHA_A,
        nextDigest: SHA_B,
        prevRevision: REV_A,
        nextRevision: REV_B,
        filesChanged: true,
      },
      {
        artifact: "data/old",
        kind: "removed",
        provider: "artifact-s3",
        prevDigest: SHA_A,
      },
      {
        artifact: "data/new",
        kind: "added",
        provider: "artifact-s3",
        nextDigest: SHA_B,
      },
    ]);
  });
});

describe("Machine storage/capability schemas, prepare_artifacts & CORE_ACTIONS parity", () => {
  it("validates ArtifactStorageTarget, MachineArtifactInfo, MachineRuntimeCapabilities, prepare_artifacts, and artifactSyncPreview", () => {
    assert.equal(ArtifactStorageTargetSchema.parse("container_volume"), "container_volume");
    assert.equal(ArtifactStorageTargetSchema.parse("runner_host"), "runner_host");
    assert.equal(ArtifactStorageTargetSchema.safeParse("nfs").success, false);

    const caps = MachineRuntimeCapabilitiesSchema.parse({
      containerEngine: "podman",
      cacheUsedBytes: 1_000,
      cacheLimitBytes: 40_000,
      artifactStorage: "container_volume",
      artifactStorageLocked: true,
      artifactCacheUsedBytes: 25_000,
      artifactCacheLimitBytes: 200_000,
      artifactProviders: ["machinelearning-models", "artifact-s3"],
    });
    assert.equal(caps.artifactStorage, "container_volume");
    assert.equal(caps.artifactStorageLocked, true);
    assert.deepEqual(caps.artifactProviders, ["machinelearning-models", "artifact-s3"]);

    const art = MachineArtifactInfoSchema.parse({
      name: "ml/qwen2.5-7b-q4",
      kind: "volume",
      sizeBytes: 5_025_112_064,
      available: true,
      provider: "machinelearning-models",
      source: "cached",
      revision: REV_A,
      digest: SHA_A,
      format: "gguf",
      storageTarget: "container_volume",
      managed: true,
      hasPickleWeights: false,
      activeRuns: 1,
      verifiedAt: "2026-12-05T03:02:14.000Z",
      tags: ["q4_k_m"],
      lastUsedAt: NOW,
    });
    assert.equal(art.kind, "volume");
    assert.equal(art.storageTarget, "container_volume");
    assert.equal(art.activeRuns, 1);

    assert.equal(RuntimePrepareStageSchema.parse("prepare_artifacts"), "prepare_artifacts");
    const prep = RunRuntimePrepareStateSchema.parse({
      status: "preparing",
      stage: "prepare_artifacts",
      machineId: "m-1",
      storageTarget: "container_volume",
      artifacts: [
        {
          artifact: "ml/qwen2.5-7b-q4",
          provider: "machinelearning-models",
          stage: "downloading",
          bytesDone: 1024,
          bytesTotal: 4096,
          rateBps: 512,
        },
      ],
      startedAt: NOW,
      updatedAt: NOW + 1000,
    });
    assert.equal(prep.stage, "prepare_artifacts");
    assert.equal(prep.artifacts?.length, 1);
    assert.equal(prep.storageTarget, "container_volume");

    const preview = RunArtifactSyncPreviewSchema.parse({
      machineId: "m-1",
      machineName: "gpu-01",
      storageTarget: "container_volume",
      cachedCount: 1,
      downloadCount: 1,
      downloadBytes: 5_025_112_064,
      missingArtifacts: [],
      fetchableArtifacts: ["ml/qwen2.5-7b-q4"],
    });
    assert.equal(preview.downloadCount, 1);

    assert.equal(RuntimeCachePruneScopeSchema.parse("images"), "images");
    assert.equal(RuntimeCachePruneScopeSchema.parse("artifacts"), "artifacts");
    assert.equal(RuntimeCachePruneScopeSchema.parse("all"), "all");
  });

  it("registers machines.set_artifact_storage in CORE_ACTIONS (84) with scope, MCP/CLI parity, and PolicyGrant enforcement", async () => {
    assert.equal(CORE_ACTIONS.length, 97);
    const def = getCoreAction("machines.set_artifact_storage");
    assert.equal(def.http.method, "PATCH");
    assert.equal(def.http.path, "/v1/machines/:machineId/artifact-storage");
    assert.equal(def.capability, "compute:manage");
    assert.equal(def.idempotent, true);
    assert.equal(mcpToolName(def), "machines_set_artifact_storage");
    assert.equal(cliCommandPath(def), "thermite machines set-artifact-storage");

    const schema = actionToJsonSchema(def);
    assert.equal(schema.type, "object");
    const props = (schema.properties ?? {}) as Record<string, unknown>;
    assert.ok(Object.hasOwn(props, "machineId"));
    assert.ok(Object.hasOwn(props, "artifactStorage"));

    const pruneDef = getCoreAction("machines.prune_runtime_cache");
    assert.equal(pruneDef.input.safeParse({ machineId: "m-1" }).success, true);
    assert.equal(pruneDef.input.safeParse({ machineId: "m-1", scope: "artifacts" }).success, true);
    assert.equal(pruneDef.input.safeParse({ machineId: "m-1", scope: "bogus" }).success, false);

    const updateDef = getCoreAction("runs.update_campaign");
    const updOut = updateDef.output.safeParse({
      runId: "r-1",
      dryRun: true,
      changed: true,
      revision: 2,
      previousRevision: 1,
      judgeEpoch: 2,
      previousJudgeEpoch: 1,
      epochBumped: true,
      requiresRebaseline: true,
      appliedTier: "judge",
      changedFields: ["runtime"],
      diff: [{ field: "runtime", tier: "judge", reason: "Changed mounts" }],
      unifiedDiff: "",
      yaml: "name: x\n",
      yamlSha256: "abc",
      judgeContractDigest: "def",
      status: "running",
      resumed: false,
      resolvedNeedIds: [],
      warnings: [],
      artifactSyncPreview: [
        {
          machineId: "m-1",
          machineName: "gpu-01",
          storageTarget: "container_volume",
          cachedCount: 0,
          downloadCount: 1,
          downloadBytes: 1024,
          missingArtifacts: [],
        },
      ],
    });
    assert.equal(updOut.success, true);

    const operator = createGrantFromProfile({
      id: "g-op",
      label: "Op",
      profile: "operator",
      grantedBy: "owner-1",
    });
    const viewer = createGrantFromProfile({
      id: "g-vw",
      label: "Viewer",
      profile: "viewer",
      grantedBy: "owner-1",
    });
    const delegate = createGrantFromProfile({
      id: "g-del",
      label: "Delegate",
      profile: "autonomous_delegate",
      grantedBy: "owner-1",
    });

    assert.equal(
      compileMcpTools(CORE_ACTIONS, operator, NOW).some(
        (t) => t.name === "machines_set_artifact_storage",
      ),
      true,
    );
    assert.equal(
      compileMcpTools(CORE_ACTIONS, delegate, NOW).some(
        (t) => t.name === "machines_set_artifact_storage",
      ),
      true,
    );
    assert.equal(
      compileMcpTools(CORE_ACTIONS, viewer, NOW).some(
        (t) => t.name === "machines_set_artifact_storage",
      ),
      false,
    );
    assert.deepEqual(
      compileMcpTools(CORE_ACTIONS, delegate, NOW, { callerKind: "run_worker" }),
      [],
    );

    const audits: DoorAuditEntry[] = [];
    const handlers: Partial<CoreActionHandlers> = {
      "machines.set_artifact_storage": (input) => ({
        machineId: input.machineId,
        artifactStorage: input.artifactStorage,
        previousStorage: "container_volume",
        updatedAt: "2026-12-05T05:00:00Z",
      }),
    };
    const door = createDoorExecutor({
      handlers: handlers as Parameters<typeof createDoorExecutor>[0]["handlers"],
      onAudit: (e) => {
        audits.push(e);
      },
    });
    const out = await door.execute(
      "machines.set_artifact_storage",
      { machineId: "m-42", artifactStorage: "runner_host" },
      { principalId: "op-1", grant: operator, nowMs: NOW },
    );
    assert.equal(out.machineId, "m-42");
    assert.equal(out.artifactStorage, "runner_host");
    assert.equal(out.previousStorage, "container_volume");
    assert.equal(audits.length, 1);
    assert.deepEqual(audits[0]?.scope, { machineId: "m-42" });

    await assert.rejects(
      () =>
        door.execute(
          "machines.set_artifact_storage",
          { machineId: "m-42", artifactStorage: "runner_host" },
          { principalId: "worker-1", grant: operator, callerKind: "run_worker", nowMs: NOW },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  });
});

describe("Plugin SDK v2 contracts: ReadOnlyMount, RuntimeArtifactProvider v2, BootstrapExtension, artifact_op & 12 UI slots", () => {
  it("expands PLUGIN_UI_SLOTS to 12 while keeping plugin-breaks.json empty", () => {
    assert.equal(PLUGIN_UI_SLOTS.length, 14);
    assert.equal(PLUGIN_UI_SLOTS.includes("runtime.artifacts"), true);
    assert.equal(PLUGIN_UI_SLOTS.includes("compute.machine.summary"), true);
    assert.equal(PLUGIN_UI_SLOTS.includes("compute.machine.detail"), true);
    assert.equal(PLUGIN_UI_SLOTS.includes("campaign.advanced.section"), true);
    assert.deepEqual(DEFAULT_PLUGIN_BREAKS, []);

    const parsed = parsePluginManifest(
      makeManifest("artifact-s3", [
        "runtime.artifacts",
        "compute.machine.summary",
        "compute.machine.detail",
      ]),
    );
    assert.deepEqual(parsed.extensions["com.usethermite"].uiSlots, [
      "runtime.artifacts",
      "compute.machine.summary",
      "compute.machine.detail",
    ]);
  });

  it("supports ReadOnlyMount volume kind and v1 + v2 RuntimeArtifactProvider implementations", async () => {
    const mounts: readonly ReadOnlyMount[] = [
      "/legacy/path",
      { source: "/host/snap", target: "/data/snap" },
      { kind: "bind", source: "/host/snap2", target: "/data/snap2" },
      { kind: "volume", source: "thermite-art-s3-0123456789abcdef", target: "/data/s3" },
    ];
    assert.equal(mounts.length, 4);

    const v1Provider: RuntimeArtifactProvider = {
      id: "legacy-static",
      version: "1.0.0",
      listArtifacts: async () => [{ name: "data/v1", kind: "dir", available: true }],
      resolveArtifact: async () => ({ hostPath: "/opt/data/v1", kind: "dir" }),
    };
    const v2Provider: RuntimeArtifactProvider = {
      id: "artifact-s3",
      version: "2.0.0",
      schemes: ["s3"],
      mountPrefixes: ["/data/", "/artifacts/"],
      storageTargets: ["container_volume", "runner_host"],
      listArtifacts: async () => [
        {
          name: "s3/eval-v1",
          kind: "volume",
          available: true,
          provider: "artifact-s3",
          source: "cached",
          storageTarget: "container_volume",
          digest: SHA_A,
        },
      ],
      resolveArtifact: async () => null,
      prepareArtifact: async (req) => ({
        kind: req.storageTarget === "container_volume" ? "volume" : "dir",
        ...(req.storageTarget === "container_volume"
          ? { volumeName: "thermite-art-s3-0123456789abcdef" }
          : { hostPath: "/var/lib/thermite/runner/artifacts/artifact-s3/snap" }),
        digest: SHA_A,
        cacheHit: true,
        env: { S3_OFFLINE: "1" },
        release: async () => {},
      }),
      pruneCache: async () => ({
        reclaimedBytes: 1024,
        cacheUsedBytes: 0,
        prunedRefs: ["s3/eval-v1"],
      }),
      getCacheStats: async () => ({ usedBytes: 1024, limitBytes: 10_000 }),
      scan: async () => [],
    };

    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => ({}) as never,
    });
    await host.load({
      manifest: makeManifest("artifact-s3"),
      setup: (t) => {
        t.registerRuntimeArtifactProvider(v1Provider);
        t.registerRuntimeArtifactProvider(v2Provider);
      },
    });
    assert.equal(host.runtimeArtifactProviders.size, 2);
    const prepared = await v2Provider.prepareArtifact?.(
      {
        mount: { artifact: "s3/eval-v1", target: "/data/eval-v1", provider: "artifact-s3" },
        jobId: "j-1",
        storageTarget: "container_volume",
      },
      { signal: new AbortController().signal },
    );
    assert.equal(prepared?.kind, "volume");
    assert.equal(prepared?.volumeName, "thermite-art-s3-0123456789abcdef");
    await prepared?.release();
  });

  it("registers BootstrapExtension and structurally enforces t.writes === false on getTools()", async () => {
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => ({}) as never,
    });

    const readOnlyTool: BootstrapExtensionTool = {
      name: "s3_list_objects",
      description: "List S3 objects read-only",
      inputSchema: { type: "object", properties: {} },
      idempotent: true,
      writes: false,
      execute: async () => ({ ok: true }),
    };
    const sneakyWriteTool = {
      name: "s3_delete_bucket",
      description: "Mutating tool that must be filtered out",
      inputSchema: { type: "object", properties: {} },
      idempotent: false,
      writes: true,
      execute: async () => ({ deleted: true }),
    } as unknown as BootstrapExtensionTool;
    const omittedWritesTool = {
      name: "s3_unspecified_writes",
      description: "Tool omitting writes: false must be filtered out",
      inputSchema: { type: "object", properties: {} },
      idempotent: true,
      execute: async () => ({}),
    } as unknown as BootstrapExtensionTool;

    const ext: BootstrapExtension = {
      id: "artifact-s3-bootstrap",
      getPromptSection: () => "Available S3 datasets",
      getTools: () => [readOnlyTool, sneakyWriteTool, omittedWritesTool],
      normalizeProposedMount: (mount) => ({ ...mount, provider: mount.provider ?? "artifact-s3" }),
    };

    await host.load({
      manifest: makeManifest("artifact-s3"),
      setup: (t) => {
        t.registerBootstrapExtension(ext);
      },
    });

    const exts = host.getBootstrapExtensions();
    assert.equal(exts.length, 1);
    const tools = await exts[0]?.getTools?.({ runId: "r-1", mode: "hill_climb" });
    assert.equal(tools?.length, 1);
    assert.equal(tools?.[0]?.name, "s3_list_objects");
    assert.equal(tools?.[0]?.writes, false);

    const normalized = await exts[0]?.normalizeProposedMount?.({
      artifact: "s3/ds",
      target: "/data/ds",
    });
    assert.equal(normalized?.provider, "artifact-s3");

    await host.unload("artifact-s3");
    assert.equal(host.getBootstrapExtensions().length, 0);
  });

  it("delegates PluginApi.dispatchMachineArtifactOp and enforces provider isolation & unload guard", async () => {
    const calls: { pluginName: string; req: MachineArtifactOpRequest }[] = [];
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => ({}) as never,
      dispatchMachineArtifactOp: async (pluginName, req) => {
        calls.push({ pluginName, req });
        return { jobId: "art-job-1", machineId: req.machineId, queued: true };
      },
    });

    let capturedApi: PluginApi | null = null;
    await host.load({
      manifest: makeManifest("artifact-s3"),
      setup: (t) => {
        capturedApi = t;
      },
    });
    if (!capturedApi) throw new Error("Expected plugin setup to capture PluginApi");
    const api: PluginApi = capturedApi;

    const res = await api.dispatchMachineArtifactOp({
      machineId: "m-1",
      op: "prewarm",
      params: { slug: "s3/eval-v1" },
    });
    assert.equal(res.jobId, "art-job-1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.pluginName, "artifact-s3");
    assert.equal(calls[0]?.req.providerId, "artifact-s3");

    // Cross-provider spoofing is rejected
    await assert.rejects(
      () =>
        api.dispatchMachineArtifactOp({
          machineId: "m-1",
          providerId: "other-plugin",
          op: "prune",
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Unloaded plugin is rejected
    await host.unload("artifact-s3");
    await assert.rejects(
      () =>
        api.dispatchMachineArtifactOp({
          machineId: "m-1",
          op: "scan",
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    // Host without dispatchMachineArtifactOp configured fails with INTERNAL
    const bareHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => ({}) as never,
    });
    let bareApi: PluginApi | null = null;
    await bareHost.load({
      manifest: makeManifest("artifact-s3"),
      setup: (t) => {
        bareApi = t;
      },
    });
    if (!bareApi) throw new Error("Expected bareHost setup to capture PluginApi");
    const unconfiguredApi: PluginApi = bareApi;
    await assert.rejects(
      () => unconfiguredApi.dispatchMachineArtifactOp({ machineId: "m-1", op: "scan" }),
      (err) => isThermiteError(err) && err.code === "INTERNAL",
    );
  });
});

describe("State machine: prepare_artifacts, pendingArtifactSync & JobKind artifact_op", () => {
  it("tracks prepare_artifacts progress, pendingArtifactSync clear-on-ready, and artifact_op jobs", () => {
    const actor = { principalId: "owner-1", principalKind: "owner_session" as const };
    let state = createInitialState();
    state = reduce(
      state,
      {
        type: "run.created",
        runId: "r-1",
        campaignId: "c-1",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      },
      NOW,
    ).state;
    state = reduce(
      state,
      {
        type: "machine.enrolled",
        machineId: "m-1",
        devices: [{ id: "gpu-0", kind: "cuda", name: "GPU 0" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactStorage: "container_volume",
          artifactProviders: ["machinelearning-models"],
        },
      },
      NOW + 1,
    ).state;
    state = reduce(
      state,
      {
        type: "machine.wall_checked",
        machineId: "m-1",
        passed: true,
        proofDigest: "proof-1",
      },
      NOW + 2,
    ).state;

    // Campaign update records pendingArtifactSync
    state = reduce(
      state,
      {
        type: "run.campaign_updated",
        runId: "r-1",
        yaml: "name: updated\n",
        yamlSha256: "hash-2",
        tier: "judge",
        changedFields: ["runtime"],
        judgeEpoch: 2,
        epochBumped: true,
        judgeContractDigest: "jcd-2",
        requiresRebaseline: true,
        pendingArtifactSync: {
          judgeEpoch: 2,
          mountsDigest: SHA_B,
          delta: [
            { artifact: "ml/model-a", kind: "modified", prevDigest: SHA_A, nextDigest: SHA_B },
          ],
        },
        actor,
      },
      NOW + 10,
    ).state;
    assert.equal(state.runs["r-1"]?.pendingArtifactSync?.judgeEpoch, 2);
    assert.equal(state.runs["r-1"]?.pendingArtifactSync?.delta.length, 1);

    // Stage 1: prepare_artifacts keeps pendingArtifactSync until ready
    state = reduce(
      state,
      {
        type: "run.runtime_prepare_updated",
        runId: "r-1",
        status: "preparing",
        stage: "prepare_artifacts",
        machineId: "m-1",
        storageTarget: "container_volume",
        artifacts: [
          {
            artifact: "ml/model-a",
            provider: "machinelearning-models",
            stage: "downloading",
            bytesDone: 500,
            bytesTotal: 1000,
          },
        ],
      },
      NOW + 20,
    ).state;
    assert.equal(state.runs["r-1"]?.runtimePrepare?.stage, "prepare_artifacts");
    assert.equal(state.runs["r-1"]?.runtimePrepare?.storageTarget, "container_volume");
    assert.equal(state.runs["r-1"]?.runtimePrepare?.artifacts?.length, 1);
    assert.equal(state.runs["r-1"]?.pendingArtifactSync?.judgeEpoch, 2);

    // Ready clears pendingArtifactSync
    state = reduce(
      state,
      {
        type: "run.runtime_prepare_updated",
        runId: "r-1",
        status: "ready",
        stage: "ready",
        machineId: "m-1",
        storageTarget: "container_volume",
      },
      NOW + 30,
    ).state;
    assert.equal(state.runs["r-1"]?.runtimePrepare?.status, "ready");
    assert.equal(state.runs["r-1"]?.pendingArtifactSync, undefined);

    // JobKind "artifact_op" dispatches and finishes cleanly
    const kind: JobKind = "artifact_op";
    const disp = reduce(
      state,
      {
        type: "job.dispatched",
        jobId: "j-art-1",
        runId: "r-1",
        machineId: "m-1",
        deviceIds: [],
        kind,
        deadlineAt: NOW + 60_000,
      },
      NOW + 40,
    );
    assert.equal(disp.state.jobs["j-art-1"]?.kind, "artifact_op");
    assert.equal(
      disp.effects.some((ef) => ef.kind === "dispatch_job" && ef.job.kind === "artifact_op"),
      true,
    );
  });

  it("validates machines.set_artifact_plugins, availableArtifactProviders/artifactPluginsLocked, recommendedArtifactPlugins, ActionDef.thermy, and PluginHost guards (REQ-193, REQ-195)", async () => {
    const caps = MachineRuntimeCapabilitiesSchema.parse({
      artifactProviders: ["artifact-alpha"],
      availableArtifactProviders: ["artifact-alpha", "artifact-beta"],
      artifactPluginsLocked: true,
    });
    assert.deepEqual(caps.availableArtifactProviders, ["artifact-alpha", "artifact-beta"]);
    assert.equal(caps.artifactPluginsLocked, true);

    const enrollDef = getCoreAction("machines.enroll");
    const enrollOut = enrollDef.output.parse({
      machineId: "m-1",
      natsUrl: "nats://127.0.0.1:4222",
      status: "online",
      recommendedArtifactPlugins: ["artifact-alpha"],
    });
    assert.deepEqual(enrollOut.recommendedArtifactPlugins, ["artifact-alpha"]);

    const setDef = getCoreAction("machines.set_artifact_plugins");
    assert.equal(setDef.http.method, "PATCH");
    assert.equal(setDef.http.path, "/v1/machines/:machineId/artifact-plugins");
    assert.equal(setDef.http.cacheControl, "no-store");
    assert.equal(setDef.capability, "compute:manage");
    assert.equal(setDef.idempotent, true);
    assert.equal(mcpToolName(setDef), "machines_set_artifact_plugins");
    assert.equal(cliCommandPath(setDef), "thermite machines set-artifact-plugins");
    assert.equal(
      setDef.input.safeParse({ machineId: "m-1", artifactPlugins: ["artifact-alpha"] }).success,
      true,
    );
    assert.equal(
      setDef.input.safeParse({ machineId: "m-1", artifactPlugins: ["../evil"] }).success,
      false,
    );
    assert.equal(
      setDef.input.safeParse({
        machineId: "m-1",
        artifactPlugins: Array.from({ length: 17 }, (_, i) => `art-${i}`),
      }).success,
      false,
    );

    const pluginBinding = definePluginAction(
      {
        name: "art.stage",
        summary: "Stage artifact.",
        capability: "artifact-demo:write",
        http: { method: "POST", path: "/v1/plugins/artifact-demo/stage" },
        thermy: { exposed: true, mandatoryHold: true },
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
      },
      () => ({ ok: true }),
    );
    assert.deepEqual(pluginBinding.def.thermy, { exposed: true, mandatoryHold: true });

    const audits: DoorAuditEntry[] = [];
    const owner = createGrantFromProfile({
      id: "g-owner",
      label: "Owner",
      profile: "owner",
      grantedBy: "owner",
    });
    const viewer = createGrantFromProfile({
      id: "g-viewer",
      label: "Viewer",
      profile: "viewer",
      grantedBy: "owner",
    });
    const setPlugHandlers: Partial<CoreActionHandlers> = {
      "machines.set_artifact_plugins": (input) => ({
        machineId: input.machineId,
        artifactPlugins: [...input.artifactPlugins],
        previousArtifactPlugins: [],
        availableArtifactProviders: ["artifact-alpha"],
        updatedAt: "2026-12-30T00:00:00Z",
      }),
    };
    const door = createDoorExecutor({
      handlers: setPlugHandlers as Parameters<typeof createDoorExecutor>[0]["handlers"],
      onAudit: (e) => {
        audits.push(e);
      },
    });
    const res = await door.execute(
      "machines.set_artifact_plugins",
      { machineId: "m-9", artifactPlugins: ["artifact-alpha"] },
      { principalId: "owner-1", grant: owner, nowMs: NOW },
    );
    assert.deepEqual(res.artifactPlugins, ["artifact-alpha"]);
    assert.deepEqual(audits[0]?.scope, { machineId: "m-9" });
    await assert.rejects(
      () =>
        door.execute(
          "machines.set_artifact_plugins",
          { machineId: "m-9", artifactPlugins: [] },
          { principalId: "viewer-1", grant: viewer, nowMs: NOW },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        door.execute(
          "machines.set_artifact_plugins",
          { machineId: "m-9", artifactPlugins: [] },
          { principalId: "worker-1", grant: owner, callerKind: "run_worker", nowMs: NOW },
        ),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );

    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
      dispatchMachineArtifactOp: async () => ({
        jobId: "j-1",
        machineId: "m-1",
        queued: true,
      }),
    });
    let api!: PluginApi;
    await host.load({
      manifest: makeManifest("artifact-demo"),
      setup: (t) => {
        api = t;
      },
    });
    assert.deepEqual(
      host.listPlugins().map((m) => m.name),
      ["artifact-demo"],
    );
    await assert.rejects(
      () =>
        api.dispatchMachineArtifactOp({
          machineId: "m-1",
          op: "set_artifact_plugins",
          params: { artifactPlugins: ["artifact-demo"] },
        }),
      (err) => isThermiteError(err) && err.code === "FORBIDDEN",
    );
  });
});
