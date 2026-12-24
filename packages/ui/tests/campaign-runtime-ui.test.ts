import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { resolveModeRuntimeRequirements } from "@thermite/core/machine";
import type * as Api from "../src/app/api.ts";
import {
  applyProposalEditsToYaml,
  buildConfirmBootstrapPayload,
  extractProposalRuntime,
  proposalToDraft,
  shouldShowRuntimePrepareScreen,
} from "../src/app/bootstrap-helpers.ts";
import {
  buildStructuredYaml,
  createRuntimeDraft,
  INITIAL_DRAFT,
  INITIAL_RUNTIME_DRAFT,
  mergeRuntimeSlotIntoDraft,
  parseYamlToStructured,
  runtimeDraftToInput,
  runtimeDraftToSlotSpec,
  summarizeRuntimeDraft,
  willDraftBootstrap,
} from "../src/app/campaign-draft.ts";

describe("Campaign runtime draft & YAML round-trip", () => {
  it("defaults runtime.bootstrap to false inside Advanced (honest manual launch) while round-tripping explicit opt-in bootstrap", () => {
    assert.equal(INITIAL_RUNTIME_DRAFT.bootstrap, false);
    assert.equal(INITIAL_RUNTIME_DRAFT.dockerfileInline, "");
    assert.equal(INITIAL_RUNTIME_DRAFT.tmpfsMb, "512");
    assert.equal(INITIAL_RUNTIME_DRAFT.maxProcs, "1024");
    assert.equal(INITIAL_RUNTIME_DRAFT.tmpfsExec, false);
    assert.equal(summarizeRuntimeDraft(INITIAL_DRAFT.runtime), "Runtime: Default");

    const guidedDraft = {
      ...INITIAL_DRAFT,
      mode: "goal" as const,
      name: "acme-cuda-gemm",
      device: "cuda",
      objective: "Optimize GEMM kernels",
      runtime: createRuntimeDraft({
        bootstrap: true,
        guidance: "CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11",
      }),
    };
    assert.equal(summarizeRuntimeDraft(guidedDraft.runtime), "Runtime: Auto (Bootstrap) · guided");
    assert.equal(willDraftBootstrap(guidedDraft), true);

    const yaml = buildStructuredYaml(guidedDraft);
    assert.match(yaml, /^runtime:\n {2}bootstrap: true\n {2}guidance: /m);

    const parsedCore = parseCampaignYaml(yaml);
    assert.equal(parsedCore.valid, true, parsedCore.errors.join("; "));
    assert.equal(parsedCore.manifest?.runtime?.bootstrap, true);
    assert.equal(
      parsedCore.manifest?.runtime?.guidance,
      "CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11",
    );

    const reparsed = parseYamlToStructured(yaml, INITIAL_DRAFT);
    assert.equal(reparsed.runtime.bootstrap, true);
    assert.equal(reparsed.runtime.guidance, "CUDA 12.9 sm_70, Zig 0.17.0, Python 3.11");
  });

  it("keeps manual Inline Dockerfile empty by default and round-trips authored runtime specs", () => {
    const emptyManual = createRuntimeDraft({ bootstrap: false, mode: "inline" });
    assert.equal(emptyManual.dockerfileInline, "");
    assert.equal(summarizeRuntimeDraft(emptyManual), "Runtime: Inline Dockerfile (empty)");
    assert.equal(runtimeDraftToInput(emptyManual, { allowBootstrap: false }), null);

    const inlineDf = [
      "FROM nvidia/cuda:12.9.0-devel-ubuntu24.04",
      "RUN apt-get update && apt-get install -y --no-install-recommends python3",
      "WORKDIR /workspace",
    ].join("\n");

    const manualDraft = {
      ...INITIAL_DRAFT,
      mode: "goal" as const,
      name: "cuda-inline",
      device: "cuda",
      goals: [
        {
          key: "g1",
          id: "bench",
          run: "python3 bench.py",
          metric: "",
          op: "" as const,
          value: "",
          review: false,
        },
      ],
      runtime: createRuntimeDraft({
        bootstrap: false,
        mode: "inline",
        dockerfileInline: inlineDf,
        tmpfsMb: "2048",
        tmpfsExec: true,
        maxProcs: "2048",
        mounts: [
          {
            key: "m1",
            artifact: "models/llama-3",
            target: "/models/llama-3",
            env: "MODEL_PATH",
          },
        ],
        env: [{ key: "e1", name: "OPTIMIZE_ARCH", value: "sm_70" }],
      }),
    };
    assert.equal(willDraftBootstrap(manualDraft), false);
    assert.equal(
      summarizeRuntimeDraft(manualDraft.runtime),
      "Runtime: Inline Dockerfile (3 lines)",
    );

    const yaml = buildStructuredYaml(manualDraft);
    assert.doesNotMatch(yaml, /^score:/m);
    assert.match(yaml, /^goals:\n {2}- \{ id: bench, run: /m);
    const parsedCore = parseCampaignYaml(yaml);
    assert.equal(parsedCore.valid, true, parsedCore.errors.join("; "));
    assert.equal(parsedCore.manifest?.goals?.length, 1);
    assert.equal(parsedCore.manifest?.goals?.[0]?.id, "bench");
    assert.equal(parsedCore.manifest?.runtime?.dockerfileInline, inlineDf);
    assert.equal(parsedCore.manifest?.runtime?.tmpfsMb, 2048);
    assert.equal(parsedCore.manifest?.runtime?.tmpfsExec, true);
    assert.equal(parsedCore.manifest?.runtime?.maxProcs, 2048);
    assert.deepEqual(parsedCore.manifest?.runtime?.mounts, [
      { artifact: "models/llama-3", target: "/models/llama-3", env: "MODEL_PATH" },
    ]);
    assert.deepEqual(parsedCore.manifest?.runtime?.env, { OPTIMIZE_ARCH: "sm_70" });

    const roundTripped = parseYamlToStructured(yaml, INITIAL_DRAFT);
    assert.equal(roundTripped.goals.length, 1);
    assert.equal(roundTripped.goals[0]?.id, "bench");
    assert.equal(roundTripped.goals[0]?.run, "python3 bench.py");
    assert.equal(roundTripped.runtime.bootstrap, false);
    assert.equal(roundTripped.runtime.mode, "inline");
    assert.equal(roundTripped.runtime.dockerfileInline, inlineDf);
    assert.equal(roundTripped.runtime.tmpfsMb, "2048");
    assert.equal(roundTripped.runtime.tmpfsExec, true);
    assert.equal(roundTripped.runtime.maxProcs, "2048");
    assert.equal(roundTripped.runtime.mounts.length, 1);
    assert.equal(roundTripped.runtime.mounts[0]?.artifact, "models/llama-3");
    assert.equal(roundTripped.runtime.env.length, 1);
    assert.equal(roundTripped.runtime.env[0]?.name, "OPTIMIZE_ARCH");
  });

  it("omits runtime and device sections when modeRequirements.supportsRuntimeConfig is false (research)", () => {
    const reqs = resolveModeRuntimeRequirements("research");
    assert.equal(reqs.supportsRuntimeConfig, false);
    assert.equal(reqs.devicePolicy, "none");
    assert.equal(reqs.wallPolicy, "none");

    const researchDraft = {
      ...INITIAL_DRAFT,
      mode: "research" as const,
      name: "tensor-core-lit",
      topic: "Warp scheduling strategies for FP16 GEMM",
      runtime: createRuntimeDraft({ bootstrap: true, guidance: "should be ignored" }),
    };
    assert.equal(willDraftBootstrap(researchDraft), false);

    const yaml = buildStructuredYaml(researchDraft, { cpuCores: 4, machineId: "m1" });
    assert.doesNotMatch(yaml, /^runtime:/m);
    assert.doesNotMatch(yaml, /^device:/m);
    assert.doesNotMatch(yaml, /^resources:/m);

    const parsedCore = parseCampaignYaml(yaml);
    assert.equal(parsedCore.valid, true, parsedCore.errors.join("; "));
    assert.equal(parsedCore.manifest?.runtime, undefined);
  });

  it("round-trips v2 generic artifact mounts through YAML, bootstrap mode, and runtime.artifacts slot helpers", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const baseDraft = createRuntimeDraft({
      bootstrap: true,
      guidance: "CUDA 12.9",
    });

    const merged = mergeRuntimeSlotIntoDraft(baseDraft, {
      ...runtimeDraftToSlotSpec(baseDraft),
      mounts: [
        {
          artifact: "s3/bench-corpus",
          target: "/data/bench-corpus",
          env: "DATASET_DIR",
          provider: "artifact-s3",
          source: "s3://example-bucket/bench/v2",
          revision: "v2026-12-05",
          files: ["*.parquet", "manifest.json"],
          digest,
        },
      ],
    });
    assert.equal(merged.mounts.length, 1);
    assert.equal(merged.mounts[0]?.provider, "artifact-s3");
    assert.deepEqual(merged.mounts[0]?.files, ["*.parquet", "manifest.json"]);

    const yaml = buildStructuredYaml({
      ...INITIAL_DRAFT,
      mode: "goal",
      name: "s3-corpus-bench",
      device: "cuda",
      objective: "Optimize parser throughput",
      runtime: merged,
    });
    const parsedCore = parseCampaignYaml(yaml);
    assert.equal(parsedCore.valid, true, parsedCore.errors.join("; "));
    assert.equal(parsedCore.manifest?.runtime?.bootstrap, true);
    assert.equal(parsedCore.manifest?.runtime?.mounts?.length, 1);
    assert.deepEqual(parsedCore.manifest?.runtime?.mounts?.[0], {
      artifact: "s3/bench-corpus",
      target: "/data/bench-corpus",
      env: "DATASET_DIR",
      provider: "artifact-s3",
      source: "s3://example-bucket/bench/v2",
      revision: "v2026-12-05",
      files: ["*.parquet", "manifest.json"],
      digest,
    });

    const reparsed = parseYamlToStructured(yaml, INITIAL_DRAFT);
    assert.equal(reparsed.runtime.mounts.length, 1);
    assert.equal(reparsed.runtime.mounts[0]?.provider, "artifact-s3");
    assert.equal(reparsed.runtime.mounts[0]?.source, "s3://example-bucket/bench/v2");
    assert.equal(reparsed.runtime.mounts[0]?.revision, "v2026-12-05");
    assert.equal(reparsed.runtime.mounts[0]?.digest, digest);
    assert.deepEqual(reparsed.runtime.mounts[0]?.files, ["*.parquet", "manifest.json"]);

    const rtInput = runtimeDraftToInput(reparsed.runtime, { allowBootstrap: true });
    assert.equal(rtInput?.bootstrap, true);
    assert.equal(rtInput?.mounts?.length, 1);
    assert.equal(rtInput?.mounts?.[0]?.provider, "artifact-s3");
  });

  it("round-trips optional Hill-Climb score.maxBlocks (4 | 6 | 8) while omitting default 4 (MED-05)", () => {
    const draftDefault = {
      ...INITIAL_DRAFT,
      mode: "hill_climb" as const,
      name: "hc-default",
      run: "node bench.mjs",
      metric: "time_ms",
      direction: "min" as const,
    };
    const yamlDefault = buildStructuredYaml(draftDefault);
    assert.match(yamlDefault, /^score: \{ metric: time_ms, direction: min \}$/m);
    assert.doesNotMatch(yamlDefault, /maxBlocks|max_blocks/);

    const parsedDefault = parseYamlToStructured(yamlDefault, INITIAL_DRAFT);
    assert.equal(parsedDefault.maxBlocks, 4);

    // Explicitly selecting 6 or 8 emits maxBlocks and round-trips cleanly through Core YAML parser
    const draft6 = { ...draftDefault, maxBlocks: 6 as const };
    const yaml6 = buildStructuredYaml(draft6);
    assert.match(yaml6, /^score: \{ metric: time_ms, direction: min, maxBlocks: 6 \}$/m);
    const parsedCore6 = parseCampaignYaml(yaml6);
    assert.equal(parsedCore6.valid, true, parsedCore6.errors.join("; "));
    assert.equal(parsedCore6.manifest?.score.maxBlocks, 6);
    const parsed6 = parseYamlToStructured(yaml6, INITIAL_DRAFT);
    assert.equal(parsed6.maxBlocks, 6);

    // Block YAML snake_case alias max_blocks: 8 also parses cleanly through Core & UI
    const blockYaml8 = [
      "name: hc-eight",
      "mode: hill_climb",
      "run: node bench.mjs",
      "score:",
      "  metric: tok_s",
      "  direction: max",
      "  max_blocks: 8",
    ].join("\n");
    const parsedCore8 = parseCampaignYaml(blockYaml8);
    assert.equal(parsedCore8.valid, true, parsedCore8.errors.join("; "));
    assert.equal(parsedCore8.manifest?.score.maxBlocks, 8);
    const parsed8 = parseYamlToStructured(blockYaml8, INITIAL_DRAFT);
    assert.equal(parsed8.maxBlocks, 8);
    assert.equal(parsed8.metric, "tok_s");
    assert.equal(parsed8.direction, "max");

    // Non-hill_climb modes never emit maxBlocks even if draft had 8
    const goalDraft = {
      ...draftDefault,
      mode: "goal" as const,
      maxBlocks: 8 as const,
    };
    const goalYaml = buildStructuredYaml(goalDraft);
    assert.doesNotMatch(goalYaml, /maxBlocks|max_blocks/);
  });
});

