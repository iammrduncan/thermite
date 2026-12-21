import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  actionToJsonSchema,
  CampaignRuntimeInputSchema,
  CampaignRuntimeSchema,
  CORE_ACTIONS,
  cliCommandPath,
  compileMcpTools,
  DEFAULT_RUNTIME_MAX_PROCS,
  DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS,
  DEFAULT_RUNTIME_TMPFS_EXEC,
  DEFAULT_RUNTIME_TMPFS_MB,
  getCoreAction,
  MAX_DOCKERFILE_INLINE_BYTES,
  mcpToolName,
  normalizeCampaignRuntime,
} from "../src/api/index.ts";
import {
  applyCampaignManifestPatch,
  canonicalizeJudgeContract,
  classifyCampaignDiff,
  getCampaignFieldTiers,
  isPathBlockedByRuntime,
  isUnpinnedRuntimeImage,
  needsTeacherBootstrap,
  parseCampaignYaml,
  parseSimpleYaml,
  patchCampaignYamlTopLevel,
  renderCampaignYaml,
  validateManifestRuntimeWarnings,
} from "../src/campaign/index.ts";
import { createInitialState, reduce, validateComputePoolMatch } from "../src/machine/index.ts";
import {
  type CampaignPlugin,
  createPluginHost,
  type DeviceAllocation,
  type DevicePlugin,
  type ReadOnlyMount,
  type RuntimeArtifactProvider,
  resolveModeRuntimeRequirements,
  type ZoneSpec,
} from "../src/plugin/index.ts";
import { createGrantFromProfile } from "../src/policy/index.ts";

const NOW = Date.parse("2026-12-05T01:00:00Z");
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

const PLUGIN_MANIFEST = (name: string) => ({
  name,
  version: "1.0.0",
  description: `Test plugin ${name}`,
  extensions: {
    "com.usethermite": {
      minThermite: "1.0.0",
    },
  },
});

