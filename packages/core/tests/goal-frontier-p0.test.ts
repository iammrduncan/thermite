import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CORE_ACTIONS,
  GoalFrontierStageSchema,
  GoalProgressSchema,
  GoalProgressStatusSchema,
  getCoreAction,
} from "../src/api/index.ts";
import { eventHeaders, eventToSubject, THERMITE_HEADERS } from "../src/bus/subjects.ts";
import {
  abortSubmittedAttempt,
  type ControlState,
  canonicalizeGoalMask,
  compareGoalProgress,
  computeGoalThresholdProximity,
  createInitialState,
  type DomainEvent,
  type Effect,
  evaluateGoalFrontierStep,
  extractGoalProgressVector,
  goalStageRank,
  isGoalSuperset,
  isTerminalAttemptStatus,
  normalizeDiagnosticForHash,
  type ReplayEntry,
  type RunConfig,
  reduce,
  replay,
  resolveGoalBaseAttemptId,
  resolveGoalBaseCommitRef,
  sanitizeJobError,
  sanitizeJobExcerpt,
} from "../src/index.ts";
import type { ActorRef } from "../src/policy/index.ts";

const OWNER: ActorRef = { principalId: "owner-1", principalKind: "owner_session" };

function goalConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: "goal",
    live: false,
    gitPolicy: { onChampion: "push", branch: "thermite/goal", base: "main" },
    ...overrides,
  };
}

function step(
  state: ControlState,
  event: DomainEvent,
  now: number,
): { state: ControlState; effects: readonly Effect[] } {
  return reduce(state, event, now);
}

function setupGoalRun(opts?: {
  runId?: string;
  machineId?: string;
  config?: Partial<RunConfig>;
}): ControlState {
  const runId = opts?.runId ?? "run-goal-1";
  const machineId = opts?.machineId ?? "m-gpu";
  let s = createInitialState();
  s = step(
    s,
    {
      type: "run.created",
      runId,
      campaignId: "camp-goal-1",
      mode: opts?.config?.mode ?? "goal",
      config: goalConfig(opts?.config),
      campaignYaml: 'name: gpu-port\nmode: goal\ngoals:\n  - id: A\n    run: "./test A"\n',
      yamlSha256: "sha256:yaml0",
      judgeContractDigest: "sha256:judge0",
    },
    1_000,
  ).state;
  s = step(
    s,
    {
      type: "machine.enrolled",
      machineId,
      devices: [{ id: "gpu0", kind: "cuda", name: "GPU-0" }],
      wallPlugin: "wall-container",
      wallVersion: "1.0.0",
    },
    1_010,
  ).state;
  s = step(
    s,
    {
      type: "machine.wall_checked",
      machineId,
      passed: true,
      proofDigest: "sha256:wall-ok",
    },
    1_020,
  ).state;
  return s;
}

describe("P0 Diagnostics: normalizeDiagnosticForHash & sanitizeJobExcerpt (REQ-092)", () => {
  it("normalizes parallel build noise, timestamps, PIDs, ANSI, and temp/jobDir paths identically", () => {
    const runA = [
      "\u001b[32m[1/400]\u001b[0m Building CXX object a.cpp.o",
      "2026-12-07T06:30:01.123Z [pid=10421] [12/400] Compiling src/foo.cu (1.42s)",
      '\u001b[31m/tmp/thermite-job-a1b2c3d4/src/foo.cu(42): error: identifier "warp_reduce" is undefined\u001b[0m',
      "… 184320 bytes omitted …",
      "2026-12-07T06:30:03.987Z [10422] [19/400] Compiling src/baz.cu",
      "/var/lib/thermite/jobs/job-9f8e7d6c/workspace/src/baz.cu:18:10: fatal error: missing header",
      "ninja: build stopped: subcommand failed.",
    ].join("\n");

    const runB = [
      "--- stderr ---",
      "2026-12-07T09:11:55.999Z pid=88712 [88/400] Compiling src/baz.cu (2.11s)",
      "/var/lib/thermite/jobs/job-11223344/workspace/src/baz.cu:18:10: fatal error: missing header",
      "… 219000 bytes omitted …",
      "[91/400] Building CXX object unrelated.cpp.o",
      "09:11:56.401 [88719] [95/400] Compiling src/foo.cu",
      '/tmp/thermite-job-deadbeef/src/foo.cu(42): error: identifier "warp_reduce" is undefined',
      "ninja: build stopped: subcommand failed.",
    ].join("\n");

    const normA = normalizeDiagnosticForHash(runA);
    const normB = normalizeDiagnosticForHash(runB);
    assert.ok(normA.length > 0, "normalized diagnostic should be non-empty");
    assert.equal(
      normA,
      normB,
      "parallel reordered builds with volatile noise must normalize equal",
    );
    assert.ok(normA.includes("warp_reduce"), "must retain compiler error message");
    assert.ok(normA.includes("missing header"), "must retain fatal error message");
    assert.equal(normA.includes("deadbeef"), false, "must strip temp jobDir slug");
    assert.equal(normA.includes("10421"), false, "must strip PID");
    assert.equal(normA.includes("ninja: build stopped"), false, "specific errors override generic");

    const differentError = runB.replace("warp_reduce", "block_reduce");
    assert.notEqual(
      normalizeDiagnosticForHash(differentError),
      normA,
      "distinct compiler errors must remain distinct after normalization",
    );
  });

  it("sanitizeJobExcerpt preserves newlines, strips ANSI/control chars, scrubs secrets, and bounds length", () => {
    const raw = [
      "\u001b[31mError in step build:\u001b[0m",
      "  line 2 with\u0007bell\tand token=supersecret123456789",
      "  Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig",
      "  https://user:pass@example.test/repo.git",
      "  key sk-testsecretkey999999 and thm_tok_live123456789",
    ].join("\r\n");

    const excerpt = sanitizeJobExcerpt(raw);
    assert.ok(excerpt.includes("\n"), "sanitizeJobExcerpt must preserve line breaks");
    assert.equal(excerpt.includes("\u001b"), false, "must strip ANSI escapes");
    assert.equal(excerpt.includes("\u0007"), false, "must strip control chars");
    assert.equal(excerpt.includes("supersecret123456789"), false, "must scrub token=");
    assert.equal(excerpt.includes("eyJhbGciOiJIUzI1NiJ9"), false, "must scrub JWT");
    assert.equal(excerpt.includes("user:pass"), false, "must scrub URL credentials");
    assert.equal(excerpt.includes("sk-testsecretkey999999"), false, "must scrub API keys");
    assert.equal(excerpt.includes("thm_tok_live123456789"), false, "must scrub Thermite tokens");

    const bounded = sanitizeJobExcerpt("line1\n".repeat(1000), 120);
    assert.ok(bounded.length <= 120, `expected bounded <= 120, got ${bounded.length}`);
    assert.ok(bounded.endsWith("…"));
    assert.equal(sanitizeJobExcerpt("   \r\n  "), "");

    // Contrast: sanitizeJobError keeps 1-line flattened behavior.
    const oneLine = sanitizeJobError("line1\nline2", 160);
    assert.equal(oneLine, "line1 line2");
  });
});