describe("Bootstrap helpers runtime extraction & confirm payload", () => {
  const proposedInline = "FROM nvidia/cuda:12.9.0-devel-ubuntu24.04\nWORKDIR /workspace";
  const proposal: Api.BootstrapProposal = {
    yaml: [
      "name: acme-cuda-gemm",
      "mode: goal",
      "device: cuda",
      "runtime:",
      "  dockerfile_inline: |-",
      "    FROM nvidia/cuda:12.9.0-devel-ubuntu24.04",
      "    WORKDIR /workspace",
      "  tmpfs_mb: 1024",
      "build: zig build -Doptimize=ReleaseFast",
      "goals:",
      '  - { id: smoke, run: "./zig-out/bin/bench" }',
      "live: true",
    ].join("\n"),
    summary: "Proposed inline CUDA + Zig runtime",
    build: "zig build -Doptimize=ReleaseFast",
    goals: [{ id: "smoke", run: "./zig-out/bin/bench" }],
    runtime: {
      dockerfileInline: proposedInline,
      tmpfsMb: 1024,
      tmpfsExec: false,
      maxProcs: 1024,
      prepareTimeoutMs: 600_000,
    },
  };

  it("extracts proposed runtime, syncs edits to YAML, and builds structured confirm_bootstrap payloads", () => {
    const extracted = extractProposalRuntime(proposal);
    assert.equal(extracted?.dockerfileInline, proposedInline);

    const draft = proposalToDraft(proposal, "goal");
    assert.equal(draft.chosenRuntimeMode, "inline");
    assert.equal(draft.runtime.mode, "inline");
    assert.equal(draft.runtime.bootstrap, false);
    assert.equal(draft.runtime.dockerfileInline, proposedInline);
    assert.equal(draft.runtime.tmpfsMb, "1024");

    // Owner edits the proposed inline Dockerfile
    const editedDf = `${proposedInline}\nENV OPTIMIZE_ARCH=sm_70`;
    const editedDraft = {
      ...draft,
      runtime: { ...draft.runtime, dockerfileInline: editedDf },
    };
    const syncedYaml = applyProposalEditsToYaml(proposal.yaml, editedDraft, "goal");
    assert.match(syncedYaml, /ENV OPTIMIZE_ARCH=sm_70/);
    const parsedSynced = parseCampaignYaml(syncedYaml, { strict: true });
    assert.equal(parsedSynced.valid, true, parsedSynced.errors.join("; "));
    assert.equal(parsedSynced.manifest?.runtime?.dockerfileInline, editedDf);

    const confirmBody = buildConfirmBootstrapPayload({
      activeYaml: syncedYaml,
      rawYamlMode: false,
      edits: editedDraft,
      mode: "goal",
    });
    assert.equal(confirmBody.runtime?.dockerfileInline, editedDf);
    assert.equal(confirmBody.runtime?.tmpfsMb, 1024);
    assert.equal(confirmBody.runtime?.bootstrap, undefined);

    // Switching back to runner Default sends runtime: null and strips runtime: from YAML
    const defaultDraft = {
      ...draft,
      runtime: createRuntimeDraft({ bootstrap: false, mode: "default" }),
    };
    const defaultYaml = applyProposalEditsToYaml(proposal.yaml, defaultDraft, "goal");
    assert.doesNotMatch(defaultYaml, /^runtime:/m);
    const defaultConfirm = buildConfirmBootstrapPayload({
      activeYaml: defaultYaml,
      rawYamlMode: false,
      edits: defaultDraft,
      mode: "goal",
    });
    assert.equal(defaultConfirm.runtime, null);
  });
});

