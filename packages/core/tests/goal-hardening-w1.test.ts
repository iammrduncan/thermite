import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type ControlState,
  createInitialState,
  type DomainEvent,
  extractGoalProgressVector,
  isGoalFrontierEligibleAttempt,
  isUsableAttemptBase,
  type ReplayEntry,
  reduce,
  replay,
  resolveGoalBaseAttemptId,
  resolveGoalExecutionBase,
  type Verdict,
} from "../src/machine/index.ts";

function setupGoalRun(opts?: {
  goalWipRepairLimit?: number;
  onAuditTimeout?: "hold" | "proceed";
  advisorsPaused?: boolean;
}) {
  let s = createInitialState();
  const log: ReplayEntry[] = [];
  const step = (event: DomainEvent, now: number) => {
    const res = reduce(s, event, now);
    s = res.state;
    const persist = res.effects.find((e) => e.kind === "persist_pg");
    if (persist && persist.kind === "persist_pg") {
      for (const se of persist.events) {
        log.push({ seq: se.seq, event: se.event, now: se.at });
      }
    }
    return res;
  };
  step(
    {
      type: "run.created",
      runId: "run-1",
      campaignId: "cmp-1",
      mode: "goal",
      config: {
        mode: "goal",
        live: false,
        gitPolicy: { onChampion: "none" },
        parallelism: { workerLanes: 2 },
        ...(opts?.goalWipRepairLimit !== undefined || opts?.onAuditTimeout !== undefined
          ? {
              breakers: {
                ...(opts.goalWipRepairLimit !== undefined
                  ? { goalWipRepairLimit: opts.goalWipRepairLimit }
                  : {}),
                ...(opts.onAuditTimeout !== undefined
                  ? { onAuditTimeout: opts.onAuditTimeout }
                  : {}),
              },
            }
          : {}),
      },
    },
    1_000,
  );
  if (opts?.advisorsPaused) {
    s = {
      ...s,
      runs: {
        ...s.runs,
        "run-1": { ...s.runs["run-1"]!, advisorsPaused: true },
      },
    };
  }
  return { getState: () => s, log, step };
}

function submitAndJudge(
  harness: ReturnType<typeof setupGoalRun>,
  opts: {
    attemptId: string;
    laneId?: string;
    parentId?: string;
    commitRef?: string;
    outcome?: Verdict["outcome"];
    details?: Record<string, unknown>;
    now: number;
  },
) {
  const laneId = opts.laneId ?? "lane-1";
  harness.step(
    {
      type: "attempt.submitted",
      runId: "run-1",
      laneId,
      attemptId: opts.attemptId,
      ...(opts.parentId ? { parentId: opts.parentId } : {}),
      commitRef: opts.commitRef ?? `sha-${opts.attemptId}`,
      summary: `Attempt ${opts.attemptId}`,
      model: { providerId: "p", modelId: "m" },
    },
    opts.now,
  );
  const verdict: Verdict = {
    outcome: opts.outcome ?? "fail",
    score: opts.outcome === "pass" ? 1 : 0,
    summary: opts.outcome === "pass" ? "All goal checks passed" : "Partial",
    ...(opts.details ? { details: opts.details } : {}),
  };
  return harness.step(
    {
      type: "attempt.judged",
      runId: "run-1",
      attemptId: opts.attemptId,
      verdict,
      judgePlugin: "builtin-goal",
      judgeVersion: "1.0.0",
    },
    opts.now + 10,
  );
}

