import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type ControlState,
  createInitialState,
  type DomainEvent,
  type Effect,
  extractGoalProgressVector,
  type RunConfig,
  reduce,
} from "../src/index.ts";
import type { ActorRef } from "../src/policy/index.ts";

const OWNER: ActorRef = { principalId: "owner-1", principalKind: "owner_session" };

function goalConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: "goal",
    live: false,
    gitPolicy: { onChampion: "none" },
    ...overrides,
  };
}

function setupGoalRun(config: Partial<RunConfig> = {}): ControlState {
  let s = createInitialState();
  s = reduce(
    s,
    {
      type: "machine.enrolled",
      machineId: "m-1",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU-0" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1_000,
  ).state;
  s = reduce(
    s,
    { type: "machine.wall_checked", machineId: "m-1", passed: true, proofDigest: "sha256:ok" },
    1_010,
  ).state;
  s = reduce(
    s,
    {
      type: "run.created",
      runId: "run-1",
      campaignId: "cmp-1",
      mode: config.mode ?? "goal",
      config: goalConfig(config),
      campaignYaml: 'name: g\nmode: goal\ngoals:\n  - id: g1\n    run: "true"\n',
      yamlSha256: "sha256:y0",
      judgeContractDigest: "sha256:j0",
    },
    1_020,
  ).state;
  return s;
}

function submitAndJudge(
  s0: ControlState,
  opts: {
    attemptId: string;
    laneId?: string;
    commitRef?: string;
    outcome?: "pass" | "fail";
    details: Record<string, unknown>;
    now: number;
  },
) {
  const laneId = opts.laneId ?? "lane-1";
  const sub = reduce(
    s0,
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId,
      attemptId: opts.attemptId,
      commitRef: opts.commitRef ?? `sha-${opts.attemptId}`,
      summary: `attempt ${opts.attemptId}`,
    },
    opts.now,
  );
  return reduce(
    sub.state,
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: opts.attemptId,
      verdict: {
        outcome: opts.outcome ?? "fail",
        score: opts.outcome === "pass" ? 1 : 0,
        details: opts.details,
      },
      judgePlugin: "judge-goal",
      judgeVersion: "1.0.0",
    },
    opts.now + 20,
  );
}

