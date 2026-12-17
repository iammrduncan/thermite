import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { ThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";
import type {
  HarnessEvent,
  HarnessPlugin,
  HarnessSession,
  HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createMatmulSampleBareRepo } from "../src/campaigns/index.ts";
import { buildRunDetailProgress } from "../src/campaigns/progress.ts";
import {
  createAdvisorRunner,
  hasUnmetDeterministicPublicGoals,
  isGoalZeroFunctionalPassing,
} from "../src/engine/advisors.ts";
import {
  classifyModelTurnError,
  classifyTrialError,
  createTrialRecoveryTracker,
  isNonSubmittingWipError,
} from "../src/engine/recovery.ts";
import type { HarnessModelConfig } from "../src/engine/scheduler.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { createControlServer } from "../src/server.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const OWNER_AUTH = (nowMs = 1_760_000_000_000) => ({
  principalId: "owner-wvs-proj",
  grant: createGrantFromProfile({
    id: "gr-wvs-proj-owner",
    label: "owner",
    profile: "owner",
    grantedBy: "test",
  }),
  nowMs,
});

const GOAL_DAG_YAML = [
  "name: sm90-kernel-qual",
  "mode: goal",
  "device: cpu",
  "editable_paths: [src/**]",
  "build: make",
  "check: make check",
  "goals:",
  "  - id: build-sm90",
  '    run: "./verify_sm90"',
  "  - id: smoke-short",
  "    depends_on: [build-sm90]",
  '    run: "./smoke_short"',
  "  - id: throughput-medium",
  "    depends_on: [smoke-short]",
  '    run: "./bench_medium"',
  "  - id: alt-diagnostics",
  "    depends_on: [build-sm90]",
  '    run: "./alt_diag"',
  "  - id: hidden-guard",
  "    hidden: true",
  '    run: "./hidden_check"',
  "  - id: receipts-audit",
  "    depends_on: [throughput-medium, alt-diagnostics]",
  "    review: true",
  '    run: "./audit_receipts"',
  "git: { onChampion: none }",
].join("\n");

const HILL_CLIMB_YAML = [
  "name: cuda-fp8-gemm",
  "mode: hill_climb",
  "device: cpu",
  "editable_paths: [src/**]",
  "build: make",
  "check: make check",
  'run: "./bench_fp8"',
  "score:",
  "  metric: time_ms",
  "  direction: min",
  "  min_effect: 0.02",
  "git: { onChampion: none }",
].join("\n");

function makeModelConfig(modelId: string, providerId = "prov-test"): HarnessModelConfig {
  return {
    model: { id: modelId },
    provider: {
      id: providerId,
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock",
    },
    credentials: async () => ({ apiKey: "mock-key" }),
  };
}

function makeScriptedHarness(
  handler: (spec: HarnessSessionSpec, prompt: string) => AsyncIterable<HarnessEvent>,
): HarnessPlugin {
  return {
    id: "scripted-wvs-proj-harness",
    name: "scripted-wvs-proj-harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      supportsResearch: true,
      compactionControl: "native_only",
    },
    supportsAuth: () => true,
    async openSession(spec): Promise<HarnessSession> {
      return {
        sessionId: spec.sessionId,
        runTurn(input) {
          return handler(spec, input);
        },
        async steer() {
          return { id: "st-wvs", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe("Worker-Verified Submission Control Projections, Teacher Focus & Recovery", () => {
  test("1. runs.get projects RunLane Lab Bench fields, matchesWorktree true/false, targetGoalId/targetIdeaId, recentShelved, and blocked lane metadata", async () => {
    const sql = await createTestPgSql();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-proj-lanes-"));
    const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "wvs-proj");
    const srv = await createControlServer({ sql, dataDir: path.join(tmp, "data"), port: 0 });
    const auth = OWNER_AUTH();

    try {
      // --- Goal run lane projection ---
      const goalCmp = await srv.door.execute(
        "campaigns.create",
        { name: "sm90-kernel-qual", repoUrl: origin.bareRepoPath, yaml: GOAL_DAG_YAML },
        auth,
      );
      const goalStart = await srv.door.execute(
        "runs.start",
        { campaignId: goalCmp.campaignId },
        auth,
      );
      const goalRunId = goalStart.runId;

      await srv.record.dispatch({
        type: "lane.goal_assigned",
        runId: goalRunId,
        laneId: "lane-1",
        goalId: "smoke-short",
        competing: false,
      });
      await srv.record.dispatch({
        type: "idea.enqueued",
        runId: goalRunId,
        ideaId: "idea-goal-smoke",
        title: "Fix warp epilogue barrier",
        priority: "high",
        claimForLaneId: "lane-1",
        payload: { mode: "goal", targetGoalIds: ["smoke-short"] },
        provenance: { producerKind: "worker", producerId: "lane-1" },
      });
      await srv.record.dispatch({
        type: "lane.wip_updated",
        runId: goalRunId,
        laneId: "lane-1",
        workingPhase: "ready",
        workerDeviceLabel: "cuda-1",
        judgeDeviceLabel: "cuda-0",
        wipRef: `refs/thermite/runs/${goalRunId}/draft/lane-1`,
        wipCommitRef: "commit-aaa111",
        wipTreeHash: "tree-hash-match-1",
        wipTurns: 2,
        noSubmitTurns: 1,
        lastPreview: {
          treeHash: "tree-hash-match-1",
          commitRef: "commit-aaa111",
          outcome: "ok",
          buildPassed: true,
          checkPassed: true,
          passedGoalIds: ["smoke-short"],
          failedGoalIds: [],
          targetGoalId: "smoke-short",
          checksPassed: 3,
          checksTotal: 3,
          deviceLabel: "cuda-1",
          at: 1_760_000_010_000,
        },
      });

      const detailMatch = await srv.door.execute("runs.get", { runId: goalRunId }, auth);
      const lane1Match = detailMatch.lanes?.find((l) => l.laneId === "lane-1");
      assert.ok(lane1Match, "lane-1 must be present in runs.get");
      assert.equal(lane1Match.workingPhase, "ready");
      assert.equal(lane1Match.activeGoalId, "smoke-short");
      assert.equal(lane1Match.activeGoalCompeting, false);
      assert.equal(lane1Match.activeIdeaId, "idea-goal-smoke");
      assert.equal(lane1Match.workerDeviceLabel, "cuda-1");
      assert.equal(lane1Match.judgeDeviceLabel, "cuda-0");
      assert.equal(lane1Match.wipCommitRef, "commit-aaa111");
      assert.equal(lane1Match.wipTreeHash, "tree-hash-match-1");
      assert.equal(lane1Match.wipTurns, 2);
      assert.equal(lane1Match.noSubmitTurns, 1);
      assert.equal(lane1Match.lastPreview?.matchesWorktree, true);
      assert.equal(lane1Match.lastPreview?.targetGoalId, "smoke-short");
      assert.equal(lane1Match.lastPreview?.judgeLabel, "cuda-0");
      assert.equal(lane1Match.lastPreview?.judgeUntouched, false);

      // Edit worktree after preview -> wipTreeHash diverges -> matchesWorktree must become false & judgeUntouched true!
      await srv.record.dispatch({
        type: "lane.wip_updated",
        runId: goalRunId,
        laneId: "lane-1",
        workingPhase: "working",
        wipCommitRef: "commit-bbb222",
        wipTreeHash: "tree-hash-edited-2",
        incrementWipTurns: true,
      });

      const detailStale = await srv.door.execute("runs.get", { runId: goalRunId }, auth);
      const lane1Stale = detailStale.lanes?.find((l) => l.laneId === "lane-1");
      assert.ok(lane1Stale);
      assert.equal(lane1Stale.wipTurns, 3);
      assert.equal(lane1Stale.wipTreeHash, "tree-hash-edited-2");
      assert.equal(lane1Stale.lastPreview?.treeHash, "tree-hash-match-1");
      assert.equal(
        lane1Stale.lastPreview?.matchesWorktree,
        false,
        "matchesWorktree must be false when wipTreeHash !== lastPreview.treeHash",
      );
      assert.equal(
        lane1Stale.lastPreview?.judgeUntouched,
        true,
        "judgeUntouched must be true when preview is stale / not submitting",
      );

      // Open worker_blocked Need -> blockedNeedId, blockedGoalId, blockedReason projected onto lane
      await srv.record.dispatch({
        type: "need.opened",
        runId: goalRunId,
        needId: "need-blk-tok",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "smoke-short" },
        summary: "Missing pinned tokenizer asset on gpu-box-1",
        blocker: {
          category: "missing_asset",
          laneId: "lane-1",
          goalId: "smoke-short",
          deviceLabel: "gpu-box-1 › cuda-1",
          evidence: "ENOENT: /models/tokenizer/tokenizer.json",
          judgeJobsWasted: 0,
        },
      });

      const detailBlocked = await srv.door.execute("runs.get", { runId: goalRunId }, auth);
      const lane1Blocked = detailBlocked.lanes?.find((l) => l.laneId === "lane-1");
      assert.ok(lane1Blocked);
      assert.equal(lane1Blocked.status, "paused");
      assert.equal(lane1Blocked.workingPhase, "blocked");
      assert.equal(lane1Blocked.blockedNeedId, "need-blk-tok");
      assert.equal(lane1Blocked.blockedGoalId, "smoke-short");
      assert.equal(lane1Blocked.blockedReason, "Missing pinned tokenizer asset on gpu-box-1");

      // --- Hill-Climb run lane projection (targetIdeaId, metricUnit, metricDirection, recentShelved) ---
      const hcCmp = await srv.door.execute(
        "campaigns.create",
        { name: "cuda-fp8-gemm", repoUrl: origin.bareRepoPath, yaml: HILL_CLIMB_YAML },
        auth,
      );
      const hcStart = await srv.door.execute("runs.start", { campaignId: hcCmp.campaignId }, auth);
      const hcRunId = hcStart.runId;

      await srv.record.dispatch({
        type: "idea.enqueued",
        runId: hcRunId,
        ideaId: "idea-hc-swizzle",
        title: "Swizzle shared-memory tiles",
        priority: "high",
        claimForLaneId: "lane-1",
        payload: { mode: "hill_climb", hypothesis: "Eliminate 4-way bank conflicts" },
        provenance: { producerKind: "worker", producerId: "lane-1" },
      });
      await srv.record.dispatch({
        type: "lane.wip_shelved",
        runId: hcRunId,
        laneId: "lane-1",
        shelved: {
          seq: 1,
          ref: `refs/thermite/runs/${hcRunId}/shelved/lane-1/1`,
          reason: "Warp specialization regressed 9%",
          primary: 44.9,
          baselinePrimary: 41.2,
          relativeDeltaPct: -9.0,
          metricSummary: "44.9 ms (+9.0%)",
          deviceLabel: "cuda-1",
          at: 1_760_000_020_000,
        },
      });
      await srv.record.dispatch({
        type: "lane.wip_updated",
        runId: hcRunId,
        laneId: "lane-1",
        workingPhase: "ready",
        workerDeviceLabel: "cuda-1",
        judgeDeviceLabel: "cuda-0",
        wipCommitRef: "commit-hc-1",
        wipTreeHash: "tree-hc-1",
        wipTurns: 1,
        lastPreview: {
          treeHash: "tree-hc-1",
          commitRef: "commit-hc-1",
          outcome: "ok",
          buildPassed: true,
          checkPassed: true,
          targetIdeaId: "idea-hc-swizzle",
          primary: 37.8,
          baselinePrimary: 41.2,
          relativeDeltaPct: 8.3,
          guardsOk: true,
          deviceLabel: "cuda-1",
          at: 1_760_000_030_000,
        },
      });

      const hcDetail = await srv.door.execute("runs.get", { runId: hcRunId }, auth);
      const hcLane = hcDetail.lanes?.find((l) => l.laneId === "lane-1");
      assert.ok(hcLane);
      assert.equal(hcLane.activeIdeaId, "idea-hc-swizzle");
      assert.equal(hcLane.shelvedCount, 1);
      assert.equal(hcLane.recentShelved?.length, 1);
      assert.equal(hcLane.recentShelved?.[0]?.metricSummary, "44.9 ms (+9.0%)");
      assert.equal(hcLane.recentShelved?.[0]?.relativeDeltaPct, -9.0);
      assert.equal(hcLane.lastPreview?.matchesWorktree, true);
      assert.equal(hcLane.lastPreview?.targetIdeaId, "idea-hc-swizzle");
      assert.equal(hcLane.lastPreview?.metricUnit, "ms");
      assert.equal(hcLane.lastPreview?.metricDirection, "min");
      assert.equal(hcLane.lastPreview?.judgeLabel, "cuda-0");
      assert.equal(hcLane.lastPreview?.judgeUntouched, false);
    } finally {
      await srv.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("2. needs.list projects scope.goalId + blocker.alternateGoalIds and needs.resolve handles redirect vs resume cleanly", async () => {
    const sql = await createTestPgSql();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-proj-needs-"));
    const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "wvs-needs");
    const srv = await createControlServer({ sql, dataDir: path.join(tmp, "data"), port: 0 });
    const auth = OWNER_AUTH();

    try {
      const cmp = await srv.door.execute(
        "campaigns.create",
        { name: "sm90-kernel-qual", repoUrl: origin.bareRepoPath, yaml: GOAL_DAG_YAML },
        auth,
      );
      const started = await srv.door.execute("runs.start", { campaignId: cmp.campaignId }, auth);
      const runId = started.runId;

      // Mark build-sm90 as met on frontier so smoke-short and alt-diagnostics are eligible, while throughput-medium waits on smoke-short
      await srv.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-build-ok",
        commitRef: "sha-build-ok",
        summary: "build-sm90 verified",
      });
      await srv.record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-build-ok",
        verdict: {
          outcome: "fail",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["build-sm90"],
            goalChecks: [
              { goalId: "build-sm90", passed: true },
              { goalId: "smoke-short", passed: false },
            ],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      });

      await srv.record.dispatch({
        type: "lane.goal_assigned",
        runId,
        laneId: "lane-1",
        goalId: "smoke-short",
      });
      await srv.record.dispatch({
        type: "lane.wip_updated",
        runId,
        laneId: "lane-1",
        noSubmitTurns: 5,
        previewErrorHash: "err-tok",
      });
      await srv.record.dispatch({
        type: "need.opened",
        runId,
        needId: "need-redir-1",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "smoke-short" },
        summary: "Tokenizer file missing for smoke-short",
        blocker: {
          category: "missing_asset",
          laneId: "lane-1",
          goalId: "smoke-short",
          deviceLabel: "gpu-box-1 › cuda-1",
          evidence: "FileNotFoundError: /models/tokenizer.json",
          judgeJobsWasted: 0,
        },
      });

      // needs.list must project scope.goalId and live blocker.alternateGoalIds (only alt-diagnostics is ready; throughput-medium waits on smoke-short; hidden-guard & receipts-audit excluded!)
      const listed = await srv.door.execute("needs.list", { runId, status: "open" }, auth);
      assert.equal(listed.needs.length, 1);
      const needItem = listed.needs[0];
      assert.ok(needItem);
      assert.equal(needItem.needId, "need-redir-1");
      assert.equal(needItem.scope?.laneId, "lane-1");
      assert.equal(needItem.scope?.goalId, "smoke-short");
      assert.equal(needItem.blocker?.category, "missing_asset");
      assert.equal(needItem.blocker?.goalId, "smoke-short");
      assert.equal(needItem.blocker?.judgeJobsWasted, 0);
      assert.deepEqual(needItem.blocker?.alternateGoalIds, ["alt-diagnostics"]);

      // Redirect via needs.resolve (resolution: "override") -> passes action: "redirect", clears activeGoalId, keeps blockedGoalIds, resets streaks, unpauses lane
      await srv.door.execute(
        "needs.resolve",
        {
          needId: "need-redir-1",
          runId,
          resolution: "override",
          note: "Move to alt-diagnostics while tokenizer is provisioned",
        },
        auth,
      );

      const postRedirectRun = srv.record.getState().runs[runId];
      assert.ok(postRedirectRun);
      assert.equal(postRedirectRun.lanes["lane-1"]?.status, "active");
      assert.equal(postRedirectRun.lanes["lane-1"]?.workingPhase, "idle");
      assert.equal(postRedirectRun.lanes["lane-1"]?.activeGoalId, undefined);
      assert.equal(postRedirectRun.lanes["lane-1"]?.noSubmitTurns, 0);
      assert.equal(postRedirectRun.lanes["lane-1"]?.identicalPreviewErrorStreak, 0);
      assert.deepEqual(postRedirectRun.blockedGoalIds, ["smoke-short"]);

      // Confirm persisted need.resolved event carries action: "redirect"
      const evs = await srv.door.execute("events.list", { runId, type: "need.resolved" }, auth);
      const redirEv = evs.events.find((e) => e.payload.needId === "need-redir-1");
      assert.equal(redirEv?.payload.action, "redirect");

      // Re-open blocker and resolve with "resume" -> clears blockedGoalIds, keeps activeGoalId, resets streaks, unpauses lane
      await srv.record.dispatch({
        type: "lane.goal_assigned",
        runId,
        laneId: "lane-1",
        goalId: "smoke-short",
      });
      await srv.record.dispatch({
        type: "lane.wip_updated",
        runId,
        laneId: "lane-1",
        noSubmitTurns: 4,
        previewErrorHash: "err-tok-2",
      });
      await srv.record.dispatch({
        type: "need.opened",
        runId,
        needId: "need-resume-2",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "smoke-short" },
        summary: "Tokenizer still missing",
        blocker: {
          category: "missing_asset",
          laneId: "lane-1",
          goalId: "smoke-short",
          evidence: "ENOENT",
          judgeJobsWasted: 0,
        },
      });
      await srv.door.execute(
        "needs.resolve",
        { needId: "need-resume-2", runId, resolution: "resume", note: "Asset mounted" },
        auth,
      );

      const postResumeRun = srv.record.getState().runs[runId];
      assert.ok(postResumeRun);
      assert.equal(postResumeRun.lanes["lane-1"]?.status, "active");
      assert.equal(postResumeRun.lanes["lane-1"]?.workingPhase, "idle");
      assert.equal(postResumeRun.lanes["lane-1"]?.activeGoalId, "smoke-short");
      assert.equal(postResumeRun.lanes["lane-1"]?.noSubmitTurns, 0);
      assert.equal(postResumeRun.lanes["lane-1"]?.identicalPreviewErrorStreak, 0);
      assert.equal(postResumeRun.blockedGoalIds, undefined);

      // runs.get must no longer report blockedNeedId / blockedGoalId / blockedReason
      const afterResolveDetail = await srv.door.execute("runs.get", { runId }, auth);
      const laneAfter = afterResolveDetail.lanes?.find((l) => l.laneId === "lane-1");
      assert.equal(laneAfter?.blockedNeedId, undefined);
      assert.equal(laneAfter?.blockedGoalId, undefined);
      assert.equal(laneAfter?.blockedReason, undefined);
    } finally {
      await srv.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("3. GoalProgress projects dependsOn, activeLaneId, waitingOnGoalIds, and blockedByNeedId", async () => {
    const parsed = parseCampaignYaml(GOAL_DAG_YAML);
    assert.equal(parsed.valid, true, parsed.errors.join("; "));
    const manifest = parsed.manifest;
    assert.ok(manifest);

    let state = M.createInitialState();
    const step = (ev: M.DomainEvent, at: number) => {
      state = M.reduce(state, ev, at).state;
    };

    step(
      {
        type: "run.created",
        runId: "run-dag-prog",
        campaignId: "cmp-dag-prog",
        mode: "goal",
        campaignYaml: GOAL_DAG_YAML,
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      1_000,
    );
    // build-sm90 is met on frontier
    step(
      {
        type: "attempt.submitted",
        runId: "run-dag-prog",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "sha-1",
        summary: "build-sm90 passes",
      },
      1_100,
    );
    step(
      {
        type: "attempt.judged",
        runId: "run-dag-prog",
        attemptId: "att-1",
        verdict: {
          outcome: "fail",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["build-sm90"],
            goalChecks: [
              { goalId: "build-sm90", passed: true },
              { goalId: "smoke-short", passed: false },
            ],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      },
      1_200,
    );
    // lane-1 works on smoke-short (blocked), lane-2 works on alt-diagnostics (primary), lane-3 competes on alt-diagnostics
    step(
      {
        type: "lane.goal_assigned",
        runId: "run-dag-prog",
        laneId: "lane-1",
        goalId: "smoke-short",
      },
      1_300,
    );
    step(
      {
        type: "lane.goal_assigned",
        runId: "run-dag-prog",
        laneId: "lane-3",
        goalId: "alt-diagnostics",
        competing: true,
      },
      1_310,
    );
    step(
      {
        type: "lane.goal_assigned",
        runId: "run-dag-prog",
        laneId: "lane-2",
        goalId: "alt-diagnostics",
        competing: false,
      },
      1_320,
    );
    step(
      {
        type: "need.opened",
        runId: "run-dag-prog",
        needId: "need-smoke-blk",
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "smoke-short" },
        summary: "Missing tokenizer",
        blocker: {
          category: "missing_asset",
          laneId: "lane-1",
          goalId: "smoke-short",
          evidence: "ENOENT",
          judgeJobsWasted: 0,
        },
      },
      1_400,
    );

    const run = state.runs["run-dag-prog"];
    assert.ok(run);
    const prog = await buildRunDetailProgress({ run, state, manifest });
    const byId = new Map((prog.goals ?? []).map((g) => [g.id, g]));

    // build-sm90: met, no deps, no waitingOnGoalIds
    const buildGoal = byId.get("build-sm90");
    assert.equal(buildGoal?.status, "met");
    assert.equal(buildGoal?.dependsOn, undefined);
    assert.equal(buildGoal?.waitingOnGoalIds, undefined);
    assert.equal(buildGoal?.blockedByNeedId, undefined);

    // smoke-short: dependsOn build-sm90 (met -> waitingOnGoalIds omitted), activeLaneId lane-1, blockedByNeedId need-smoke-blk
    const smokeGoal = byId.get("smoke-short");
    assert.deepEqual(smokeGoal?.dependsOn, ["build-sm90"]);
    assert.equal(smokeGoal?.waitingOnGoalIds, undefined);
    assert.equal(smokeGoal?.activeLaneId, "lane-1");
    assert.equal(smokeGoal?.blockedByNeedId, "need-smoke-blk");

    // alt-diagnostics: dependsOn build-sm90 (met), prefers non-competing lane-2 over competing lane-3
    const altGoal = byId.get("alt-diagnostics");
    assert.deepEqual(altGoal?.dependsOn, ["build-sm90"]);
    assert.equal(altGoal?.waitingOnGoalIds, undefined);
    assert.equal(altGoal?.activeLaneId, "lane-2");
    assert.equal(altGoal?.blockedByNeedId, undefined);

    // throughput-medium: waiting on unmet smoke-short
    const tpGoal = byId.get("throughput-medium");
    assert.deepEqual(tpGoal?.dependsOn, ["smoke-short"]);
    assert.deepEqual(tpGoal?.waitingOnGoalIds, ["smoke-short"]);
    assert.equal(tpGoal?.activeLaneId, undefined);

    // receipts-audit: waiting on both throughput-medium and alt-diagnostics
    const revGoal = byId.get("receipts-audit");
    assert.deepEqual(revGoal?.dependsOn, ["throughput-medium", "alt-diagnostics"]);
    assert.deepEqual(revGoal?.waitingOnGoalIds, ["throughput-medium", "alt-diagnostics"]);
  });

  test("4. Goal Teacher suppresses novel: true exploratory prompts whenever ANY deterministic public goal remains unmet", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql, now: () => 5_000 });
      const runId = "run-teacher-focus";

      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-teacher-focus",
        mode: "goal",
        campaignYaml: GOAL_DAG_YAML,
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      // Pass build-sm90 AND functional goal smoke-short, leaving throughput-medium and alt-diagnostics unmet
      await record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att_20261210_smoke_pass",
        commitRef: "sha-smoke-pass",
        summary: "build-sm90 and smoke-short passing",
      });
      await record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att_20261210_smoke_pass",
        verdict: {
          outcome: "fail",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["build-sm90", "smoke-short"],
            goalChecks: [
              { goalId: "build-sm90", passed: true },
              { goalId: "smoke-short", passed: true },
              { goalId: "throughput-medium", passed: false, detail: "310 < 420 tflops" },
              { goalId: "alt-diagnostics", passed: false },
            ],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      });
      await record.dispatch({
        type: "lane.goal_assigned",
        runId,
        laneId: "lane-1",
        goalId: "throughput-medium",
      });
      await record.dispatch({
        type: "lane.wip_updated",
        runId,
        laneId: "lane-1",
        workingPhase: "working",
        wipCommitRef: "sha-wip-tp",
        wipTreeHash: "tree-wip-tp",
        noSubmitTurns: 4,
      });

      const curRun = record.getState().runs[runId];
      assert.ok(curRun);
      // Functional goal smoke-short passed -> isGoalZeroFunctionalPassing is false,
      // yet deterministic goals remain unmet -> hasUnmetDeterministicPublicGoals MUST be true!
      assert.equal(isGoalZeroFunctionalPassing(curRun), false);
      assert.equal(hasUnmetDeterministicPublicGoals(curRun), true);

      let seenInstructions = "";
      let seenPrompt = "";
      const harness = makeScriptedHarness(async function* (spec, prompt) {
        seenInstructions = spec.instructions;
        seenPrompt = prompt;
        const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
        await submit?.execute(
          { summary: "Focus on throughput-medium", directives: [] },
          { callId: "c-t1", signal: new AbortController().signal },
        );
        yield { type: "turn_end", stopReason: "end_turn" };
      });
      const runner = createAdvisorRunner({
        harness,
        resolveModel: async () => ({
          config: makeModelConfig("teacher-m"),
          provenance: { providerId: "prov-test", modelId: "teacher-m", harness: "stub" },
        }),
        dispatch: (ev) => record.dispatch(ev),
        now: () => 5_000,
      });

      await runner.runTeacherRound(
        {
          kind: "trigger_advisor",
          runId,
          role: "teacher",
          targetId: "lane-1",
          reason: "lane_stagnation",
          deadlineAt: 60_000,
        },
        record.getState(),
      );

      assert.doesNotMatch(
        seenInstructions,
        /Enqueue at least 1 novel idea/i,
        "Goal Teacher must suppress 'Enqueue at least 1 novel idea' while deterministic goals remain unmet",
      );
      assert.doesNotMatch(
        seenInstructions,
        /proposing an unexplored angle/i,
        "Goal Teacher must suppress 'proposing an unexplored angle' while deterministic goals remain unmet",
      );
      assert.doesNotMatch(
        seenPrompt,
        /enqueue at least 1 novel idea/i,
        "Teacher user prompt must not demand novel ideas while deterministic goals remain unmet",
      );
      assert.match(seenInstructions, /activeGoalIds/i);
      assert.match(seenInstructions, /targetGoalIds.*<= 1/i);
      assert.match(seenInstructions, /full attemptIds/i);
      assert.doesNotMatch(
        seenInstructions,
        /escalate_blocker|worker_blocked/i,
        "Teacher instructions must not tell workers to pause/bail via escalate_blocker",
      );
      assert.doesNotMatch(
        seenPrompt,
        /escalate_blocker/i,
        "Teacher prompt must not invite workers to bail via escalate_blocker",
      );
      assert.match(seenInstructions, /never.*wait for a human/i);
      assert.match(seenInstructions, /NEVER instruct workers to spam propose_idea/i);
      assert.match(seenPrompt, /activeGoalId=throughput-medium/);
      assert.match(seenPrompt, /noSubmitTurns=4/);
      assert.match(seenPrompt, /att_20261210_smoke_pass/);

      // Once ALL deterministic public goals pass (leaving only review: true & hidden: true), hasUnmetDeterministicPublicGoals becomes false
      await record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att_20261210_all_det",
        commitRef: "sha-all-det",
        summary: "all deterministic goals pass",
      });
      await record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att_20261210_all_det",
        verdict: {
          outcome: "fail",
          details: {
            goalStage: "all_det_pass",
            passedGoalIds: ["build-sm90", "smoke-short", "throughput-medium", "alt-diagnostics"],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      });
      const allDetRun = record.getState().runs[runId];
      assert.ok(allDetRun);
      assert.equal(hasUnmetDeterministicPublicGoals(allDetRun), false);

      // Contrast: Hill-Climb Teacher still receives exploratory novel ideation prompt
      const hcRunId = "run-teacher-hc";
      await record.dispatch({
        type: "run.created",
        runId: hcRunId,
        campaignId: "cmp-teacher-hc",
        mode: "hill_climb",
        campaignYaml: HILL_CLIMB_YAML,
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      });
      const hcRun = record.getState().runs[hcRunId];
      assert.ok(hcRun);
      assert.equal(hasUnmetDeterministicPublicGoals(hcRun), false);
      await runner.runTeacherRound(
        {
          kind: "trigger_advisor",
          runId: hcRunId,
          role: "teacher",
          reason: "teacher_interval",
          deadlineAt: 60_000,
        },
        record.getState(),
      );
      assert.match(seenInstructions, /Enqueue at least 1 novel idea/i);
      assert.match(seenPrompt, /enqueue at least 1 novel idea/i);
    } finally {
      await sql.end();
    }
  });

  test("5. recovery never increments otherStreak on 'No changes to commit' or non-submitting WIP turns in Goal/Hill-Climb runs", () => {
    const noChanges = new ThermiteError("VALIDATION_ERROR", "No changes to commit");
    const wipNoSubmit = new ThermiteError("VALIDATION_ERROR", "WIP checkpointed without submit", {
      wipCheckpointed: true,
    });
    const plainNoChanges = new Error("No changes to commit");

    assert.equal(isNonSubmittingWipError(noChanges), true);
    assert.equal(isNonSubmittingWipError(wipNoSubmit), true);
    assert.equal(isNonSubmittingWipError(plainNoChanges), true);
    assert.equal(isNonSubmittingWipError(new Error("Model turn failed: boom")), false);

    assert.deepEqual(classifyTrialError(noChanges), { kind: "wip_noop", reason: "no_changes" });
    assert.deepEqual(classifyTrialError(wipNoSubmit), {
      kind: "wip_noop",
      reason: "wip_incomplete",
    });
    assert.equal(classifyModelTurnError(noChanges), null);

    for (const mode of ["goal", "hill_climb"] as const) {
      const cfg: M.RunConfig = {
        mode,
        live: false,
        gitPolicy: { onChampion: "none" },
      };
      const tracker = createTrialRecoveryTracker({ maxTrialErrors: 2 });

      // 6 consecutive "No changes to commit" / WIP non-submit turns never increment otherStreak or pause
      for (let i = 0; i < 3; i += 1) {
        const d1 = tracker.onError({ err: noChanges, config: cfg, laneId: "lane-1" });
        assert.equal(d1.action, "retry_now");
        assert.equal(d1.streak, 0);
        const d2 = tracker.onError({ err: wipNoSubmit, config: cfg, laneId: "lane-1" });
        assert.equal(d2.action, "retry_now");
        assert.equal(d2.streak, 0);
      }
      assert.equal(tracker.getState().otherStreak, 0);

      // Even when otherStreak is already maxTrialErrors - 1 (1), a WIP non-submit error does NOT tip to pause
      const real1 = tracker.onError({
        err: new Error("Worktree patch apply failed"),
        config: cfg,
        laneId: "lane-1",
      });
      assert.equal(real1.action, "retry_now");
      assert.equal(real1.streak, 1);

      const wipAfterReal = tracker.onError({ err: plainNoChanges, config: cfg, laneId: "lane-1" });
      assert.equal(wipAfterReal.action, "retry_now");
      assert.equal(wipAfterReal.streak, 1);
      assert.equal(tracker.getState().otherStreak, 1);

      // recordWipTurn clears transientStreak without touching otherStreak
      tracker.onError({
        err: new Error("Model turn failed: HostStreamFailed"),
        config: cfg,
        laneId: "lane-1",
      });
      assert.equal(tracker.getState().transientStreak, 1);
      tracker.recordWipTurn();
      assert.equal(tracker.getState().transientStreak, 0);
      assert.equal(tracker.getState().otherStreak, 1);

      // Under default self-healing (pauseOnExhausted = false), a genuine 2nd unknown error
      // backs off instead of permanently pausing the run.
      const real2 = tracker.onError({
        err: new Error("Worktree patch apply failed again"),
        config: cfg,
        laneId: "lane-1",
      });
      assert.equal(real2.action, "backoff");
      assert.ok(real2.delayMs > 0);
      assert.equal(real2.streak, 2);

      // With explicit opt-in pauseOnExhausted: true, WIP noops still don't count, while 2 genuine
      // unknown errors trip maxTrialErrors = 2 pause.
      const strictTracker = createTrialRecoveryTracker({
        maxTrialErrors: 2,
        pauseOnExhausted: true,
      });
      assert.equal(
        strictTracker.onError({ err: noChanges, config: cfg, laneId: "lane-1" }).action,
        "retry_now",
      );
      assert.equal(
        strictTracker.onError({
          err: new Error("Worktree patch apply failed"),
          config: cfg,
          laneId: "lane-1",
        }).action,
        "retry_now",
      );
      const strictReal2 = strictTracker.onError({
        err: new Error("Worktree patch apply failed again"),
        config: cfg,
        laneId: "lane-1",
      });
      assert.equal(strictReal2.action, "pause");
      assert.equal(strictReal2.reason, "trial_err");
      assert.equal(strictReal2.streak, 2);
    }
  });
});