describe("RunView Preparing runtime predicate & shared-workspace step extraction", () => {
  it("shows focused Preparing runtime screen on cold start or post-epoch-bump prepare, and hides once active", () => {
    const basePrep: Api.RunRuntimePrepareState = {
      status: "preparing",
      stage: "prepare_image",
      machineId: "gpu-node-01",
      image: "ghcr.io/acme/cuda12.9-zig0.17:latest",
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
    };

    const startup1: NonNullable<Api.RunDetail["startup"]> = {
      stage: "preparing_runtime",
      epoch: 1,
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_001_000,
    };
    const startup2: NonNullable<Api.RunDetail["startup"]> = {
      stage: "preparing_runtime",
      epoch: 2,
      startedAt: 1_700_000_010_000,
      updatedAt: 1_700_000_011_000,
    };

    // Cold startup before ready -> focused initialization screen
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { status: "running", judgeEpoch: 1, startup: startup1, runtimePrepare: basePrep },
        0,
      ),
      true,
    );

    // Defensive support for pulling/building status strings while startup is not yet ready
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          status: "running",
          judgeEpoch: 1,
          startup: startup1,
          runtimePrepare: { ...basePrep, status: "pulling" as Api.RuntimePrepareStatus },
        },
        0,
      ),
      true,
    );
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          status: "running",
          judgeEpoch: 1,
          startup: startup1,
          runtimePrepare: { ...basePrep, status: "building" as Api.RuntimePrepareStatus },
        },
        0,
      ),
      true,
    );

    // Ready run or legacy run (startup undefined) -> normal RunView even during mid-run preview
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          status: "running",
          judgeEpoch: 1,
          startup: { ...startup1, stage: "ready" },
          runtimePrepare: basePrep,
        },
        0,
      ),
      false,
    );
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { status: "running", judgeEpoch: 1, runtimePrepare: basePrep },
        3,
        { latestAttemptEpoch: 1 },
      ),
      false,
    );

    // Tier 3 runtime edit bumped judgeEpoch to 2 and reset startup.stage -> focused re-init
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { status: "running", judgeEpoch: 2, startup: startup2, runtimePrepare: basePrep },
        3,
        { latestAttemptEpoch: 1 },
      ),
      true,
    );

    // Ready or non-running -> normal RunView
    assert.equal(
      shouldShowRuntimePrepareScreen(
        {
          status: "running",
          judgeEpoch: 1,
          startup: { ...startup1, stage: "ready" },
          runtimePrepare: { ...basePrep, status: "ready" },
        },
        0,
      ),
      false,
    );
    assert.equal(
      shouldShowRuntimePrepareScreen(
        { status: "paused", judgeEpoch: 1, startup: startup1, runtimePrepare: basePrep },
        0,
      ),
      false,
    );
  });
});