describe("Track 1 F1 (Core): review:true frontier gating — exclude empty-run review-only until review passes, preserve deterministic+review progress", () => {
  it("excludes empty-run review-only goals until review passes while retaining passing deterministic+review goals across skipped/failed/pending review", () => {
    for (const reviewStatus of ["failed", "pending"] as const) {
      const vec = extractGoalProgressVector({
        outcome: "fail",
        score: 0,
        details: {
          goalStage: "check_ok_partial_goals",
          passedGoalIds: ["det-a", "rev-only", "rev-cmd"],
          reviewRequired: true,
          reviewGoalIds: ["rev-only", "rev-cmd"],
          reviewStatus,
          goalChecks: [
            { goalId: "det-a", command: "./a", passed: true },
            { goalId: "det-b", command: "./b", passed: false },
            { goalId: "rev-only", command: "", passed: true },
            { goalId: "rev-cmd", command: "./check-doc", passed: true },
          ],
        },
      });
      assert.deepEqual(
        vec.metGoalIds,
        ["det-a", "rev-cmd"],
        `reviewStatus="${reviewStatus}" must exclude empty-run rev-only while preserving deterministic rev-cmd`,
      );
    }

    // When reviewStatus === "skipped" (other deterministic goals remain unmet):
    // - empty-run review-only goal stays excluded
    // - deterministic+review goal with passing non-empty command enters metGoalIds so frontier advances & unlocks depends_on
    const vecSkipped = extractGoalProgressVector({
      outcome: "fail",
      score: 0,
      details: {
        goalStage: "check_ok_partial_goals",
        passedGoalIds: ["det-a", "rev-only", "rev-cmd"],
        reviewRequired: true,
        reviewGoalIds: ["rev-only", "rev-cmd"],
        reviewStatus: "skipped",
        goalChecks: [
          { goalId: "det-a", command: "./a", passed: true },
          { goalId: "det-b", command: "./b", passed: false, notTargeted: true },
          { goalId: "rev-only", command: "", passed: true },
          { goalId: "rev-cmd", command: "./check-doc", passed: true },
        ],
      },
    });
    assert.deepEqual(vecSkipped.metGoalIds, ["det-a", "rev-cmd"]);

    // Historical replay recovery: even if legacy passedGoalIds omitted rev-cmd, passing deterministic goalCheck heals frontier on replay
    const vecLegacyReplay = extractGoalProgressVector({
      outcome: "fail",
      score: 0,
      details: {
        goalStage: "check_ok_partial_goals",
        passedGoalIds: ["det-a"],
        reviewRequired: true,
        reviewGoalIds: ["rev-only", "rev-cmd"],
        reviewStatus: "skipped",
        goalChecks: [
          { goalId: "det-a", command: "./a", passed: true },
          { goalId: "rev-only", command: "", passed: true },
          { goalId: "rev-cmd", command: "./check-doc", passed: true },
          {
            goalId: "downstream",
            command: "./down",
            passed: false,
            detail: "Not targeted in this attempt",
          },
        ],
      },
    });
    assert.deepEqual(vecLegacyReplay.metGoalIds, ["det-a", "rev-cmd"]);

    // Fallback path when passedGoalIds is absent and goalChecks is used directly (empty-run review-only excluded)
    const vecFromChecks = extractGoalProgressVector({
      outcome: "fail",
      score: 0,
      details: {
        goalStage: "check_ok_partial_goals",
        reviewRequired: true,
        reviewGoalIds: ["rev-only"],
        reviewStatus: "skipped",
        goalChecks: [
          { goalId: "det-a", command: "./a", passed: true },
          { goalId: "rev-only", command: "", passed: true },
        ],
      },
    });
    assert.deepEqual(vecFromChecks.metGoalIds, ["det-a"]);

    // When reviewStatus === "passed", reviewGoalIds ARE admitted to metGoalIds
    const vecPassed = extractGoalProgressVector({
      outcome: "pass",
      score: 1,
      details: {
        goalStage: "all_det_pass",
        passedGoalIds: ["det-a", "rev-only"],
        reviewRequired: true,
        reviewGoalIds: ["rev-only"],
        reviewStatus: "passed",
      },
    });
    assert.deepEqual(vecPassed.metGoalIds, ["det-a", "rev-only"]);

    // Reducer frontierMetMask excludes empty-run review-only goals even if legacy passedGoalIds included them
    let s = setupGoalRun();
    s = submitAndJudge(s, {
      attemptId: "att-unrev",
      details: {
        goalStage: "check_ok_partial_goals",
        passedGoalIds: ["det-a", "rev-only"],
        reviewRequired: true,
        reviewGoalIds: ["rev-only"],
        reviewStatus: "skipped",
      },
      now: 2_000,
    }).state;
    assert.deepEqual(s.runs["run-1"]?.frontierMetMask, ["det-a"]);
    assert.equal(
      s.runs["run-1"]?.lanes["lane-1"]?.frontierMetMask,
      undefined,
      "Decision 1A: unpinned lanes share the run frontier without shadow lane.frontierMetMask",
    );
  });
});