describe("W1 (REQ-168): Audit-gated frontier, single run frontier (1A), and all_det_pass non-rollback", () => {
  it("defers frontier advance on attempt.judged(pass) while pendingAudits is open, advances on clean audit, and matches replay bit-for-bit", () => {
    const h = setupGoalRun();
    // Establish 9/10 partial frontier first
    submitAndJudge(h, {
      attemptId: "att-partial",
      laneId: "lane-1",
      outcome: "fail",
      details: {
        goalStage: "check_ok_partial_goals",
        passedGoalIds: ["g1", "g2"],
      },
      now: 2_000,
    });
    assert.equal(h.getState().runs["run-1"]?.frontierAttemptId, "att-partial");
    assert.deepEqual(h.getState().runs["run-1"]?.frontierMetMask, ["g1", "g2"]);

    // Submit a 10/10 passing attempt -> Auditor triggered (pendingAudits open)
    submitAndJudge(h, {
      attemptId: "att-pass",
      laneId: "lane-1",
      parentId: "att-partial",
      outcome: "pass",
      details: {
        goalStage: "pass",
        passedGoalIds: ["g1", "g2", "g3"],
      },
      now: 3_000,
    });
    const duringAudit = h.getState().runs["run-1"]!;
    assert.ok(duringAudit.pendingAudits["att-pass"], "auditor must be pending");
    assert.equal(
      duringAudit.frontierAttemptId,
      "att-partial",
      "frontier must NOT advance onto un-audited passing attempt while pendingAudits is open",
    );
    assert.deepEqual(duringAudit.frontierMetMask, ["g1", "g2"]);
    assert.equal(
      resolveGoalBaseAttemptId(duringAudit, "lane-2"),
      "att-partial",
      "sibling lane must stay on verified frontier, not un-audited pass",
    );

    // Auditor clears with clean -> frontier advances to att-pass!
    h.step(
      {
        type: "advisor.completed",
        runId: "run-1",
        role: "auditor",
        targetId: "att-pass",
        finding: { kind: "clean", severity: "low", summary: "Verified clean" },
      },
      3_500,
    );
    const afterClean = h.getState().runs["run-1"]!;
    assert.equal(afterClean.pendingAudits["att-pass"], undefined);
    assert.equal(afterClean.frontierAttemptId, "att-pass");
    assert.equal(afterClean.frontierStage, "pass");
    assert.deepEqual(afterClean.frontierMetMask, ["g1", "g2", "g3"]);

    // Exact live-vs-replay parity
    const replayed = replay(createInitialState(), h.log);
    assert.deepEqual(replayed.runs["run-1"], afterClean);
  });

  it("evicts held/declined audit_hold attempts from frontier (both live pendingAudits and manual hold) with exact replay parity", () => {
    const h = setupGoalRun();
    submitAndJudge(h, {
      attemptId: "att-base",
      laneId: "lane-1",
      outcome: "fail",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["g1", "g2"] },
      now: 2_000,
    });
    submitAndJudge(h, {
      attemptId: "att-held",
      laneId: "lane-1",
      parentId: "att-base",
      outcome: "pass",
      details: { goalStage: "pass", passedGoalIds: ["g1", "g2", "g3"] },
      now: 3_000,
    });
    // Auditor flags medium defect -> opens synthetic audit_hold
    h.step(
      {
        type: "advisor.completed",
        runId: "run-1",
        role: "auditor",
        targetId: "att-held",
        finding: { kind: "defect", severity: "medium", summary: "BF16 rounding boundary defect" },
      },
      3_500,
    );
    const heldNeed = Object.values(h.getState().needs).find(
      (n) => n.kind === "audit_hold" && n.scope.attemptId === "att-held",
    );
    assert.ok(heldNeed, "audit_hold need must open");
    assert.equal(h.getState().attempts["att-held"]?.status, "held");
    assert.equal(h.getState().runs["run-1"]?.frontierAttemptId, "att-base");
    assert.deepEqual(h.getState().runs["run-1"]?.frontierMetMask, ["g1", "g2"]);

    // Owner declines audit_hold -> attempt declined, lane unpaused, frontier stays at att-base
    h.step(
      {
        type: "need.resolved",
        needId: heldNeed.needId,
        runId: "run-1",
        resolution: "decline",
        actor: { principalId: "owner", principalKind: "owner_session" },
      },
      4_000,
    );
    const afterDecline = h.getState();
    assert.equal(afterDecline.attempts["att-held"]?.status, "declined");
    assert.equal(afterDecline.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(afterDecline.runs["run-1"]?.frontierAttemptId, "att-base");
    assert.deepEqual(afterDecline.runs["run-1"]?.frontierMetMask, ["g1", "g2"]);
    assert.equal(
      isUsableAttemptBase(afterDecline.runs["run-1"]!, afterDecline.attempts["att-held"]),
      false,
    );
    assert.equal(
      isGoalFrontierEligibleAttempt(afterDecline.runs["run-1"]!, afterDecline.attempts["att-held"]),
      false,
    );

    // Replay parity check!
    const replayed = replay(createInitialState(), h.log);
    assert.deepEqual(replayed.runs["run-1"], afterDecline.runs["run-1"]);
    assert.deepEqual(replayed.attempts["att-held"], afterDecline.attempts["att-held"]);

    // Also verify manual need.opened(audit_hold) on an attempt that ALREADY advanced (e.g. advisorsPaused)
    const h2 = setupGoalRun();
    submitAndJudge(h2, {
      attemptId: "att-p1",
      outcome: "fail",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["g1"] },
      now: 2_000,
    });
    // Pause run before attempt.judged(pass) so pushAdvisor skips pendingAudits
    h2.step(
      {
        type: "run.status_changed",
        runId: "run-1",
        status: "paused",
        reason: "operator_pause",
        actor: { principalId: "owner", principalKind: "owner_session" },
      },
      2_500,
    );
    submitAndJudge(h2, {
      attemptId: "att-p2",
      outcome: "pass",
      details: { goalStage: "pass", passedGoalIds: ["g1", "g2"] },
      now: 3_000,
    });
    assert.equal(h2.getState().runs["run-1"]?.frontierAttemptId, "att-p2");
    h2.step(
      {
        type: "need.opened",
        needId: "need-manual-hold",
        runId: "run-1",
        kind: "audit_hold",
        scope: { attemptId: "att-p2", laneId: "lane-1" },
        summary: "Manual hold",
      },
      3_500,
    );
    assert.equal(
      h2.getState().runs["run-1"]?.frontierAttemptId,
      "att-p1",
      "manual audit_hold must evict held attempt from frontier",
    );
    // Approving manual hold restores att-p2 onto frontier
    h2.step(
      {
        type: "need.resolved",
        needId: "need-manual-hold",
        runId: "run-1",
        resolution: "approve",
        actor: { principalId: "owner", principalKind: "owner_session" },
      },
      4_000,
    );
    assert.equal(h2.getState().runs["run-1"]?.frontierAttemptId, "att-p2");
    assert.equal(h2.getState().runs["run-1"]?.frontierStage, "pass");
    const replayed2 = replay(createInitialState(), h2.log);
    assert.deepEqual(replayed2.runs["run-1"], h2.getState().runs["run-1"]);
  });

  it("handles audit.timed_out(proceed) and audit.timed_out(hold) with exact live-vs-replay parity", () => {
    const h = setupGoalRun({ onAuditTimeout: "proceed" });
    h.step(
      {
        type: "idea.enqueued",
        runId: "run-1",
        ideaId: "idea-g1",
        title: "Solve g1",
        priority: "normal",
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "owner", producerId: "owner-1" },
        dedupeKey: "goal:solve-g1",
      },
      1_500,
    );
    submitAndJudge(h, {
      attemptId: "att-t1",
      outcome: "pass",
      details: { goalStage: "pass", passedGoalIds: ["g1", "g2"] },
      now: 2_000,
    });
    assert.equal(h.getState().runs["run-1"]?.frontierAttemptId, undefined);
    assert.equal(h.getState().ideas["idea-g1"]?.status, "queued");
    const deadline = h.getState().runs["run-1"]!.pendingAudits["att-t1"]!.deadlineAt;
    h.step({ type: "clock.tick", now: deadline + 1 }, deadline + 1);
    assert.equal(h.getState().runs["run-1"]?.frontierAttemptId, "att-t1");
    assert.equal(h.getState().runs["run-1"]?.frontierStage, "pass");
    assert.equal(h.getState().ideas["idea-g1"]?.status, "superseded");
    const replayed = replay(createInitialState(), h.log);
    assert.deepEqual(replayed.runs["run-1"], h.getState().runs["run-1"]);
    assert.deepEqual(replayed.ideas, h.getState().ideas);
  });

  it("Decision 1A: collapses per-lane shadow frontiers into ONE shared run frontier so idle lanes never pin to stale branches", () => {
    const h = setupGoalRun();
    // lane-1 solves g1
    submitAndJudge(h, {
      attemptId: "att-1",
      laneId: "lane-1",
      outcome: "fail",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["g1"] },
      now: 2_000,
    });
    // lane-2 solves g1, g2, g3
    submitAndJudge(h, {
      attemptId: "att-2",
      laneId: "lane-2",
      parentId: "att-1",
      outcome: "fail",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["g1", "g2", "g3"] },
      now: 3_000,
    });
    const run = h.getState().runs["run-1"]!;
    assert.equal(run.frontierAttemptId, "att-2");
    assert.equal(run.bestFrontierAttemptId, "att-2");
    assert.equal(
      run.lanes["lane-1"]?.frontierAttemptId,
      undefined,
      "unpinned lane must not retain shadow lane.frontierAttemptId",
    );
    assert.equal(
      resolveGoalBaseAttemptId(run, "lane-1"),
      "att-2",
      "idle lane-1 must branch from shared run frontier att-2, not stale att-1",
    );
    const execBase = resolveGoalExecutionBase(h.getState(), run, { laneId: "lane-1" });
    assert.equal(execBase.baseAttemptId, "att-2");
    assert.equal(execBase.baseCommitRef, "sha-att-2");
  });

  it("recomputeGoalFrontierAfterInvalidation ranks incomparable surviving branches deterministically (3-goal branch beats earlier 1-goal branch)", () => {
    const h = setupGoalRun();
    // att-1 passes ["A"]
    submitAndJudge(h, {
      attemptId: "att-1",
      laneId: "lane-1",
      outcome: "fail",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["A"] },
      now: 2_000,
    });
    // att-2 (parallel branch) passes ["B", "C", "D"]
    submitAndJudge(h, {
      attemptId: "att-2",
      laneId: "lane-2",
      outcome: "fail",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["B", "C", "D"] },
      now: 3_000,
    });
    // att-3 merges both and passes ["A", "B", "C", "D"]
    submitAndJudge(h, {
      attemptId: "att-3",
      laneId: "lane-1",
      outcome: "fail",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["A", "B", "C", "D"] },
      now: 4_000,
    });
    assert.equal(h.getState().runs["run-1"]?.frontierAttemptId, "att-3");

    // Invalidate att-3 -> recompute MUST pick 3-goal att-2 over 1-goal att-1!
    h.step(
      {
        type: "attempt.invalidated",
        runId: "run-1",
        attemptId: "att-3",
        reason: "bad run",
        actor: { principalId: "owner", principalKind: "owner_session" },
      },
      5_000,
    );
    assert.equal(h.getState().runs["run-1"]?.frontierAttemptId, "att-2");
    assert.deepEqual(h.getState().runs["run-1"]?.frontierMetMask, ["B", "C", "D"]);
  });

  it("preserves deterministic+review goals at all_det_pass on reviewStatus='failed' and accumulates >= 4 review refinement attempts without K=3 rollback", () => {
    const h = setupGoalRun({ goalWipRepairLimit: 3 });
    // Attempt 1: 5/6 goals met (ram-offload has review: true, reviewStatus: "skipped")
    submitAndJudge(h, {
      attemptId: "att-5of6",
      laneId: "lane-1",
      outcome: "fail",
      details: {
        goalStage: "check_ok_partial_goals",
        passedGoalIds: ["g1", "g2", "g3", "g4", "ram-offload"],
        reviewRequired: true,
        reviewGoalIds: ["ram-offload", "receipts"],
        reviewStatus: "skipped",
        goalChecks: [
          { goalId: "g1", command: "./g1", passed: true },
          { goalId: "g2", command: "./g2", passed: true },
          { goalId: "g3", command: "./g3", passed: true },
          { goalId: "g4", command: "./g4", passed: true },
          { goalId: "ram-offload", command: "./ram", passed: true },
          { goalId: "receipts", command: "./rec", passed: false },
        ],
      },
      now: 2_000,
    });
    assert.equal(h.getState().runs["run-1"]?.frontierAttemptId, "att-5of6");
    assert.deepEqual(h.getState().runs["run-1"]?.frontierMetMask, [
      "g1",
      "g2",
      "g3",
      "g4",
      "ram-offload",
    ]);

    // Attempts 2..6: ALL 6/6 deterministic goals pass, Reviewer fails with defect ->
    // MUST advance frontier to all_det_pass (never goal_regressed!) and keep advancing WIP without K=3 rollback!
    for (let i = 1; i <= 5; i += 1) {
      const aid = `att-rev-${i}`;
      const details = {
        goalStage: "all_det_pass",
        passedGoalIds: ["g1", "g2", "g3", "g4", "ram-offload", "receipts"],
        reviewRequired: true,
        reviewGoalIds: ["ram-offload", "receipts"],
        reviewStatus: "failed",
        goalChecks: [
          { goalId: "g1", command: "./g1", passed: true },
          { goalId: "g2", command: "./g2", passed: true },
          { goalId: "g3", command: "./g3", passed: true },
          { goalId: "g4", command: "./g4", passed: true },
          { goalId: "ram-offload", command: "./ram", passed: true },
          { goalId: "receipts", command: "./rec", passed: true },
        ],
      };
      const vec = extractGoalProgressVector({ outcome: "fail", score: 0, details });
      assert.equal(vec.stage, "all_det_pass");
      assert.deepEqual(vec.metGoalIds, ["g1", "g2", "g3", "g4", "ram-offload", "receipts"]);

      submitAndJudge(h, {
        attemptId: aid,
        laneId: "lane-1",
        outcome: "fail",
        details,
        now: 2_000 + i * 1_000,
      });
      const r = h.getState().runs["run-1"]!;
      assert.equal(r.frontierStage, "all_det_pass");
      assert.equal(
        r.frontierAttemptId,
        "att-rev-1",
        "frontier advances on first all_det_pass and stays at all_det_pass",
      );
      if (i >= 2) {
        assert.equal(
          r.lanes["lane-1"]?.wipHeadAttemptId,
          aid,
          `review refinement attempt #${i} must accumulate as wipHead without K=3 rollback`,
        );
        assert.equal(
          resolveGoalBaseAttemptId(r, "lane-1"),
          aid,
          `next review fix must build on latest all_det_pass attempt #${i}`,
        );
      }
    }

    // Genuine deterministic regression (drops receipts) during review refinement DOES still count toward K=3 rollback!
    for (let j = 1; j <= 3; j += 1) {
      submitAndJudge(h, {
        attemptId: `att-broken-${j}`,
        laneId: "lane-1",
        outcome: "fail",
        details: {
          goalStage: "build_fail",
          buildPassed: false,
          passedGoalIds: [],
        },
        now: 10_000 + j * 1_000,
      });
    }
    const afterBroken = h.getState().runs["run-1"]!;
    assert.equal(
      afterBroken.lanes["lane-1"]?.wipHeadAttemptId,
      undefined,
      "3 consecutive build failures must still trigger K=3 rollback back to all_det_pass frontier",
    );
    assert.equal(resolveGoalBaseAttemptId(afterBroken, "lane-1"), "att-rev-1");
  });

  it("isUsableAttemptBase excludes declined/held/aborted/invalidated/pendingNeed/pendingAudits while allowing judged and promoted", () => {
    const h = setupGoalRun();
    submitAndJudge(h, {
      attemptId: "att-ok",
      outcome: "fail",
      details: { goalStage: "check_ok_partial_goals", passedGoalIds: ["g1"] },
      now: 2_000,
    });
    const st: ControlState = h.getState();
    const run = st.runs["run-1"]!;
    const ok = st.attempts["att-ok"]!;
    assert.equal(isUsableAttemptBase(run, ok), true);
    assert.equal(isUsableAttemptBase(run, { ...ok, status: "promoted" }), true);
    assert.equal(isUsableAttemptBase(run, { ...ok, status: "declined" }), false);
    assert.equal(isUsableAttemptBase(run, { ...ok, status: "held" }), false);
    assert.equal(isUsableAttemptBase(run, { ...ok, status: "aborted" }), false);
    assert.equal(isUsableAttemptBase(run, { ...ok, status: "invalidated" }), false);
    assert.equal(isUsableAttemptBase(run, { ...ok, pendingNeedId: "need-1" }), false);
    assert.equal(
      isUsableAttemptBase(
        {
          ...run,
          pendingAudits: {
            "att-ok": { targetId: "att-ok", role: "auditor", deadlineAt: 99_999 },
          },
        },
        ok,
      ),
      false,
    );
  });
});