describe("Additive Plugin SDK contracts (ModeRuntimeRequirements, DevicePlugin, RuntimeArtifactProvider, ZoneSpec)", () => {
  it("resolves built-in and custom CampaignPlugin ModeRuntimeRequirements cleanly", () => {
    const research = resolveModeRuntimeRequirements("research");
    assert.equal(research.devicePolicy, "none");
    assert.equal(research.wallPolicy, "none");
    assert.equal(research.supportsRuntimeConfig, false);
    assert.equal(research.supportsBootstrapRuntime, false);

    for (const mode of ["hill_climb", "goal"] as const) {
      const req = resolveModeRuntimeRequirements(mode);
      assert.equal(req.devicePolicy, "optional");
      assert.equal(req.wallPolicy, "required");
      assert.equal(req.supportsRuntimeConfig, true);
      assert.equal(req.supportsBootstrapRuntime, true);
    }

    const customDefault = resolveModeRuntimeRequirements("custom_bench");
    assert.equal(customDefault.devicePolicy, "optional");
    assert.equal(customDefault.wallPolicy, "required");
    assert.equal(customDefault.supportsRuntimeConfig, true);
    assert.equal(customDefault.supportsBootstrapRuntime, undefined);

    const customPlugin: CampaignPlugin = {
      id: "lit-review",
      version: "1.0.0",
      mode: "lit_review",
      label: "Literature Review",
      runtimeRequirements: {
        devicePolicy: "none",
        wallPolicy: "none",
        supportsRuntimeConfig: false,
        supportsBootstrapRuntime: false,
        description: "No hardware needed",
      },
      summarizeRun: () => ({ summary: "ok" }),
    };
    assert.deepEqual(
      resolveModeRuntimeRequirements("lit_review", customPlugin),
      customPlugin.runtimeRequirements,
    );
  });

  it("registers & unloads DevicePlugin (passthrough/selfTest/runtimeHints), CampaignPlugin, and RuntimeArtifactProvider via PluginHost", async () => {
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });

    const devicePlugin: DevicePlugin = {
      id: "device-esp32",
      version: "1.0.0",
      runtimeHints: {
        baseImages: ["espressif/idf:v5.3"],
        defaultTmpfsMb: 1024,
        defaultMaxProcs: 512,
        notes: "Requires USB-UART dialout group",
      },
      probe: async () => [{ id: "esp32-0", kind: "esp32", name: "ESP32-S3" }],
      allocate: async (ids): Promise<DeviceAllocation> => ({
        deviceIds: ids,
        env: { ESPPORT: "/dev/ttyUSB0" },
        containerDevices: ["/dev/ttyUSB0"],
        containerGroups: ["dialout"],
        readOnlyMounts: [{ source: "/opt/esp-sdk", target: "/artifacts/esp-sdk" }],
        release: async () => {},
      }),
      checkDrained: async () => ({ drained: true }),
      measure: async () => ({ ok: true }),
      selfTest: async (ctx) => ({
        ok: ctx.wallBoundary === "container",
        devicePluginId: "device-esp32",
        probes: { serial: "/dev/ttyUSB0:ok" },
      }),
    };

    const artifactProvider: RuntimeArtifactProvider = {
      id: "local-registry",
      version: "1.0.0",
      listArtifacts: async () => [
        { name: "models/llama-3", kind: "dir", sizeBytes: 4096, available: true },
      ],
      resolveArtifact: async (name) =>
        name === "models/llama-3" ? { hostPath: "/srv/models/llama-3", kind: "dir" } : null,
    };

    await host.load({
      manifest: PLUGIN_MANIFEST("esp32-bundle"),
      setup(t) {
        t.registerDevice(devicePlugin);
        t.registerRuntimeArtifactProvider(artifactProvider);
        t.registerCampaign({
          id: "hw-bench",
          version: "1.0.0",
          mode: "hw_bench",
          label: "Hardware Bench",
          runtimeRequirements: {
            devicePolicy: "required",
            wallPolicy: "required",
            supportsRuntimeConfig: true,
            supportsBootstrapRuntime: true,
          },
          summarizeRun: () => ({ summary: "active" }),
        });
      },
    });

    const dev = host.devices.get("device-esp32");
    assert.ok(dev);
    const alloc = await dev.allocate(["esp32-0"], "job-1");
    assert.deepEqual(alloc.containerDevices, ["/dev/ttyUSB0"]);
    assert.deepEqual(alloc.containerGroups, ["dialout"]);
    assert.equal(alloc.readOnlyMounts?.length, 1);
    const selfReport = await dev.selfTest?.({
      wallId: "wall-container",
      wallBoundary: "container",
      containerEngine: "podman",
    });
    assert.equal(selfReport?.ok, true);
    assert.equal(dev.runtimeHints?.defaultTmpfsMb, 1024);

    const provider = host.runtimeArtifactProviders.get("local-registry");
    assert.ok(provider);
    assert.equal((await provider.listArtifacts())[0]?.name, "models/llama-3");
    assert.equal((await provider.resolveArtifact("models/llama-3"))?.kind, "dir");

    const modeReqs = resolveModeRuntimeRequirements("hw_bench", host.campaigns.get("hw_bench"));
    assert.equal(modeReqs.devicePolicy, "required");

    // Verify ZoneSpec accepts both legacy string mounts and { source, target } mounts + runtime fields
    const mounts: readonly ReadOnlyMount[] = [
      "/opt/legacy",
      { source: "/srv/models/llama-3", target: "/models/llama-3" },
    ];
    const zoneSpec: ZoneSpec = {
      runId: "r-1",
      laneId: "l-1",
      workspaceDir: "/tmp/ws",
      scratchDir: "/tmp/sc",
      image: `ghcr.io/acme/img@${DIGEST_A}`,
      devices: alloc.containerDevices,
      groups: alloc.containerGroups,
      tmpfsMb: 1024,
      tmpfsExec: false,
      envAllowlist: ["CUDA_HOME"],
      readOnlyMounts: mounts,
      limits: { memoryMb: 4096, diskMb: 2048, maxProcs: 1024 },
    };
    assert.equal(zoneSpec.tmpfsMb, 1024);
    assert.equal(zoneSpec.readOnlyMounts?.length, 2);

    await host.unload("esp32-bundle");
    assert.equal(host.devices.has("device-esp32"), false);
    assert.equal(host.runtimeArtifactProviders.has("local-registry"), false);
    assert.equal(host.campaigns.has("hw_bench"), false);
  });
});

