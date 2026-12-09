import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type * as Api from "../src/app/api.ts";
import {
  applyProposalEditsToYaml,
  extractProposalEditablePaths,
  proposalToDraft,
} from "../src/app/bootstrap-helpers.ts";
import {
  buildStructuredYaml,
  INITIAL_DRAFT,
  isAllEditablePaths,
  parseEditablePathsFromYaml,
  parseEditablePathsInput,
  parseYamlToStructured,
  willDraftBootstrap,
} from "../src/app/campaign-draft.ts";
import { evaluateNoiseBreakers } from "../src/app/run-breakers.ts";

describe("CampaignsView draft & editable_paths YAML generation", () => {
  it("defaults INITIAL_DRAFT.editablePaths to blank and omits editable_paths from default/bootstrap YAML", () => {
    assert.equal(INITIAL_DRAFT.editablePaths, "");

    const defaultYaml = buildStructuredYaml({
      ...INITIAL_DRAFT,
      name: "new-hill-climb",
    });
    assert.doesNotMatch(defaultYaml, /\beditable_paths\s*:/);
    assert.doesNotMatch(defaultYaml, /src\/\*\*/);

    const goalBootstrapDraft = {
      ...INITIAL_DRAFT,
      mode: "goal" as const,
      name: "zig-gpu-kernel",
      device: "cuda",
      repoUrl: "https://github.com/example/zig-gpu-kernel",
      objective: "Add GPU kernel family support and pass qualification suite.",
    };
    assert.equal(willDraftBootstrap(goalBootstrapDraft), true);
    const bootstrapYaml = buildStructuredYaml(goalBootstrapDraft);
    assert.doesNotMatch(bootstrapYaml, /\beditable_paths\s*:/);
    assert.doesNotMatch(bootstrapYaml, /src\/\*\*/);
    assert.doesNotMatch(bootstrapYaml, /\bscore\s*:/);
    assert.doesNotMatch(bootstrapYaml, /\bgoals\s*:/);

    const hillBootstrapDraft = {
      ...INITIAL_DRAFT,
      mode: "hill_climb" as const,
      name: "zig-kernel-opt",
      objective: "Speed up matrix multiplication kernel in zig/",
    };
    assert.equal(willDraftBootstrap(hillBootstrapDraft), true);
    const hillYaml = buildStructuredYaml(hillBootstrapDraft);
    assert.doesNotMatch(hillYaml, /\beditable_paths\s*:/);
  });

  it("omits editable_paths when whitespace-only or wildcard **, and emits explicit user patterns cleanly", () => {
    const wsYaml = buildStructuredYaml({
      ...INITIAL_DRAFT,
      name: "ws-test",
      editablePaths: "   ,  ",
    });
    assert.doesNotMatch(wsYaml, /\beditable_paths\s*:/);

    const wildcardYaml = buildStructuredYaml({
      ...INITIAL_DRAFT,
      name: "wild-test",
      editablePaths: "**",
    });
    assert.doesNotMatch(wildcardYaml, /\beditable_paths\s*:/);

    const explicitYaml = buildStructuredYaml({
      ...INITIAL_DRAFT,
      name: "explicit-test",
      editablePaths: "src/**, zig/**, build.zig",
    });
    assert.match(explicitYaml, /^editable_paths: \[src\/\*\*, zig\/\*\*, build\.zig\]$/m);

    const quotedYaml = buildStructuredYaml({
      ...INITIAL_DRAFT,
      name: "quoted-test",
      editablePaths: "zig/src/families/attn/, tools/run with space.py",
    });
    assert.match(
      quotedYaml,
      /^editable_paths: \[zig\/src\/families\/attn\/, tools\/run with space\.py\]$/m,
    );
  });

  it("parses omitted or wildcard editable_paths as blank without reverting to src/**, while preserving explicit patterns", () => {
    const staleFallback = { ...INITIAL_DRAFT, editablePaths: "src/**" };

    const omitted = parseYamlToStructured(
      `name: matmul-cpu\nmode: hill_climb\ndevice: cpu\nrun: node bench.mjs\n`,
      staleFallback,
    );
    assert.equal(omitted.editablePaths, "");

    const wildcardFlow = parseYamlToStructured(
      `name: all-files\nmode: goal\ndevice: cuda\neditable_paths: ["**"]\n`,
      staleFallback,
    );
    assert.equal(wildcardFlow.editablePaths, "");

    const wildcardBlock = parseYamlToStructured(
      `name: all-files-block\nmode: goal\neditable_paths:\n  - "**"\n`,
      staleFallback,
    );
    assert.equal(wildcardBlock.editablePaths, "");

    const explicitFlow = parseYamlToStructured(
      `name: zig-repo\nmode: goal\neditable_paths: [build.zig, "zig/src/families/attn/"]\n`,
      INITIAL_DRAFT,
    );
    assert.equal(explicitFlow.editablePaths, "build.zig, zig/src/families/attn/");

    const explicitBlock = parseYamlToStructured(
      `name: zig-repo-block\nmode: goal\neditable_paths:\n  - build.zig\n  - zig/build/\n`,
      INITIAL_DRAFT,
    );
    assert.equal(explicitBlock.editablePaths, "build.zig, zig/build/");

    assert.deepEqual(
      parseEditablePathsFromYaml(
        `name: x\neditable_paths: [build.zig, "zig/src/families/attn/"]\n`,
      ),
      ["build.zig", "zig/src/families/attn/"],
    );
    assert.deepEqual(parseEditablePathsFromYaml(`name: x\neditablePaths: [zig/**, build.zig]\n`), [
      "zig/**",
      "build.zig",
    ]);
    const camelParsed = parseYamlToStructured(
      `name: camel\nmode: goal\neditablePaths: [zig/**, build.zig]\n`,
      staleFallback,
    );
    assert.equal(camelParsed.editablePaths, "zig/**, build.zig");
    assert.equal(isAllEditablePaths([]), true);
    assert.equal(isAllEditablePaths(["**"]), true);
    assert.equal(isAllEditablePaths(["zig/**"]), false);
  });
});

