import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CORE_ACTIONS } from "../src/api/index.ts";
import {
  type ControlState,
  computeOscillationTeacherBackoffRounds,
  createInitialState,
  DEFAULT_RESEARCH_OSCILLATION_ESCALATION_CYCLES,
  type DomainEvent,
  type ReplayEntry,
  reduce,
  replay,
} from "../src/machine/index.ts";

const OWNER = { principalId: "owner", principalKind: "owner_session" as const };

function applyAndLog(
  state: ControlState,
  log: ReplayEntry[],
  ev: DomainEvent,
  now: number,
): { state: ControlState; effects: ReturnType<typeof reduce>["effects"] } {
  const res = reduce(state, ev, now);
  for (const ef of res.effects) {
    if (ef.kind === "persist_pg") {
      for (const st of ef.events) {
        log.push({ seq: st.seq, now: st.at, event: st.event });
      }
    }
  }
  return { state: res.state, effects: res.effects };
}

describe("REQ-173..176: Research wrap-up, live campaign sync, honest progress clock & oscillation escalation", () => {
  it("registers runs.wrap_up in CORE_ACTIONS with POST /runs/:runId/wrap-up, runs:write, and idempotency", () => {
    const def = CORE_ACTIONS.find((a) => a.name === "runs.wrap_up");
    assert.ok(def, "runs.wrap_up must be declared in CORE_ACTIONS");
    assert.equal(def.http.method, "POST");
    assert.equal(def.http.path, "/v1/runs/:runId/wrap-up");
    assert.equal(def.capability, "runs:write");
    assert.equal(def.idempotent, true);
  });

  it("syncs research.* clock & target edits via run.campaign_updated, preserves Judge grades, settles met questions, and fires no_progress_cooldown on tick with replay parity", () => {
    const log: ReplayEntry[] = [];
    let s = createInitialState();

    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.created",
        runId: "r-sync",
        campaignId: "c-sync",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
        campaignYaml: "name: r-sync\nmode: research\n",
        yamlSha256: "sha-0",
        judgeContractDigest: "dig-0",
        researchTargetGrade: "thorough",
        researchMinDurationMs: 60_000,
        researchQuestions: [
          { id: "q1", text: "Question 1", targetGrade: "thorough" },
          { id: "q2", text: "Question 2", targetGrade: "thorough" },
        ],
      },
      1_000,
    ));

    // Record a round and Judge grade solid on q1 (below thorough target)
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "research.round_recorded",
        runId: "r-sync",
        hypothesisId: "q1",
        decision: "support",
        certainty: "high",
        summary: "q1 initial findings",
      },
      10_000,
    ));
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "research.grade_updated",
        runId: "r-sync",
        questionId: "q1",
        grade: "solid",
        rationale: "Solid evidence on q1",
      },
      12_000,
    ));
    assert.equal(s.runs["r-sync"]?.hypotheses.q1?.status, "active");
    assert.equal(s.runs["r-sync"]?.researchProgressClock?.lastProgressAt, 12_000);
    assert.equal(s.runs["r-sync"]?.researchProgressClock?.noProgressCooldownMs, undefined);

    // 1. Mid-run edit adds no_progress_cooldown_ms (30s) and adjusts min_duration_ms (50s)
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.campaign_updated",
        runId: "r-sync",
        yaml: "name: r-sync\nmode: research\nresearch:\n  min_duration_ms: 50000\n  no_progress_cooldown_ms: 30000\n",
        yamlSha256: "sha-1",
        revision: 1,
        expectedRevision: 0,
        tier: "scope",
        changedFields: ["research.minDurationMs", "research.noProgressCooldownMs"],
        judgeContractDigest: "dig-0",
        researchMinDurationMs: 50_000,
        researchNoProgressCooldownMs: 30_000,
        actor: OWNER,
      },
      20_000,
    ));
    assert.equal(s.runs["r-sync"]?.researchProgressClock?.minDurationMs, 50_000);
    assert.equal(s.runs["r-sync"]?.researchProgressClock?.noProgressCooldownMs, 30_000);
    assert.equal(
      s.runs["r-sync"]?.researchProgressClock?.lastProgressAt,
      12_000,
      "updating cooldown must preserve lastProgressAt",
    );

    // 2. Lowering target_grade to solid preserves q1's earned solid grade & immediately settles q1
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.campaign_updated",
        runId: "r-sync",
        yaml: "name: r-sync\nmode: research\nresearch:\n  target_grade: solid\n",
        yamlSha256: "sha-2",
        revision: 2,
        expectedRevision: 1,
        tier: "judge",
        changedFields: ["research.targetGrade", "research.questions"],
        judgeContractDigest: "dig-1",
        researchTargetGrade: "solid",
        researchQuestions: [
          { id: "q1", text: "Question 1", targetGrade: "solid" },
          { id: "q2", text: "Question 2", targetGrade: "thorough" },
        ],
        actor: OWNER,
      },
      25_000,
    ));
    assert.equal(s.runs["r-sync"]?.researchTargetGrade, "solid");
    assert.equal(s.runs["r-sync"]?.researchQuestions?.[0]?.grade, "solid");
    assert.equal(s.runs["r-sync"]?.hypotheses.q1?.status, "settled");
    assert.equal(s.runs["r-sync"]?.researchQuestions?.[1]?.grade, "unanswered");

    // 3. Clearing no_progress_cooldown_ms via null removes it cleanly, then re-enabling fires wrap-up on tick
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.campaign_updated",
        runId: "r-sync",
        yaml: "name: r-sync\nmode: research\n",
        yamlSha256: "sha-3",
        revision: 3,
        expectedRevision: 2,
        tier: "scope",
        changedFields: ["research.noProgressCooldownMs"],
        judgeContractDigest: "dig-1",
        researchNoProgressCooldownMs: null,
        actor: OWNER,
      },
      30_000,
    ));
    assert.equal(s.runs["r-sync"]?.researchProgressClock?.noProgressCooldownMs, undefined);

    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.campaign_updated",
        runId: "r-sync",
        yaml: "name: r-sync\nmode: research\nresearch:\n  no_progress_cooldown_ms: 30000\n",
        yamlSha256: "sha-4",
        revision: 4,
        expectedRevision: 3,
        tier: "scope",
        changedFields: ["research.noProgressCooldownMs"],
        judgeContractDigest: "dig-1",
        researchNoProgressCooldownMs: 30_000,
        actor: OWNER,
      },
      55_000,
    ));

    // At t=56_000: activeElapsedMs = 55s >= 50s AND sinceProgress = 44s >= 30s -> emits wrap_up_requested!
    const tickRes = applyAndLog(s, log, { type: "clock.tick", now: 56_000 }, 56_000);
    s = tickRes.state;
    const wrapClock = s.runs["r-sync"]?.researchProgressClock;
    assert.equal(wrapClock?.wrapUpRequestedAt, 56_000);
    assert.equal(wrapClock?.wrapUpReason, "no_progress_cooldown");
    assert.equal(wrapClock?.wrapUpMode, "drain");

    // Exact replay parity
    const replayed = replay(createInitialState(), log);
    assert.deepEqual(replayed.runs["r-sync"], s.runs["r-sync"]);
  });

  it("REQ-174 (Decision 3A): prevents worker certainty oscillation from resetting lastProgressAt on graded runs and uses high-water certainty on unstructured runs", () => {
    // Part A: Graded Research run (researchQuestions present)
    let sGraded = reduce(
      createInitialState(),
      {
        type: "run.created",
        runId: "r-graded",
        campaignId: "c-graded",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
        researchQuestions: [{ id: "q1", text: "Does X beat Y?", targetGrade: "thorough" }],
        researchMinDurationMs: 10_000,
        researchNoProgressCooldownMs: 30_000,
      },
      1_000,
    ).state;

    // Worker alternates medium -> high -> medium -> high across 40 seconds without Judge grade gain
    const certSeq = ["medium", "high", "medium", "high"] as const;
    let t = 5_000;
    for (const [idx, certainty] of certSeq.entries()) {
      sGraded = reduce(
        sGraded,
        {
          type: "research.round_recorded",
          runId: "r-graded",
          hypothesisId: "q1",
          decision: idx % 2 === 0 ? "support" : "refute",
          certainty,
          summary: `bounce-${idx}`,
        },
        t,
      ).state;
      t += 10_000;
    }
    assert.equal(
      sGraded.runs["r-graded"]?.researchProgressClock?.lastProgressAt,
      1_000,
      "worker self-reported certainty must NEVER advance lastProgressAt on graded Research runs",
    );
    // Cooldown fires cleanly because Judge grade never improved
    const tickGraded = reduce(sGraded, { type: "clock.tick", now: 45_000 }, 45_000);
    assert.equal(
      tickGraded.state.runs["r-graded"]?.researchProgressClock?.wrapUpReason,
      "no_progress_cooldown",
    );

    // Judge grade improvement DOES advance lastProgressAt
    const sImproved = reduce(
      sGraded,
      {
        type: "research.grade_updated",
        runId: "r-graded",
        questionId: "q1",
        grade: "solid",
      },
      44_000,
    ).state;
    assert.equal(sImproved.runs["r-graded"]?.researchProgressClock?.lastProgressAt, 44_000);

    // Part B: Unstructured legacy Research run (no researchQuestions) -> strict high-water certainty
    let sLegacy = reduce(
      createInitialState(),
      {
        type: "run.created",
        runId: "r-legacy",
        campaignId: "c-legacy",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
        researchNoProgressCooldownMs: 30_000,
      },
      1_000,
    ).state;

    sLegacy = reduce(
      sLegacy,
      {
        type: "research.round_recorded",
        runId: "r-legacy",
        hypothesisId: "h1",
        decision: "support",
        certainty: "medium",
        summary: "r1",
      },
      5_000,
    ).state;
    assert.equal(sLegacy.runs["r-legacy"]?.researchProgressClock?.lastProgressAt, 5_000);

    sLegacy = reduce(
      sLegacy,
      {
        type: "research.round_recorded",
        runId: "r-legacy",
        hypothesisId: "h1",
        decision: "refute",
        certainty: "low",
        summary: "r2",
      },
      10_000,
    ).state;
    assert.equal(sLegacy.runs["r-legacy"]?.researchProgressClock?.lastProgressAt, 5_000);

    // Bouncing back from low -> medium MUST NOT reset lastProgressAt (medium was already reached)
    sLegacy = reduce(
      sLegacy,
      {
        type: "research.round_recorded",
        runId: "r-legacy",
        hypothesisId: "h1",
        decision: "support",
        certainty: "medium",
        summary: "r3",
      },
      15_000,
    ).state;
    assert.equal(
      sLegacy.runs["r-legacy"]?.researchProgressClock?.lastProgressAt,
      5_000,
      "bouncing back to previously achieved certainty must not reset lastProgressAt",
    );

    // Reaching strictly higher certainty (high > medium) DOES advance lastProgressAt
    sLegacy = reduce(
      sLegacy,
      {
        type: "research.round_recorded",
        runId: "r-legacy",
        hypothesisId: "h1",
        decision: "support",
        certainty: "high",
        summary: "r4",
      },
      20_000,
    ).state;
    assert.equal(sLegacy.runs["r-legacy"]?.researchProgressClock?.lastProgressAt, 20_000);
  });

  it("REQ-176 (Decision 2A): backs off oscillation Teacher triggers (3->6->12->24), opens non-blocking advisory Need at cycle 3 with replay parity, and clears on resume or target grade", () => {
    assert.equal(computeOscillationTeacherBackoffRounds(0), 0);
    assert.equal(computeOscillationTeacherBackoffRounds(1), 6);
    assert.equal(computeOscillationTeacherBackoffRounds(2), 12);
    assert.equal(computeOscillationTeacherBackoffRounds(3), 24);
    assert.equal(computeOscillationTeacherBackoffRounds(10), 24);

    const log: ReplayEntry[] = [];
    let s = createInitialState();
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.created",
        runId: "r-osc",
        campaignId: "c-osc",
        mode: "research",
        config: {
          mode: "research",
          live: false,
          gitPolicy: { onChampion: "none" },
          advisorCooldownMs: 0,
        },
        researchQuestions: [{ id: "q1", text: "Plateauing question", targetGrade: "verified" }],
      },
      1_000,
    ));

    const teacherTriggerRounds: number[] = [];
    let t = 2_000;
    for (let round = 1; round <= 21; round += 1) {
      const decision = round % 2 === 1 ? "support" : "refute";
      const res = applyAndLog(
        s,
        log,
        {
          type: "research.round_recorded",
          runId: "r-osc",
          hypothesisId: "q1",
          decision,
          certainty: "medium",
          summary: `round-${round}`,
        },
        t,
      );
      s = res.state;
      t += 100;
      const teacherTrig = res.effects.some(
        (ef) =>
          ef.kind === "trigger_advisor" &&
          ef.role === "teacher" &&
          ef.reason === "research_oscillation",
      );
      if (teacherTrig) {
        teacherTriggerRounds.push(round);
        // Complete teacher immediately so lease doesn't block subsequent cycles
        ({ state: s } = applyAndLog(
          s,
          log,
          {
            type: "advisor.completed",
            runId: "r-osc",
            role: "teacher",
            targetId: "q1",
          },
          t,
        ));
        t += 100;
      }
      if (round < 21) {
        assert.equal(
          Object.values(s.needs).filter((n) => n.kind === "research_oscillation").length,
          0,
          `no advisory Need before cycle ${DEFAULT_RESEARCH_OSCILLATION_ESCALATION_CYCLES} (round ${round})`,
        );
      }
    }

    assert.deepEqual(
      teacherTriggerRounds,
      [3, 9, 21],
      "oscillation Teacher triggers must follow 3 -> +6 (9) -> +12 (21) round backoff cadence",
    );
    const hyp = s.runs["r-osc"]?.hypotheses.q1;
    assert.equal(hyp?.status, "active", "advisory escalation must NEVER stall the hypothesis");
    assert.equal(hyp?.oscillationTeacherCycles, 3);
    assert.equal(hyp?.lastOscillationTeacherRound, 21);

    const oscNeeds = Object.values(s.needs).filter(
      (n) => n.runId === "r-osc" && n.kind === "research_oscillation" && n.status === "open",
    );
    assert.equal(oscNeeds.length, 1);
    assert.equal(oscNeeds[0]?.advisory, true);

    // Verify 100% live-vs-replay parity before resolving
    const replayed = replay(createInitialState(), log);
    assert.deepEqual(replayed.runs["r-osc"]?.hypotheses, s.runs["r-osc"]?.hypotheses);
    assert.deepEqual(replayed.needs, s.needs);

    // Resolving via "resume" resets cycle counters & keeps hypothesis active
    const needId = oscNeeds[0]?.needId ?? "";
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "need.resolved",
        needId,
        runId: "r-osc",
        resolution: "resume",
        actor: OWNER,
      },
      t + 500,
    ));
    assert.equal(s.runs["r-osc"]?.hypotheses.q1?.status, "active");
    assert.equal(s.runs["r-osc"]?.hypotheses.q1?.oscillationTeacherCycles, undefined);
    assert.equal(s.runs["r-osc"]?.hypotheses.q1?.lastOscillationTeacherRound, undefined);
    assert.equal(s.runs["r-osc"]?.hypotheses.q1?.resumedAtRound, 21);

    // Exact replay parity after resolution
    const replayedPost = replay(createInitialState(), log);
    assert.deepEqual(replayedPost.runs["r-osc"]?.hypotheses, s.runs["r-osc"]?.hypotheses);
    assert.deepEqual(replayedPost.needs, s.needs);
  });

  it("REQ-173: supports operator_requested wrap-up and drain -> immediate upgrade with deterministic replay", () => {
    const log: ReplayEntry[] = [];
    let s = createInitialState();
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.created",
        runId: "r-wrap",
        campaignId: "c-wrap",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
      },
      1_000,
    ));

    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "research.wrap_up_requested",
        runId: "r-wrap",
        reason: "operator_requested",
        activeElapsedMs: 12_000,
        mode: "drain",
        note: "finish active round",
        actor: OWNER,
      },
      13_000,
    ));
    assert.equal(s.runs["r-wrap"]?.researchProgressClock?.wrapUpRequestedAt, 13_000);
    assert.equal(s.runs["r-wrap"]?.researchProgressClock?.wrapUpReason, "operator_requested");
    assert.equal(s.runs["r-wrap"]?.researchProgressClock?.wrapUpMode, "drain");

    // Upgrade drain -> immediate preserves original wrapUpRequestedAt and wrapUpReason
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "research.wrap_up_requested",
        runId: "r-wrap",
        reason: "operator_requested",
        activeElapsedMs: 18_000,
        mode: "immediate",
        actor: OWNER,
      },
      19_000,
    ));
    assert.equal(s.runs["r-wrap"]?.researchProgressClock?.wrapUpRequestedAt, 13_000);
    assert.equal(s.runs["r-wrap"]?.researchProgressClock?.wrapUpReason, "operator_requested");
    assert.equal(s.runs["r-wrap"]?.researchProgressClock?.wrapUpMode, "immediate");

    const replayed = replay(createInitialState(), log);
    assert.deepEqual(
      replayed.runs["r-wrap"]?.researchProgressClock,
      s.runs["r-wrap"]?.researchProgressClock,
    );
  });

  it("reactivates settled research hypotheses when target_grade is raised or question text changes without re-opening manually dismissed hypotheses", () => {
    const log: ReplayEntry[] = [];
    let s = createInitialState();
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.created",
        runId: "r-reactivate",
        campaignId: "c-reactivate",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
        researchTargetGrade: "solid",
        researchQuestions: [
          { id: "q1", text: "Question one" },
          { id: "q2", text: "Question two" },
          { id: "q3", text: "Manually dismissed question" },
        ],
      },
      1_000,
    ));

    // Seed hypotheses via rounds
    for (const qid of ["q1", "q2", "q3"]) {
      ({ state: s } = applyAndLog(
        s,
        log,
        {
          type: "research.round_recorded",
          runId: "r-reactivate",
          hypothesisId: qid,
          decision: "support",
          certainty: "medium",
          summary: `seed ${qid}`,
        },
        1_500,
      ));
    }

    // Grade q1 and q2 as solid (meets target -> settled); dismiss q3 manually via oscillation need while still tentative
    for (const qid of ["q1", "q2"]) {
      ({ state: s } = applyAndLog(
        s,
        log,
        {
          type: "research.grade_updated",
          runId: "r-reactivate",
          questionId: qid,
          grade: "solid",
        },
        2_000,
      ));
    }
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "research.grade_updated",
        runId: "r-reactivate",
        questionId: "q3",
        grade: "minimal",
      },
      2_100,
    ));
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "need.opened",
        needId: "need-osc-q3",
        runId: "r-reactivate",
        kind: "research_oscillation",
        scope: { hypothesisId: "q3" },
        summary: "Oscillating q3",
        advisory: true,
      },
      2_200,
    ));
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "need.resolved",
        needId: "need-osc-q3",
        runId: "r-reactivate",
        resolution: "dismiss",
        actor: OWNER,
      },
      2_300,
    ));

    assert.equal(s.runs["r-reactivate"]?.hypotheses.q1?.status, "settled");
    assert.equal(s.runs["r-reactivate"]?.hypotheses.q2?.status, "settled");
    assert.equal(s.runs["r-reactivate"]?.hypotheses.q3?.status, "settled");

    // 1. Raise global target_grade to verified -> q1 & q2 (previously met) reactivate; manually dismissed q3 stays settled.
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.campaign_updated",
        runId: "r-reactivate",
        yaml: "name: r\nmode: research\n",
        yamlSha256: "sha-1",
        judgeContractDigest: "digest-1",
        tier: "scope",
        changedFields: ["target_grade"],
        actor: OWNER,
        researchTargetGrade: "verified",
      },
      3_000,
    ));
    assert.equal(s.runs["r-reactivate"]?.hypotheses.q1?.status, "active");
    assert.equal(s.runs["r-reactivate"]?.hypotheses.q2?.status, "active");
    assert.equal(s.runs["r-reactivate"]?.hypotheses.q3?.status, "settled");

    // Re-settle q2 at verified, then rewrite q2's text -> grade resets to unanswered and hypothesis reactivates.
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "research.grade_updated",
        runId: "r-reactivate",
        questionId: "q2",
        grade: "verified",
      },
      3_500,
    ));
    assert.equal(s.runs["r-reactivate"]?.hypotheses.q2?.status, "settled");

    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.campaign_updated",
        runId: "r-reactivate",
        yaml: "name: r\nmode: research\n",
        yamlSha256: "sha-2",
        judgeContractDigest: "digest-1",
        tier: "scope",
        changedFields: ["questions"],
        actor: OWNER,
        researchQuestions: [
          { id: "q1", text: "Question one" },
          { id: "q2", text: "Question two rewritten" },
          { id: "q3", text: "Manually dismissed question" },
        ],
      },
      4_000,
    ));
    assert.equal(
      s.runs["r-reactivate"]?.researchQuestions?.find((q) => q.id === "q2")?.grade,
      "unanswered",
    );
    assert.equal(s.runs["r-reactivate"]?.hypotheses.q2?.status, "active");
    assert.equal(s.runs["r-reactivate"]?.hypotheses.q3?.status, "settled");

    const replayed = replay(createInitialState(), log);
    assert.deepEqual(replayed.runs["r-reactivate"]?.hypotheses, s.runs["r-reactivate"]?.hypotheses);
  });

  it("clears wrapUpRequestedAt, wrapUpReason, and wrapUpMode when approving a proposed research question", () => {
    const log: ReplayEntry[] = [];
    let s = createInitialState();
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "run.created",
        runId: "r-prop-clear",
        campaignId: "c-prop-clear",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
        researchQuestions: [{ id: "q1", text: "Original question" }],
      },
      1_000,
    ));

    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "research.wrap_up_requested",
        runId: "r-prop-clear",
        reason: "operator_requested",
        activeElapsedMs: 5_000,
        mode: "drain",
        actor: OWNER,
      },
      6_000,
    ));
    assert.equal(s.runs["r-prop-clear"]?.researchProgressClock?.wrapUpRequestedAt, 6_000);
    assert.equal(s.runs["r-prop-clear"]?.researchProgressClock?.wrapUpReason, "operator_requested");
    assert.equal(s.runs["r-prop-clear"]?.researchProgressClock?.wrapUpMode, "drain");

    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "need.opened",
        needId: "need-prop-q2",
        runId: "r-prop-clear",
        kind: "research_question_proposal",
        scope: {},
        summary: "Propose follow-up question",
        questionProposal: { id: "q2", text: "New follow-up question" },
      },
      7_000,
    ));
    ({ state: s } = applyAndLog(
      s,
      log,
      {
        type: "need.resolved",
        needId: "need-prop-q2",
        runId: "r-prop-clear",
        resolution: "approve",
        actor: OWNER,
      },
      8_000,
    ));

    const clock = s.runs["r-prop-clear"]?.researchProgressClock;
    assert.equal(clock?.wrapUpRequestedAt, undefined);
    assert.equal(clock?.wrapUpReason, undefined);
    assert.equal(clock?.wrapUpMode, undefined);
    assert.equal(clock?.lastProgressAt, 8_000);

    const replayed = replay(createInitialState(), log);
    assert.deepEqual(
      replayed.runs["r-prop-clear"]?.researchProgressClock,
      s.runs["r-prop-clear"]?.researchProgressClock,
    );
  });
});