describe("parseSimpleYaml block scalars & CampaignRuntimeSchema validation", () => {
  it("round-trips multiline dockerfile_inline (| and |-), comments, blank lines, mounts, and env", () => {
    const yaml = `# Header comment
name: kernel-bench-v1
mode: goal
repo: https://github.com/acme/kernel-bench
device: cuda
runtime:
  dockerfile_inline: |
    # Install Zig 0.17.0 & Python
    FROM nvidia/cuda:12.9-devel-ubuntu22.04
    RUN apt-get update && \\
        apt-get install -y --no-install-recommends curl python3

    WORKDIR /workspace
  context: "."
  build_args:
    ZIG_VERSION: "0.17.0"
  tmpfs_mb: 1024
  tmpfs_exec: true
  max_procs: 2048
  prepare_timeout_ms: 900000
  mounts:
    - artifact: models/llama-3
      target: /models/llama-3
      env: MODEL_PATH
    - artifact: datasets/bench-manifest
      target: /data/manifest.json
      env: BENCH_MANIFEST
      optional: true
  env:
    OPTIMIZE_ARCH: sm_70
  host_env_allowlist: [CUDA_HOME, ZIG_GLOBAL_CACHE_DIR]
build: zig build -Doptimize=fast
check: zig build test
goals:
  - { id: smoke, run: "python3 bench.py smoke" }
`;

    const parsed = parseCampaignYaml(yaml, { strict: true });
    assert.equal(parsed.valid, true, `unexpected errors: ${parsed.errors.join("; ")}`);
    assert.ok(parsed.manifest?.runtime);
    const rt = parsed.manifest.runtime;
    assert.equal(
      rt.dockerfileInline,
      "# Install Zig 0.17.0 & Python\nFROM nvidia/cuda:12.9-devel-ubuntu22.04\nRUN apt-get update && \\\n    apt-get install -y --no-install-recommends curl python3\n\nWORKDIR /workspace\n",
    );
    assert.equal(rt.context, ".");
    assert.deepEqual(rt.buildArgs, { ZIG_VERSION: "0.17.0" });
    assert.equal(rt.tmpfsMb, 1024);
    assert.equal(rt.tmpfsExec, true);
    assert.equal(rt.maxProcs, 2048);
    assert.equal(rt.prepareTimeoutMs, 900_000);
    assert.equal(rt.mounts?.length, 2);
    assert.equal(rt.mounts?.[0]?.target, "/models/llama-3");
    assert.equal(rt.mounts?.[1]?.optional, true);
    assert.deepEqual(rt.env, { OPTIMIZE_ARCH: "sm_70" });
    assert.deepEqual(rt.hostEnvAllowlist, ["CUDA_HOME", "ZIG_GLOBAL_CACHE_DIR"]);

    // Warnings should note tmpfs_exec and host_env_allowlist
    assert.ok(parsed.warnings.some((w) => w.includes("tmpfs_exec")));
    assert.ok(parsed.warnings.some((w) => w.includes("host_env_allowlist")));

    // Lossless render + re-parse round-trip
    const rendered = renderCampaignYaml(parsed.manifest);
    const reparsed = parseCampaignYaml(rendered, { strict: true });
    assert.equal(reparsed.valid, true, `reparse failed: ${reparsed.errors.join("; ")}`);
    assert.deepEqual(reparsed.manifest?.runtime, parsed.manifest.runtime);

    // Also test |- (no trailing newline) round-trip
    const stripYaml = `name: strip-df\nmode: hill_climb\nrun: ./bench\nruntime:\n  dockerfile_inline: |-\n    FROM ubuntu:24.04\n    RUN echo ok\n`;
    const stripParsed = parseCampaignYaml(stripYaml, { strict: true });
    assert.equal(stripParsed.valid, true);
    assert.ok(stripParsed.manifest);
    assert.equal(stripParsed.manifest.runtime?.dockerfileInline, "FROM ubuntu:24.04\nRUN echo ok");
    const stripReparsed = parseCampaignYaml(renderCampaignYaml(stripParsed.manifest));
    assert.equal(
      stripReparsed.manifest?.runtime?.dockerfileInline,
      "FROM ubuntu:24.04\nRUN echo ok",
    );

    // Block scalar in sequence items and folded > scalar
    const rawFolded = parseSimpleYaml(
      `items:\n  - note: >-\n      hello\n      world\n    id: a\n`,
    );
    assert.deepEqual(rawFolded, { items: [{ note: "hello world", id: "a" }] });
  });

  it("applies defaults and validates bootstrap + guidance coexistence and needsTeacherBootstrap", () => {
    const parsed = parseCampaignYaml(
      `name: boot-rt\nmode: goal\nobjective: Speed up matmul\nruntime:\n  bootstrap: true\n  guidance: "CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11"\n`,
      { strict: true },
    );
    assert.equal(parsed.valid, true, parsed.errors.join("; "));
    assert.ok(parsed.manifest?.runtime);
    const rt = parsed.manifest.runtime;
    assert.equal(rt.bootstrap, true);
    assert.equal(rt.guidance, "CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11");
    assert.equal(rt.tmpfsMb, DEFAULT_RUNTIME_TMPFS_MB);
    assert.equal(rt.tmpfsExec, DEFAULT_RUNTIME_TMPFS_EXEC);
    assert.equal(rt.maxProcs, DEFAULT_RUNTIME_MAX_PROCS);
    assert.equal(rt.prepareTimeoutMs, DEFAULT_RUNTIME_PREPARE_TIMEOUT_MS);
    assert.equal(needsTeacherBootstrap(parsed.manifest), true);

    // Even when goals are already present, runtime.bootstrap: true triggers Teacher bootstrap
    assert.equal(
      needsTeacherBootstrap({
        mode: "goal",
        goals: [{ id: "g1", run: "./check" }],
        runtime: rt,
      }),
      true,
    );
    // Research mode has supportsBootstrapRuntime: false
    assert.equal(
      needsTeacherBootstrap({
        mode: "research",
        runtime: rt,
      }),
      false,
    );
    // Reject guidance without bootstrap: true
    const badGuidance = CampaignRuntimeSchema.safeParse({ guidance: "CUDA 12.9" });
    assert.equal(badGuidance.success, false);
    // Reject guidance > 2000 chars
    const longGuidance = CampaignRuntimeSchema.safeParse({
      bootstrap: true,
      guidance: "x".repeat(2001),
    });
    assert.equal(longGuidance.success, false);
  });

  it("rejects all unsafe runtime configurations (mutual exclusivity, bad OCI ref, traversal, >16 KiB inline, secret/loader env, bad mounts, mode mismatch)", () => {
    // 1. Mutually exclusive sources
    assert.equal(
      CampaignRuntimeSchema.safeParse({
        image: "ubuntu:24.04",
        dockerfile: "Dockerfile",
      }).success,
      false,
    );
    assert.equal(
      CampaignRuntimeSchema.safeParse({
        dockerfile: "Dockerfile",
        dockerfileInline: "FROM ubuntu:24.04",
      }).success,
      false,
    );
    assert.equal(
      CampaignRuntimeInputSchema.safeParse({
        image: "ubuntu:24.04",
        dockerfile_inline: "FROM ubuntu:24.04",
      }).success,
      false,
    );

    // 2. OCI image validation
    for (const good of [
      "ubuntu:24.04",
      `ghcr.io/acme/cuda12.9-zig0.17@${DIGEST_A}`,
      `localhost:5000/team/bench:v1.2@${DIGEST_A}`,
    ]) {
      assert.equal(CampaignRuntimeSchema.safeParse({ image: good }).success, true, good);
    }
    for (const bad of [
      "-v",
      "ubuntu:24.04; rm -rf /",
      "ubuntu:24.04 $(id)",
      "ghcr.io/acme/../etc:latest",
      "UBUNTU:24.04",
      "a".repeat(257),
    ]) {
      assert.equal(CampaignRuntimeSchema.safeParse({ image: bad }).success, false, bad);
    }

    // 3. Dockerfile & context validation
    for (const goodDf of ["Dockerfile", "docker/cuda.Dockerfile", ".thermite/Dockerfile"]) {
      assert.equal(
        CampaignRuntimeSchema.safeParse({ dockerfile: goodDf, context: "." }).success,
        true,
        goodDf,
      );
    }
    for (const badDf of [
      "/etc/passwd",
      "../Dockerfile",
      "docker/../Dockerfile",
      ".git/config",
      ".thermite/secrets.env",
      ".thermite",
      ".",
    ]) {
      assert.equal(CampaignRuntimeSchema.safeParse({ dockerfile: badDf }).success, false, badDf);
    }
    for (const badCtx of ["/etc", "../outside", ".git", ".thermite", ".thermite/sub"]) {
      assert.equal(
        CampaignRuntimeSchema.safeParse({ dockerfile: "Dockerfile", context: badCtx }).success,
        false,
        badCtx,
      );
    }
    // context disallowed without dockerfile or dockerfileInline
    assert.equal(
      CampaignRuntimeSchema.safeParse({ image: "ubuntu:24.04", context: "." }).success,
      false,
    );

    // 4. dockerfileInline bounds & FROM check (including multi-byte UTF-8)
    assert.equal(CampaignRuntimeSchema.safeParse({ dockerfileInline: "" }).success, false);
    assert.equal(
      CampaignRuntimeSchema.safeParse({ dockerfileInline: "RUN echo no-from" }).success,
      false,
    );
    const overAscii = `FROM ubuntu:24.04\n# ${"a".repeat(MAX_DOCKERFILE_INLINE_BYTES)}`;
    assert.equal(CampaignRuntimeSchema.safeParse({ dockerfileInline: overAscii }).success, false);
    // 5000 4-byte emoji chars = 20,000 UTF-8 bytes > 16,384 (even though JS .length is ~10,020!)
    const overUtf8 = `FROM ubuntu:24.04\n# ${"🚀".repeat(5000)}`;
    assert.equal(CampaignRuntimeSchema.safeParse({ dockerfileInline: overUtf8 }).success, false);

    // 5. buildArgs limits & secret rejection
    assert.equal(
      CampaignRuntimeSchema.safeParse({
        dockerfile: "Dockerfile",
        buildArgs: { OPENAI_API_KEY: "demo" },
      }).success,
      false,
    );
    assert.equal(
      CampaignRuntimeSchema.safeParse({
        dockerfile: "Dockerfile",
        buildArgs: { GH_TOKEN: "demo" },
      }).success,
      false,
    );
    const tooManyArgs = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`ARG_${i}`, "1"]));
    assert.equal(
      CampaignRuntimeSchema.safeParse({ dockerfile: "Dockerfile", buildArgs: tooManyArgs }).success,
      false,
    );

    // 6. Resource & timeout bounds
    assert.equal(CampaignRuntimeSchema.safeParse({ tmpfsMb: 32 }).success, false);
    assert.equal(CampaignRuntimeSchema.safeParse({ tmpfsMb: 32_768 }).success, false);
    assert.equal(CampaignRuntimeSchema.safeParse({ maxProcs: 32 }).success, false);
    assert.equal(CampaignRuntimeSchema.safeParse({ maxProcs: 10_000 }).success, false);
    assert.equal(CampaignRuntimeSchema.safeParse({ prepareTimeoutMs: 5_000 }).success, false);
    assert.equal(CampaignRuntimeSchema.safeParse({ prepareTimeoutMs: 2_400_000 }).success, true);
    assert.equal(CampaignRuntimeSchema.safeParse({ prepareTimeoutMs: 4_000_000 }).success, false);

    // 7. Mount prefix confinement, traversal, and duplicate targets
    for (const badTarget of [
      "/workspace/hack",
      "/etc/passwd",
      "/models/../etc/passwd",
      "/models/",
      "/artifacts/a\0b",
    ]) {
      assert.equal(
        CampaignRuntimeSchema.safeParse({
          mounts: [{ artifact: "models/x", target: badTarget }],
        }).success,
        false,
        badTarget,
      );
    }
    assert.equal(
      CampaignRuntimeSchema.safeParse({
        mounts: [
          { artifact: "models/a", target: "/models/x" },
          { artifact: "models/b", target: "/models/x" },
        ],
      }).success,
      false,
    );

    // 8. env & hostEnvAllowlist loader/secret rejections
    for (const badKey of [
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "AWS_SECRET_ACCESS_KEY",
      "DB_PASSWORD",
      "PRIVATE_KEY",
    ]) {
      assert.equal(
        CampaignRuntimeSchema.safeParse({ env: { [badKey]: "x" } }).success,
        false,
        `env.${badKey}`,
      );
      assert.equal(
        CampaignRuntimeSchema.safeParse({ hostEnvAllowlist: [badKey] }).success,
        false,
        `hostEnvAllowlist.${badKey}`,
      );
    }

    // 9. Mode mismatch & editable_paths blocking runtime.dockerfile
    const resMode = parseCampaignYaml(
      `name: r\nmode: research\ntopic: AI\nruntime:\n  image: ubuntu:24.04\n`,
    );
    assert.equal(resMode.valid, false);
    assert.ok(resMode.errors[0]?.includes("does not support runtime configuration"));

    const editDf = parseCampaignYaml(
      `name: g\nmode: hill_climb\nrun: ./bench\neditable_paths: ["src/**", "docker/Dockerfile"]\nruntime:\n  dockerfile: docker/Dockerfile\n`,
    );
    assert.equal(editDf.valid, false);
    assert.ok(editDf.errors[0]?.includes("editable_paths cannot include runtime.dockerfile"));
  });

  it("detects unpinned runtime images, runtime warnings, and paths blocked by runtime.dockerfile", () => {
    assert.equal(isUnpinnedRuntimeImage("ubuntu:24.04"), true);
    assert.equal(isUnpinnedRuntimeImage("ghcr.io/acme/img:latest"), true);
    assert.equal(isUnpinnedRuntimeImage(`ghcr.io/acme/img@${DIGEST_A}`), false);
    assert.equal(isUnpinnedRuntimeImage(`ghcr.io/acme/img:v1@${DIGEST_A}`), false);

    const warnings = validateManifestRuntimeWarnings({
      runtime: CampaignRuntimeSchema.parse({
        image: "ghcr.io/acme/cuda:12.9",
        env: { PYTHONPATH: "/opt/py" },
      }),
    });
    assert.equal(warnings.length, 2);
    assert.ok(warnings[0]?.includes("not pinned"));
    assert.ok(warnings[1]?.includes("PYTHONPATH"));

    const parsedManifest = parseCampaignYaml(
      `name: g\nmode: hill_climb\nrun: ./bench\nruntime:\n  dockerfile: docker/Dockerfile\n`,
    ).manifest;
    assert.ok(parsedManifest);
    assert.equal(isPathBlockedByRuntime("docker/Dockerfile", parsedManifest), true);
    assert.equal(isPathBlockedByRuntime("./docker/Dockerfile", parsedManifest), true);
    assert.equal(isPathBlockedByRuntime("docker\\dockerfile", parsedManifest), true);
    assert.equal(isPathBlockedByRuntime("src/main.c", parsedManifest), false);
    assert.equal(isPathBlockedByRuntime("Dockerfile", { runtime: undefined }), false);
  });
});

