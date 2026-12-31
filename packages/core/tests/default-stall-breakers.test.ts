import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type ControlState,
  createInitialState,
  DEFAULT_BREAKER_CONFIG,
  type DomainEvent,
  evaluateLaneStagnationBreaker,
  type JobStepResult,
  type ReplayEntry,
  type RunConfig,
  reduce,
  replay,
} from "../src/machine/index.ts";

const OWNER = { principalId: "owner-1", principalKind: "owner_session" } as const;

function baseConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: "goal",
    live: false,
    gitPolicy: { onChampion: "none" },
    ...overrides,
  };
}

function setupRun(opts: { config?: Partial<RunConfig>; now?: number } = {}): ControlState {
  const t0 = opts.now ?? 1_000;
  let s = createInitialState();
  s = reduce(
    s,
    {
      type: "machine.enrolled",
      machineId: "m1",
      devices: [{ id: "cpu0", kind: "cpu", name: "CPU 0" }],
      wallPlugin: "wall-test",
      wallVersion: "1.0.0",
    },
    t0,
  ).state;
  s = reduce(
    s,
    { type: "machine.wall_checked", machineId: "m1", passed: true, proofDigest: "sha256:ok" },
    t0 + 10,
  ).state;
  const cfg = baseConfig(opts.config);
  s = reduce(
    s,
    {
      type: "run.created",
      runId: "run-1",
      campaignId: "camp-1",
      mode: cfg.mode,
      config: cfg,
    },
    t0 + 20,
  ).state;
  return s;
}

function finishJob(
  s0: ControlState,
  opts: {
    jobId: string;
    laneId?: string;
    kind?: "build" | "measure" | "experiment";
    outcome: "ok" | "invalid";
    errorHash?: string;
    stepResults?: readonly JobStepResult[];
    now: number;
  },
) {
  const laneId = opts.laneId ?? "lane-1";
  const disp = reduce(
    s0,
    {
      type: "job.dispatched",
      jobId: opts.jobId,
      runId: "run-1",
      laneId,
      machineId: "m1",
      deviceIds: ["cpu0"],
      kind: opts.kind ?? "measure",
      deadlineAt: opts.now + 60_000,
    },
    opts.now,
  );
  const finEv: DomainEvent = {
    type: "job.finished",
    jobId: opts.jobId,
    machineId: "m1",
    outcome: opts.outcome,
    ...(opts.errorHash !== undefined ? { errorHash: opts.errorHash } : {}),
    ...(opts.stepResults !== undefined ? { stepResults: opts.stepResults } : {}),
  };
  return reduce(disp.state, finEv, opts.now + 50);
}

function judgeGoalAttempt(
  s0: ControlState,
  opts: {
    attemptId: string;
    laneId?: string;
    stage: "build_fail" | "build_ok_check_fail" | "check_ok_partial_goals" | "all_det_pass";
    passedGoalIds: readonly string[];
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
      commitRef: `sha-${opts.attemptId}`,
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
        outcome: "fail",
        details: { stage: opts.stage, passedGoalIds: opts.passedGoalIds },
      },
      judgePlugin: "judge-goal",
      judgeVersion: "1.0.0",
    },
    opts.now + 50,
  );
}