describe("BootstrapView proposal editable_paths helpers", () => {
  const teacherPaths = [
    "build.zig",
    "zig/build/",
    "zig/src/families/attn/",
    "tools/zig/qualify_gpu.py",
  ];

  it("surfaces Teacher proposed editablePaths in draft and regenerates YAML cleanly", () => {
    const proposal: Api.BootstrapProposal = {
      yaml: [
        "name: zig-gpu-kernel",
        "mode: goal",
        "device: cuda",
        `editable_paths: [${teacherPaths.join(", ")}]`,
        "goals:",
        '  - { id: qualify, run: "python3 tools/zig/qualify_gpu.py" }',
        "live: true",
      ].join("\n"),
      summary: "Proposed GPU kernel qualification goals",
      editablePaths: teacherPaths,
      goals: [{ id: "qualify", run: "python3 tools/zig/qualify_gpu.py" }],
    };

    assert.deepEqual(extractProposalEditablePaths(proposal), teacherPaths);

    const draft = proposalToDraft(proposal, "goal");
    assert.equal(draft.editablePaths, teacherPaths.join(", "));
    assert.deepEqual(parseEditablePathsInput(draft.editablePaths), teacherPaths);

    const rendered = applyProposalEditsToYaml(proposal.yaml, draft, "goal");
    assert.match(
      rendered,
      /^editable_paths: \[build\.zig, zig\/build\/, zig\/src\/families\/attn\/, tools\/zig\/qualify_gpu\.py\]$/m,
    );

    const cleared = applyProposalEditsToYaml(
      proposal.yaml,
      { ...draft, editablePaths: "" },
      "goal",
    );
    assert.doesNotMatch(cleared, /\beditable_paths\s*:/);
  });

  it("falls back to proposal.yaml when proposal.editablePaths is omitted and treats ['**'] as unrestricted", () => {
    const yamlOnlyProposal: Api.BootstrapProposal = {
      yaml: "name: legacy\nmode: hill_climb\ndevice: cpu\neditablePaths: [kernels/**, include/**]\nrun: ./bench\n",
      summary: "Legacy proposal using camelCase editablePaths alias",
    };
    assert.deepEqual(extractProposalEditablePaths(yamlOnlyProposal), ["kernels/**", "include/**"]);
    const camelDraft = proposalToDraft(yamlOnlyProposal, "hill_climb");
    assert.equal(camelDraft.editablePaths, "kernels/**, include/**");
    const camelRendered = applyProposalEditsToYaml(yamlOnlyProposal.yaml, camelDraft, "hill_climb");
    assert.doesNotMatch(camelRendered, /\beditablePaths\s*:/);
    assert.match(camelRendered, /^editable_paths: \[kernels\/\*\*, include\/\*\*\]$/m);

    const wildcardProposal: Api.BootstrapProposal = {
      yaml: 'name: all\nmode: hill_climb\ndevice: cpu\neditable_paths: ["**"]\nrun: ./bench\n',
      summary: "Unrestricted repo edits",
      editablePaths: ["**"],
    };
    const draft = proposalToDraft(wildcardProposal, "hill_climb");
    assert.equal(draft.editablePaths, "");
    assert.equal(isAllEditablePaths(parseEditablePathsInput(draft.editablePaths)), true);
  });
});

