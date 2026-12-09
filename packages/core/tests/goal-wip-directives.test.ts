import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as M from "../src/machine/index.ts";
import {
  type ControlState,
  createInitialState,
  DEFAULT_GOAL_WIP_REPAIR_LIMIT,
  type IdeaState,
  type ReplayEntry,
  type RunConfig,
  reduce,
  replay,
  resolveBreakerConfig,
  selectActiveDirectives,
} from "../src/machine/index.ts";

const OWNER = { principalId: "owner-1", principalKind: "owner_session" } as const;

function baseGoalConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: "goal",
    live: false,
    gitPolicy: { onChampion: "none" },
    ...overrides,
  };
}

function setupGoalRun(opts: { config?: Partial<RunConfig>; now?: number } = {}): ControlState {
  const t0 = opts.now ?? 1_000;
  let s = createInitialState();
  s = reduce(
    s,
    {
      type: "run.created",
      runId: "run-g1",
      campaignId: "camp-g1",
      mode: "goal",
      config: baseGoalConfig(opts.config),
    },
    t0,
  ).state;
  return s;
}

function submitAndJudgeGoal(
  s0: ControlState,
  opts: {
    attemptId: string;
    laneId?: string;
    commitRef?: string;
    parentId?: string;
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
      runId: "run-g1",
      laneId,
      attemptId: opts.attemptId,
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
      commitRef: opts.commitRef ?? `sha-${opts.attemptId}`,
      summary: `attempt ${opts.attemptId}`,
    },
    opts.now,
  );
  return reduce(
    sub.state,
    {
      type: "attempt.judged",
      runId: "run-g1",
      attemptId: opts.attemptId,
      verdict: {
        outcome: "fail",
        details: { goalStage: opts.stage, passedGoalIds: opts.passedGoalIds },
      },
      judgePlugin: "judge-goal",
      judgeVersion: "1.0.0",
    },
    opts.now + 20,
  );
}

function makeTeacherGoalIdea(
  overrides: {
    ideaId?: string;
    baseAttemptId?: string;
    forceBase?: boolean;
    producerKind?: "teacher" | "owner" | "system";
  } = {},
): IdeaState {
  return {
    ideaId: overrides.ideaId ?? "idea-1",
    runId: "run-g1",
    title: "Follow-up task",
    priority: "high",
    status: "claimed",
    claimedByLaneId: "lane-1",
    payload: {
      mode: "goal",
      ...(overrides.baseAttemptId !== undefined ? { baseAttemptId: overrides.baseAttemptId } : {}),
      ...(overrides.forceBase !== undefined ? { forceBase: overrides.forceBase } : {}),
    },
    provenance: {
      producerKind: overrides.producerKind ?? "teacher",
      producerId: "teacher",
    },
    dedupeKey: "goal||follow-up task",
    endorsements: 1,
    endorsedBy: ["teacher:teacher"],
    enqueuedAt: 2_000,
    updatedAt: 2_000,
    releaseRetries: 0,
  };
}