describe("Default stall/loop breakers never pause or open Needs without explicit opt-in", () => {
  it("keeps Goal lane active across 10 identical invalid failures by default and triggers non-blocking Teacher rescue at cadence 5", () => {
    let s = setupRun({ config: { mode: "goal", advisorCooldownMs: 0 }, now: 1_000 });
    let t = 2_000;
    const teacherTriggerSteps: number[] = [];

    for (let i = 1; i <= 10; i += 1) {
      const res = finishJob(s, {
        jobId: `j-dup-${i}`,
        kind: "measure",
        outcome: "invalid",
        errorHash: "err-identical",
        stepResults: [
          { id: "build", kind: "build", outcome: "ok" },
          { id: "g1", kind: "goal", outcome: "invalid", errorHash: "err-identical" },
        ],
        now: t,
      });
      s = res.state;
      t += 200;
      const teacherEf = res.effects.find(
        (ef) =>
          ef.kind === "trigger_advisor" && ef.role === "teacher" && ef.reason === "goal_stalled",
      );
      if (teacherEf) {
        teacherTriggerSteps.push(i);
        // Complete teacher turn so lease clears before next cadence trigger
        const token = s.runs["run-1"]?.teacherRun?.token;
        s = reduce(
          s,
          {
            type: "advisor.completed",
            runId: "run-1",
            role: "teacher",
            ...(token ? { token } : {}),
            targetId: "lane-1",
          },
          t,
        ).state;
        t += 100;
      }
    }

    assert.equal(s.runs["run-1"]?.status, "running");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.identicalInvalidStreak, 10);
    assert.equal(
      Object.values(s.needs).filter((n) => n.kind === "build_loop" || n.kind === "goal_stalled")
        .length,
      0,
      "default config must never open build_loop or goal_stalled Need",
    );
    assert.deepEqual(
      teacherTriggerSteps,
      [5, 10],
      "Teacher rescue must still fire every 5 identical errors without pausing the lane",
    );
  });

  it("never opens goal_stalled Need by default across 12 non-advancing Goal attempts while preserving WIP rollback + Teacher rescue", () => {
    let s = setupRun({
      config: { mode: "goal", goalWipRepairLimit: 3, advisorCooldownMs: 0 },
      now: 1_000,
    });
    let t = 2_000;

    // Seed initial frontier with g1 met
    s = judgeGoalAttempt(s, {
      attemptId: "att-base",
      stage: "check_ok_partial_goals",
      passedGoalIds: ["g1"],
      now: t,
    }).state;
    t += 200;

    const teacherTriggerSteps: number[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const res = judgeGoalAttempt(s, {
        attemptId: `att-fail-${i}`,
        stage: "build_fail",
        passedGoalIds: [],
        now: t,
      });
      s = res.state;
      t += 200;
      const teacherEf = res.effects.find(
        (ef) =>
          ef.kind === "trigger_advisor" && ef.role === "teacher" && ef.reason === "goal_stalled",
      );
      if (teacherEf) {
        teacherTriggerSteps.push(i);
        const token = s.runs["run-1"]?.teacherRun?.token;
        s = reduce(
          s,
          {
            type: "advisor.completed",
            runId: "run-1",
            role: "teacher",
            ...(token ? { token } : {}),
            targetId: "lane-1",
          },
          t,
        ).state;
        t += 100;
      }
    }

    assert.equal(s.runs["run-1"]?.status, "running");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.noProgressStreak, 12);
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.wipStreak, 0);
    assert.equal(
      Object.values(s.needs).filter((n) => n.kind === "goal_stalled").length,
      0,
      "default config must never open goal_stalled Need",
    );
    assert.deepEqual(
      teacherTriggerSteps,
      [3, 6, 9, 12],
      "WIP rollback + Teacher rescue must fire on every goalWipRepairLimit multiple",
    );
  });

  it("honors explicit identicalBuildLimit & goalStallLimit opt-ins, reports honest failure labels, and treats 0 as disabled", () => {
    // 1. Explicit opt-in: identicalBuildLimit=3 (with goal check failure -> 'identical failures') + goalStallLimit=5
    let s = setupRun({
      config: {
        mode: "goal",
        identicalBuildLimit: 3,
        goalStallLimit: 5,
        goalWipRepairLimit: 3,
        advisorCooldownMs: 0,
      },
      now: 1_000,
    });
    let t = 2_000;

    for (let i = 1; i <= 3; i += 1) {
      s = finishJob(s, {
        jobId: `j-goal-fail-${i}`,
        laneId: "lane-a",
        kind: "measure",
        outcome: "invalid",
        errorHash: "chk-hash",
        stepResults: [
          { id: "build", kind: "build", outcome: "ok" },
          { id: "g1", kind: "goal", outcome: "invalid", errorHash: "chk-hash" },
        ],
        now: t,
      }).state;
      t += 200;
    }
    assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.status, "paused");
    assert.equal(s.runs["run-1"]?.lanes["lane-a"]?.pauseReason, "goal_stalled");
    const goalFailNeed = Object.values(s.needs).find(
      (n) => n.kind === "goal_stalled" && n.scope.laneId === "lane-a",
    );
    assert.ok(goalFailNeed);
    assert.match(goalFailNeed.summary, /3 identical failures \(chk-hash\)/);

    // Build job failure still uses "identical builds"
    for (let i = 1; i <= 3; i += 1) {
      s = finishJob(s, {
        jobId: `j-build-fail-${i}`,
        laneId: "lane-b",
        kind: "build",
        outcome: "invalid",
        errorHash: "bld-hash",
        now: t,
      }).state;
      t += 200;
    }
    const buildFailNeed = Object.values(s.needs).find(
      (n) => n.kind === "build_loop" && n.scope.laneId === "lane-b",
    );
    assert.ok(buildFailNeed);
    assert.match(buildFailNeed.summary, /3 identical builds \(bld-hash\)/);

    // Explicit goalStallLimit=5 opens goal_stalled on attempt #5 (even when goalWipRepairLimit=3)
    s = judgeGoalAttempt(s, {
      attemptId: "att-seed",
      laneId: "lane-c",
      stage: "check_ok_partial_goals",
      passedGoalIds: ["g1"],
      now: t,
    }).state;
    t += 200;
    for (let i = 1; i <= 4; i += 1) {
      s = judgeGoalAttempt(s, {
        attemptId: `att-c-${i}`,
        laneId: "lane-c",
        stage: "build_fail",
        passedGoalIds: [],
        now: t,
      }).state;
      t += 200;
    }
    assert.equal(
      Object.values(s.needs).some((n) => n.kind === "goal_stalled" && n.scope.laneId === "lane-c"),
      false,
      "goal_stalled must not open before explicit goalStallLimit=5",
    );
    s = judgeGoalAttempt(s, {
      attemptId: "att-c-5",
      laneId: "lane-c",
      stage: "build_fail",
      passedGoalIds: [],
      now: t,
    }).state;
    const stallNeed = Object.values(s.needs).find(
      (n) => n.kind === "goal_stalled" && n.scope.laneId === "lane-c",
    );
    assert.ok(stallNeed, "explicit goalStallLimit=5 must open goal_stalled Need at streak 5");
    assert.match(stallNeed.summary, /5 Goal attempts with no frontier progress/);

    // 2. Explicit 0 disables both breakers (never trips on attempt #1)
    let sZero = setupRun({
      config: {
        mode: "goal",
        identicalBuildLimit: 0,
        goalStallLimit: 0,
        goalWipRepairLimit: 2,
        advisorCooldownMs: 0,
      },
      now: 10_000,
    });
    let tz = 11_000;
    for (let i = 1; i <= 6; i += 1) {
      sZero = finishJob(sZero, {
        jobId: `jz-${i}`,
        kind: "build",
        outcome: "invalid",
        errorHash: "same-zero",
        now: tz,
      }).state;
      tz += 200;
    }
    sZero = judgeGoalAttempt(sZero, {
      attemptId: "att-z-base",
      stage: "check_ok_partial_goals",
      passedGoalIds: ["g1"],
      now: tz,
    }).state;
    tz += 200;
    for (let i = 1; i <= 6; i += 1) {
      sZero = judgeGoalAttempt(sZero, {
        attemptId: `att-z-${i}`,
        stage: "build_fail",
        passedGoalIds: [],
        now: tz,
      }).state;
      tz += 200;
    }
    assert.equal(sZero.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(Object.keys(sZero.needs).length, 0);
  });

  it("keeps Research hypotheses active on oscillation by default with Teacher + Reviewer triggers, and stalls only on explicit oscillationRounds", () => {
    let s = setupRun({
      config: { mode: "research", advisorCooldownMs: 0 },
      now: 1_000,
    });
    const rounds: Array<{
      hid: string;
      decision: "support" | "refute" | "inconclusive";
      certainty: "low" | "medium";
    }> = [
      { hid: "hyp-osc", decision: "support", certainty: "medium" },
      { hid: "hyp-osc", decision: "refute", certainty: "low" },
      { hid: "hyp-osc", decision: "support", certainty: "medium" },
      { hid: "hyp-flat", decision: "inconclusive", certainty: "low" },
      { hid: "hyp-flat", decision: "inconclusive", certainty: "low" },
      { hid: "hyp-flat", decision: "inconclusive", certainty: "low" },
    ];
    let t = 2_000;
    let oscTeacherTriggered = false;
    let oscReviewerTriggered = false;
    let flatTeacherTriggered = false;

    for (let i = 0; i < rounds.length; i += 1) {
      const item = rounds[i];
      assert.ok(item);
      const res = reduce(
        s,
        {
          type: "research.round_recorded",
          runId: "run-1",
          hypothesisId: item.hid,
          decision: item.decision,
          certainty: item.certainty,
          summary: `round-${i + 1}`,
        },
        t,
      );
      s = res.state;
      t += 200;
      if (i === 2) {
        oscTeacherTriggered = res.effects.some(
          (ef) =>
            ef.kind === "trigger_advisor" &&
            ef.role === "teacher" &&
            ef.reason === "research_oscillation" &&
            ef.targetId === "hyp-osc",
        );
        oscReviewerTriggered = res.effects.some(
          (ef) =>
            ef.kind === "trigger_advisor" &&
            ef.role === "reviewer" &&
            ef.reason === "research_round_recorded" &&
            ef.targetId === "hyp-osc",
        );
        const token = s.runs["run-1"]?.teacherRun?.token;
        s = reduce(
          s,
          {
            type: "advisor.completed",
            runId: "run-1",
            role: "teacher",
            ...(token ? { token } : {}),
            targetId: "hyp-osc",
          },
          t,
        ).state;
        t += 100;
      }
      if (i === 5) {
        flatTeacherTriggered = res.effects.some(
          (ef) =>
            ef.kind === "trigger_advisor" &&
            ef.role === "teacher" &&
            ef.reason === "research_oscillation" &&
            ef.targetId === "hyp-flat",
        );
      }
    }

    assert.equal(s.runs["run-1"]?.hypotheses["hyp-osc"]?.status, "active");
    assert.equal(s.runs["run-1"]?.hypotheses["hyp-flat"]?.status, "active");
    assert.equal(
      Object.values(s.needs).filter((n) => n.kind === "research_oscillation").length,
      0,
      "default Research config must never open research_oscillation Need",
    );
    assert.equal(oscTeacherTriggered, true, "oscillation must trigger non-blocking Teacher rescue");
    assert.equal(
      oscReviewerTriggered,
      true,
      "reviewer must still run when oscillation is non-blocking",
    );
    assert.equal(
      flatTeacherTriggered,
      true,
      "flat stagnation must trigger non-blocking Teacher rescue",
    );

    // Explicit oscillationRounds: 0 stays disabled; oscillationRounds: 3 stalls + opens Need
    let sZero = setupRun({
      config: { mode: "research", oscillationRounds: 0, advisorCooldownMs: 0 },
      now: 10_000,
    });
    for (const [idx, d] of (["support", "refute", "support"] as const).entries()) {
      sZero = reduce(
        sZero,
        {
          type: "research.round_recorded",
          runId: "run-1",
          hypothesisId: "hyp-z",
          decision: d,
          certainty: d === "refute" ? "low" : "medium",
          summary: `z-${idx}`,
        },
        11_000 + idx * 100,
      ).state;
    }
    assert.equal(sZero.runs["run-1"]?.hypotheses["hyp-z"]?.status, "active");
    assert.equal(Object.keys(sZero.needs).length, 0);

    let sOpt = setupRun({
      config: { mode: "research", oscillationRounds: 3, advisorCooldownMs: 0 },
      now: 20_000,
    });
    for (const [idx, d] of (["support", "refute", "support"] as const).entries()) {
      sOpt = reduce(
        sOpt,
        {
          type: "research.round_recorded",
          runId: "run-1",
          hypothesisId: "hyp-opt",
          decision: d,
          certainty: d === "refute" ? "low" : "medium",
          summary: `opt-${idx}`,
        },
        21_000 + idx * 100,
      ).state;
    }
    assert.equal(sOpt.runs["run-1"]?.hypotheses["hyp-opt"]?.status, "stalled");
    assert.equal(
      Object.values(sOpt.needs).some(
        (n) => n.kind === "research_oscillation" && n.scope.hypothesisId === "hyp-opt",
      ),
      true,
    );
  });

  it("resets Goal noProgressStreak and wipStreak on run resume and on dismissing goal_stalled Need", () => {
    // Part A: run.status_changed -> "running" clears streaks & resolves goal_stalled
    let s = setupRun({
      config: { mode: "goal", goalStallLimit: 4, goalWipRepairLimit: 3, advisorCooldownMs: 0 },
      now: 1_000,
    });
    let t = 2_000;
    s = judgeGoalAttempt(s, {
      attemptId: "att-base",
      stage: "check_ok_partial_goals",
      passedGoalIds: ["g1"],
      now: t,
    }).state;
    t += 200;
    for (let i = 1; i <= 4; i += 1) {
      s = judgeGoalAttempt(s, {
        attemptId: `att-a-${i}`,
        stage: "build_fail",
        passedGoalIds: [],
        now: t,
      }).state;
      t += 200;
    }
    assert.equal(s.runs["run-1"]?.noProgressStreak, 4);
    assert.equal(s.runs["run-1"]?.wipStreak, 1);
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.noProgressStreak, 4);
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.wipStreak, 1);
    assert.equal(
      Object.values(s.needs).some((n) => n.kind === "goal_stalled" && n.status === "open"),
      true,
    );

    s = reduce(
      s,
      {
        type: "run.status_changed",
        runId: "run-1",
        status: "paused",
        reason: "manual_pause",
        actor: OWNER,
      },
      t,
    ).state;
    t += 100;
    s = reduce(
      s,
      {
        type: "run.status_changed",
        runId: "run-1",
        status: "running",
        reason: "owner_resume",
        actor: OWNER,
      },
      t,
    ).state;
    t += 100;

    assert.equal(s.runs["run-1"]?.noProgressStreak, 0);
    assert.equal(s.runs["run-1"]?.wipStreak, 0);
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.noProgressStreak, 0);
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.wipStreak, 0);
    assert.equal(
      Object.values(s.needs).every((n) => n.status === "resolved"),
      true,
    );

    // Part B: need.resolved(dismiss) on goal_stalled also resets both run & lane streaks
    for (let i = 1; i <= 4; i += 1) {
      s = judgeGoalAttempt(s, {
        attemptId: `att-b-${i}`,
        stage: "build_fail",
        passedGoalIds: [],
        now: t,
      }).state;
      t += 200;
    }
    const openStall = Object.values(s.needs).find(
      (n) => n.kind === "goal_stalled" && n.status === "open",
    );
    assert.ok(openStall);
    s = reduce(
      s,
      { type: "need.resolved", needId: openStall.needId, resolution: "dismiss", actor: OWNER },
      t,
    ).state;
    t += 100;

    assert.equal(s.runs["run-1"]?.noProgressStreak, 0);
    assert.equal(s.runs["run-1"]?.wipStreak, 0);
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.noProgressStreak, 0);
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.wipStreak, 0);

    // Next single failure starts fresh at streak 1 (does not immediately re-open goal_stalled)
    s = judgeGoalAttempt(s, {
      attemptId: "att-b-next",
      stage: "build_fail",
      passedGoalIds: [],
      now: t,
    }).state;
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.noProgressStreak, 1);
    assert.equal(
      Object.values(s.needs).some((n) => n.kind === "goal_stalled" && n.status === "open"),
      false,
    );
  });

  it("replays historical pre-fix build_loop and research_oscillation need.opened logs accurately while preserving audit_hold", () => {
    // 1. Pre-fix Goal log with NO identicalBuildLimit in config + persisted need.opened(build_loop)
    const goalEntries: ReplayEntry[] = [
      {
        seq: 1,
        now: 1_000,
        event: {
          type: "machine.enrolled",
          machineId: "m1",
          devices: [{ id: "cpu0", kind: "cpu", name: "CPU 0" }],
          wallPlugin: "wall-test",
          wallVersion: "1.0.0",
        },
      },
      {
        seq: 2,
        now: 1_010,
        event: {
          type: "machine.wall_checked",
          machineId: "m1",
          passed: true,
          proofDigest: "sha256:ok",
        },
      },
      {
        seq: 3,
        now: 1_020,
        event: {
          type: "run.created",
          runId: "run-1",
          campaignId: "camp-1",
          mode: "goal",
          config: baseConfig({ mode: "goal" }),
        },
      },
      {
        seq: 4,
        now: 1_100,
        event: {
          type: "job.dispatched",
          jobId: "j1",
          runId: "run-1",
          laneId: "lane-1",
          machineId: "m1",
          deviceIds: ["cpu0"],
          kind: "build",
          deadlineAt: 61_100,
        },
      },
      {
        seq: 5,
        now: 1_200,
        event: {
          type: "job.finished",
          jobId: "j1",
          machineId: "m1",
          outcome: "invalid",
          errorHash: "old-hash",
        },
      },
      {
        seq: 6,
        now: 1_200,
        event: {
          type: "need.opened",
          needId: "need:run-1:build_loop:6",
          runId: "run-1",
          kind: "build_loop",
          scope: { laneId: "lane-1" },
          summary: "Lane lane-1 paused: 5 identical builds (old-hash)",
        },
      },
    ];
    let sGoal = replay(createInitialState(), goalEntries);
    assert.equal(sGoal.runs["run-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(sGoal.runs["run-1"]?.lanes["lane-1"]?.pauseReason, "build_loop");
    assert.equal(sGoal.needs["need:run-1:build_loop:6"]?.status, "open");

    // Resuming reactivates lane-1 and subsequent identical failures do NOT re-pause on default config
    sGoal = reduce(
      sGoal,
      {
        type: "run.status_changed",
        runId: "run-1",
        status: "running",
        reason: "owner_resume",
        actor: OWNER,
      },
      2_000,
    ).state;
    assert.equal(sGoal.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(sGoal.needs["need:run-1:build_loop:6"]?.status, "resolved");
    for (let i = 1; i <= 6; i += 1) {
      sGoal = finishJob(sGoal, {
        jobId: `j-post-${i}`,
        laneId: "lane-1",
        kind: "build",
        outcome: "invalid",
        errorHash: "new-hash",
        now: 3_000 + i * 200,
      }).state;
    }
    assert.equal(sGoal.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(
      Object.values(sGoal.needs).some((n) => n.kind === "build_loop" && n.status === "open"),
      false,
    );

    // 2. Pre-fix Research log with NO oscillationRounds in config + persisted need.opened(research_oscillation)
    const resEntries: ReplayEntry[] = [
      {
        seq: 1,
        now: 1_000,
        event: {
          type: "run.created",
          runId: "run-res",
          campaignId: "camp-res",
          mode: "research",
          config: baseConfig({ mode: "research" }),
        },
      },
      {
        seq: 2,
        now: 1_100,
        event: {
          type: "research.round_recorded",
          runId: "run-res",
          hypothesisId: "hyp-1",
          decision: "support",
          certainty: "medium",
          summary: "r1",
        },
      },
      {
        seq: 3,
        now: 1_200,
        event: {
          type: "research.round_recorded",
          runId: "run-res",
          hypothesisId: "hyp-1",
          decision: "refute",
          certainty: "low",
          summary: "r2",
        },
      },
      {
        seq: 4,
        now: 1_300,
        event: {
          type: "research.round_recorded",
          runId: "run-res",
          hypothesisId: "hyp-1",
          decision: "support",
          certainty: "medium",
          summary: "r3",
        },
      },
      {
        seq: 5,
        now: 1_300,
        event: {
          type: "need.opened",
          needId: "need:run-res:research_oscillation:5",
          runId: "run-res",
          kind: "research_oscillation",
          scope: { hypothesisId: "hyp-1" },
          summary: "Hypothesis hyp-1 stalled due to oscillation",
        },
      },
    ];
    let sRes = replay(createInitialState(), resEntries);
    assert.equal(sRes.runs["run-res"]?.hypotheses["hyp-1"]?.status, "stalled");
    sRes = reduce(
      sRes,
      {
        type: "need.resolved",
        needId: "need:run-res:research_oscillation:5",
        resolution: "resume",
        actor: OWNER,
      },
      2_000,
    ).state;
    assert.equal(sRes.runs["run-res"]?.hypotheses["hyp-1"]?.status, "active");
    assert.equal(sRes.runs["run-res"]?.hypotheses["hyp-1"]?.resumedAtRound, 3);

    // 3. Explicit need.opened(build_loop) on an audit_hold lane preserves pauseReason="audit_hold"
    let sAudit = setupRun({ config: { mode: "goal" }, now: 5_000 });
    sAudit = reduce(
      sAudit,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-held",
        commitRef: "sha-held",
        summary: "held",
      },
      5_100,
    ).state;
    sAudit = reduce(
      sAudit,
      {
        type: "need.opened",
        needId: "need-audit-1",
        runId: "run-1",
        kind: "audit_hold",
        scope: { attemptId: "att-held", laneId: "lane-1" },
        summary: "audit hold",
      },
      5_200,
    ).state;
    sAudit = reduce(
      sAudit,
      {
        type: "need.opened",
        needId: "need-build-1",
        runId: "run-1",
        kind: "build_loop",
        scope: { laneId: "lane-1" },
        summary: "build loop",
      },
      5_300,
    ).state;
    assert.equal(sAudit.runs["run-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(sAudit.runs["run-1"]?.lanes["lane-1"]?.pauseReason, "audit_hold");
  });

  it("never auto-pauses a worker lane on noSubmitTurns or identical preview errors without explicit goalStallLimit/identicalBuildLimit", () => {
    let s = setupRun({ config: { mode: "goal", advisorCooldownMs: 0 }, now: 1_000 });
    let t = 2_000;
    s = reduce(
      s,
      { type: "lane.goal_assigned", runId: "run-1", laneId: "lane-1", goalId: "short" },
      t,
    ).state;
    t += 100;

    // 1. Default config across 12 non-submitting turns -> stays active, 0 blocking Needs, 1 non-blocking advisory at turn 12, Teacher at 4, 8, 12
    const turnTeachers: number[] = [];
    for (let turn = 1; turn <= 12; turn += 1) {
      const res = reduce(
        s,
        {
          type: "lane.wip_updated",
          runId: "run-1",
          laneId: "lane-1",
          workingPhase: "working",
          incrementNoSubmitTurns: true,
        },
        t,
      );
      s = res.state;
      t += 200;
      if (
        res.effects.some(
          (ef) =>
            ef.kind === "trigger_advisor" &&
            ef.role === "teacher" &&
            ef.reason === "lane_stagnation",
        )
      ) {
        turnTeachers.push(turn);
        const token = s.runs["run-1"]?.teacherRun?.token;
        s = reduce(
          s,
          {
            type: "advisor.completed",
            runId: "run-1",
            role: "teacher",
            ...(token ? { token } : {}),
            targetId: "lane-1",
          },
          t,
        ).state;
        t += 100;
      }
    }
    assert.equal(s.runs["run-1"]?.status, "running");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "working");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.noSubmitTurns, 12);
    assert.equal(
      Object.values(s.needs).filter((n) => n.kind === "worker_blocked" && n.advisory !== true)
        .length,
      0,
      "default config must never auto-pause lane with a blocking worker_blocked Need on noSubmitTurns",
    );
    const advisoryNeedsAt12 = Object.values(s.needs).filter(
      (n) => n.kind === "worker_blocked" && n.advisory === true && n.status === "open",
    );
    assert.equal(
      advisoryNeedsAt12.length,
      1,
      "default config opens one non-blocking advisory worker_blocked Need after 3 Teacher cycles (turn 12)",
    );
    assert.deepEqual(turnTeachers, [4, 8, 12]);

    // Dismissing the advisory Need resets counters while keeping the lane active for part 2
    const advNeed12 = advisoryNeedsAt12[0];
    assert.ok(advNeed12);
    s = reduce(
      s,
      {
        type: "need.resolved",
        needId: advNeed12.needId,
        runId: "run-1",
        resolution: "dismiss",
        actor: OWNER,
      },
      t,
    ).state;
    t += 100;

    // 2. Default config across 9 identical preview errors -> stays active, 0 blocking Needs, 1 advisory at streak 9, Teacher at 3, 6, 9
    const errTeachers: number[] = [];
    for (let errN = 1; errN <= 9; errN += 1) {
      const res = reduce(
        s,
        {
          type: "lane.wip_updated",
          runId: "run-1",
          laneId: "lane-1",
          workingPhase: "working",
          previewErrorHash: "same-preview-err",
        },
        t,
      );
      s = res.state;
      t += 200;
      if (
        res.effects.some(
          (ef) =>
            ef.kind === "trigger_advisor" &&
            ef.role === "teacher" &&
            ef.reason === "lane_stagnation",
        )
      ) {
        errTeachers.push(errN);
        const token = s.runs["run-1"]?.teacherRun?.token;
        s = reduce(
          s,
          {
            type: "advisor.completed",
            runId: "run-1",
            role: "teacher",
            ...(token ? { token } : {}),
            targetId: "lane-1",
          },
          t,
        ).state;
        t += 100;
      }
    }
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.identicalPreviewErrorStreak, 9);
    assert.equal(
      Object.values(s.needs).filter((n) => n.kind === "worker_blocked" && n.advisory !== true)
        .length,
      0,
      "default config must never auto-pause lane with a blocking worker_blocked Need on preview error streak",
    );
    assert.equal(
      Object.values(s.needs).filter(
        (n) => n.kind === "worker_blocked" && n.advisory === true && n.status === "open",
      ).length,
      1,
      "default config opens one non-blocking advisory worker_blocked Need after 3 identical-error Teacher cycles (streak 9)",
    );
    assert.deepEqual(errTeachers, [3, 6, 9]);

    // 3. Explicit goalStallLimit=8 opts into lane-only pause at turn 8
    let sOpt = setupRun({
      config: { mode: "goal", goalStallLimit: 8, advisorCooldownMs: 0 },
      now: 10_000,
    });
    for (let turn = 1; turn <= 8; turn += 1) {
      sOpt = reduce(
        sOpt,
        {
          type: "lane.wip_updated",
          runId: "run-1",
          laneId: "lane-1",
          incrementNoSubmitTurns: true,
        },
        11_000 + turn * 100,
      ).state;
    }
    assert.equal(sOpt.runs["run-1"]?.status, "running");
    assert.equal(sOpt.runs["run-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(sOpt.runs["run-1"]?.lanes["lane-1"]?.pauseReason, "worker_blocked");
    assert.equal(
      Object.values(sOpt.needs).filter((n) => n.kind === "worker_blocked" && n.status === "open")
        .length,
      1,
    );
  });

  it("defaults audit timeout to proceed (600s) so slow Auditors never pause a lane without explicit onAuditTimeout='need_owner'", () => {
    assert.equal(DEFAULT_BREAKER_CONFIG.onAuditTimeout, "proceed");
    assert.equal(DEFAULT_BREAKER_CONFIG.auditTimeoutMs, 600_000);

    let s = setupRun({ config: { mode: "hill_climb", auditTimeoutMs: 2_000 }, now: 1_000 });
    s = reduce(
      s,
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "sha-1",
        summary: "candidate",
      },
      2_000,
    ).state;
    s = reduce(
      s,
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-1",
        verdict: { outcome: "improve", metricDelta: 0.1 },
        judgePlugin: "judge-stat",
        judgeVersion: "1.0.0",
      },
      2_100,
    ).state;
    assert.ok(s.runs["run-1"]?.pendingAudits["att-1"]);

    const tick = reduce(s, { type: "clock.tick", now: 5_000 }, 5_000);
    assert.equal(tick.state.runs["run-1"]?.status, "running");
    assert.equal(tick.state.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(tick.state.runs["run-1"]?.pendingAudits["att-1"], undefined);
    assert.equal(
      Object.values(tick.state.needs).filter((n) => n.kind === "audit_timeout").length,
      0,
      "default audit timeout must proceed without opening audit_timeout Need",
    );
  });

  it("never unpauses a blocked lane when resolving an advisory worker_blocked Need or while another blocking Need remains open", () => {
    let s = setupRun({ config: { mode: "goal", advisorCooldownMs: 0 }, now: 1_000 });
    s = reduce(
      s,
      { type: "lane.goal_assigned", runId: "run-1", laneId: "lane-1", goalId: "g1" },
      1_100,
    ).state;
    // Open an advisory worker_blocked Need + a separate blocking worker_blocked Need on lane-1
    s = reduce(
      s,
      {
        type: "need.opened",
        needId: "need-adv-1",
        runId: "run-1",
        kind: "worker_blocked",
        advisory: true,
        scope: { laneId: "lane-1", goalId: "g1" },
        summary: "Advisory stall",
      },
      1_200,
    ).state;
    s = reduce(
      s,
      {
        type: "need.opened",
        needId: "need-blk-1",
        runId: "run-1",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "g1" },
        summary: "Blocking missing asset",
        blocker: {
          category: "missing_asset",
          laneId: "lane-1",
          goalId: "g1",
          evidence: "ENOENT",
          judgeJobsWasted: 0,
        },
      },
      1_300,
    ).state;
    s = reduce(
      s,
      {
        type: "need.opened",
        needId: "need-blk-2",
        runId: "run-1",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "g2" },
        summary: "Second blocking Need",
        blocker: {
          category: "env_broken",
          laneId: "lane-1",
          goalId: "g2",
          evidence: "missing cuda",
          judgeJobsWasted: 0,
        },
      },
      1_350,
    ).state;
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "blocked");

    // Resolving the advisory Need must NOT unpause lane-1
    s = reduce(
      s,
      {
        type: "need.resolved",
        needId: "need-adv-1",
        runId: "run-1",
        resolution: "resume",
        actor: OWNER,
      },
      1_400,
    ).state;
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.pauseReason, "worker_blocked");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "blocked");

    // Resolving only the first blocking Need while the second remains open must keep lane-1 paused
    s = reduce(
      s,
      {
        type: "need.resolved",
        needId: "need-blk-1",
        runId: "run-1",
        resolution: "resume",
        actor: OWNER,
      },
      1_500,
    ).state;
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.pauseReason, "worker_blocked");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "blocked");

    // Resolving the last blocking Need unpauses lane-1 cleanly
    s = reduce(
      s,
      {
        type: "need.resolved",
        needId: "need-blk-2",
        runId: "run-1",
        resolution: "resume",
        actor: OWNER,
      },
      1_600,
    ).state;
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.pauseReason, undefined);
    assert.equal(s.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "idle");
  });

  it("formats mixed-trigger Stage 2 advisory stagnation from the branch that satisfied STAGE2_ADVISORY_*", () => {
    const lane = {
      laneId: "lane-1",
      status: "active" as const,
      identicalInvalidStreak: 0,
      noProgressStreak: 0,
      wipStreak: 0,
      noSubmitTurns: 4,
      identicalPreviewErrorStreak: 9,
      identicalPreviewErrorHash: "err-hash-9",
    };
    const ev1 = evaluateLaneStagnationBreaker(lane, {
      runId: "run-1",
      mode: "goal",
      status: "running",
      config: {},
    });
    assert.equal(ev1.stage, "teacher");
    if (ev1.stage === "teacher") {
      assert.equal(ev1.trigger, "no_submit_turns");
      assert.ok(ev1.advisoryNeed);
      assert.match(ev1.advisoryNeed.summary, /9 identical worker preview failures/);
      assert.doesNotMatch(ev1.advisoryNeed.summary, /4 turns without a verified submission/);
      assert.match(ev1.advisoryNeed.blocker.evidence, /9 identical worker preview failures/);
    }

    // Even when noSubmitTurns=12, if explicit goalStallLimit suppresses advisory turns (e.g. 20),
    // identicalPreviewErrorStreak=9 still formats as identical_preview_error.
    const ev2 = evaluateLaneStagnationBreaker(
      { ...lane, noSubmitTurns: 12, identicalPreviewErrorStreak: 9 },
      {
        runId: "run-1",
        mode: "goal",
        status: "running",
        config: { goalStallLimit: 20 },
      },
    );
    assert.equal(ev2.stage, "teacher");
    if (ev2.stage === "teacher") {
      assert.ok(ev2.advisoryNeed);
      assert.match(ev2.advisoryNeed.summary, /9 identical worker preview failures/);
    }
  });
});