describe("P0 Goal Frontier, Non-Regression, Bounded WIP Repair & Double-Promotion Guard (REQ-091)", () => {
  it("enforces lexicographic stageRank -> strict monotonic non-regression -> threshold proximity", () => {
    assert.equal(goalStageRank("build_fail"), 0);
    assert.equal(goalStageRank("build_ok_check_fail"), 1);
    assert.equal(goalStageRank("check_ok_partial_goals"), 2);
    assert.equal(goalStageRank("all_det_pass"), 3);
    assert.equal(goalStageRank("pass"), 4);

    assert.deepEqual(canonicalizeGoalMask(["B", "A", "B", " "]), ["A", "B"]);
    assert.equal(isGoalSuperset(["A", "B", "C"], ["A", "B"]), true);
    assert.equal(isGoalSuperset(["C", "D"], ["A", "B"]), false);

    // Non-regression guard: {A, B} -> {C, D} (and even {C, D, E}) MUST be rejected!
    const current = {
      stage: "check_ok_partial_goals" as const,
      metGoalIds: ["A", "B"],
      thresholdProximity: 2,
    };
    const whackAMole2 = compareGoalProgress(
      { stage: "check_ok_partial_goals", metGoalIds: ["C", "D"], thresholdProximity: 2 },
      current,
    );
    assert.equal(whackAMole2.improved, false);
    assert.equal(whackAMole2.decision, "regressed");
    assert.equal(whackAMole2.reason, "goal_regressed");
    assert.deepEqual(whackAMole2.regressedGoals, ["A", "B"]);

    const whackAMole3 = compareGoalProgress(
      { stage: "check_ok_partial_goals", metGoalIds: ["C", "D", "E"], thresholdProximity: 3 },
      current,
    );
    assert.equal(whackAMole3.improved, false);
    assert.equal(whackAMole3.reason, "goal_regressed");

    // Monotonic superset {A, B} -> {A, B, C} advances cleanly.
    const supersetAdvance = compareGoalProgress(
      { stage: "check_ok_partial_goals", metGoalIds: ["A", "B", "C"], thresholdProximity: 3 },
      current,
    );
    assert.equal(supersetAdvance.improved, true);
    assert.equal(supersetAdvance.reason, "goals_advanced");

    // Threshold proximity tiebreaker at equal stage & identical metGoalIds.
    const proxLow = computeGoalThresholdProximity([
      { goalId: "A", passed: true },
      { goalId: "speed", passed: false, op: ">=", target: 120, actual: 80 },
    ]);
    const proxHigh = computeGoalThresholdProximity([
      { goalId: "A", passed: true },
      { goalId: "speed", passed: false, op: ">=", target: 120, actual: 110 },
    ]);
    assert.ok(proxHigh > proxLow, `expected ${proxHigh} > ${proxLow}`);
    const proxCmp = compareGoalProgress(
      { stage: "check_ok_partial_goals", metGoalIds: ["A"], thresholdProximity: proxHigh },
      { stage: "check_ok_partial_goals", metGoalIds: ["A"], thresholdProximity: proxLow },
    );
    assert.equal(proxCmp.improved, true);
    assert.equal(proxCmp.reason, "proximity_advanced");

    // Stage progression: build_fail -> build_ok_check_fail -> check_ok_partial_goals -> all_det_pass -> pass.
    const s1 = compareGoalProgress(
      { stage: "build_ok_check_fail", metGoalIds: [], thresholdProximity: 0 },
      { stage: "build_fail", metGoalIds: [], thresholdProximity: 0 },
    );
    assert.equal(s1.improved, true);
    assert.equal(s1.reason, "stage_advanced");

    // extractGoalProgressVector handles stepResults + goalChecks deterministically.
    const vecBuildFail = extractGoalProgressVector(
      { outcome: "fail", score: 0, summary: "build failed" },
      [{ id: "build", kind: "build", outcome: "invalid", exitCode: 1 }],
    );
    assert.equal(vecBuildFail.stage, "build_fail");
    const vecPartial = extractGoalProgressVector(
      {
        outcome: "fail",
        score: 0,
        details: {
          goalChecks: [
            { goalId: "A", passed: true },
            { goalId: "B", passed: false, op: ">=", target: 100, actual: 50 },
          ],
        },
      },
      [
        { id: "build", kind: "build", outcome: "ok" },
        { id: "check", kind: "check", outcome: "ok" },
      ],
    );
    assert.equal(vecPartial.stage, "check_ok_partial_goals");
    assert.deepEqual(vecPartial.metGoalIds, ["A"]);
    assert.ok(vecPartial.thresholdProximity > 0);
  });

  it("seeds frontier from run.epoch_baseline_recorded and enforces bounded K=3 WIP repair + auto-rollback", () => {
    let s = setupGoalRun();
    // Seed epoch baseline with partial pass ["A"] on HEAD.
    s = step(
      s,
      {
        type: "run.epoch_baseline_recorded",
        runId: "run-goal-1",
        judgeEpoch: 1,
        campaignRevision: 0,
        baseCommitRef: "sha-head",
        status: "measured",
        stage: "check_ok_partial_goals",
        passedGoalIds: ["A"],
      },
      1_100,
    ).state;

    assert.equal(s.runs["run-goal-1"]?.frontierStage, "check_ok_partial_goals");
    assert.deepEqual(s.runs["run-goal-1"]?.frontierMetMask, ["A"]);
    assert.equal(s.runs["run-goal-1"]?.epochBaseline?.stage, "check_ok_partial_goals");
    assert.deepEqual(s.runs["run-goal-1"]?.epochBaseline?.passedGoalIds, ["A"]);

    // Attempt a1 improves to ["A", "B"] -> advances frontier!
    s = step(
      s,
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-1",
        attemptId: "a1",
        commitRef: "sha-a1",
        baseCommitRef: "sha-head",
        changedFiles: ["src/kernel.cu"],
        summary: "fix goal B",
      },
      1_200,
    ).state;
    assert.deepEqual(s.attempts.a1?.changedFiles, ["src/kernel.cu"]);

    s = step(
      s,
      {
        type: "attempt.judged",
        runId: "run-goal-1",
        attemptId: "a1",
        verdict: {
          outcome: "fail",
          score: 0,
          details: {
            goalStage: "check_ok_partial_goals",
            goalChecks: [
              { goalId: "A", passed: true },
              { goalId: "B", passed: true },
              { goalId: "C", passed: false },
            ],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_210,
    ).state;
    const genAfterA1 = s.runs["run-goal-1"]?.frontierGeneration ?? 0;
    assert.equal(s.runs["run-goal-1"]?.frontierAttemptId, "a1");
    assert.equal(s.runs["run-goal-1"]?.bestFrontierAttemptId, "a1");
    assert.deepEqual(s.runs["run-goal-1"]?.frontierMetMask, ["A", "B"]);
    assert.equal(s.runs["run-goal-1"]?.wipHeadAttemptId, undefined);
    assert.equal(s.runs["run-goal-1"]?.wipStreak, 0);
    const runA1 = s.runs["run-goal-1"];
    assert.ok(runA1);
    assert.equal(resolveGoalBaseAttemptId(runA1, "lane-1"), "a1");

    // 3 consecutive failing WIP repair attempts off a1:
    // #1 (a2): wipStreak=1, wipHeadAttemptId=a2
    // #2 (a3): wipStreak=2, wipHeadAttemptId=a3
    // #3 (a4): wipStreak hits K=3 -> auto-rollback! wipHeadAttemptId=undefined, wipStreak=0, base resets to a1!
    for (const [idx, aid] of ["a2", "a3", "a4"].entries()) {
      s = step(
        s,
        {
          type: "attempt.submitted",
          runId: "run-goal-1",
          laneId: "lane-1",
          attemptId: aid,
          parentId: idx === 0 ? "a1" : `a${idx + 1}`,
          commitRef: `sha-${aid}`,
          summary: `wip repair ${idx + 1}`,
        },
        1_300 + idx * 20,
      ).state;
      s = step(
        s,
        {
          type: "attempt.judged",
          runId: "run-goal-1",
          attemptId: aid,
          verdict: {
            outcome: "fail",
            score: 0,
            details: { goalStage: "build_fail", buildPassed: false },
          },
          judgePlugin: "judge-goal",
          judgeVersion: "1.0.0",
        },
        1_310 + idx * 20,
      ).state;

      const run = s.runs["run-goal-1"];
      assert.ok(run);
      if (idx < 2) {
        assert.equal(run.wipHeadAttemptId, aid, `WIP attempt ${idx + 1} should advance wipHead`);
        assert.equal(run.wipStreak, idx + 1);
        assert.equal(resolveGoalBaseAttemptId(run, "lane-1"), aid);
      } else {
        assert.equal(run.wipHeadAttemptId, undefined, "K=3 failure must auto-rollback wipHead");
        assert.equal(run.wipStreak, 0, "K=3 rollback resets wipStreak to 0");
        assert.equal(run.noProgressStreak, 3, "noProgressStreak keeps counting");
        assert.equal(run.frontierAttemptId, "a1", "frontier preserved on rollback");
        assert.equal(resolveGoalBaseAttemptId(run, "lane-1"), "a1");
        assert.equal(resolveGoalBaseCommitRef(s, run, "lane-1"), "sha-a1");
      }
    }
    assert.equal(s.runs["run-goal-1"]?.frontierGeneration, genAfterA1);

    // K=0 pure helper check: immediate rollback without WIP chain.
    const k0 = evaluateGoalFrontierStep(
      { frontierAttemptId: "a1", frontierStage: "check_ok_partial_goals", frontierMetMask: ["A"] },
      {
        attemptId: "a-fail",
        progress: { stage: "build_fail", metGoalIds: [], thresholdProximity: 0 },
      },
      { maxWipStreak: 0 },
    );
    assert.equal(k0.action, "rollback");
    assert.equal(k0.rolledBack, true);
    assert.equal(k0.next.wipHeadAttemptId, undefined);
  });

  it("blocks multi-lane Goal double-promotion and clears/recomputes frontier on invalidation & epoch bump", () => {
    let s = setupGoalRun();
    // Seed baseline
    s = step(
      s,
      {
        type: "run.epoch_baseline_recorded",
        runId: "run-goal-1",
        judgeEpoch: 1,
        campaignRevision: 0,
        baseCommitRef: "sha-head",
        status: "measured",
        stage: "build_ok_check_fail",
        passedGoalIds: [],
      },
      1_100,
    ).state;

    // Attempt a1 reaches partial progress ["A"]
    s = step(
      s,
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-1",
        attemptId: "a1",
        commitRef: "sha-a1",
        summary: "partial A",
      },
      1_200,
    ).state;
    s = step(
      s,
      {
        type: "attempt.judged",
        runId: "run-goal-1",
        attemptId: "a1",
        verdict: {
          outcome: "fail",
          score: 0,
          details: {
            goalStage: "check_ok_partial_goals",
            goalChecks: [{ goalId: "A", passed: true }],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_210,
    ).state;

    // Attempt a2 reaches ["A", "B"]
    s = step(
      s,
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-1",
        attemptId: "a2",
        parentId: "a1",
        commitRef: "sha-a2",
        summary: "partial A+B",
      },
      1_220,
    ).state;
    s = step(
      s,
      {
        type: "attempt.judged",
        runId: "run-goal-1",
        attemptId: "a2",
        verdict: {
          outcome: "fail",
          score: 0,
          details: {
            goalStage: "check_ok_partial_goals",
            goalChecks: [
              { goalId: "A", passed: true },
              { goalId: "B", passed: true },
            ],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_230,
    ).state;
    assert.equal(s.runs["run-goal-1"]?.frontierAttemptId, "a2");
    const genBeforeInv = s.runs["run-goal-1"]?.frontierGeneration ?? 0;

    // Invalidating current frontier a2 recomputes frontier cleanly back to a1 and bumps frontierGeneration!
    s = step(
      s,
      {
        type: "attempt.invalidated",
        runId: "run-goal-1",
        attemptId: "a2",
        reason: "flaky gpu measurement",
        actor: OWNER,
      },
      1_240,
    ).state;
    assert.equal(s.runs["run-goal-1"]?.frontierAttemptId, "a1");
    assert.equal(s.runs["run-goal-1"]?.bestFrontierAttemptId, "a1");
    assert.deepEqual(s.runs["run-goal-1"]?.frontierMetMask, ["A"]);
    assert.ok((s.runs["run-goal-1"]?.frontierGeneration ?? 0) > genBeforeInv);

    // Invalidating a1 too falls back to epochBaseline stage ("build_ok_check_fail", []).
    s = step(
      s,
      {
        type: "attempt.invalidated",
        runId: "run-goal-1",
        attemptId: "a1",
        reason: "also bad",
        actor: OWNER,
      },
      1_250,
    ).state;
    assert.equal(s.runs["run-goal-1"]?.frontierAttemptId, undefined);
    assert.equal(s.runs["run-goal-1"]?.frontierStage, "build_ok_check_fail");
    assert.deepEqual(s.runs["run-goal-1"]?.frontierMetMask, []);

    // Multi-lane Goal double-promotion guard: lane-1 and lane-2 both pass cleanly.
    for (const [laneId, aid] of [
      ["lane-1", "win-1"],
      ["lane-2", "win-2"],
    ] as const) {
      s = step(
        s,
        {
          type: "attempt.submitted",
          runId: "run-goal-1",
          laneId,
          attemptId: aid,
          commitRef: `sha-${aid}`,
          summary: `winner on ${laneId}`,
        },
        1_300,
      ).state;
      s = step(
        s,
        {
          type: "attempt.judged",
          runId: "run-goal-1",
          attemptId: aid,
          verdict: {
            outcome: "pass",
            score: 1,
            details: { goalChecks: [{ goalId: "A", passed: true }] },
          },
          judgePlugin: "judge-goal",
          judgeVersion: "1.0.0",
        },
        1_310,
      ).state;
      s = step(
        s,
        {
          type: "advisor.completed",
          runId: "run-goal-1",
          role: "auditor",
          targetId: aid,
          finding: { kind: "clean", summary: "clean cumulative diff" },
        },
        1_320,
      ).state;
    }

    const firstPromote = step(
      s,
      {
        type: "attempt.promoted",
        runId: "run-goal-1",
        attemptId: "win-1",
        commitRef: "sha-win-1",
        metricDelta: 0,
        actor: OWNER,
      },
      1_330,
    );
    assert.ok(firstPromote.effects.length > 0);
    assert.equal(firstPromote.state.runs["run-goal-1"]?.championAttemptId, "win-1");

    // Second competing promotion in the same Goal epoch MUST be rejected!
    const secondPromote = step(
      firstPromote.state,
      {
        type: "attempt.promoted",
        runId: "run-goal-1",
        attemptId: "win-2",
        commitRef: "sha-win-2",
        metricDelta: 0,
        actor: OWNER,
      },
      1_340,
    );
    assert.equal(secondPromote.effects.length, 0, "second Goal promotion in same epoch must no-op");
    assert.equal(secondPromote.state.runs["run-goal-1"]?.championAttemptId, "win-1");
    assert.equal(secondPromote.state.attempts["win-2"]?.status, "judged");

    // Tier 3 campaign update (epochBumped) clears frontier/WIP/pinned/champion and bumps frontierGeneration.
    const genBeforeBump = firstPromote.state.runs["run-goal-1"]?.frontierGeneration ?? 0;
    const bumped = step(
      firstPromote.state,
      {
        type: "run.campaign_updated",
        runId: "run-goal-1",
        yaml: 'name: gpu-port\nmode: goal\ngoals:\n  - id: A\n    run: "./test A --v2"\n',
        yamlSha256: "sha256:yaml1",
        tier: "judge",
        changedFields: ["goals"],
        epochBumped: true,
        judgeContractDigest: "sha256:judge1",
        actor: OWNER,
      },
      1_400,
    ).state;
    const rBumped = bumped.runs["run-goal-1"];
    assert.ok(rBumped);
    assert.equal(rBumped.judgeEpoch, 2);
    assert.equal(rBumped.championAttemptId, undefined);
    assert.equal(rBumped.frontierAttemptId, undefined);
    assert.equal(rBumped.frontierStage, undefined);
    assert.equal(rBumped.frontierMetMask, undefined);
    assert.equal(rBumped.wipHeadAttemptId, undefined);
    assert.equal(rBumped.bestFrontierAttemptId, undefined);
    assert.ok((rBumped.frontierGeneration ?? 0) > genBeforeBump);
  });

  it("isolates per-lane WIP heads and never leaks run.wipHeadAttemptId across lanes or after lane rollback", () => {
    // Repro A: 2-lane Goal run with no frontier yet; lane-2 fails build -> lane-1 must NOT branch off lane-2's broken WIP.
    let s = setupGoalRun();
    const failAttempt = (laneId: string, attemptId: string, now: number) => {
      s = step(
        s,
        {
          type: "attempt.submitted",
          runId: "run-goal-1",
          laneId,
          attemptId,
          commitRef: `sha-${attemptId}`,
          summary: `build fail ${attemptId}`,
        },
        now,
      ).state;
      s = step(
        s,
        {
          type: "attempt.judged",
          runId: "run-goal-1",
          attemptId,
          verdict: {
            outcome: "fail",
            score: 0,
            details: { goalStage: "build_fail", buildPassed: false },
          },
          judgePlugin: "judge-goal",
          judgeVersion: "1.0.0",
        },
        now + 5,
      ).state;
    };

    failAttempt("lane-2", "att-2a", 1_500);
    const runAfter2a = s.runs["run-goal-1"];
    assert.ok(runAfter2a);
    assert.equal(runAfter2a.wipHeadAttemptId, "att-2a");
    assert.equal(
      resolveGoalBaseAttemptId(runAfter2a, "lane-2"),
      "att-2a",
      "lane-2 should continue its own WIP chain",
    );
    assert.equal(
      resolveGoalBaseAttemptId(runAfter2a, "lane-1"),
      undefined,
      "lane-1 must never inherit lane-2's broken WIP head",
    );
    assert.equal(
      resolveGoalBaseCommitRef(s, runAfter2a, "lane-1"),
      "HEAD",
      "lane-1 commit ref must fall back to epochBaseCommitRef/HEAD, not lane-2 WIP",
    );
    assert.equal(
      resolveGoalBaseAttemptId(runAfter2a),
      "att-2a",
      "omitting laneId still preserves run-level wipHeadAttemptId fallback",
    );

    // Repro B: 2-lane interleaved K=3 rollback where run.wipHeadAttemptId is set to lane-1's 3rd failing attempt a4
    // right as lane-1 hits K=3 rollback (lane-1.wipHeadAttemptId === undefined).
    s = setupGoalRun();
    failAttempt("lane-1", "a1", 2_000); // run=1, l1=1
    failAttempt("lane-2", "a2", 2_020); // run=2, l2=1
    failAttempt("lane-1", "a3", 2_040); // run=3 -> run rollback, l1=2
    failAttempt("lane-1", "a4", 2_060); // run=1 (run.wipHead=a4), l1=3 -> l1 rollback (l1.wipHead=undefined)

    const runAfterRollback = s.runs["run-goal-1"];
    assert.ok(runAfterRollback);
    assert.equal(runAfterRollback.wipHeadAttemptId, "a4");
    assert.equal(runAfterRollback.lanes["lane-1"]?.wipHeadAttemptId, undefined);
    assert.equal(runAfterRollback.lanes["lane-1"]?.wipStreak, 0);
    assert.equal(
      resolveGoalBaseAttemptId(runAfterRollback, "lane-1"),
      undefined,
      "rolled-back lane-1 must NOT resolve back to a4 via run.wipHeadAttemptId",
    );
    assert.equal(resolveGoalBaseCommitRef(s, runAfterRollback, "lane-1"), "HEAD");
  });
});

describe("P0 Terminal 'aborted' Attempt State & Live-vs-Replay Parity (REQ-092, GOAL-08)", () => {
  it("handles attempt.aborted, shared abortSubmittedAttempt on job.finished & cancel_grace_expired, late judged no-op, and excludes infra aborts from streaks", () => {
    assert.equal(isTerminalAttemptStatus("aborted"), true);

    let s = setupGoalRun();
    // 1. Pre-dispatch failure via explicit persisted attempt.aborted.
    s = step(
      s,
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-1",
        attemptId: "a-pre",
        commitRef: "sha-pre",
        summary: "pre-dispatch",
      },
      2_000,
    ).state;
    const abortRes = step(
      s,
      {
        type: "attempt.aborted",
        runId: "run-goal-1",
        attemptId: "a-pre",
        laneId: "lane-1",
        reason: "no_eligible_machine",
      },
      2_010,
    );
    s = abortRes.state;
    assert.equal(s.attempts["a-pre"]?.status, "aborted");
    assert.equal(s.attempts["a-pre"]?.abortedReason, "no_eligible_machine");
    assert.equal(s.runs["run-goal-1"]?.wipStreak ?? 0, 0);
    assert.equal(s.runs["run-goal-1"]?.noProgressStreak ?? 0, 0);

    // Late attempt.judged on aborted attempt MUST no-op!
    const lateJudge = step(
      s,
      {
        type: "attempt.judged",
        runId: "run-goal-1",
        attemptId: "a-pre",
        verdict: { outcome: "pass", score: 1 },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      2_020,
    );
    assert.equal(lateJudge.effects.length, 0);
    assert.equal(lateJudge.state.attempts["a-pre"]?.status, "aborted");

    // attempt.promoted on aborted attempt MUST no-op!
    const latePromote = step(
      s,
      {
        type: "attempt.promoted",
        runId: "run-goal-1",
        attemptId: "a-pre",
        commitRef: "sha-pre",
        metricDelta: 0,
        actor: OWNER,
      },
      2_025,
    );
    assert.equal(latePromote.effects.length, 0);

    // 2. job.finished with timeout / crash_infra / cancelled aborts submitted attempt via abortSubmittedAttempt,
    //    without incrementing wipStreak / noProgressStreak / identicalInvalidStreak.
    for (const [idx, outcome] of (["timeout", "crash_infra", "cancelled"] as const).entries()) {
      const aid = `a-${outcome}`;
      const jid = `j-${outcome}`;
      s = step(
        s,
        {
          type: "attempt.submitted",
          runId: "run-goal-1",
          laneId: "lane-1",
          attemptId: aid,
          commitRef: `sha-${aid}`,
          summary: outcome,
        },
        2_100 + idx * 30,
      ).state;
      s = step(
        s,
        {
          type: "job.dispatched",
          jobId: jid,
          runId: "run-goal-1",
          attemptId: aid,
          laneId: "lane-1",
          machineId: "m-gpu",
          deviceIds: ["gpu0"],
          kind: "experiment",
          deadlineAt: 99_999,
        },
        2_110 + idx * 30,
      ).state;
      s = step(
        s,
        {
          type: "job.finished",
          jobId: jid,
          machineId: "m-gpu",
          runId: "run-goal-1",
          outcome,
          error: `${outcome} detail`,
        },
        2_120 + idx * 30,
      ).state;
      assert.equal(s.attempts[aid]?.status, "aborted");
      assert.equal(s.attempts[aid]?.abortedReason, `${outcome}: ${outcome} detail`);
      assert.equal(s.runs["run-goal-1"]?.wipStreak ?? 0, 0);
      assert.equal(s.runs["run-goal-1"]?.noProgressStreak ?? 0, 0);
      assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.identicalInvalidStreak ?? 0, 0);
    }

    // 3. Guardrail: worker_preview and rejudgeOf jobs NEVER abort submitted attempts.
    let sGuard = setupGoalRun();
    sGuard = step(
      sGuard,
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-1",
        attemptId: "a-keep",
        commitRef: "sha-keep",
        summary: "keep",
      },
      3_000,
    ).state;
    assert.equal(
      abortSubmittedAttempt(
        sGuard.attempts,
        {
          jobId: "j-prev",
          runId: "run-goal-1",
          attemptId: "a-keep",
          machineId: "m-gpu",
          deviceIds: ["gpu0"],
          kind: "worker_preview",
          deadlineAt: 5_000,
          status: "finished",
        },
        "timeout",
      ),
      undefined,
    );
    assert.equal(
      abortSubmittedAttempt(
        sGuard.attempts,
        {
          jobId: "j-rej",
          runId: "run-goal-1",
          attemptId: "a-keep",
          rejudgeOf: "a-keep",
          machineId: "m-gpu",
          deviceIds: ["gpu0"],
          kind: "measure",
          deadlineAt: 5_000,
          status: "finished",
        },
        "cancelled",
      ),
      undefined,
    );

    // 4. Live-vs-replay parity on clock.tick cancel_grace_expired!
    let sGrace = setupGoalRun();
    const persistedLog: ReplayEntry[] = [];
    const recordAndStep = (ev: DomainEvent, now: number) => {
      const res = step(sGrace, ev, now);
      const pg = res.effects.find((ef) => ef.kind === "persist_pg");
      if (pg) {
        for (const st of pg.events) {
          persistedLog.push({ seq: st.seq, now: st.at, event: st.event });
        }
      }
      sGrace = res.state;
      return res;
    };
    const initSeq = sGrace.seq;
    const baseSnapshot = sGrace;
    recordAndStep(
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-1",
        attemptId: "a-grace",
        commitRef: "sha-grace",
        summary: "will time out and expire grace",
      },
      4_000,
    );
    recordAndStep(
      {
        type: "job.dispatched",
        jobId: "j-grace",
        runId: "run-goal-1",
        attemptId: "a-grace",
        laneId: "lane-1",
        machineId: "m-gpu",
        deviceIds: ["gpu0"],
        kind: "experiment",
        deadlineAt: 5_000,
      },
      4_010,
    );
    // Tick past deadline -> cancelling
    recordAndStep({ type: "clock.tick", now: 5_000, skipHeartbeatExpiry: true }, 5_000);
    assert.equal(sGrace.jobs["j-grace"]?.status, "cancelling");
    assert.equal(sGrace.attempts["a-grace"]?.status, "submitted");

    // Tick past cancel grace (+30_000ms) -> synthetic job.finished persisted AND attempt aborted live!
    recordAndStep({ type: "clock.tick", now: 35_000, skipHeartbeatExpiry: true }, 35_000);
    assert.equal(sGrace.jobs["j-grace"]?.status, "finished");
    assert.equal(sGrace.jobs["j-grace"]?.outcome, "cancelled");
    assert.equal(sGrace.attempts["a-grace"]?.status, "aborted");
    assert.equal(sGrace.attempts["a-grace"]?.abortedReason, "cancelled: cancel_grace_expired");

    // Replay ONLY persisted events from baseSnapshot (skipping clock.tick!) and verify exact parity.
    assert.ok(persistedLog.every((entry) => (entry.seq ?? 0) > initSeq));
    const replayed = replay(baseSnapshot, persistedLog);
    assert.deepEqual(
      replayed.attempts["a-grace"],
      sGrace.attempts["a-grace"],
      "live cancel_grace_expired attempt state must match persisted replay identically",
    );
    assert.equal(replayed.jobs["j-grace"]?.status, sGrace.jobs["j-grace"]?.status);
    assert.equal(replayed.jobs["j-grace"]?.outcome, sGrace.jobs["j-grace"]?.outcome);
    assert.deepEqual(replayed.machines["m-gpu"]?.activeJobs, sGrace.machines["m-gpu"]?.activeJobs);
  });
});

describe("P0 advisor.failed & 3-State audit_hold / infra_paused Safety (REQ-092, GOAL-12)", () => {
  it("gates audit_hold on promotion-eligible verdicts, pauses only that lane, unpauses on Decline & Approve, and auto-resolves open Needs on terminal run", () => {
    let s = setupGoalRun();
    // Submit failing attempt on lane-1 and winning attempt on lane-2.
    s = step(
      s,
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-1",
        attemptId: "a-fail",
        commitRef: "sha-fail",
        summary: "stubbed intermediate fail",
      },
      5_000,
    ).state;
    s = step(
      s,
      {
        type: "attempt.judged",
        runId: "run-goal-1",
        attemptId: "a-fail",
        verdict: { outcome: "fail", score: 0, summary: "goals not met" },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      5_010,
    ).state;

    // Auditor flagging gaming/defect on a FAILING (non-promotion-eligible) attempt MUST NOT open audit_hold or pause lane-1!
    s = step(
      s,
      {
        type: "advisor.completed",
        runId: "run-goal-1",
        role: "auditor",
        targetId: "a-fail",
        finding: { kind: "gaming", severity: "high", summary: "intermediate stubbing" },
      },
      5_020,
    ).state;
    assert.equal(s.attempts["a-fail"]?.status, "judged");
    assert.equal(Object.values(s.needs).filter((n) => n.kind === "audit_hold").length, 0);
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.status, "active");

    // advisor.failed persists cleanly with expected NATS subject.
    const advFailEv: DomainEvent = {
      type: "advisor.failed",
      runId: "run-goal-1",
      role: "teacher",
      targetId: "lane-1",
      reason: "upstream_502",
      laneId: "lane-1",
    };
    assert.equal(eventToSubject(advFailEv), "t.run.run-goal-1.ev.advisor_failed");
    const advFailRes = step(s, advFailEv, 5_025);
    assert.ok(advFailRes.effects.some((ef) => ef.kind === "persist_pg"));
    s = advFailRes.state;

    // Now test promotion-eligible "pass" on lane-1 (while lane-2 stays active).
    s = step(
      s,
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-2",
        attemptId: "a-l2",
        commitRef: "sha-l2",
        summary: "sibling lane work",
      },
      5_030,
    ).state;
    s = step(
      s,
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-1",
        attemptId: "a-pass-decline",
        commitRef: "sha-pd",
        summary: "passing candidate 1",
      },
      5_040,
    ).state;
    s = step(
      s,
      {
        type: "attempt.judged",
        runId: "run-goal-1",
        attemptId: "a-pass-decline",
        verdict: { outcome: "pass", score: 1, summary: "all goals passed" },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      5_050,
    ).state;
    assert.ok(s.runs["run-goal-1"]?.pendingAudits["a-pass-decline"]);

    // Auditor flags defect on promotion-eligible candidate -> opens audit_hold with laneId & pauses ONLY lane-1!
    const holdRes = step(
      s,
      {
        type: "advisor.completed",
        runId: "run-goal-1",
        role: "auditor",
        targetId: "a-pass-decline",
        finding: { kind: "defect", severity: "high", summary: "suspicious constant" },
      },
      5_060,
    );
    s = holdRes.state;
    const holdNeedId = s.attempts["a-pass-decline"]?.pendingNeedId;
    assert.ok(holdNeedId);
    assert.equal(s.attempts["a-pass-decline"]?.status, "held");
    assert.deepEqual(s.needs[holdNeedId]?.scope, { attemptId: "a-pass-decline", laneId: "lane-1" });
    assert.equal(s.runs["run-goal-1"]?.status, "running");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.pauseReason, "audit_hold");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-2"]?.status, "active");

    // Verify live-vs-replay parity for advisor.completed -> synthetic audit_hold -> need.resolved(decline).
    const holdPg = holdRes.effects.find((ef) => ef.kind === "persist_pg");
    assert.ok(holdPg && holdPg.events.length === 2);
    assert.equal(holdPg.events[0]?.event.type, "advisor.completed");
    assert.equal(holdPg.events[1]?.event.type, "need.opened");

    // Resolving audit_hold with DECLINE MUST unpause lane-1 (fixing Decline deadlock) and mark attempt declined!
    s = step(
      s,
      {
        type: "need.resolved",
        needId: holdNeedId,
        runId: "run-goal-1",
        resolution: "decline",
        actor: OWNER,
      },
      5_070,
    ).state;
    assert.equal(s.attempts["a-pass-decline"]?.status, "declined");
    assert.equal(s.attempts["a-pass-decline"]?.pendingNeedId, undefined);
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.pauseReason, undefined);

    // Second promotion-eligible candidate held, then resolved with APPROVE -> unpauses lane-1 AND allows promotion!
    s = step(
      s,
      {
        type: "attempt.submitted",
        runId: "run-goal-1",
        laneId: "lane-1",
        attemptId: "a-pass-approve",
        commitRef: "sha-pa",
        summary: "passing candidate 2",
      },
      5_080,
    ).state;
    s = step(
      s,
      {
        type: "attempt.judged",
        runId: "run-goal-1",
        attemptId: "a-pass-approve",
        verdict: { outcome: "pass", score: 1, summary: "all goals passed" },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      5_090,
    ).state;
    s = step(
      s,
      {
        type: "advisor.completed",
        runId: "run-goal-1",
        role: "auditor",
        targetId: "a-pass-approve",
        finding: { kind: "defect", severity: "medium", summary: "verify edge case" },
      },
      5_100,
    ).state;
    const hold2 = s.attempts["a-pass-approve"]?.pendingNeedId;
    assert.ok(hold2);
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.status, "paused");

    s = step(
      s,
      {
        type: "need.resolved",
        needId: hold2,
        runId: "run-goal-1",
        resolution: "approve",
        actor: OWNER,
      },
      5_110,
    ).state;
    assert.equal(s.attempts["a-pass-approve"]?.status, "judged");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.status, "active");

    const promoAfterApprove = step(
      s,
      {
        type: "attempt.promoted",
        runId: "run-goal-1",
        attemptId: "a-pass-approve",
        commitRef: "sha-pa",
        metricDelta: 0,
        actor: OWNER,
      },
      5_120,
    );
    assert.ok(promoAfterApprove.effects.length > 0);
    assert.equal(promoAfterApprove.state.runs["run-goal-1"]?.championAttemptId, "a-pass-approve");

    // Open remaining Needs auto-resolve on terminal run.status_changed("completed" | "closed").
    s = step(
      promoAfterApprove.state,
      {
        type: "need.opened",
        needId: "need-open-custom",
        runId: "run-goal-1",
        kind: "custom",
        scope: {},
        summary: "operator check",
      },
      5_130,
    ).state;
    assert.equal(s.needs["need-open-custom"]?.status, "open");
    s = step(
      s,
      {
        type: "run.status_changed",
        runId: "run-goal-1",
        status: "completed",
        reason: "goal_achieved",
        actor: OWNER,
      },
      5_140,
    ).state;
    assert.equal(s.needs["need-open-custom"]?.status, "resolved");
    assert.equal(s.needs["need-open-custom"]?.resolution, "dismiss");
  });

  it("unpauses ALL infra_crash_loop lanes on infra_paused Need resolution without disturbing unrelated pauses", () => {
    let s = setupGoalRun({ config: { infraCrashLimit: 1, identicalBuildLimit: 1 } });
    // Pause lane-1 & lane-2 via infra_crash_loop, and lane-3 via build_loop.
    for (const [idx, lid] of (["lane-1", "lane-2"] as const).entries()) {
      s = step(
        s,
        {
          type: "job.dispatched",
          jobId: `j-infra-${idx}`,
          runId: "run-goal-1",
          laneId: lid,
          machineId: "m-gpu",
          deviceIds: ["gpu0"],
          kind: "experiment",
          deadlineAt: 99_999,
        },
        6_000 + idx * 20,
      ).state;
      s = step(
        s,
        {
          type: "job.finished",
          jobId: `j-infra-${idx}`,
          machineId: "m-gpu",
          runId: "run-goal-1",
          outcome: "crash_infra",
          error: "container crashed",
        },
        6_010 + idx * 20,
      ).state;
    }
    // Pause lane-3 with build_loop (unrelated pause reason).
    s = step(
      s,
      {
        type: "job.dispatched",
        jobId: "j-build-l3",
        runId: "run-goal-1",
        laneId: "lane-3",
        machineId: "m-gpu",
        deviceIds: ["gpu0"],
        kind: "build",
        deadlineAt: 99_999,
      },
      6_100,
    ).state;
    s = step(
      s,
      {
        type: "job.finished",
        jobId: "j-build-l3",
        machineId: "m-gpu",
        runId: "run-goal-1",
        outcome: "invalid",
        errorHash: "hash-l3",
      },
      6_110,
    ).state;

    assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.pauseReason, "infra_crash_loop");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-2"]?.pauseReason, "infra_crash_loop");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-3"]?.pauseReason, "build_loop");

    const infraNeeds = Object.values(s.needs).filter(
      (n) => n.runId === "run-goal-1" && n.kind === "infra_paused" && n.status === "open",
    );
    assert.ok(infraNeeds.length >= 1);

    // Resolving the first infra_paused Need unpauses BOTH lane-1 and lane-2 (all infra_crash_loop lanes),
    // while keeping lane-3 paused for build_loop!
    for (const n of infraNeeds) {
      s = step(
        s,
        {
          type: "need.resolved",
          needId: n.needId,
          runId: "run-goal-1",
          resolution: "resume",
          actor: OWNER,
        },
        6_200,
      ).state;
    }
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-2"]?.status, "active");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-3"]?.status, "paused");
    assert.equal(s.runs["run-goal-1"]?.lanes["lane-3"]?.pauseReason, "build_loop");
    assert.equal(s.runs["run-goal-1"]?.status, "running");
  });
});