describe("Tier 3 diff classification, mode-driven device tier, and YAML patching", () => {
  const BASE = `name: bench
mode: hill_climb
device: cuda
editable_paths: ["src/**"]
run: ./bench
# Preserve hidden case comment
cases:
  secret: { hidden: true }
`;

  it("classifies runtime edits as Tier 3 (judge), updates canonicalizeJudgeContract, and patches top-level YAML cleanly", () => {
    const prev = parseCampaignYaml(BASE).manifest;
    assert.ok(prev);
    const next = applyCampaignManifestPatch(prev, {
      runtime: {
        dockerfile_inline: "FROM nvidia/cuda:12.9-devel-ubuntu22.04\nWORKDIR /workspace\n",
        tmpfs_mb: 1024,
      },
    });
    assert.equal(next.runtime?.tmpfsMb, 1024);
    assert.ok(next.runtime?.dockerfileInline?.includes("FROM nvidia/cuda:12.9"));

    const diff = classifyCampaignDiff(prev, next, { hasCurrentEpochAttempts: true });
    assert.equal(diff.tier, "judge");
    assert.deepEqual(diff.judgeFields, ["runtime"]);
    assert.equal(diff.epochBumped, true);
    assert.equal(diff.requiresJudgeConfirmation, true);
    assert.notEqual(canonicalizeJudgeContract(prev), canonicalizeJudgeContract(next));

    const patchedYaml = patchCampaignYamlTopLevel(BASE, diff.changedFields, next);
    assert.ok(patchedYaml.includes("# Preserve hidden case comment"));
    assert.ok(patchedYaml.includes("dockerfile_inline: |"));
    const reparsed = parseCampaignYaml(patchedYaml).manifest;
    assert.ok(reparsed);
    assert.deepEqual(reparsed.runtime, next.runtime);

    // Clearing runtime via patch.runtime: null is also Tier 3
    const cleared = applyCampaignManifestPatch(next, { runtime: null });
    assert.equal(cleared.runtime, undefined);
    const clearDiff = classifyCampaignDiff(next, cleared, { hasCurrentEpochAttempts: true });
    assert.equal(clearDiff.tier, "judge");
    assert.deepEqual(clearDiff.judgeFields, ["runtime"]);
  });

  it("drives device mutability tier via resolveModeRuntimeRequirements without hardcoded mode checks", () => {
    assert.ok(getCampaignFieldTiers("hill_climb").judgeFields.includes("runtime"));
    assert.ok(getCampaignFieldTiers("hill_climb").judgeFields.includes("device"));
    assert.ok(getCampaignFieldTiers("research").scopeFields.includes("device"));

    const noDevPlugin: Pick<CampaignPlugin, "runtimeRequirements"> = {
      runtimeRequirements: {
        devicePolicy: "none",
        wallPolicy: "none",
        supportsRuntimeConfig: false,
      },
    };
    // Even for a custom plugin attached to hill_climb mode, devicePolicy: "none" drives device -> scope!
    assert.ok(getCampaignFieldTiers("hill_climb", 0, noDevPlugin).scopeFields.includes("device"));
    const prev = parseCampaignYaml(BASE).manifest;
    assert.ok(prev);
    const next = applyCampaignManifestPatch(prev, { device: "cpu" });
    const diffWithNoDev = classifyCampaignDiff(prev, next, { modePlugin: noDevPlugin });
    assert.equal(diffWithNoDev.tier, "scope");
    assert.equal(
      canonicalizeJudgeContract(prev, undefined, noDevPlugin),
      canonicalizeJudgeContract(next, undefined, noDevPlugin),
    );
  });
});