describe("Track 1 F2 (Core): split frontierPinGeneration from frontierAdvanceSeq", () => {
  it("increments frontierAdvanceSeq without bumping frontierPinGeneration on normal forward advance, and bumps frontierPinGeneration on pin, rollback, invalidation, and epoch bump", () => {
    let s = setupGoalRun({ goalWipRepairLimit: 2 });

    // Seed baseline: forward progress only (frontierPinGeneration stays 0/undefined)
    s = reduce(
      s,
      {
        type: "run.epoch_baseline_recorded",
        runId: "run-1",
        judgeEpoch: 1,
        campaignRevision: 0,
        baseCommitRef: "sha-base",
        status: "measured",
        stage: "check_ok_partial_goals",
        passedGoalIds: ["g0"],
      },
      1_100,
    ).state;
    assert.equal(s.runs["run-1"]?.frontierPinGeneration ?? 0, 0);
    assert.equal(s.runs["run-1"]?.frontierAdvanceSeq, 1);

    // Normal forward advance #1: frontierAdvanceSeq increments, frontierPinGeneration MUST NOT change
    s = submitAndJudge(s, {
      attemptId: "att-1",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["g0", "g1"] },
      now: 1_200,
    }).state;
    assert.equal(s.runs["run-1"]?.frontierAdvanceSeq, 2);
    assert.equal(s.runs["run-1"]?.frontierGeneration, 2);
    assert.equal(
      s.runs["run-1"]?.frontierPinGeneration ?? 0,
      0,
      "normal forward advance must NOT increment frontierPinGeneration",
    );

    // Normal forward advance #2: still leaves frontierPinGeneration untouched
    s = submitAndJudge(s, {
      attemptId: "att-2",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["g0", "g1", "g2"] },
      now: 1_300,
    }).state;
    assert.equal(s.runs["run-1"]?.frontierAdvanceSeq, 3);
    assert.equal(s.runs["run-1"]?.frontierPinGeneration ?? 0, 0);

    // WIP repair step 1 (no rollback yet): frontierPinGeneration still 0
    s = submitAndJudge(s, {
      attemptId: "att-wip-1",
      details: { goalStage: "build_fail", passedGoalIds: [] },
      now: 1_400,
    }).state;
    assert.equal(s.runs["run-1"]?.frontierPinGeneration ?? 0, 0);

    // WIP repair step 2 hits K=2 rollback -> MUST increment frontierPinGeneration to 1
    s = submitAndJudge(s, {
      attemptId: "att-wip-2",
      details: { goalStage: "build_fail", passedGoalIds: [] },
      now: 1_500,
    }).state;
    assert.equal(
      s.runs["run-1"]?.frontierPinGeneration,
      1,
      "rollback must increment frontierPinGeneration",
    );
    assert.equal(s.runs["run-1"]?.frontierAdvanceSeq, 3);

    // Explicit run.frontier_updated -> MUST increment frontierPinGeneration to 2
    s = reduce(
      s,
      {
        type: "run.frontier_updated",
        runId: "run-1",
        attemptId: "att-1",
        reason: "pin back to att-1",
        actor: OWNER,
      },
      1_600,
    ).state;
    assert.equal(
      s.runs["run-1"]?.frontierPinGeneration,
      2,
      "run.frontier_updated must increment frontierPinGeneration",
    );

    // attempt.invalidated -> MUST increment frontierPinGeneration to 3
    s = reduce(
      s,
      {
        type: "attempt.invalidated",
        runId: "run-1",
        attemptId: "att-1",
        reason: "bad measurement",
        actor: OWNER,
      },
      1_700,
    ).state;
    assert.equal(
      s.runs["run-1"]?.frontierPinGeneration,
      3,
      "attempt.invalidated must increment frontierPinGeneration",
    );

    // Tier 3 epoch bump -> MUST increment frontierPinGeneration to 4
    s = reduce(
      s,
      {
        type: "run.campaign_updated",
        runId: "run-1",
        yaml: 'name: g\nmode: goal\ngoals:\n  - id: g1\n    run: "true"\n  - id: g2\n    run: "true"\n',
        yamlSha256: "sha256:y1",
        tier: "judge",
        changedFields: ["goals"],
        judgeContractDigest: "sha256:j1",
        actor: OWNER,
      },
      1_800,
    ).state;
    assert.equal(
      s.runs["run-1"]?.frontierPinGeneration,
      4,
      "epoch bump must increment frontierPinGeneration",
    );
  });
});