describe("A2: Goal WIP chain preservation, forceBase/post-rollback override, and goalWipRepairLimit tunability", () => {
  it("preserves active lane wipHeadAttemptId against stale non-forced idea baseAttemptId, honors explicit forceBase, and honors baseAttemptId post-rollback", () => {
    let s = setupGoalRun({ config: { goalWipRepairLimit: 3, advisorCooldownMs: 0 }, now: 1_000 });

    // att-f1 advances frontier to build_ok_check_fail
    s = submitAndJudgeGoal(s, {
      attemptId: "att-f1",
      stage: "build_ok_check_fail",
      passedGoalIds: [],
      now: 1_100,
    }).state;
    // att-alt is another attempt at equal progress (build_ok_check_fail, 0 met goals)
    s = submitAndJudgeGoal(s, {
      attemptId: "att-alt",
      laneId: "lane-2",
      stage: "build_ok_check_fail",
      passedGoalIds: [],
      now: 1_150,
    }).state;
    // att-w1 on lane-1 fails build -> becomes active wipHeadAttemptId (wipStreak = 1)
    s = submitAndJudgeGoal(s, {
      attemptId: "att-w1",
      laneId: "lane-1",
      parentId: "att-f1",
      stage: "build_fail",
      passedGoalIds: [],
      now: 1_200,
    }).state;

    const runWithWip = s.runs["run-g1"];
    assert.ok(runWithWip);
    assert.equal(runWithWip.lanes["lane-1"]?.wipHeadAttemptId, "att-w1");
    assert.equal(runWithWip.lanes["lane-1"]?.wipStreak, 1);

    // 1. Stale Teacher idea carrying baseAttemptId=att-f1 (no forceBase) MUST NOT override active wipHeadAttemptId!
    const staleTeacherIdea = makeTeacherGoalIdea({ baseAttemptId: "att-f1" });
    const preserved = M.resolveGoalExecutionBase(s, runWithWip, {
      laneId: "lane-1",
      idea: staleTeacherIdea,
      judgeEpoch: 1,
    });
    assert.equal(preserved.baseAttemptId, "att-w1");
    assert.equal(preserved.baseCommitRef, "sha-att-w1");
    assert.equal(preserved.source, "wip_head");
    assert.equal(preserved.ignoredIdeaBaseAttemptId, "att-f1");

    // 2. Explicit forceBase: true DOES override active wipHeadAttemptId
    const forcedIdea = makeTeacherGoalIdea({
      ideaId: "idea-force",
      baseAttemptId: "att-f1",
      forceBase: true,
    });
    const forced = M.resolveGoalExecutionBase(s, runWithWip, {
      laneId: "lane-1",
      idea: forcedIdea,
      judgeEpoch: 1,
    });
    assert.equal(forced.baseAttemptId, "att-f1");
    assert.equal(forced.baseCommitRef, "sha-att-f1");
    assert.equal(forced.source, "idea_forced");

    // 3. Operator pin ALWAYS wins over both wipHead and forceBase: true
    const pinnedState = reduce(
      s,
      {
        type: "run.frontier_updated",
        runId: "run-g1",
        attemptId: "att-alt",
        laneId: "lane-1",
        actor: OWNER,
      },
      1_250,
    ).state;
    const pinnedRun = pinnedState.runs["run-g1"];
    assert.ok(pinnedRun);
    const pinnedRes = M.resolveGoalExecutionBase(pinnedState, pinnedRun, {
      laneId: "lane-1",
      idea: forcedIdea,
      judgeEpoch: 1,
    });
    assert.equal(pinnedRes.baseAttemptId, "att-alt");
    assert.equal(pinnedRes.baseCommitRef, "sha-att-alt");
    assert.equal(pinnedRes.source, "pinned");
    assert.equal(pinnedRes.ignoredIdeaBaseAttemptId, "att-f1");

    // 4. After WIP rollback (wipStreak hits goalWipRepairLimit=3 -> wipHeadAttemptId cleared),
    //    a non-forced idea baseAttemptId at equal/frontier progress IS honored!
    s = submitAndJudgeGoal(s, {
      attemptId: "att-w2",
      laneId: "lane-1",
      parentId: "att-w1",
      stage: "build_fail",
      passedGoalIds: [],
      now: 1_300,
    }).state;
    s = submitAndJudgeGoal(s, {
      attemptId: "att-w3",
      laneId: "lane-1",
      parentId: "att-w2",
      stage: "build_fail",
      passedGoalIds: [],
      now: 1_400,
    }).state;
    const postRollbackRun = s.runs["run-g1"];
    assert.ok(postRollbackRun);
    assert.equal(postRollbackRun.lanes["lane-1"]?.wipHeadAttemptId, undefined);
    assert.equal(postRollbackRun.lanes["lane-1"]?.wipStreak, 0);

    const postRollbackIdea = makeTeacherGoalIdea({
      ideaId: "idea-post-rb",
      baseAttemptId: "att-alt",
    });
    const postRbRes = M.resolveGoalExecutionBase(s, postRollbackRun, {
      laneId: "lane-1",
      idea: postRollbackIdea,
      judgeEpoch: 1,
    });
    assert.equal(postRbRes.baseAttemptId, "att-alt");
    assert.equal(postRbRes.baseCommitRef, "sha-att-alt");
    assert.equal(postRbRes.source, "idea_base");

    // 5. After frontier advances to att-f2 (passes g1, clearing wipHeadAttemptId),
    //    a stale non-forced Teacher idea still pointing to old frontier att-f1 MUST NOT regress behind att-f2!
    s = submitAndJudgeGoal(s, {
      attemptId: "att-f2",
      laneId: "lane-1",
      parentId: "att-f1",
      stage: "check_ok_partial_goals",
      passedGoalIds: ["g1"],
      now: 1_500,
    }).state;
    const advancedRun = s.runs["run-g1"];
    assert.ok(advancedRun);
    assert.equal(advancedRun.frontierAttemptId, "att-f2");
    assert.equal(advancedRun.lanes["lane-1"]?.wipHeadAttemptId, undefined);

    const staleAfterAdvance = M.resolveGoalExecutionBase(s, advancedRun, {
      laneId: "lane-1",
      idea: staleTeacherIdea,
      judgeEpoch: 1,
    });
    assert.equal(staleAfterAdvance.baseAttemptId, "att-f2");
    assert.equal(staleAfterAdvance.baseCommitRef, "sha-att-f2");
    assert.equal(staleAfterAdvance.source, "frontier");
    assert.equal(staleAfterAdvance.ignoredIdeaBaseAttemptId, "att-f1");

    // Explicitly forced idea CAN still branch from att-f1 even behind att-f2
    const forcedBehindFrontier = M.resolveGoalExecutionBase(s, advancedRun, {
      laneId: "lane-1",
      idea: forcedIdea,
      judgeEpoch: 1,
    });
    assert.equal(forcedBehindFrontier.baseAttemptId, "att-f1");
    assert.equal(forcedBehindFrontier.source, "idea_forced");
  });

  it("isolates multi-lane WIP chains during resolveGoalExecutionBase", () => {
    let s = setupGoalRun({ config: { goalWipRepairLimit: 4 }, now: 1_000 });
    s = submitAndJudgeGoal(s, {
      attemptId: "att-f1",
      laneId: "lane-1",
      stage: "build_ok_check_fail",
      passedGoalIds: [],
      now: 1_100,
    }).state;
    s = submitAndJudgeGoal(s, {
      attemptId: "att-alt",
      laneId: "lane-3",
      stage: "build_ok_check_fail",
      passedGoalIds: [],
      now: 1_150,
    }).state;
    // Only lane-2 has an active WIP head (which also populates run.wipHeadAttemptId)
    s = submitAndJudgeGoal(s, {
      attemptId: "att-l2-w1",
      laneId: "lane-2",
      stage: "build_fail",
      passedGoalIds: [],
      now: 1_200,
    }).state;

    const run = s.runs["run-g1"];
    assert.ok(run);
    assert.equal(run.wipHeadAttemptId, "att-l2-w1");
    assert.equal(run.lanes["lane-2"]?.wipHeadAttemptId, "att-l2-w1");
    assert.equal(run.lanes["lane-1"]?.wipHeadAttemptId, undefined);

    // lane-2 preserves its own WIP head against stale baseAttemptId=att-f1
    const l2 = M.resolveGoalExecutionBase(s, run, {
      laneId: "lane-2",
      idea: makeTeacherGoalIdea({ baseAttemptId: "att-f1" }),
    });
    assert.equal(l2.baseAttemptId, "att-l2-w1");
    assert.equal(l2.source, "wip_head");

    // lane-1 has NO active WIP head of its own, so it does NOT inherit lane-2's WIP head
    const l1 = M.resolveGoalExecutionBase(s, run, {
      laneId: "lane-1",
      idea: makeTeacherGoalIdea({ baseAttemptId: "att-alt" }),
    });
    assert.equal(l1.baseAttemptId, "att-alt");
    assert.equal(l1.source, "idea_base");
  });

  it("tunes goalWipRepairLimit cleanly via run.config_updated (including null reset and 0) without conflating with stall blocking", () => {
    let s = setupGoalRun({ config: { advisorCooldownMs: 0 }, now: 1_000 });
    const reqRun = () => {
      const r = s.runs["run-g1"];
      assert.ok(r);
      return r;
    };
    assert.equal(
      resolveBreakerConfig(reqRun().config).goalWipRepairLimit,
      DEFAULT_GOAL_WIP_REPAIR_LIMIT,
    );

    // Seed frontier
    s = submitAndJudgeGoal(s, {
      attemptId: "att-base",
      stage: "build_ok_check_fail",
      passedGoalIds: [],
      now: 1_100,
    }).state;

    // 2 WIP failures with default limit=3 -> wipStreak=2, wipHeadAttemptId=att-w2
    s = submitAndJudgeGoal(s, {
      attemptId: "att-w1",
      stage: "build_fail",
      passedGoalIds: [],
      now: 1_200,
    }).state;
    s = submitAndJudgeGoal(s, {
      attemptId: "att-w2",
      stage: "build_fail",
      passedGoalIds: [],
      now: 1_300,
    }).state;
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.wipStreak, 2);
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.wipHeadAttemptId, "att-w2");

    // Live tune goalWipRepairLimit from default 3 -> 6 mid-WIP-chain
    s = reduce(
      s,
      {
        type: "run.config_updated",
        runId: "run-g1",
        patch: { goalWipRepairLimit: 6 },
        actor: OWNER,
      },
      1_350,
    ).state;
    assert.equal(resolveBreakerConfig(reqRun().config).goalWipRepairLimit, 6);
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.wipHeadAttemptId, "att-w2");

    // Unrelated config patch (or undefined goalWipRepairLimit) preserves tuned goalWipRepairLimit=6
    s = reduce(
      s,
      {
        type: "run.config_updated",
        runId: "run-g1",
        patch: { live: true, goalWipRepairLimit: undefined },
        actor: OWNER,
      },
      1_360,
    ).state;
    assert.equal(resolveBreakerConfig(reqRun().config).goalWipRepairLimit, 6);

    // Attempts 3, 4, 5 continue cumulative WIP chain without rolling back!
    for (const [idx, aid] of ["att-w3", "att-w4", "att-w5"].entries()) {
      s = submitAndJudgeGoal(s, {
        attemptId: aid,
        stage: "build_fail",
        passedGoalIds: [],
        now: 1_400 + idx * 100,
      }).state;
      assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.wipHeadAttemptId, aid);
      assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.wipStreak, 3 + idx);
    }
    assert.equal(Object.keys(s.needs).length, 0, "must never open goal_stalled without opt-in");

    // Attempt 6 hits goalWipRepairLimit=6 -> rolls back WIP chain and triggers non-blocking Teacher rescue
    const res6 = submitAndJudgeGoal(s, {
      attemptId: "att-w6",
      stage: "build_fail",
      passedGoalIds: [],
      now: 1_800,
    });
    s = res6.state;
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.wipHeadAttemptId, undefined);
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.wipStreak, 0);
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.noProgressStreak, 6);
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(Object.keys(s.needs).length, 0);
    assert.equal(
      res6.effects.some(
        (ef) =>
          ef.kind === "trigger_advisor" && ef.role === "teacher" && ef.reason === "goal_stalled",
      ),
      true,
    );

    // Resetting goalWipRepairLimit: null restores DEFAULT_GOAL_WIP_REPAIR_LIMIT (3), NOT 0/NaN!
    s = reduce(
      s,
      {
        type: "run.config_updated",
        runId: "run-g1",
        patch: { goalWipRepairLimit: null },
        actor: OWNER,
      },
      1_900,
    ).state;
    assert.equal(s.runs["run-g1"]?.config.goalWipRepairLimit, undefined);
    assert.equal(
      resolveBreakerConfig(reqRun().config).goalWipRepairLimit,
      DEFAULT_GOAL_WIP_REPAIR_LIMIT,
    );

    // Setting goalWipRepairLimit: 0 disables WIP chaining without stalling or pausing
    s = reduce(
      s,
      {
        type: "run.config_updated",
        runId: "run-g1",
        patch: { goalWipRepairLimit: 0 },
        actor: OWNER,
      },
      2_000,
    ).state;
    assert.equal(resolveBreakerConfig(reqRun().config).goalWipRepairLimit, 0);
    s = submitAndJudgeGoal(s, {
      attemptId: "att-k0",
      stage: "build_fail",
      passedGoalIds: [],
      now: 2_100,
    }).state;
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.wipHeadAttemptId, undefined);
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.wipStreak, 0);
    assert.equal(s.runs["run-g1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(Object.keys(s.needs).length, 0);
  });
});