describe("RunView Noise & Breakers status helper", () => {
  const CONTROL_ACTOR = { principalId: "control-runtime", principalKind: "operator_token" };
  const ENGINE_ACTOR = { principalId: "control-engine", principalKind: "operator_token" };
  const OWNER_ACTOR = {
    principalId: "owner_1",
    principalKind: "owner_session",
    grantId: "grant_owner",
  };
  const OPERATOR_ACTOR = {
    principalId: "op_1",
    principalKind: "operator_token",
    grantId: "grant_op_1",
  };

  const mkEvent = (
    seq: number,
    status: string,
    reason: string,
    actor: Record<string, unknown> = CONTROL_ACTOR,
  ): Api.EventListItem => ({
    seq,
    at: 1_700_000_000_000 + seq * 1000,
    type: "run.status_changed",
    runId: "run_1",
    machineId: null,
    payload: { status, reason, actor },
  });

  it("reports Healthy for normal running, completed, closed, and clean manual operator pauses", () => {
    const running = evaluateNoiseBreakers({
      run: { status: "running", infraCrashStreak: 0 },
      invalidCount: 0,
    });
    assert.equal(running.value, "Healthy");
    assert.equal(running.delta, undefined);
    assert.equal(running.deltaTone, "none");
    assert.equal(running.sub, "0/3 infra · 0 invalid");
    assert.equal(running.tripped, false);

    const explicitBuildCap = evaluateNoiseBreakers({
      run: { status: "running", infraCrashStreak: 0 },
      invalidCount: 2,
      identicalBuildLimit: 4,
    });
    assert.equal(explicitBuildCap.sub, "0/3 infra · 2/4 invalid");

    const disabledBuildCap = evaluateNoiseBreakers({
      run: { status: "running", infraCrashStreak: 0 },
      invalidCount: 2,
      identicalBuildLimit: 0,
    });
    assert.equal(disabledBuildCap.sub, "0/3 infra · 2 invalid");

    const manualDefault = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      events: [mkEvent(10, "paused", "paused", OWNER_ACTOR)],
      invalidCount: 0,
    });
    assert.equal(manualDefault.value, "Healthy");
    assert.equal(manualDefault.tripped, false);

    const manualTimeoutWords = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      events: [
        mkEvent(5, "paused", "trial_err", CONTROL_ACTOR),
        mkEvent(6, "running", "running", OWNER_ACTOR),
        mkEvent(7, "paused", "checking timeout logs", OWNER_ACTOR),
      ],
      invalidCount: 0,
    });
    assert.equal(manualTimeoutWords.value, "Healthy");
    assert.equal(manualTimeoutWords.tripped, false);

    const manualSnakeErrorWord = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      events: [mkEvent(8, "paused", "investigating_timeout", OPERATOR_ACTOR)],
      invalidCount: 0,
    });
    assert.equal(manualSnakeErrorWord.value, "Healthy");
    assert.equal(manualSnakeErrorWord.tripped, false);

    const resumedAfterErr = evaluateNoiseBreakers({
      run: { status: "running", infraCrashStreak: 0 },
      events: [
        mkEvent(5, "paused", "trial_err", CONTROL_ACTOR),
        mkEvent(6, "running", "running", OWNER_ACTOR),
      ],
      invalidCount: 0,
    });
    assert.equal(resumedAfterErr.value, "Healthy");
    assert.equal(resumedAfterErr.tripped, false);

    const completed = evaluateNoiseBreakers({
      run: { status: "completed", infraCrashStreak: 0 },
      invalidCount: 1,
    });
    assert.equal(completed.value, "Healthy");
    assert.equal(completed.sub, "0/3 infra · 1 invalid");
    assert.equal(completed.tripped, false);

    const approvalOnly = evaluateNoiseBreakers({
      run: { status: "running", infraCrashStreak: 0 },
      openNeeds: [
        {
          needId: "need_approval_1",
          runId: "run_1",
          kind: "approval",
          summary: "Approve promotion of candidate att_1",
          status: "open",
        },
      ],
    });
    assert.equal(approvalOnly.value, "Healthy");
    assert.equal(approvalOnly.tripped, false);
  });

  it("reports tripped status on trial_err pauses (disallowed editable path loop)", () => {
    const exactBug = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      openNeeds: [
        {
          needId: "need_run_demo123_trial_err_748545",
          runId: "run_demo123",
          kind: "custom",
          summary:
            "Trial loop paused after 3 errors: Disallowed editable path(s): zig/src/families/attn/config.zig",
          status: "open",
        },
      ],
      events: [mkEvent(8409, "paused", "trial_err", CONTROL_ACTOR)],
      invalidCount: 0,
    });
    assert.equal(exactBug.value, "Tripped");
    assert.equal(exactBug.delta, "trial errors");
    assert.equal(exactBug.deltaTone, "wrong");
    assert.equal(exactBug.sub, "3 trial errors · 0/3 infra · 0 invalid");
    assert.match(exactBug.detail ?? "", /Disallowed editable path/);
    assert.equal(exactBug.tripped, true);

    const reasonOnly = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      pauseReason: "trial_err",
      invalidCount: 0,
    });
    assert.equal(reasonOnly.value, "Tripped");
    assert.equal(reasonOnly.delta, "trial errors");
    assert.equal(reasonOnly.deltaTone, "wrong");
    assert.equal(reasonOnly.tripped, true);
  });

  it("reports tripped status on transient_model_error via event, live message, need, or pauseReason", () => {
    const withNeed = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      openNeeds: [
        {
          needId: "need_run_1_trial_err_abc123",
          runId: "run_1",
          kind: "custom",
          summary:
            "Trial loop paused after 4 consecutive transient model/stream errors on gpt-5: HTTP 503",
          status: "open",
        },
      ],
      events: [mkEvent(20, "paused", "transient_model_error", CONTROL_ACTOR)],
    });
    assert.equal(withNeed.value, "Tripped");
    assert.equal(withNeed.delta, "model errors");
    assert.equal(withNeed.deltaTone, "wrong");
    assert.equal(withNeed.sub, "4 model errors · 0/3 infra · 0 invalid");
    assert.equal(withNeed.tripped, true);

    const viaLive = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      liveMessages: [
        {
          id: 1,
          subject: "t.live.run_1.control",
          at: "2026-12-04T05:00:00Z",
          data: {
            type: "control.blocked",
            reason: "transient_model_error",
            summary: "Trial loop paused after 4 consecutive transient model/stream errors",
          },
        },
      ],
    });
    assert.equal(viaLive.value, "Tripped");
    assert.equal(viaLive.delta, "model errors");
    assert.equal(viaLive.tripped, true);

    const viaParam = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      pauseReason: "transient_model_error",
    });
    assert.equal(viaParam.value, "Tripped");
    assert.equal(viaParam.delta, "model errors");
    assert.equal(viaParam.tripped, true);
  });

  it("reports infra streaks, infra/build/planner/oscillation breakers, and other control error pauses accurately", () => {
    const streak1 = evaluateNoiseBreakers({
      run: { status: "running", infraCrashStreak: 1 },
      invalidCount: 2,
    });
    assert.equal(streak1.value, "1/3 infra");
    assert.equal(streak1.delta, undefined);
    assert.equal(streak1.tripped, false);

    const streak2 = evaluateNoiseBreakers({
      run: { status: "running", infraCrashStreak: 2 },
      invalidCount: 2,
    });
    assert.equal(streak2.value, "2/3 infra");
    assert.equal(streak2.delta, "warning");
    assert.equal(streak2.deltaTone, "wrong");
    assert.equal(streak2.tripped, false);

    const infraTripped = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 3 },
      invalidCount: 0,
    });
    assert.equal(infraTripped.value, "Tripped");
    assert.equal(infraTripped.delta, "3/3 infra");
    assert.equal(infraTripped.deltaTone, "wrong");
    assert.equal(infraTripped.tripped, true);

    const buildLoop = evaluateNoiseBreakers({
      run: { status: "running", infraCrashStreak: 0 },
      openNeeds: [
        {
          needId: "need:run_1:build_loop:12",
          runId: "run_1",
          kind: "build_loop",
          summary: "Lane lane-1 paused: 5 identical builds (abc)",
          status: "open",
        },
      ],
      invalidCount: 5,
    });
    assert.equal(buildLoop.value, "Tripped");
    assert.equal(buildLoop.delta, "build loop");
    assert.equal(buildLoop.tripped, true);

    const providerAuth = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      events: [mkEvent(30, "paused", "provider_auth", CONTROL_ACTOR)],
    });
    assert.equal(providerAuth.value, "Paused");
    assert.equal(providerAuth.delta, "provider auth");
    assert.equal(providerAuth.deltaTone, "wrong");
    assert.equal(providerAuth.tripped, true);

    const coordErr = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      events: [mkEvent(31, "paused", "coordinator_error", CONTROL_ACTOR)],
    });
    assert.equal(coordErr.value, "Paused");
    assert.equal(coordErr.delta, "runtime error");
    assert.equal(coordErr.tripped, true);

    const controlCustomReason = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      events: [mkEvent(32, "paused", "disk_full", CONTROL_ACTOR)],
    });
    assert.equal(controlCustomReason.value, "Paused");
    assert.equal(controlCustomReason.delta, "disk full");
    assert.equal(controlCustomReason.deltaTone, "wrong");
    assert.equal(controlCustomReason.tripped, true);

    const engineCustomReason = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      events: [mkEvent(33, "paused", "wall_rejected", ENGINE_ACTOR)],
    });
    assert.equal(engineCustomReason.value, "Paused");
    assert.equal(engineCustomReason.delta, "wall rejected");
    assert.equal(engineCustomReason.deltaTone, "wrong");
    assert.equal(engineCustomReason.tripped, true);

    const systemCustomReason = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      events: [
        mkEvent(34, "paused", "budget_reached", { principalId: "sys", principalKind: "system" }),
      ],
    });
    assert.equal(systemCustomReason.value, "Paused");
    assert.equal(systemCustomReason.delta, "budget reached");
    assert.equal(systemCustomReason.deltaTone, "wrong");
    assert.equal(systemCustomReason.tripped, true);

    const customPaused = evaluateNoiseBreakers({
      run: { status: "paused", infraCrashStreak: 0 },
      openNeeds: [
        {
          needId: "need_run_1_repo_999",
          runId: "run_1",
          kind: "custom",
          summary: "Repository mirror failed to fetch remote",
          status: "open",
        },
      ],
    });
    assert.equal(customPaused.value, "Paused");
    assert.equal(customPaused.delta, "blocked");
    assert.equal(customPaused.deltaTone, "wrong");
    assert.equal(customPaused.tripped, true);
  });
});