describe("P0 CORE_ACTIONS Schema Enrichments & Bus Headers (REQ-091, REQ-092)", () => {
  it("keeps CORE_ACTIONS at 60 and validates enriched runs.get, attempts.list, and attempts.diff schemas", () => {
    assert.equal(CORE_ACTIONS.length, 60);

    for (const st of [
      "met",
      "failing",
      "measuring",
      "building",
      "checking",
      "blocked_by_build",
      "skipped",
      "carried_forward",
      "pending_validation",
      "unmeasured",
    ] as const) {
      assert.equal(GoalProgressStatusSchema.parse(st), st);
    }

    const gp = GoalProgressSchema.parse({
      id: "g1",
      status: "blocked_by_build",
      command: "./test",
      reviewRequired: true,
      reviewStatus: "skipped",
    });
    assert.equal(gp.reviewStatus, "skipped");
    assert.equal(GoalFrontierStageSchema.parse("all_det_pass"), "all_det_pass");

    const runsGet = getCoreAction("runs.get");
    const parsedRun = runsGet.output.parse({
      runId: "r1",
      campaignId: "c1",
      mode: "goal",
      status: "running",
      live: false,
      createdAt: "2026-12-07T00:00:00Z",
      config: {},
      goalFrontier: {
        frontierAttemptId: "a1",
        frontierStage: "check_ok_partial_goals",
        frontierMetMask: ["A"],
        frontierGeneration: 2,
        wipHeadAttemptId: "a2",
        wipStreak: 1,
        wipLimit: 3,
        noProgressStreak: 1,
        bestFrontierAttemptId: "a1",
        epochBaseCommitRef: "sha-head",
      },
    });
    assert.equal(parsedRun.goalFrontier?.frontierAttemptId, "a1");

    const attList = getCoreAction("attempts.list");
    const parsedListIn = attList.input.parse({
      runId: "r1",
      limit: 25,
      offset: 10,
      order: "desc",
      status: "aborted",
      epoch: 2,
    });
    assert.equal(parsedListIn.order, "desc");
    assert.equal(parsedListIn.offset, 10);
    assert.equal(parsedListIn.status, "aborted");
    assert.equal(parsedListIn.epoch, 2);

    const parsedListOut = attList.output.parse({
      attempts: [
        {
          attemptId: "a1",
          runId: "r1",
          laneId: "lane-1",
          commitRef: "sha-a1",
          baseCommitRef: "sha-head",
          summary: "build failed",
          status: "aborted",
          promoted: false,
          jobOutcome: "timeout",
          abortedReason: "timeout: exceeded 600s",
          durationMs: 600_000,
          jobError: "compile timed out",
          stepResults: [
            { id: "build", kind: "build", outcome: "timeout", exitCode: null, durationMs: 600_000 },
          ],
          ideaId: "idea:r1:1",
          targetGoalIds: ["A", "B"],
          isFrontier: true,
          frontierStage: "check_ok_partial_goals",
        },
      ],
    });
    assert.equal(parsedListOut.attempts[0]?.isFrontier, true);
    assert.equal(parsedListOut.attempts[0]?.stepResults?.length, 1);

    const attDiff = getCoreAction("attempts.diff");
    assert.equal(
      attDiff.input.parse({ runId: "r1", attemptId: "a1", compareTo: "epoch_base" }).compareTo,
      "epoch_base",
    );
    const parsedDiffOut = attDiff.output.parse({
      attemptId: "a1",
      runId: "r1",
      commitRef: "sha-a1",
      parentRef: "a0",
      parentCommitRef: "sha-a0",
      files: ["src/kernel.cu"],
      diffText: "--- a/src/kernel.cu\n+++ b/src/kernel.cu\n",
    });
    assert.equal(parsedDiffOut.parentCommitRef, "sha-a0");

    // Bus subject & header checks for attempt.aborted (with and without jobId).
    const abortedNoJob: DomainEvent = {
      type: "attempt.aborted",
      runId: "r1",
      attemptId: "a1",
      reason: "no_machine",
    };
    assert.equal(eventToSubject(abortedNoJob), "t.run.r1.attempt.aborted");
    assert.deepEqual(eventHeaders(abortedNoJob), { [THERMITE_HEADERS.attempt]: "a1" });

    const abortedWithJob: DomainEvent = {
      type: "attempt.aborted",
      runId: "r1",
      attemptId: "a1",
      jobId: "j1",
      reason: "timeout",
    };
    assert.deepEqual(eventHeaders(abortedWithJob), {
      [THERMITE_HEADERS.attempt]: "a1",
      [THERMITE_HEADERS.job]: "j1",
    });
  });
});