describe("A3: Teacher directive superseding while keeping owner and non-teacher directives sticky", () => {
  it("replaces prior sourceRole='teacher' directives on every new Teacher pass while keeping owner/non-teacher directives sticky", () => {
    let s = setupGoalRun({ now: 1_000 });

    // Owner adds 2 sticky directives
    s = reduce(
      s,
      {
        type: "run.directive_added",
        runId: "run-g1",
        directive: {
          id: "dir-owner-1",
          kind: "constraint",
          instruction: "Keep public ABI stable",
          sourceRole: "owner",
        },
        actor: OWNER,
      },
      1_100,
    ).state;
    s = reduce(
      s,
      {
        type: "run.directive_added",
        runId: "run-g1",
        directive: {
          id: "dir-owner-2",
          kind: "focus",
          instruction: "Prioritize correctness over speed",
          sourceRole: "owner",
        },
        actor: OWNER,
      },
      1_110,
    ).state;

    // Reviewer adds a non-teacher advisor directive
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "run-g1",
        role: "reviewer",
        directives: [
          {
            id: "rev-1",
            kind: "avoid",
            instruction: "Avoid unguarded pointer casts",
            sourceRole: "reviewer",
          },
        ],
      },
      1_150,
    ).state;

    // Teacher Pass 1 emits 3 directives
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "run-g1",
        role: "teacher",
        directives: [
          { id: "t1-1", kind: "focus", instruction: "Wire CLI entrypoint first" },
          { id: "t1-2", kind: "avoid", instruction: "Avoid unrelated refactors" },
          { id: "t1-3", kind: "constraint", instruction: "Verify build step" },
        ],
      },
      1_200,
    ).state;
    assert.deepEqual(
      s.runs["run-g1"]?.activeDirectives.map((d) => d.id),
      ["dir-owner-1", "dir-owner-2", "rev-1", "t1-1", "t1-2", "t1-3"],
    );

    // Teacher Pass 2 emits 2 new directives AND tries to reuse owner ID "dir-owner-1"
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "run-g1",
        role: "teacher",
        directives: [
          {
            id: "dir-owner-1",
            kind: "avoid",
            instruction: "HIJACKED_OWNER_DIRECTIVE",
            sourceRole: "teacher",
          },
          { id: "t2-1", kind: "focus", instruction: "Fix runtime linker error in loader" },
          { id: "t2-2", kind: "constraint", instruction: "Keep cumulative WIP edits" },
        ],
      },
      1_300,
    ).state;

    const afterPass2 = s.runs["run-g1"]?.activeDirectives ?? [];
    assert.deepEqual(
      afterPass2.map((d) => d.id),
      ["dir-owner-1", "dir-owner-2", "rev-1", "t2-1", "t2-2"],
      "Pass 2 must supersede t1-1/t1-2/t1-3 while preserving owner and reviewer directives",
    );
    const owner1 = afterPass2.find((d) => d.id === "dir-owner-1");
    assert.equal(owner1?.instruction, "Keep public ABI stable");
    assert.equal(owner1?.sourceRole, "owner");

    // Teacher Pass 3 with directives: undefined (minimal/unstructured completion) preserves current directives
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "run-g1",
        role: "teacher",
      },
      1_350,
    ).state;
    assert.deepEqual(
      s.runs["run-g1"]?.activeDirectives.map((d) => d.id),
      ["dir-owner-1", "dir-owner-2", "rev-1", "t2-1", "t2-2"],
    );

    // Teacher Pass 4 with explicit empty directives: [] clears prior teacher directives while keeping owner/reviewer sticky
    s = reduce(
      s,
      {
        type: "advisor.completed",
        runId: "run-g1",
        role: "teacher",
        directives: [],
      },
      1_400,
    ).state;
    assert.deepEqual(
      s.runs["run-g1"]?.activeDirectives.map((d) => d.id),
      ["dir-owner-1", "dir-owner-2", "rev-1"],
    );

    // Explicit owner dismissal removes the dismissed owner directive via selectActiveDirectives
    s = reduce(
      s,
      {
        type: "run.config_updated",
        runId: "run-g1",
        patch: { dismissedDirectiveIds: ["dir-owner-2"] },
        actor: OWNER,
      },
      1_500,
    ).state;
    const finalRun = s.runs["run-g1"];
    assert.ok(finalRun);
    assert.deepEqual(
      selectActiveDirectives(finalRun, undefined, 1_500).map((d) => d.id),
      ["dir-owner-1", "rev-1"],
    );
  });

  it("replays multiple Teacher passes and sticky owner directives deterministically", () => {
    const stream: ReplayEntry[] = [
      {
        now: 1_000,
        event: {
          type: "run.created",
          runId: "run-rep",
          campaignId: "camp-rep",
          mode: "goal",
          config: baseGoalConfig(),
        },
      },
      {
        now: 1_100,
        event: {
          type: "run.directive_added",
          runId: "run-rep",
          directive: {
            id: "own-sticky",
            kind: "constraint",
            instruction: "Owner sticky rule",
            sourceRole: "owner",
          },
          actor: OWNER,
        },
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        now: 1_200 + idx * 100,
        event: {
          type: "advisor.completed" as const,
          runId: "run-rep",
          role: "teacher" as const,
          directives: [
            {
              id: `t-pass-${idx + 1}-a`,
              kind: "focus" as const,
              instruction: `Teacher pass ${idx + 1} guidance A`,
            },
            {
              id: `t-pass-${idx + 1}-b`,
              kind: "avoid" as const,
              instruction: `Teacher pass ${idx + 1} guidance B`,
            },
          ],
        },
      })),
    ];

    const r1 = replay(createInitialState(), stream);
    const r2 = replay(createInitialState(), stream);
    assert.equal(JSON.stringify(r1), JSON.stringify(r2));

    const finalDirs = r1.runs["run-rep"]?.activeDirectives ?? [];
    assert.deepEqual(
      finalDirs.map((d) => d.id),
      ["own-sticky", "t-pass-12-a", "t-pass-12-b"],
      "12 Teacher passes must leave only 1 sticky owner directive + pass 12's 2 teacher directives",
    );
  });
});
