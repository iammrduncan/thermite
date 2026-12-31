import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CORE_ACTIONS,
  GoalProgressSchema,
  LaneLastPreviewSchema,
  LaneShelvedWipSchema,
  NeedBlockerDetailSchema,
  RunParallelismConfigSchema,
} from "../src/api/actions.ts";
import { eventToSubject, JETSTREAM_STREAMS } from "../src/bus/index.ts";
import {
  applyCampaignManifestPatch,
  canonicalizeJudgeContract,
  classifyCampaignDiff,
  parseCampaignYaml,
  patchCampaignYamlTopLevel,
  renderCampaignYaml,
  selectNextGoalForLane,
  shouldSkipBuildOrCheckByWatchPaths,
} from "../src/campaign/index.ts";
import {
  type BlockerCategory,
  type ControlState,
  computeRelativeDeltaPct,
  createInitialState,
  DOMAIN_EVENT_TYPES,
  type DomainEvent,
  type Effect,
  evaluateLaneStagnationBreaker,
  hasOpenNeed,
  type LaneLastPreview,
  type LaneShelvedWip,
  type NeedBlockerDetail,
  type ReplayEntry,
  type RunConfig,
  reduce,
  replay,
  resolveAttemptIdPrefix,
  resolveSubmissionGate,
  workerBaselineCacheKey,
} from "../src/machine/index.ts";
import type { ActorRef } from "../src/policy/index.ts";

const OWNER: ActorRef = { principalId: "owner-1", principalKind: "owner_session" };

function baseConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    mode: "goal",
    live: false,
    gitPolicy: { onChampion: "none" },
    ...overrides,
  };
}

function makeHarness(initial?: ControlState) {
  let state = initial ?? createInitialState();
  const persistedLog: ReplayEntry[] = [];
  const step = (event: DomainEvent, now: number): readonly Effect[] => {
    const res = reduce(state, event, now);
    state = res.state;
    for (const ef of res.effects) {
      if (ef.kind === "persist_pg") {
        for (const st of ef.events) {
          persistedLog.push({ seq: st.seq, event: st.event, now: st.at });
        }
      }
    }
    return res.effects;
  };
  return {
    get state() {
      return state;
    },
    get log() {
      return persistedLog;
    },
    step,
  };
}

function seedRun(mode: "goal" | "hill_climb" = "goal", configOverrides: Partial<RunConfig> = {}) {
  const h = makeHarness();
  h.step(
    {
      type: "run.created",
      runId: "run-1",
      campaignId: "camp-1",
      mode,
      config: baseConfig({ mode, ...configOverrides }),
    },
    1_000,
  );
  return h;
}

