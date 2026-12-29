import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { selectNextGoalForLane } from "../src/campaign/goal-select.ts";
import {
  createInitialState,
  type DomainEvent,
  type ReplayEntry,
  reduce,
  replay,
  selectNextIdea,
} from "../src/machine/index.ts";

function setupGoalRun() {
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
      runId: "run-w2",
      campaignId: "cmp-w2",
      mode: "goal",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
    },
    1_000,
  );
  return { getState: () => s, log, step };
}

describe("W2 Core (REQ-169): selectNextGoalForLane, wip_shelved stagnation, idea backoff, and auto-supersede", () => {
  it("selectNextGoalForLane schedules mid-DAG deterministic+review goals without deadlocking, defers only empty-run review goals, and stays active at all_det_pass", () => {
    const goals = [
      { id: "g1", run: "./g1", review: true },
      { id: "g2", run: "./g2", review: false, dependsOn: ["g1"] },
      { id: "rev-only", run: "", review: true },
    ];
    // Step 1: g1 has a deterministic command -> MUST schedule immediately (no deadlock with g2!)
    const sel1 = selectNextGoalForLane({
      goals,
      metGoalIds: [],
      laneId: "lane-1",
      activeLaneGoals: {},
      reviewCleared: false,
    });
    assert.equal(sel1?.goalId, "g1");

    // Step 2: g1 passed deterministically -> g2 unlocks (and rev-only still deferred until g2 passes)
    const sel2 = selectNextGoalForLane({
      goals,
      metGoalIds: ["g1"],
      laneId: "lane-1",
      activeLaneGoals: {},
      reviewCleared: false,
    });
    assert.equal(sel2?.goalId, "g2");

    // Step 3: g1 and g2 both passed deterministically -> rev-only & g1 available for review refinement
    const sel3 = selectNextGoalForLane({
      goals,
      metGoalIds: ["g1", "g2"],
      laneId: "lane-1",
      activeLaneGoals: {},
      reviewCleared: false,
    });
    assert.ok(sel3 && (sel3.goalId === "g1" || sel3.goalId === "rev-only"));

    // Step 4: all deterministic+review goals (no empty-run goal) at all_det_pass (reviewCleared: false)
    const detRevGoals = [
      { id: "short", run: "./short" },
      { id: "ram", run: "./ram", review: true },
      { id: "receipts", run: "./receipts", review: true, dependsOn: ["short", "ram"] },
    ];
    const selRefine = selectNextGoalForLane({
      goals: detRevGoals,
      metGoalIds: ["short", "ram", "receipts"],
      laneId: "lane-1",
      activeLaneGoals: {},
      reviewCleared: false,
    });
    assert.ok(
      selRefine && (selRefine.goalId === "ram" || selRefine.goalId === "receipts"),
      "all_det_pass with reviewCleared=false must still select a review:true goal for refinement",
    );

    // Step 5: once reviewCleared=true (frontierStage === "pass"), returns null
    const selDone = selectNextGoalForLane({
      goals: detRevGoals,
      metGoalIds: ["short", "ram", "receipts"],
      laneId: "lane-1",
      activeLaneGoals: {},
      reviewCleared: true,
    });
    assert.equal(selDone, null);
  });

  it("lane.wip_shelved keeps incrementing noSubmitTurns on worker discard_wip and triggers stagnation Teacher at turn 4, resetting only on clearActiveGoal", () => {
    const h = setupGoalRun();
    let teacherTriggered = false;
    for (let i = 1; i <= 4; i += 1) {
      const res = h.step(
        {
          type: "lane.wip_shelved",
          runId: "run-w2",
          laneId: "lane-1",
          shelved: {
            seq: i,
            ref: `refs/thermite/runs/run-w2/shelved/lane-1/${i}`,
            reason: `discard #${i}`,
            at: 2_000 + i * 100,
          },
          clearActiveIdea: true,
        },
        2_000 + i * 100,
      );
      if (res.effects.some((ef) => ef.kind === "trigger_advisor" && ef.role === "teacher")) {
        teacherTriggered = true;
      }
    }
    assert.equal(h.getState().runs["run-w2"]?.lanes["lane-1"]?.noSubmitTurns, 4);
    assert.equal(
      teacherTriggered,
      true,
      "4 consecutive discard_wip turns must trigger stagnation Teacher",
    );

    // Frontier-superseded auto-shelve (clearActiveGoal: true) DOES reset noSubmitTurns to 0
    h.step(
      {
        type: "lane.wip_shelved",
        runId: "run-w2",
        laneId: "lane-1",
        shelved: {
          seq: 5,
          ref: "refs/thermite/runs/run-w2/shelved/lane-1/5",
          reason: "Goal already met on frontier",
          at: 3_000,
        },
        clearActiveGoal: true,
      },
      3_000,
    );
    assert.equal(h.getState().runs["run-w2"]?.lanes["lane-1"]?.noSubmitTurns, 0);
  });

  it("selectNextIdea backs off released ideas on the releasing lane (lastReleasedByLaneId + releaseRetries) so fresh ideas run first", () => {
    const h = setupGoalRun();
    h.step(
      {
        type: "idea.enqueued",
        runId: "run-w2",
        ideaId: "idea-1",
        title: "First idea",
        priority: "normal",
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "teacher", producerId: "teacher" },
      },
      2_000,
    );
    h.step(
      {
        type: "idea.enqueued",
        runId: "run-w2",
        ideaId: "idea-2",
        title: "Second idea",
        priority: "normal",
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "teacher", producerId: "teacher" },
      },
      2_100,
    );
    h.step({ type: "idea.claimed", runId: "run-w2", laneId: "lane-1", ideaId: "idea-1" }, 2_200);
    h.step(
      {
        type: "idea.released",
        runId: "run-w2",
        ideaId: "idea-1",
        reason: "discard_wip: dead end",
        infra: false,
      },
      2_300,
    );
    const st = h.getState();
    assert.equal(st.ideas["idea-1"]?.lastReleasedByLaneId, "lane-1");
    assert.equal(st.ideas["idea-1"]?.releaseRetries, 1);

    // lane-1 MUST pick untouched idea-2 before retrying idea-1!
    const pickLane1 = selectNextIdea(st, "run-w2", "lane-1", 2_400);
    assert.equal(pickLane1?.ideaId, "idea-2");
    // Even if idea-2 also has 1 release retry from lane-2, lane-1 picks idea-2 (sameLaneRetry=0) over idea-1 (sameLaneRetry=1)!
    h.step({ type: "idea.claimed", runId: "run-w2", laneId: "lane-2", ideaId: "idea-2" }, 2_500);
    h.step(
      {
        type: "idea.released",
        runId: "run-w2",
        ideaId: "idea-2",
        reason: "discard_wip: lane-2 pivot",
        infra: false,
      },
      2_600,
    );
    const pickLane1Again = selectNextIdea(h.getState(), "run-w2", "lane-1", 2_700);
    assert.equal(pickLane1Again?.ideaId, "idea-2");
  });

  it("auto-supersedes queued Goal ideas when targetGoalIds become fully met on frontier advance (with replay parity) without killing unreviewed review:true ideas", () => {
    const h = setupGoalRun();
    h.step(
      {
        type: "idea.enqueued",
        runId: "run-w2",
        ideaId: "idea-det",
        title: "Fix g1",
        priority: "normal",
        payload: { mode: "goal", targetGoalIds: ["g1"] },
        provenance: { producerKind: "teacher", producerId: "teacher" },
      },
      2_000,
    );
    h.step(
      {
        type: "idea.enqueued",
        runId: "run-w2",
        ideaId: "idea-rev",
        title: "Fix reviewer defect on ram",
        priority: "high",
        payload: { mode: "goal", targetGoalIds: ["ram"] },
        provenance: { producerKind: "teacher", producerId: "teacher" },
      },
      2_050,
    );
    h.step(
      {
        type: "attempt.submitted",
        runId: "run-w2",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "sha-1",
        summary: "pass g1 and ram det",
        model: { providerId: "p", modelId: "m" },
      },
      2_100,
    );
    h.step(
      {
        type: "attempt.judged",
        runId: "run-w2",
        attemptId: "att-1",
        judgePlugin: "builtin-goal",
        judgeVersion: "1.0.0",
        verdict: {
          outcome: "fail",
          score: 0,
          summary: "partial",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["g1", "ram"],
            reviewRequired: true,
            reviewGoalIds: ["ram"],
            reviewStatus: "skipped",
            goalChecks: [
              { goalId: "g1", command: "./g1", passed: true },
              { goalId: "ram", command: "./ram", passed: true },
            ],
          },
        },
      },
      2_200,
    );
    assert.equal(h.getState().ideas["idea-det"]?.status, "superseded");
    assert.equal(h.getState().ideas["idea-det"]?.dismissedReason, "target_goals_met_on_frontier");
    assert.equal(
      h.getState().ideas["idea-rev"]?.status,
      "queued",
      "idea targeting an unreviewed review:true goal must NOT be prematurely superseded before review passes",
    );

    const replayed = replay(createInitialState(), h.log);
    assert.deepEqual(replayed.ideas, h.getState().ideas);
  });
});