describe("Track 1 F6(a) (Core): Goal Breaker 2 emits goal_stalled when build and check passed", () => {
  it("emits goal_stalled (pauseReason, Need kind, Teacher reason) on repeated Goal failures after build+check pass, while keeping build_loop for build/check failures and hill_climb", () => {
    let s = setupGoalRun({
      mode: "goal",
      identicalBuildLimit: 2,
      advisorCooldownMs: 0,
    });
    let t = 2_000;

    const dispatchAndFinish = (opts: {
      jobId: string;
      laneId: string;
      kind: "build" | "experiment";
      errorHash: string;
      stepResults?: readonly {
        id: string;
        kind: "build" | "check" | "goal";
        outcome: "ok" | "invalid";
      }[];
    }) => {
      s = reduce(
        s,
        {
          type: "job.dispatched",
          jobId: opts.jobId,
          runId: "run-1",
          laneId: opts.laneId,
          machineId: "m-1",
          deviceIds: ["cpu-0"],
          kind: opts.kind,
          deadlineAt: t + 60_000,
        },
        t,
      ).state;
      t += 50;
      const finEv: DomainEvent = {
        type: "job.finished",
        jobId: opts.jobId,
        machineId: "m-1",
        outcome: "invalid",
        errorHash: opts.errorHash,
        ...(opts.stepResults ? { stepResults: opts.stepResults } : {}),
      };
      const res = reduce(s, finEv, t);
      s = res.state;
      t += 50;
      return res;
    };

    // 1. Goal mode where build + check passed, goal step failed twice -> MUST emit goal_stalled, NOT build_loop!
    dispatchAndFinish({
      jobId: "j-goal-1",
      laneId: "lane-goal",
      kind: "experiment",
      errorHash: "hash-goal-fail",
      stepResults: [
        { id: "build", kind: "build", outcome: "ok" },
        { id: "check", kind: "check", outcome: "ok" },
        { id: "g1", kind: "goal", outcome: "invalid" },
      ],
    });
    const goalTripped = dispatchAndFinish({
      jobId: "j-goal-2",
      laneId: "lane-goal",
      kind: "experiment",
      errorHash: "hash-goal-fail",
      stepResults: [
        { id: "build", kind: "build", outcome: "ok" },
        { id: "check", kind: "check", outcome: "ok" },
        { id: "g1", kind: "goal", outcome: "invalid" },
      ],
    });

    assert.equal(s.runs["run-1"]?.lanes["lane-goal"]?.status, "paused");
    assert.equal(
      s.runs["run-1"]?.lanes["lane-goal"]?.pauseReason,
      "goal_stalled",
      "build+check passing Goal failure must set pauseReason='goal_stalled'",
    );
    const goalNeed = Object.values(s.needs).find(
      (n) => n.scope.laneId === "lane-goal" && n.status === "open",
    );
    assert.equal(goalNeed?.kind, "goal_stalled");
    const teacherGoalEf = goalTripped.effects.find(
      (ef): ef is Extract<Effect, { kind: "trigger_advisor" }> =>
        ef.kind === "trigger_advisor" && ef.role === "teacher",
    );
    assert.equal(teacherGoalEf?.reason, "goal_stalled");

    // Resolving the goal_stalled Need reactivates lane-goal and resets identicalInvalidStreak
    assert.ok(goalNeed);
    s = reduce(
      s,
      {
        type: "need.resolved",
        needId: goalNeed.needId,
        runId: "run-1",
        resolution: "resume",
        actor: OWNER,
      },
      t,
    ).state;
    t += 50;
    assert.equal(s.runs["run-1"]?.lanes["lane-goal"]?.status, "active");
    assert.equal(s.runs["run-1"]?.lanes["lane-goal"]?.identicalInvalidStreak, 0);

    // 2. Goal mode where build step failed twice -> MUST still emit build_loop!
    // Clear teacher lease first so teacher trigger emits cleanly
    if (s.runs["run-1"]?.teacherRun) {
      s = reduce(
        s,
        {
          type: "advisor.completed",
          runId: "run-1",
          role: "teacher",
          targetId: "lane-goal",
        },
        t,
      ).state;
      t += 50;
    }
    dispatchAndFinish({
      jobId: "j-bld-1",
      laneId: "lane-bld",
      kind: "experiment",
      errorHash: "hash-bld-fail",
      stepResults: [{ id: "build", kind: "build", outcome: "invalid" }],
    });
    const bldTripped = dispatchAndFinish({
      jobId: "j-bld-2",
      laneId: "lane-bld",
      kind: "experiment",
      errorHash: "hash-bld-fail",
      stepResults: [{ id: "build", kind: "build", outcome: "invalid" }],
    });
    assert.equal(s.runs["run-1"]?.lanes["lane-bld"]?.pauseReason, "build_loop");
    const bldNeed = Object.values(s.needs).find(
      (n) => n.scope.laneId === "lane-bld" && n.status === "open",
    );
    assert.equal(bldNeed?.kind, "build_loop");
    const teacherBldEf = bldTripped.effects.find(
      (ef): ef is Extract<Effect, { kind: "trigger_advisor" }> =>
        ef.kind === "trigger_advisor" && ef.role === "teacher",
    );
    assert.equal(teacherBldEf?.reason, "build_loop");

    // 3. Goal mode where build passed but check failed twice -> still build_loop!
    if (s.runs["run-1"]?.teacherRun) {
      s = reduce(
        s,
        {
          type: "advisor.completed",
          runId: "run-1",
          role: "teacher",
          targetId: "lane-bld",
        },
        t,
      ).state;
      t += 50;
    }
    dispatchAndFinish({
      jobId: "j-chk-1",
      laneId: "lane-chk",
      kind: "experiment",
      errorHash: "hash-chk-fail",
      stepResults: [
        { id: "build", kind: "build", outcome: "ok" },
        { id: "check", kind: "check", outcome: "invalid" },
      ],
    });
    dispatchAndFinish({
      jobId: "j-chk-2",
      laneId: "lane-chk",
      kind: "experiment",
      errorHash: "hash-chk-fail",
      stepResults: [
        { id: "build", kind: "build", outcome: "ok" },
        { id: "check", kind: "check", outcome: "invalid" },
      ],
    });
    assert.equal(s.runs["run-1"]?.lanes["lane-chk"]?.pauseReason, "build_loop");
  });
});