describe("Worker-Verified Submission Core (M1-M3)", () => {
  it("registers the 4 additive domain events while keeping CORE_ACTIONS at 88", () => {
    assert.equal(DOMAIN_EVENT_TYPES.length, 57);
    for (const evType of [
      "lane.goal_assigned",
      "lane.wip_updated",
      "lane.wip_shelved",
      "run.worker_baseline_recorded",
    ] as const) {
      assert.equal(DOMAIN_EVENT_TYPES.includes(evType), true, `missing ${evType}`);
    }
    assert.equal(CORE_ACTIONS.length, 98);

    // All 4 new domain events route to O(runs) EVENTS stream subjects cleanly
    const subjectCases: readonly [DomainEvent, string][] = [
      [
        { type: "lane.goal_assigned", runId: "r1", laneId: "lane-1", goalId: "g1" },
        "t.run.r1.ev.lane_goal_assigned",
      ],
      [
        { type: "lane.wip_updated", runId: "r1", laneId: "lane-1", workingPhase: "working" },
        "t.run.r1.ev.lane_wip_updated",
      ],
      [
        {
          type: "lane.wip_shelved",
          runId: "r1",
          laneId: "lane-1",
          shelved: { seq: 1, ref: "shelved/lane-1/1", reason: "dead-end", at: 1000 },
        },
        "t.run.r1.ev.lane_wip_shelved",
      ],
      [
        {
          type: "run.worker_baseline_recorded",
          runId: "r1",
          judgeEpoch: 1,
          championCommitRef: "abc",
          machineId: "m1",
          deviceIds: ["cuda-1"],
          primary: 42,
        },
        "t.run.r1.ev.run_worker_baseline_recorded",
      ],
    ];
    for (const [ev, expected] of subjectCases) {
      const subject = eventToSubject(ev);
      assert.equal(subject, expected);
      assert.equal(JETSTREAM_STREAMS.EVENTS.subjects.includes("t.run.*.ev.*"), true);
      assert.match(subject ?? "", /^t\.run\.[^.]+\.ev\.[^.]+$/);
    }
  });

  it("resolveAttemptIdPrefix resolves exact, unique >=6 prefix, ambiguous, <6 non-exact, and run-scoped not_found", () => {
    const h = seedRun("hill_climb");
    for (const [runId, attemptId] of [
      ["run-1", "att_abcdef1111"],
      ["run-1", "att_abcdef2222"],
      ["run-1", "att_999999aaaa"],
      ["run-1", "a1"],
    ] as const) {
      h.step(
        {
          type: "attempt.submitted",
          runId,
          laneId: "lane-1",
          attemptId,
          commitRef: `sha-${attemptId}`,
          summary: `summary ${attemptId}`,
        },
        2_000,
      );
    }
    // Second run with overlapping prefix must stay isolated
    h.step(
      {
        type: "run.created",
        runId: "run-2",
        campaignId: "camp-2",
        mode: "hill_climb",
        config: baseConfig({ mode: "hill_climb" }),
      },
      2_100,
    );
    h.step(
      {
        type: "attempt.submitted",
        runId: "run-2",
        laneId: "lane-1",
        attemptId: "att_999999bbbb",
        commitRef: "sha-other",
        summary: "other run",
      },
      2_200,
    );

    // Exact match works even for short IDs
    const exactShort = resolveAttemptIdPrefix(h.state, "run-1", "a1");
    assert.equal(exactShort.kind, "found");
    if (exactShort.kind === "found") assert.equal(exactShort.attempt.attemptId, "a1");

    // Exact full match
    const exactFull = resolveAttemptIdPrefix(h.state, "run-1", "att_abcdef1111");
    assert.equal(exactFull.kind, "found");
    if (exactFull.kind === "found") assert.equal(exactFull.attempt.attemptId, "att_abcdef1111");

    // Unique prefix (>= 6 chars) scoped to run-1 (ignores run-2's att_999999bbbb)
    const uniquePfx = resolveAttemptIdPrefix(h.state, "run-1", "att_999999");
    assert.equal(uniquePfx.kind, "found");
    if (uniquePfx.kind === "found") assert.equal(uniquePfx.attempt.attemptId, "att_999999aaaa");

    // Ambiguous prefix (>= 6 chars)
    const ambig = resolveAttemptIdPrefix(h.state, "run-1", "att_abcdef");
    assert.equal(ambig.kind, "ambiguous");
    if (ambig.kind === "ambiguous") {
      assert.deepEqual(ambig.matches, ["att_abcdef1111", "att_abcdef2222"]);
    }

    // < 6 chars non-exact prefix rejected as not_found
    const tooShort = resolveAttemptIdPrefix(h.state, "run-1", "att_9");
    assert.equal(tooShort.kind, "not_found");

    // Unknown ID or wrong run
    assert.equal(resolveAttemptIdPrefix(h.state, "run-1", "att_missing_123").kind, "not_found");
    assert.equal(resolveAttemptIdPrefix(h.state, "run-2", "att_abcdef1111").kind, "not_found");
  });

  it("computes deterministic workerBaselineCacheKey, direction-signed relativeDeltaPct, and resolveSubmissionGate", () => {
    const k1 = workerBaselineCacheKey({
      judgeEpoch: 2,
      championCommitRef: "abc1234",
      machineId: "m-gpu-1",
      deviceIds: ["cuda-2", "cuda-1"],
    });
    const k2 = workerBaselineCacheKey({
      judgeEpoch: 2,
      championCommitRef: "abc1234",
      machineId: "m-gpu-1",
      deviceIds: ["cuda-1", "cuda-2"],
      caseName: "default",
    });
    assert.equal(k1, "2:abc1234:m-gpu-1:cuda-1,cuda-2:default");
    assert.equal(k1, k2);

    const kNamed = workerBaselineCacheKey({
      judgeEpoch: 2,
      championCommitRef: "abc1234",
      machineId: "m-gpu-1",
      deviceIds: ["cuda-1"],
      caseName: "fp8_large",
    });
    assert.equal(kNamed, "2:abc1234:m-gpu-1:cuda-1:fp8_large");

    // min direction: lower is better (> 0 improvement, < 0 regression)
    const minImprove = computeRelativeDeltaPct(41.2, 37.8, "min");
    assert.ok(minImprove !== undefined && minImprove > 8.2 && minImprove < 8.3);
    const minRegress = computeRelativeDeltaPct(41.2, 44.9, "min");
    assert.ok(minRegress !== undefined && minRegress < -8.9 && minRegress > -9.1);

    // max direction: higher is better
    assert.equal(computeRelativeDeltaPct(100, 115, "max"), 15);
    assert.equal(computeRelativeDeltaPct(100, 88, "max"), -12);
    assert.equal(computeRelativeDeltaPct(50, 50, "min"), 0);
    assert.equal(computeRelativeDeltaPct(0, 0, "max"), 0);
    assert.equal(computeRelativeDeltaPct(Number.NaN, 10, "min"), undefined);

    // resolveSubmissionGate
    const defaultRun = seedRun("hill_climb").state.runs["run-1"];
    assert.equal(
      resolveSubmissionGate(defaultRun, {
        hasWorkerPreviewDevice: true,
        enableWorkerPreview: true,
      }),
      "verified_preview",
    );
    assert.equal(
      resolveSubmissionGate(defaultRun, {
        hasWorkerPreviewDevice: false,
        enableWorkerPreview: true,
      }),
      "explicit_only",
    );
    assert.equal(
      resolveSubmissionGate(defaultRun, {
        hasWorkerPreviewDevice: true,
        enableWorkerPreview: false,
      }),
      "explicit_only",
    );
    const explicitRun = seedRun("hill_climb", {
      parallelism: { submissionGate: "explicit_only" },
    }).state.runs["run-1"];
    assert.equal(
      resolveSubmissionGate(explicitRun, {
        hasWorkerPreviewDevice: true,
        enableWorkerPreview: true,
      }),
      "explicit_only",
    );
  });

  it("reduces lane.goal_assigned, lane.wip_updated, lane.wip_shelved (ring <= 3), and attempt.submitted cleanly with replay parity", () => {
    const h = seedRun("goal");

    h.step(
      {
        type: "lane.goal_assigned",
        runId: "run-1",
        laneId: "lane-1",
        goalId: "smoke-short",
        competing: false,
      },
      1_100,
    );
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.activeGoalId, "smoke-short");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.activeGoalCompeting, false);

    // First failing preview sets errorHash & streak = 1
    const failPreview1: LaneLastPreview = {
      treeHash: "tree-aaa",
      commitRef: "wip-1",
      outcome: "invalid",
      buildPassed: true,
      checkPassed: true,
      targetGoalId: "smoke-short",
      failedGoalIds: ["smoke-short"],
      errorHash: "err-hash-1",
      at: 1_200,
    };
    h.step(
      {
        type: "lane.wip_updated",
        runId: "run-1",
        laneId: "lane-1",
        workingPhase: "working",
        workerDeviceLabel: "cuda-1",
        judgeDeviceLabel: "cuda-0",
        wipRef: "refs/thermite/runs/run-1/draft/lane-1",
        wipCommitRef: "wip-1",
        wipTreeHash: "tree-aaa",
        wipBaseCommitRef: "base-0",
        wipBaseAttemptId: "att-0",
        wipSummary: "First WIP",
        incrementWipTurns: true,
        incrementNoSubmitTurns: true,
        lastPreview: failPreview1,
      },
      1_200,
    );
    let lane = h.state.runs["run-1"]?.lanes["lane-1"];
    assert.equal(lane?.workingPhase, "working");
    assert.equal(lane?.wipTurns, 1);
    assert.equal(lane?.noSubmitTurns, 1);
    assert.equal(lane?.identicalPreviewErrorHash, "err-hash-1");
    assert.equal(lane?.identicalPreviewErrorStreak, 1);

    // Same errorHash increments streak -> 2
    h.step(
      {
        type: "lane.wip_updated",
        runId: "run-1",
        laneId: "lane-1",
        lastPreview: { ...failPreview1, treeHash: "tree-aab", at: 1_300 },
      },
      1_300,
    );
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.identicalPreviewErrorStreak, 2);

    // Different errorHash resets streak back to 1
    h.step(
      {
        type: "lane.wip_updated",
        runId: "run-1",
        laneId: "lane-1",
        lastPreview: { ...failPreview1, treeHash: "tree-aac", errorHash: "err-hash-2", at: 1_400 },
      },
      1_400,
    );
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.identicalPreviewErrorHash, "err-hash-2");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.identicalPreviewErrorStreak, 1);

    // Passing preview resets identicalPreviewErrorStreak to 0 and clears errorHash
    h.step(
      {
        type: "lane.wip_updated",
        runId: "run-1",
        laneId: "lane-1",
        workingPhase: "ready",
        wipTreeHash: "tree-pass",
        lastPreview: {
          treeHash: "tree-pass",
          commitRef: "wip-pass",
          outcome: "ok",
          buildPassed: true,
          checkPassed: true,
          targetGoalId: "smoke-short",
          passedGoalIds: ["smoke-short"],
          at: 1_500,
        },
      },
      1_500,
    );
    lane = h.state.runs["run-1"]?.lanes["lane-1"];
    assert.equal(lane?.workingPhase, "ready");
    assert.equal(lane?.identicalPreviewErrorStreak, 0);
    assert.equal(lane?.identicalPreviewErrorHash, undefined);

    // Shelving 4 times keeps shelvedCount = 4 and recentShelved bounded to last 3
    for (let seq = 1; seq <= 4; seq += 1) {
      const shelved: LaneShelvedWip = {
        seq,
        ref: `refs/thermite/runs/run-1/shelved/lane-1/${seq}`,
        reason: `dead-end #${seq}`,
        at: 1_600 + seq * 10,
      };
      h.step(
        { type: "lane.wip_shelved", runId: "run-1", laneId: "lane-1", shelved },
        1_600 + seq * 10,
      );
    }
    lane = h.state.runs["run-1"]?.lanes["lane-1"];
    assert.equal(lane?.shelvedCount, 4);
    assert.deepEqual(
      lane?.recentShelved?.map((x) => x.seq),
      [2, 3, 4],
    );
    assert.equal(lane?.workingPhase, "idle");
    assert.equal(lane?.wipRef, undefined);
    assert.equal(lane?.wipCommitRef, undefined);
    assert.equal(lane?.wipTreeHash, undefined);
    assert.equal(lane?.lastPreview, undefined);
    // Worker-initiated discard_wip preserves/increments noSubmitTurns so stagnation detection stays active (REQ-169)
    assert.equal(lane?.noSubmitTurns, 5);
    assert.equal(lane?.identicalPreviewErrorStreak, 0);

    // WIP followed by attempt.submitted clears wip* and sets awaiting_verdict (default policy)
    h.step(
      {
        type: "lane.wip_updated",
        runId: "run-1",
        laneId: "lane-1",
        wipRef: "refs/thermite/runs/run-1/draft/lane-1",
        wipCommitRef: "wip-sub",
        wipTreeHash: "tree-sub",
        incrementNoSubmitTurns: true,
        workingPhase: "ready",
      },
      1_700,
    );
    h.step(
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "commit-1",
        summary: "Verified submit",
      },
      1_800,
    );
    lane = h.state.runs["run-1"]?.lanes["lane-1"];
    assert.equal(lane?.workingPhase, "awaiting_verdict");
    assert.equal(lane?.wipRef, undefined);
    assert.equal(lane?.wipTreeHash, undefined);
    assert.equal(lane?.lastPreview, undefined);
    assert.equal(lane?.noSubmitTurns, 0);
    assert.equal(lane?.identicalPreviewErrorStreak, 0);

    // Async continue sets workingPhase = "idle" on attempt.submitted
    h.step(
      {
        type: "run.config_updated",
        runId: "run-1",
        patch: { parallelism: { laneSubmitPolicy: "async_continue" } },
        actor: OWNER,
      },
      1_850,
    );
    h.step(
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-2",
        commitRef: "commit-2",
        summary: "Async submit",
      },
      1_900,
    );
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "idle");

    // Replay parity
    const replayed = replay(createInitialState(), h.log);
    assert.deepEqual(replayed, h.state);
  });

  it("tracks run.worker_baseline_recorded with LRU <= 16 and clears on champion promotion and Tier 3 epoch bump", () => {
    const h = seedRun("hill_climb");

    // Insert 18 distinct baselines -> LRU evicts oldest 2, keeping 16
    for (let i = 1; i <= 18; i += 1) {
      h.step(
        {
          type: "run.worker_baseline_recorded",
          runId: "run-1",
          judgeEpoch: 1,
          championCommitRef: "champ-0",
          machineId: `m-${i}`,
          deviceIds: ["cuda-1"],
          primary: 40 + i,
        },
        2_000 + i * 10,
      );
    }
    const baselines = h.state.runs["run-1"]?.workerBaselines ?? {};
    assert.equal(Object.keys(baselines).length, 16);
    assert.equal(
      baselines[
        workerBaselineCacheKey({
          judgeEpoch: 1,
          championCommitRef: "champ-0",
          machineId: "m-1",
          deviceIds: ["cuda-1"],
        })
      ],
      undefined,
    );
    assert.equal(
      baselines[
        workerBaselineCacheKey({
          judgeEpoch: 1,
          championCommitRef: "champ-0",
          machineId: "m-18",
          deviceIds: ["cuda-1"],
        })
      ]?.primary,
      58,
    );

    // Champion promotion clears workerBaselines
    h.step(
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-win",
        commitRef: "champ-1",
        summary: "faster kernel",
      },
      3_000,
    );
    h.step(
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-win",
        verdict: { outcome: "improve", metricDelta: 10 },
        judgePlugin: "judge-hc",
        judgeVersion: "1.0.0",
      },
      3_100,
    );
    h.step(
      {
        type: "advisor.completed",
        runId: "run-1",
        role: "auditor",
        targetId: "att-win",
        finding: { kind: "clean", summary: "ok" },
      },
      3_150,
    );
    h.step(
      {
        type: "attempt.promoted",
        runId: "run-1",
        attemptId: "att-win",
        commitRef: "champ-1",
        metricDelta: 10,
        actor: OWNER,
      },
      3_200,
    );
    assert.equal(h.state.runs["run-1"]?.workerBaselines, undefined);

    // Record baseline again then bump epoch via Tier 3 run.campaign_updated -> clears workerBaselines
    h.step(
      {
        type: "run.worker_baseline_recorded",
        runId: "run-1",
        judgeEpoch: 1,
        championCommitRef: "champ-1",
        machineId: "m-1",
        deviceIds: ["cuda-1"],
        primary: 35.0,
      },
      3_300,
    );
    assert.equal(Object.keys(h.state.runs["run-1"]?.workerBaselines ?? {}).length, 1);

    h.step(
      {
        type: "run.campaign_updated",
        runId: "run-1",
        yaml: "name: test\nmode: hill_climb\nrun: ./bench2\n",
        yamlSha256: "sha256:abc",
        tier: "judge",
        changedFields: ["run"],
        judgeContractDigest: "sha256:def",
        actor: OWNER,
      },
      3_400,
    );
    assert.equal(h.state.runs["run-1"]?.judgeEpoch, 2);
    assert.equal(h.state.runs["run-1"]?.workerBaselines, undefined);

    const replayed = replay(createInitialState(), h.log);
    assert.deepEqual(replayed, h.state);
  });

  it("deduplicates worker_blocked Needs on { laneId, goalId }, tracks blockedGoalIds by category, and handles resume vs redirect", () => {
    const h = seedRun("goal");
    h.step(
      {
        type: "lane.goal_assigned",
        runId: "run-1",
        laneId: "lane-1",
        goalId: "smoke-short",
      },
      1_100,
    );
    h.step(
      {
        type: "lane.wip_updated",
        runId: "run-1",
        laneId: "lane-1",
        noSubmitTurns: 3,
        previewErrorHash: "err-a",
      },
      1_150,
    );

    const blocker: NeedBlockerDetail = {
      category: "missing_asset",
      laneId: "lane-1",
      goalId: "smoke-short",
      deviceLabel: "gpu-box-1 › cuda-1",
      evidence: "FileNotFoundError: /models/tokenizer/tokenizer.json",
      judgeJobsWasted: 0,
      alternateGoalIds: ["throughput-medium"],
    };
    h.step(
      {
        type: "need.opened",
        runId: "run-1",
        needId: "need-blk-1",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "smoke-short" },
        summary: "Missing tokenizer asset",
        blocker,
      },
      1_200,
    );

    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "blocked");
    assert.deepEqual(h.state.runs["run-1"]?.blockedGoalIds, ["smoke-short"]);
    assert.equal(
      hasOpenNeed(h.state, "run-1", "worker_blocked", { laneId: "lane-1", goalId: "smoke-short" }),
      true,
    );
    assert.equal(
      hasOpenNeed(h.state, "run-1", "worker_blocked", { laneId: "lane-1", goalId: "other-goal" }),
      false,
    );

    // Duplicate { laneId, goalId } need.opened is deduplicated (no-op)
    const dupEffects = h.step(
      {
        type: "need.opened",
        runId: "run-1",
        needId: "need-blk-dup",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "smoke-short" },
        summary: "Duplicate blocker",
        blocker,
      },
      1_250,
    );
    assert.equal(dupEffects.length, 0);
    assert.equal(h.state.needs["need-blk-dup"], undefined);

    // Toolchain/other category on another goal does NOT add to run.blockedGoalIds
    const otherCat: BlockerCategory = "toolchain_error";
    h.step(
      {
        type: "need.opened",
        runId: "run-1",
        needId: "need-blk-2",
        kind: "worker_blocked",
        scope: { laneId: "lane-2", goalId: "build-sm90" },
        summary: "Compiler OOM",
        blocker: {
          category: otherCat,
          laneId: "lane-2",
          goalId: "build-sm90",
          evidence: "nvcc OOM",
          judgeJobsWasted: 0,
        },
      },
      1_300,
    );
    assert.deepEqual(h.state.runs["run-1"]?.blockedGoalIds, ["smoke-short"]);

    // Resolve need-blk-1 with redirect ("override") -> clears activeGoalId, resets streaks, keeps smoke-short in blockedGoalIds
    h.step(
      {
        type: "need.resolved",
        needId: "need-blk-1",
        runId: "run-1",
        resolution: "override",
        note: "Work on throughput-medium instead",
        actor: OWNER,
      },
      1_400,
    );
    let lane1 = h.state.runs["run-1"]?.lanes["lane-1"];
    assert.equal(lane1?.status, "active");
    assert.equal(lane1?.workingPhase, "idle");
    assert.equal(lane1?.activeGoalId, undefined);
    assert.equal(lane1?.noSubmitTurns, 0);
    assert.equal(lane1?.identicalPreviewErrorStreak, 0);
    assert.deepEqual(h.state.runs["run-1"]?.blockedGoalIds, ["smoke-short"]);

    // Re-open blocker on smoke-short and resolve with "resume" -> removes smoke-short from blockedGoalIds, keeps activeGoalId
    h.step(
      {
        type: "lane.goal_assigned",
        runId: "run-1",
        laneId: "lane-1",
        goalId: "smoke-short",
      },
      1_450,
    );
    h.step(
      {
        type: "need.opened",
        runId: "run-1",
        needId: "need-blk-3",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "smoke-short" },
        summary: "Missing asset again",
        blocker,
      },
      1_500,
    );
    h.step(
      {
        type: "need.resolved",
        needId: "need-blk-3",
        runId: "run-1",
        resolution: "resume",
        actor: OWNER,
      },
      1_600,
    );
    lane1 = h.state.runs["run-1"]?.lanes["lane-1"];
    assert.equal(lane1?.status, "active");
    assert.equal(lane1?.workingPhase, "idle");
    assert.equal(lane1?.activeGoalId, "smoke-short");
    assert.equal(h.state.runs["run-1"]?.blockedGoalIds, undefined);

    const replayed = replay(createInitialState(), h.log);
    assert.deepEqual(replayed, h.state);
  });

  it("supports atomic idea.enqueued claimForLaneId, lane.activeIdeaId tracking, and goal-completion-bound IdeaState", () => {
    // Part A: Hill-Climb atomic claimForLaneId + activeIdeaId lifecycle
    const hc = seedRun("hill_climb");
    hc.step(
      {
        type: "idea.enqueued",
        runId: "run-1",
        ideaId: "idea-hc-1",
        title: "Swizzle shared memory bank layout",
        priority: "normal",
        claimForLaneId: "lane-1",
        payload: { mode: "hill_climb", hypothesis: "Eliminate 4-way bank conflicts" },
        provenance: { producerKind: "worker", producerId: "lane-1" },
      },
      1_100,
    );
    const hcIdea = hc.state.ideas["idea-hc-1"];
    assert.equal(hcIdea?.status, "claimed");
    assert.equal(hcIdea?.claimedByLaneId, "lane-1");
    assert.equal(typeof hcIdea?.claimToken, "number");
    assert.equal(hc.state.runs["run-1"]?.lanes["lane-1"]?.activeIdeaId, "idea-hc-1");

    // Releasing idea clears lane.activeIdeaId
    hc.step(
      {
        type: "idea.released",
        runId: "run-1",
        ideaId: "idea-hc-1",
        claimToken: hcIdea?.claimToken,
        reason: "discard_wip",
      },
      1_200,
    );
    assert.equal(hc.state.runs["run-1"]?.lanes["lane-1"]?.activeIdeaId, undefined);

    // Claiming queued idea sets activeIdeaId; dismissing clears it
    hc.step({ type: "idea.claimed", runId: "run-1", ideaId: "idea-hc-1", laneId: "lane-1" }, 1_300);
    assert.equal(hc.state.runs["run-1"]?.lanes["lane-1"]?.activeIdeaId, "idea-hc-1");
    hc.step(
      { type: "idea.dismissed", runId: "run-1", ideaId: "idea-hc-1", reason: "dead end" },
      1_400,
    );
    assert.equal(hc.state.runs["run-1"]?.lanes["lane-1"]?.activeIdeaId, undefined);
    assert.deepEqual(replay(createInitialState(), hc.log), hc.state);

    // Part B: Goal-completion-bound IdeaState
    const g = seedRun("goal");
    g.step(
      {
        type: "idea.enqueued",
        runId: "run-1",
        ideaId: "idea-goal-1",
        title: "Fix smoke-short warp barrier",
        priority: "high",
        claimForLaneId: "lane-1",
        payload: { mode: "goal", targetGoalIds: ["smoke-short"] },
        provenance: { producerKind: "teacher", producerId: "teacher-1" },
      },
      2_000,
    );
    const goalClaimToken = g.state.ideas["idea-goal-1"]?.claimToken;
    assert.equal(g.state.runs["run-1"]?.lanes["lane-1"]?.activeIdeaId, "idea-goal-1");

    // Submit attempt and judge as FAIL with smoke-short unmet -> idea MUST stay claimed!
    g.step(
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-g1",
        commitRef: "sha-g1",
        summary: "Partial barrier fix",
        ideaId: "idea-goal-1",
        ideaClaimToken: goalClaimToken,
        targetGoalIds: ["smoke-short"],
      },
      2_100,
    );
    g.step(
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-g1",
        verdict: {
          outcome: "fail",
          details: { buildPassed: true, checkPassed: true, passedGoalIds: ["build-sm90"] },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      2_200,
    );
    assert.equal(g.state.ideas["idea-goal-1"]?.status, "claimed");
    assert.equal(g.state.runs["run-1"]?.lanes["lane-1"]?.activeIdeaId, "idea-goal-1");

    // Second attempt satisfies smoke-short (even if overall run still has other unmet goals) -> idea completes!
    g.step(
      {
        type: "attempt.submitted",
        runId: "run-1",
        laneId: "lane-1",
        attemptId: "att-g2",
        commitRef: "sha-g2",
        summary: "Complete barrier fix",
        ideaId: "idea-goal-1",
        ideaClaimToken: goalClaimToken,
        targetGoalIds: ["smoke-short"],
      },
      2_300,
    );
    g.step(
      {
        type: "attempt.judged",
        runId: "run-1",
        attemptId: "att-g2",
        verdict: {
          outcome: "fail",
          details: {
            buildPassed: true,
            checkPassed: true,
            passedGoalIds: ["build-sm90", "smoke-short"],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      2_400,
    );
    assert.equal(g.state.ideas["idea-goal-1"]?.status, "completed");
    assert.equal(g.state.ideas["idea-goal-1"]?.completedAttemptId, "att-g2");
    assert.equal(g.state.runs["run-1"]?.lanes["lane-1"]?.activeIdeaId, undefined);
    assert.deepEqual(replay(createInitialState(), g.log), g.state);
  });

  it("evaluates Sans-I/O stagnation breaker: non-blocking periodic Teacher by default, opt-in lane-only pause via goalStallLimit/identicalBuildLimit", () => {
    const hDef = seedRun("goal");
    const runDef = hDef.state.runs["run-1"];
    assert.ok(runDef);

    // Pure function checks under default config (0 hidden pause caps)
    assert.equal(
      evaluateLaneStagnationBreaker(
        { laneId: "lane-1", status: "active", identicalInvalidStreak: 0, noSubmitTurns: 3 },
        runDef,
      ).stage,
      "none",
    );
    const s1Turns = evaluateLaneStagnationBreaker(
      { laneId: "lane-1", status: "active", identicalInvalidStreak: 0, noSubmitTurns: 4 },
      runDef,
    );
    assert.equal(s1Turns.stage, "teacher");
    if (s1Turns.stage === "teacher") {
      assert.equal(s1Turns.reason, "lane_stagnation");
      assert.equal(s1Turns.trigger, "no_submit_turns");
    }

    const s1Err = evaluateLaneStagnationBreaker(
      {
        laneId: "lane-1",
        status: "active",
        identicalInvalidStreak: 0,
        identicalPreviewErrorStreak: 3,
      },
      runDef,
    );
    assert.equal(s1Err.stage, "teacher");
    if (s1Err.stage === "teacher") assert.equal(s1Err.trigger, "identical_preview_error");

    // Default config at turn 8 and streak 6 triggers periodic Teacher (NEVER pauses lane)
    assert.equal(
      evaluateLaneStagnationBreaker(
        { laneId: "lane-1", status: "active", identicalInvalidStreak: 0, noSubmitTurns: 8 },
        runDef,
      ).stage,
      "teacher",
    );
    assert.equal(
      evaluateLaneStagnationBreaker(
        {
          laneId: "lane-1",
          status: "active",
          identicalInvalidStreak: 0,
          identicalPreviewErrorStreak: 6,
        },
        runDef,
      ).stage,
      "teacher",
    );

    // Explicit opt-in config (goalStallLimit: 8, identicalBuildLimit: 6) enables Stage 2 lane-only pause
    const h = seedRun("goal", { goalStallLimit: 8, identicalBuildLimit: 6 });
    const run0 = h.state.runs["run-1"];
    assert.ok(run0);

    const s2Turns = evaluateLaneStagnationBreaker(
      {
        laneId: "lane-1",
        status: "active",
        identicalInvalidStreak: 0,
        activeGoalId: "smoke-short",
        noSubmitTurns: 8,
      },
      run0,
    );
    assert.equal(s2Turns.stage, "block_lane");
    if (s2Turns.stage === "block_lane") {
      assert.deepEqual(s2Turns.scope, { laneId: "lane-1", goalId: "smoke-short" });
      assert.equal(s2Turns.blocker.judgeJobsWasted, 0);
    }

    const s2Err = evaluateLaneStagnationBreaker(
      {
        laneId: "lane-1",
        status: "active",
        identicalInvalidStreak: 0,
        identicalPreviewErrorStreak: 6,
      },
      run0,
    );
    assert.equal(s2Err.stage, "block_lane");

    // End-to-end reducer test: sibling lane-2 stays active while lane-1 hits Stage 1 then Stage 2
    h.step(
      { type: "lane.goal_assigned", runId: "run-1", laneId: "lane-1", goalId: "smoke-short" },
      1_100,
    );
    h.step(
      { type: "lane.goal_assigned", runId: "run-1", laneId: "lane-2", goalId: "context-long" },
      1_110,
    );
    let teacherTriggeredAt4 = false;
    for (let turn = 1; turn <= 8; turn += 1) {
      const efs = h.step(
        {
          type: "lane.wip_updated",
          runId: "run-1",
          laneId: "lane-1",
          incrementNoSubmitTurns: true,
        },
        1_200 + turn * 100,
      );
      if (turn === 4) {
        teacherTriggeredAt4 = efs.some(
          (ef) =>
            ef.kind === "trigger_advisor" &&
            ef.role === "teacher" &&
            ef.reason === "lane_stagnation",
        );
      }
    }
    assert.equal(
      teacherTriggeredAt4,
      true,
      "Stage 1 must trigger Teacher lane_stagnation at turn 4",
    );
    assert.equal(h.state.runs["run-1"]?.status, "running", "Stage 2 must NOT pause whole run");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "blocked");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-2"]?.status, "active");
    const openWorkerBlocked = Object.values(h.state.needs).filter(
      (n) => n.kind === "worker_blocked" && n.status === "open",
    );
    assert.equal(openWorkerBlocked.length, 1);
    assert.deepEqual(openWorkerBlocked[0]?.scope, { laneId: "lane-1", goalId: "smoke-short" });

    // Resolving resets counters & resumes lane-1
    const blockedNeed = openWorkerBlocked[0];
    assert.ok(blockedNeed);
    h.step(
      {
        type: "need.resolved",
        needId: blockedNeed.needId,
        runId: "run-1",
        resolution: "resume",
        actor: OWNER,
      },
      3_000,
    );
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.noSubmitTurns, 0);
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.identicalPreviewErrorStreak, 0);
    assert.deepEqual(replay(createInitialState(), h.log), h.state);
  });

  it("validates GoalS.dependsOn DAG in parseCampaignYaml and classifies dependsOn & build/check watch paths as Tier 3", () => {
    const validYaml = `name: dag-campaign
mode: goal
build: make build
check: make test
build_watch_paths:
  - src/**
  - CMakeLists.txt
check_watch_paths:
  - src/**
  - tests/**
goals:
  - id: build-ok
    run: ./verify_build
  - id: smoke
    depends_on: [build-ok]
    run: ./run_smoke
  - id: perf
    depends_on: [smoke]
    run: ./run_perf
  - id: hidden-check
    depends_on: [smoke]
    hidden: true
    run: ./run_hidden
`;
    const ok = parseCampaignYaml(validYaml, { strict: true });
    assert.equal(ok.valid, true, ok.errors.join("; "));
    assert.deepEqual(ok.manifest?.goals?.[1]?.dependsOn, ["build-ok"]);
    assert.deepEqual(ok.manifest?.buildWatchPaths, ["src/**", "CMakeLists.txt"]);
    assert.deepEqual(ok.manifest?.checkWatchPaths, ["src/**", "tests/**"]);

    // Cycle detection reports exact cycle path
    const cycleYaml = `name: cycle-camp
mode: goal
goals:
  - id: a
    depends_on: [b]
    run: ./a
  - id: b
    depends_on: [c]
    run: ./b
  - id: c
    depends_on: [a]
    run: ./c
`;
    const cyc = parseCampaignYaml(cycleYaml);
    assert.equal(cyc.valid, false);
    assert.ok(
      cyc.errors.some((e) => e.includes("a -> b -> c -> a")),
      `expected exact cycle path, got: ${cyc.errors.join("; ")}`,
    );

    // Self-dependency rejected
    const selfDep = parseCampaignYaml(`name: self-dep
mode: goal
goals:
  - id: a
    depends_on: [a]
    run: ./a
`);
    assert.equal(selfDep.valid, false);
    assert.ok(selfDep.errors.some((e) => /itself|self/i.test(e)));

    // Unknown dependency rejected
    const unknownDep = parseCampaignYaml(`name: unknown-dep
mode: goal
goals:
  - id: a
    depends_on: [nonexistent]
    run: ./a
`);
    assert.equal(unknownDep.valid, false);
    assert.ok(unknownDep.errors.some((e) => e.includes("nonexistent")));

    // Public goal depending on hidden goal rejected
    const pubHidden = parseCampaignYaml(`name: pub-hidden
mode: goal
goals:
  - id: secret
    hidden: true
    run: ./secret
  - id: pub
    depends_on: [secret]
    run: ./pub
`);
    assert.equal(pubHidden.valid, false);
    assert.ok(pubHidden.errors.some((e) => /hidden/i.test(e)));

    // Invalid watch path rejected
    const badWatch = parseCampaignYaml(`name: bad-watch
mode: goal
build_watch_paths:
  - ../escape
goals:
  - id: a
    run: ./a
`);
    assert.equal(badWatch.valid, false);

    // Tier 3 diff + judge digest + patch round-trip for buildWatchPaths, checkWatchPaths, dependsOn
    assert.ok(ok.manifest);
    const patchedWatch = applyCampaignManifestPatch(ok.manifest, {
      buildWatchPaths: ["kernels/**"],
      checkWatchPaths: ["kernels/**", "tests/**"],
    });
    const diffWatch = classifyCampaignDiff(ok.manifest, patchedWatch, { attemptsCount: 1 });
    assert.equal(diffWatch.tier, "judge");
    assert.equal(diffWatch.epochBumped, true);
    assert.ok(diffWatch.judgeFields.includes("buildWatchPaths"));
    assert.ok(diffWatch.judgeFields.includes("checkWatchPaths"));
    assert.notEqual(
      canonicalizeJudgeContract(ok.manifest),
      canonicalizeJudgeContract(patchedWatch),
    );

    const renderedYaml = renderCampaignYaml(patchedWatch);
    const reparsed = parseCampaignYaml(renderedYaml);
    assert.equal(reparsed.valid, true, reparsed.errors.join("; "));
    assert.deepEqual(reparsed.manifest?.buildWatchPaths, ["kernels/**"]);
    assert.deepEqual(reparsed.manifest?.checkWatchPaths, ["kernels/**", "tests/**"]);

    const patchedTop = patchCampaignYamlTopLevel(
      validYaml,
      ["buildWatchPaths", "checkWatchPaths"],
      patchedWatch,
    );
    const reparsedTop = parseCampaignYaml(patchedTop);
    assert.equal(reparsedTop.valid, true, reparsedTop.errors.join("; "));
    assert.deepEqual(reparsedTop.manifest?.buildWatchPaths, ["kernels/**"]);

    // Changing dependsOn on goals is Tier 3
    const patchedDeps = applyCampaignManifestPatch(ok.manifest, {
      goals: [
        { id: "build-ok", run: "./verify_build" },
        { id: "smoke", run: "./run_smoke" },
        { id: "perf", dependsOn: ["build-ok", "smoke"], run: "./run_perf" },
        { id: "hidden-check", dependsOn: ["smoke"], hidden: true, run: "./run_hidden" },
      ],
    });
    const diffDeps = classifyCampaignDiff(ok.manifest, patchedDeps, { attemptsCount: 1 });
    assert.equal(diffDeps.tier, "judge");
    assert.ok(diffDeps.judgeFields.includes("goals"));
    assert.notEqual(canonicalizeJudgeContract(ok.manifest), canonicalizeJudgeContract(patchedDeps));
  });

  it("selectNextGoalForLane enforces DAG deps, distinct lanes, competing fallback, review deferral, and blockedGoalIds", () => {
    const goals = [
      { id: "build-sm90" },
      { id: "smoke-short", dependsOn: ["build-sm90"] },
      { id: "throughput-medium", dependsOn: ["smoke-short"] },
      { id: "context-long", dependsOn: ["smoke-short"] },
      { id: "hidden-check", hidden: true },
      { id: "receipts-audit", dependsOn: ["throughput-medium", "context-long"], review: true },
    ] as const;

    // 1. Only build-sm90 is ready initially (deps withheld, hidden excluded, review deferred)
    assert.deepEqual(
      selectNextGoalForLane({ goals, metGoalIds: [], laneId: "lane-1", activeLaneGoals: {} }),
      { goalId: "build-sm90", competing: false, readyGoalIds: ["build-sm90"] },
    );

    // 2. Lane 2 falls back to competing=true when all eligible goals are claimed
    assert.deepEqual(
      selectNextGoalForLane({
        goals,
        metGoalIds: [],
        laneId: "lane-2",
        activeLaneGoals: { "lane-1": "build-sm90" },
      }),
      { goalId: "build-sm90", competing: true, readyGoalIds: ["build-sm90"] },
    );

    // 3. Once build-sm90 + smoke-short are met, parallel lanes get distinct unclaimed goals
    const met2 = ["build-sm90", "smoke-short"];
    assert.deepEqual(
      selectNextGoalForLane({ goals, metGoalIds: met2, laneId: "lane-1", activeLaneGoals: {} }),
      {
        goalId: "throughput-medium",
        competing: false,
        readyGoalIds: ["throughput-medium", "context-long"],
      },
    );
    assert.deepEqual(
      selectNextGoalForLane({
        goals,
        metGoalIds: met2,
        laneId: "lane-2",
        activeLaneGoals: { "lane-1": "throughput-medium" },
      }),
      {
        goalId: "context-long",
        competing: false,
        readyGoalIds: ["throughput-medium", "context-long"],
      },
    );

    // 4. preferredGoalIds picks unclaimed preferred goal first
    assert.deepEqual(
      selectNextGoalForLane({
        goals,
        metGoalIds: met2,
        laneId: "lane-1",
        activeLaneGoals: {},
        preferredGoalIds: ["context-long"],
      }),
      {
        goalId: "context-long",
        competing: false,
        readyGoalIds: ["throughput-medium", "context-long"],
      },
    );

    // 5. blockedGoalIds skips blocked goals
    assert.deepEqual(
      selectNextGoalForLane({
        goals,
        metGoalIds: met2,
        laneId: "lane-1",
        activeLaneGoals: {},
        blockedGoalIds: ["throughput-medium"],
      }),
      {
        goalId: "context-long",
        competing: false,
        readyGoalIds: ["context-long"],
      },
    );

    // 6. review: true goal deferred until ALL deterministic public goals pass (even if review had no dependsOn)
    const reviewNoDeps = [{ id: "g1" }, { id: "g2" }, { id: "rev", review: true }] as const;
    assert.deepEqual(
      selectNextGoalForLane({
        goals: reviewNoDeps,
        metGoalIds: ["g1"],
        laneId: "lane-1",
        activeLaneGoals: {},
      }),
      { goalId: "g2", competing: false, readyGoalIds: ["g2"] },
    );
    assert.deepEqual(
      selectNextGoalForLane({
        goals: reviewNoDeps,
        metGoalIds: ["g1", "g2"],
        laneId: "lane-1",
        activeLaneGoals: {},
      }),
      { goalId: "rev", competing: false, readyGoalIds: ["rev"] },
    );

    // 7. All public goals met -> null (hidden-check never assigned to worker)
    assert.equal(
      selectNextGoalForLane({
        goals,
        metGoalIds: [
          "build-sm90",
          "smoke-short",
          "throughput-medium",
          "context-long",
          "receipts-audit",
        ],
        laneId: "lane-1",
        activeLaneGoals: {},
      }),
      null,
    );
  });

  it("shouldSkipBuildOrCheckByWatchPaths guarantees cleanRoom=false, omitted=false, disjoint=true, match=false", () => {
    // Disjoint changed files + verified base + non-clean-room -> skip (true)
    assert.equal(
      shouldSkipBuildOrCheckByWatchPaths({
        watchPaths: ["src/**", "CMakeLists.txt"],
        changedFiles: ["docs/notes.md", "scripts/plot.py"],
        baseStepPassed: true,
        cleanRoom: false,
      }),
      true,
    );
    // Clean-room promotion ALWAYS runs (false) even when files are disjoint
    assert.equal(
      shouldSkipBuildOrCheckByWatchPaths({
        watchPaths: ["src/**"],
        changedFiles: ["docs/notes.md"],
        baseStepPassed: true,
        cleanRoom: true,
      }),
      false,
    );
    // Omitted or empty watchPaths ALWAYS runs (false)
    assert.equal(
      shouldSkipBuildOrCheckByWatchPaths({
        watchPaths: undefined,
        changedFiles: ["docs/notes.md"],
        baseStepPassed: true,
        cleanRoom: false,
      }),
      false,
    );
    assert.equal(
      shouldSkipBuildOrCheckByWatchPaths({
        watchPaths: [],
        changedFiles: ["docs/notes.md"],
        baseStepPassed: true,
        cleanRoom: false,
      }),
      false,
    );
    // Unverified base step ALWAYS runs (false)
    assert.equal(
      shouldSkipBuildOrCheckByWatchPaths({
        watchPaths: ["src/**"],
        changedFiles: ["docs/notes.md"],
        baseStepPassed: false,
        cleanRoom: false,
      }),
      false,
    );
    // Matching file MUST run (false)
    assert.equal(
      shouldSkipBuildOrCheckByWatchPaths({
        watchPaths: ["src/**", "CMakeLists.txt"],
        changedFiles: ["docs/notes.md", "src/kernel.cu"],
        baseStepPassed: true,
        cleanRoom: false,
      }),
      false,
    );
    // Empty/unknown changedFiles conservatively runs (false)
    assert.equal(
      shouldSkipBuildOrCheckByWatchPaths({
        watchPaths: ["src/**"],
        changedFiles: [],
        baseStepPassed: true,
        cleanRoom: false,
      }),
      false,
    );
  });

  it("exposes additive Zod schemas on CORE_ACTIONS (RunLane, Need, GoalProgress, RunParallelismConfig)", () => {
    const par = RunParallelismConfigSchema.parse({
      workerLanes: 2,
      submissionGate: "verified_preview",
      workerMaxRegressionPct: 0.05,
      workerProbe: true,
    });
    assert.equal(par.submissionGate, "verified_preview");
    assert.equal(par.workerMaxRegressionPct, 0.05);
    assert.equal(par.workerProbe, true);

    const preview = LaneLastPreviewSchema.parse({
      treeHash: "9c4e21af",
      commitRef: "wip-1",
      outcome: "ok",
      targetGoalId: "smoke-short",
      targetIdeaId: "idea-1",
      buildPassed: true,
      checkPassed: true,
      relativeDeltaPct: 8.3,
      metricUnit: "ms",
      metricDirection: "min",
      judgeUntouched: false,
      at: 1_000,
    });
    assert.equal(preview.targetGoalId, "smoke-short");
    assert.equal(preview.targetIdeaId, "idea-1");

    const shelved = LaneShelvedWipSchema.parse({
      seq: 1,
      ref: "shelved/lane-1/1",
      reason: "spilled regs",
      primary: 44.9,
      baselinePrimary: 41.2,
      relativeDeltaPct: -9.0,
      at: 1_100,
    });
    assert.equal(shelved.seq, 1);

    const blocker = NeedBlockerDetailSchema.parse({
      category: "missing_asset",
      laneId: "lane-1",
      goalId: "smoke-short",
      evidence: "missing file",
      judgeJobsWasted: 0,
      alternateGoalIds: ["throughput-medium"],
    });
    assert.equal(blocker.judgeJobsWasted, 0);

    const gp = GoalProgressSchema.parse({
      id: "smoke-short",
      status: "failing",
      command: "./smoke",
      dependsOn: ["build-sm90"],
      activeLaneId: "lane-1",
      waitingOnGoalIds: [],
      blockedByNeedId: "need-1",
    });
    assert.deepEqual(gp.dependsOn, ["build-sm90"]);
    assert.equal(gp.activeLaneId, "lane-1");

    // runs.get output schema preserves activeIdeaId & lastPreview.targetIdeaId on RunLane
    const runsGet = CORE_ACTIONS.find((a) => a.name === "runs.get");
    assert.ok(runsGet);
    const parsedRun = runsGet.output.parse({
      runId: "run-1",
      campaignId: "camp-1",
      mode: "hill_climb",
      status: "running",
      live: false,
      createdAt: "2026-12-10T00:00:00Z",
      config: {},
      lanes: [
        {
          laneId: "lane-1",
          status: "active",
          workingPhase: "ready",
          activeIdeaId: "idea-hc-1",
          wipTreeHash: "9c4e21af",
          lastPreview: preview,
          recentShelved: [shelved],
        },
      ],
    });
    assert.equal(parsedRun.lanes?.[0]?.activeIdeaId, "idea-hc-1");
    assert.equal(parsedRun.lanes?.[0]?.lastPreview?.targetIdeaId, "idea-1");

    // needs.list output schema preserves scope.goalId and blocker
    const needsList = CORE_ACTIONS.find((a) => a.name === "needs.list");
    assert.ok(needsList);
    const parsedNeeds = needsList.output.parse({
      needs: [
        {
          needId: "need-1",
          runId: "run-1",
          kind: "worker_blocked",
          summary: "Blocked",
          status: "open",
          scope: { laneId: "lane-1", goalId: "smoke-short" },
          blocker,
        },
      ],
    });
    assert.equal(parsedNeeds.needs[0]?.scope?.goalId, "smoke-short");
    assert.equal(parsedNeeds.needs[0]?.blocker?.category, "missing_asset");
  });

  it("opens a deduplicated non-blocking advisory worker_blocked Need on prolonged default-mode stagnation without pausing the lane", () => {
    const h = seedRun("goal");
    h.step(
      { type: "lane.goal_assigned", runId: "run-1", laneId: "lane-1", goalId: "scaffold-and-pin" },
      1_050,
    );

    // Turns 1..11: Teacher fires at 4 and 8, but 0 Needs open (normal engineering iteration)
    for (let turn = 1; turn <= 11; turn += 1) {
      const ts = 10_000 + turn * 400_000;
      h.step(
        {
          type: "lane.wip_updated",
          runId: "run-1",
          laneId: "lane-1",
          workingPhase: "working",
          wipSummary: "Scripts still 100644; no chmod in virtual bash",
          incrementNoSubmitTurns: true,
        },
        ts,
      );
    }
    assert.equal(
      Object.values(h.state.needs).filter((n) => n.status === "open").length,
      0,
      "must NOT open an advisory Need before the 3rd Teacher stagnation cycle (turn 12)",
    );

    // Turn 12 (3rd Teacher cycle): opens ONE non-blocking advisory worker_blocked Need while lane stays active
    const efs12 = h.step(
      {
        type: "lane.wip_updated",
        runId: "run-1",
        laneId: "lane-1",
        workingPhase: "working",
        wipSummary: "Scripts still 100644; no chmod in virtual bash",
        incrementNoSubmitTurns: true,
      },
      10_000 + 12 * 400_000,
    );
    assert.equal(
      efs12.some((ef) => ef.kind === "trigger_advisor" && ef.role === "teacher"),
      true,
      "turn 12 still triggers Teacher rescue",
    );
    const openAt12 = Object.values(h.state.needs).filter(
      (n) => n.runId === "run-1" && n.kind === "worker_blocked" && n.status === "open",
    );
    assert.equal(openAt12.length, 1, "turn 12 must open one advisory worker_blocked Need");
    assert.equal(openAt12[0]?.advisory, true);
    assert.deepEqual(openAt12[0]?.scope, { laneId: "lane-1", goalId: "scaffold-and-pin" });
    assert.equal(
      h.state.runs["run-1"]?.lanes["lane-1"]?.status,
      "active",
      "advisory Need must NOT pause lane",
    );
    assert.equal(
      h.state.runs["run-1"]?.lanes["lane-1"]?.workingPhase,
      "working",
      "advisory Need must NOT mark active lane blocked",
    );
    assert.equal(h.state.runs["run-1"]?.blockedGoalIds, undefined);

    // Further stagnation turns (13..16) deduplicate cleanly (still only 1 open advisory Need)
    for (let turn = 13; turn <= 16; turn += 1) {
      h.step(
        {
          type: "lane.wip_updated",
          runId: "run-1",
          laneId: "lane-1",
          workingPhase: "working",
          incrementNoSubmitTurns: true,
        },
        10_000 + turn * 400_000,
      );
    }
    assert.equal(
      Object.values(h.state.needs).filter(
        (n) => n.runId === "run-1" && n.kind === "worker_blocked" && n.status === "open",
      ).length,
      1,
    );

    // Dismissing the advisory Need resets noSubmitTurns while keeping workingPhase="working"
    const advNeed = openAt12[0];
    assert.ok(advNeed);
    h.step(
      {
        type: "need.resolved",
        needId: advNeed.needId,
        runId: "run-1",
        resolution: "dismiss",
        actor: OWNER,
      },
      10_000 + 17 * 400_000,
    );
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "working");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.noSubmitTurns, 0);

    // Opening a blocking worker_blocked Need supersedes an open advisory Need on the same scope
    h.step(
      {
        type: "need.opened",
        needId: "need:adv-2",
        runId: "run-1",
        kind: "worker_blocked",
        advisory: true,
        scope: { laneId: "lane-1", goalId: "scaffold-and-pin" },
        summary: "Teacher advisory blocker",
        blocker: {
          category: "toolchain_error",
          laneId: "lane-1",
          goalId: "scaffold-and-pin",
          evidence: "verified external tool gap",
          judgeJobsWasted: 0,
        },
      },
      10_000 + 18 * 400_000,
    );
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.status, "active");
    h.step(
      {
        type: "need.opened",
        needId: "need:blk-1",
        runId: "run-1",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "scaffold-and-pin" },
        summary: "Hard lane pause",
        blocker: {
          category: "toolchain_error",
          laneId: "lane-1",
          goalId: "scaffold-and-pin",
          evidence: "hard pause",
          judgeJobsWasted: 0,
        },
      },
      10_000 + 19 * 400_000,
    );
    assert.equal(h.state.needs["need:adv-2"]?.status, "resolved");
    assert.equal(h.state.needs["need:blk-1"]?.status, "open");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.status, "paused");
    assert.equal(h.state.runs["run-1"]?.lanes["lane-1"]?.workingPhase, "blocked");
    assert.deepEqual(replay(createInitialState(), h.log), h.state);

    // Pure breaker also attaches advisoryNeed on 3rd identical preview error Teacher cycle (streak 9)
    const runDef = seedRun("goal").state.runs["run-1"];
    assert.ok(runDef);
    const s3Err = evaluateLaneStagnationBreaker(
      {
        laneId: "lane-1",
        status: "active",
        identicalInvalidStreak: 0,
        activeGoalId: "scaffold-and-pin",
        identicalPreviewErrorStreak: 9,
      },
      runDef,
    );
    assert.equal(s3Err.stage, "teacher");
    if (s3Err.stage === "teacher") {
      assert.ok(s3Err.advisoryNeed);
      assert.deepEqual(s3Err.advisoryNeed?.scope, { laneId: "lane-1", goalId: "scaffold-and-pin" });
    }
  });
});