describe("Machine / Job / Attempt / Run runtime state reducers & validateComputePoolMatch", () => {
  it("tracks machine deviceProbes, runtimeCapabilities, artifacts, run runtimePrepare, job stepResults, and attempt runtimeImageDigest", () => {
    let s = createInitialState();
    s = reduce(
      s,
      {
        type: "machine.enrolled",
        machineId: "m-gpu",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        devices: [{ id: "cuda-0", kind: "cuda", name: "RTX 4090" }],
        deviceProbes: [{ ok: true, devicePluginId: "device-cuda", probes: { cdi: "ok" } }],
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: true,
          allowDockerfileBuild: true,
          imagePolicyMode: "any",
          cacheUsedBytes: 1_000_000,
          cacheLimitBytes: 50_000_000_000,
        },
        artifacts: [{ name: "models/llama-3", kind: "dir", sizeBytes: 1234, available: true }],
      },
      NOW,
    ).state;

    assert.equal(s.machines["m-gpu"]?.runtimeCapabilities?.cdiReady, true);
    assert.equal(s.machines["m-gpu"]?.artifacts?.[0]?.name, "models/llama-3");
    assert.equal(s.machines["m-gpu"]?.deviceProbes?.[0]?.devicePluginId, "device-cuda");

    s = reduce(
      s,
      {
        type: "machine.wall_checked",
        machineId: "m-gpu",
        passed: true,
        proofDigest: "sha256:wall1",
        deviceProbes: [{ ok: true, devicePluginId: "device-cuda", probes: { cdi: "ready" } }],
      },
      NOW + 100,
    ).state;
    assert.equal(s.machines["m-gpu"]?.deviceProbes?.[0]?.probes.cdi, "ready");

    s = reduce(
      s,
      {
        type: "machine.heartbeat",
        machineId: "m-gpu",
        devices: [{ id: "cuda-0", drained: true }],
        activeJobs: [],
        runtimeCapabilities: {
          containerEngine: "podman",
          cdiReady: true,
          cacheUsedBytes: 2_000_000,
        },
      },
      NOW + 200,
    ).state;
    assert.equal(s.machines["m-gpu"]?.runtimeCapabilities?.cacheUsedBytes, 2_000_000);

    s = reduce(
      s,
      {
        type: "run.created",
        runId: "r-1",
        campaignId: "c-1",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      NOW + 300,
    ).state;

    s = reduce(
      s,
      {
        type: "run.runtime_prepare_updated",
        runId: "r-1",
        status: "preparing",
        stage: "prepare_image",
        machineId: "m-gpu",
        image: "ghcr.io/acme/cuda:12.9",
      },
      NOW + 400,
    ).state;
    assert.equal(s.runs["r-1"]?.runtimePrepare?.status, "preparing");
    assert.equal(s.runs["r-1"]?.runtimePrepare?.startedAt, NOW + 400);

    s = reduce(
      s,
      {
        type: "run.runtime_prepare_updated",
        runId: "r-1",
        status: "ready",
        stage: "ready",
        machineId: "m-gpu",
        imageDigest: DIGEST_A,
        cacheHit: false,
      },
      NOW + 900,
    ).state;
    assert.equal(s.runs["r-1"]?.runtimePrepare?.startedAt, NOW + 400);
    assert.equal(s.runs["r-1"]?.runtimePrepare?.updatedAt, NOW + 900);
    assert.equal(s.runs["r-1"]?.latestRuntimeImageDigest, DIGEST_A);

    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "r-1",
        attemptId: "a-1",
        laneId: "l-1",
        commitRef: "abc123",
        summary: "Try tiled kernel",
      },
      NOW + 1000,
    ).state;

    s = reduce(
      s,
      {
        type: "job.dispatched",
        machineId: "m-gpu",
        jobId: "j-1",
        runId: "r-1",
        attemptId: "a-1",
        laneId: "l-1",
        deviceIds: ["cuda-0"],
        kind: "experiment",
        deadlineAt: NOW + 60_000,
      },
      NOW + 1100,
    ).state;

    s = reduce(
      s,
      {
        type: "job.finished",
        machineId: "m-gpu",
        jobId: "j-1",
        runId: "r-1",
        outcome: "ok",
        runtimeImageDigest: DIGEST_B,
        runtimeCacheHit: true,
        stepResults: [
          { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 1200 },
          { id: "check", kind: "check", outcome: "ok", exitCode: 0, durationMs: 300 },
          { id: "smoke", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 800 },
        ],
      },
      NOW + 3000,
    ).state;

    assert.equal(s.jobs["j-1"]?.runtimeImageDigest, DIGEST_B);
    assert.equal(s.jobs["j-1"]?.runtimeCacheHit, true);
    assert.equal(s.jobs["j-1"]?.stepResults?.length, 3);
    assert.equal(s.runs["r-1"]?.latestRuntimeImageDigest, DIGEST_B);
    assert.equal(s.attempts["a-1"]?.runtimeImageDigest, DIGEST_B);

    s = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "r-1",
        attemptId: "a-1",
        verdict: { outcome: "pass" },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
        runtimeImageDigest: DIGEST_B,
        runtimeCacheHit: true,
      },
      NOW + 3100,
    ).state;
    assert.equal(s.attempts["a-1"]?.verdicts[0]?.runtimeImageDigest, DIGEST_B);
    assert.equal(s.attempts["a-1"]?.runtimeCacheHit, true);
  });

  it("skips compute pool validation when modeRequirements.devicePolicy === 'none'", () => {
    const res = validateComputePoolMatch({
      mode: "goal",
      device: "cuda",
      machines: [],
      modeRequirements: {
        devicePolicy: "none",
        wallPolicy: "none",
        supportsRuntimeConfig: false,
      },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
  });
});

describe("Single Action Surface (CORE_ACTIONS 84, PolicyGrant, runs.confirm_bootstrap runtime)", () => {
  it("registers machines.prune_runtime_cache with 202 status, compute:manage capability, MCP & CLI parity, and PolicyGrant filtering", () => {
    assert.equal(CORE_ACTIONS.length, 88);
    const def = getCoreAction("machines.prune_runtime_cache");
    assert.equal(def.http.method, "POST");
    assert.equal(def.http.path, "/v1/machines/:machineId/runtime-cache/prune");
    assert.equal(def.http.status, 202);
    assert.equal(def.capability, "compute:manage");
    assert.equal(def.idempotent, true);
    assert.equal(mcpToolName(def), "machines_prune_runtime_cache");
    assert.equal(cliCommandPath(def), "thermite machines prune-cache");

    const jsonSchema = actionToJsonSchema(def);
    assert.equal(jsonSchema.type, "object");
    assert.ok(Object.hasOwn((jsonSchema.properties ?? {}) as Record<string, unknown>, "machineId"));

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

    assert.ok(
      compileMcpTools(CORE_ACTIONS, operator, NOW).some(
        (t) => t.name === "machines_prune_runtime_cache",
      ),
    );
    assert.ok(
      compileMcpTools(CORE_ACTIONS, delegate, NOW).some(
        (t) => t.name === "machines_prune_runtime_cache",
      ),
    );
    assert.equal(
      compileMcpTools(CORE_ACTIONS, viewer, NOW).some(
        (t) => t.name === "machines_prune_runtime_cache",
      ),
      false,
    );
    assert.deepEqual(
      compileMcpTools(CORE_ACTIONS, delegate, NOW, { callerKind: "run_worker" }),
      [],
    );
  });

  it("validates runs.confirm_bootstrap runtime & dockerfile_inline overrides and rejects unresolved bootstrap: true", () => {
    const def = getCoreAction("runs.confirm_bootstrap");
    const schema = actionToJsonSchema(def);
    assert.equal(schema.type, "object");
    assert.ok(Object.hasOwn((schema.properties ?? {}) as Record<string, unknown>, "runtime"));

    // Valid inline Dockerfile confirmation (snake_case & camelCase)
    assert.equal(
      def.input.safeParse({
        runId: "r-1",
        runtime: {
          dockerfile_inline: "FROM nvidia/cuda:12.9-devel-ubuntu22.04\nWORKDIR /workspace",
          tmpfs_mb: 1024,
        },
      }).success,
      true,
    );
    assert.equal(
      def.input.safeParse({
        runId: "r-1",
        runtime: null,
      }).success,
      true,
    );

    // Reject unresolved bootstrap: true on confirm
    assert.equal(
      def.input.safeParse({
        runId: "r-1",
        runtime: { bootstrap: true, guidance: "CUDA 12.9" },
      }).success,
      false,
    );
    assert.equal(
      def.input.safeParse({
        runId: "r-1",
        patch: { runtime: { bootstrap: true } },
      }).success,
      false,
    );

    // Reject conflicting camelCase + snake_case spellings
    assert.equal(
      def.input.safeParse({
        runId: "r-1",
        runtime: {
          dockerfileInline: "FROM ubuntu:24.04",
          dockerfile_inline: "FROM ubuntu:24.04",
        },
      }).success,
      false,
    );

    // normalizeCampaignRuntime folds snake_case into canonical camelCase
    const norm = CampaignRuntimeSchema.parse(
      normalizeCampaignRuntime({
        dockerfile_inline: "FROM ubuntu:24.04\n",
        tmpfs_mb: 2048,
        max_procs: 512,
        host_env_allowlist: ["CUDA_HOME"],
      }),
    );
    assert.equal(norm.dockerfileInline, "FROM ubuntu:24.04\n");
    assert.equal(norm.tmpfsMb, 2048);
    assert.equal(norm.maxProcs, 512);
    assert.deepEqual(norm.hostEnvAllowlist, ["CUDA_HOME"]);
  });
});
