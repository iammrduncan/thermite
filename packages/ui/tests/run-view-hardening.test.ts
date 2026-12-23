import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as Api from "../src/app/api.ts";
import type * as CampaignFieldsMod from "../src/app/CampaignFields.tsx";
import type * as RunSummaryMod from "../src/app/RunSummaryViews.tsx";
import type * as RunViewMod from "../src/app/RunView.tsx";
import type * as RunBreakersMod from "../src/app/run-breakers.ts";
import type * as UiMod from "../src/app/ui.tsx";
import { createRunLiveStore } from "../src/app/useRunLiveStream.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

describe("RunView P3 state-machine hardening UI contracts (HIGH-04, HIGH-05, MED-06)", () => {
  let vite: ViteDevServer;
  let runViewMod: typeof RunViewMod;
  let runBreakersMod: typeof RunBreakersMod;
  let runSummaryMod: typeof RunSummaryMod;
  let campaignFieldsMod: typeof CampaignFieldsMod;
  let uiMod: typeof UiMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof runViewMod;
    runBreakersMod = (await vite.ssrLoadModule(
      "/src/app/run-breakers.ts",
    )) as typeof runBreakersMod;
    runSummaryMod = (await vite.ssrLoadModule(
      "/src/app/RunSummaryViews.tsx",
    )) as typeof runSummaryMod;
    campaignFieldsMod = (await vite.ssrLoadModule(
      "/src/app/CampaignFields.tsx",
    )) as typeof CampaignFieldsMod;
    uiMod = (await vite.ssrLoadModule("/src/app/ui.tsx")) as typeof UiMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("distinguishes calm 'Running · Needs review' from 'Blocked' for non-blocking open Needs (HIGH-05)", () => {
    const classify = runViewMod.classifyRunNeedStatus;

    // Running + audit_hold only -> calm Running · Needs review (not Blocked)
    const auditHold = classify("running", [{ kind: "audit_hold" }]);
    assert.equal(auditHold.isBlocked, false);
    assert.equal(auditHold.needsReview, true);
    assert.equal(auditHold.label, "Running · Needs review");
    assert.equal(auditHold.tone, "needs");

    // Running + audit_timeout only -> Running · Needs review
    const auditTimeout = classify("running", [{ kind: "audit_timeout" }]);
    assert.equal(auditTimeout.isBlocked, false);
    assert.equal(auditTimeout.needsReview, true);
    assert.equal(auditTimeout.label, "Running · Needs review");

    // Running + single-hypothesis research_oscillation -> Running · Needs review
    const osc = classify("running", [{ kind: "research_oscillation" }]);
    assert.equal(osc.isBlocked, false);
    assert.equal(osc.needsReview, true);
    assert.equal(osc.label, "Running · Needs review");

    // Running + goal_stalled -> Running · Needs review (lane is still active, not Blocked)
    const goalStalled = classify("running", [{ kind: "goal_stalled" }]);
    assert.equal(goalStalled.isBlocked, false);
    assert.equal(goalStalled.needsReview, true);
    assert.equal(goalStalled.label, "Running · Needs review");
    assert.equal(goalStalled.tone, "needs");

    // Running + infra_paused alongside audit_hold -> genuinely Blocked
    const mixed = classify("running", [{ kind: "audit_hold" }, { kind: "infra_paused" }]);
    assert.equal(mixed.isBlocked, true);
    assert.equal(mixed.needsReview, false);
    assert.equal(mixed.label, "Blocked");

    // Paused + open Need -> Blocked
    const pausedNeed = classify("paused", [{ kind: "audit_hold" }]);
    assert.equal(pausedNeed.isBlocked, true);
    assert.equal(pausedNeed.label, "Blocked");

    // Terminal runs are never Blocked or Needs review
    assert.equal(classify("completed", [{ kind: "audit_hold" }]).isBlocked, false);
    assert.equal(classify("closed", [{ kind: "infra_paused" }]).isBlocked, false);
  });

  it("excludes non-blocking open Needs on running runs from HomeView blockedRunIds and renders RunList status honestly", () => {
    const goalReviewRun: Api.RunSummary = {
      runId: "run-goal-review",
      campaignId: "c1",
      campaignName: "Goal Review Run",
      mode: "goal",
      status: "running",
      live: false,
      createdAt: "2026-12-01T00:00:00Z",
      openNeedsCount: 1,
    };
    const infraBlockedRun: Api.RunSummary = {
      runId: "run-infra-blocked",
      campaignId: "c2",
      campaignName: "Infra Blocked Run",
      mode: "goal",
      status: "running",
      live: false,
      createdAt: "2026-12-01T00:00:00Z",
      openNeedsCount: 1,
    };
    const pausedNeedRun: Api.RunSummary = {
      runId: "run-paused-need",
      campaignId: "c3",
      campaignName: "Paused With Need",
      mode: "hill_climb",
      status: "paused",
      live: false,
      createdAt: "2026-12-01T00:00:00Z",
      openNeedsCount: 1,
    };
    const runs: Api.RunSummary[] = [goalReviewRun, infraBlockedRun, pausedNeedRun];
    const needs: Api.NeedSummary[] = [
      {
        needId: "n1",
        runId: "run-goal-review",
        kind: "goal_stalled",
        summary: "stalled",
        status: "open",
      },
      {
        needId: "n2",
        runId: "run-infra-blocked",
        kind: "infra_paused",
        summary: "infra",
        status: "open",
      },
      {
        needId: "n3",
        runId: "run-paused-need",
        kind: "audit_hold",
        summary: "held",
        status: "open",
      },
    ];

    const blockedIds = runBreakersMod.computeBlockedRunIds(needs, runs);
    assert.equal(blockedIds.has("run-goal-review"), false);
    assert.equal(blockedIds.has("run-infra-blocked"), true);
    assert.equal(blockedIds.has("run-paused-need"), true);

    // HomeView path (passes blockedRunIds): running + goal_stalled shows Running · Needs review
    const homeHtml = renderToStaticMarkup(
      createElement(uiMod.RunList, {
        runs: [goalReviewRun],
        blockedRunIds: blockedIds,
        emptyText: "none",
      }),
    );
    assert.match(homeHtml, /Running · Needs review/);
    assert.doesNotMatch(homeHtml, />Blocked</);

    // HomeView path with genuinely blocking Need shows Blocked
    const blockedHtml = renderToStaticMarkup(
      createElement(uiMod.RunList, {
        runs: [infraBlockedRun],
        blockedRunIds: blockedIds,
        emptyText: "none",
      }),
    );
    assert.match(blockedHtml, />Blocked</);

    // CampaignsView path (omits blockedRunIds): running + openNeedsCount shows Running · Needs review,
    // while paused + openNeedsCount shows Blocked
    const campaignsRunningHtml = renderToStaticMarkup(
      createElement(uiMod.RunList, {
        runs: [goalReviewRun],
        emptyText: "none",
      }),
    );
    assert.match(campaignsRunningHtml, /Running · Needs review/);
    assert.doesNotMatch(campaignsRunningHtml, />Blocked</);

    const campaignsPausedHtml = renderToStaticMarkup(
      createElement(uiMod.RunList, {
        runs: [pausedNeedRun],
        emptyText: "none",
      }),
    );
    assert.match(campaignsPausedHtml, />Blocked</);
  });

  it("enables manual Promote CTA on judged passing Goal attempts matching Hill-Climb (HIGH-05)", () => {
    const canPromote = runViewMod.canManuallyPromoteAttempt;

    const goalRun = {
      mode: "goal",
      status: "running" as const,
      championAttemptId: undefined,
      judgeEpoch: 2,
    };

    // Judged Goal attempt with verdictOutcome='pass' (e.g. approved out of audit_hold) -> Promote enabled!
    assert.equal(
      canPromote(goalRun, {
        attemptId: "att-1",
        status: "judged",
        promoted: false,
        verdictOutcome: "pass",
        judgeEpoch: 2,
      }),
      true,
    );

    // Held / invalidated / declined / submitted / already promoted / failing Goal attempts -> disabled
    for (const bad of [
      { status: "held", promoted: false, verdictOutcome: "pass", judgeEpoch: 2 },
      { status: "invalidated", promoted: false, verdictOutcome: "pass", judgeEpoch: 2 },
      { status: "declined", promoted: false, verdictOutcome: "pass", judgeEpoch: 2 },
      { status: "submitted", promoted: false, verdictOutcome: undefined, judgeEpoch: 2 },
      { status: "promoted", promoted: true, verdictOutcome: "pass", judgeEpoch: 2 },
      { status: "judged", promoted: false, verdictOutcome: "fail", judgeEpoch: 2 },
      { status: "judged", promoted: false, verdictOutcome: "invalid", judgeEpoch: 2 },
      { status: "judged", promoted: false, verdictOutcome: "pass", judgeEpoch: 1 }, // stale epoch
    ]) {
      assert.equal(
        canPromote(goalRun, { attemptId: "att-x", ...bad }),
        false,
        `expected false for ${JSON.stringify(bad)}`,
      );
    }

    // Hill-Climb judged attempt -> enabled; Research -> disabled; terminal run -> disabled
    assert.equal(
      canPromote(
        { mode: "hill_climb", status: "running", championAttemptId: undefined, judgeEpoch: 1 },
        {
          attemptId: "att-hc",
          status: "judged",
          promoted: false,
          verdictOutcome: "improve",
          judgeEpoch: 1,
        },
      ),
      true,
    );
    assert.equal(
      canPromote(
        { mode: "research", status: "running", championAttemptId: undefined, judgeEpoch: 1 },
        {
          attemptId: "att-res",
          status: "judged",
          promoted: false,
          verdictOutcome: "pass",
          judgeEpoch: 1,
        },
      ),
      false,
    );
    assert.equal(
      canPromote(
        { ...goalRun, status: "completed" },
        {
          attemptId: "att-done",
          status: "judged",
          promoted: false,
          verdictOutcome: "pass",
          judgeEpoch: 2,
        },
      ),
      false,
    );
  });

  it("invokes onControlBlocked callback immediately on control.blocked live messages (HIGH-04)", () => {
    const blocked: Api.LiveMessage[] = [];
    const store = createRunLiveStore({
      onControlBlocked: () => (msg) => blocked.push(msg),
    });
    const m: Api.LiveMessage = {
      id: 1,
      subject: "t.live.r1.control",
      data: { type: "control.blocked", reason: "no_machine" },
      at: "2026-12-06T05:00:00.000Z",
    };
    store.enqueueLive(m);
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0]?.subject, "t.live.r1.control");
    store.cancelPendingFlush();
  });

  it("renders multi-lane Research hypothesis active / stalled / settled visual states accurately (MED-06)", () => {
    const describeHyp = runSummaryMod.describeResearchHypothesis;

    assert.deepEqual(
      describeHyp({
        hypothesisId: "hyp-1",
        status: "active",
        roundsCount: 2,
        latestDecision: "inconclusive",
        latestCertainty: "medium",
        oscillating: false,
      }),
      ["working", "Investigating"],
    );
    assert.deepEqual(
      describeHyp({
        hypothesisId: "hyp-2",
        status: "stalled",
        roundsCount: 3,
        latestDecision: "inconclusive",
        latestCertainty: "low",
        oscillating: true,
      }),
      ["needs", "Oscillating"],
    );
    assert.deepEqual(
      describeHyp({
        hypothesisId: "hyp-3",
        status: "settled",
        roundsCount: 3,
        latestDecision: "inconclusive",
        latestCertainty: "medium",
        oscillating: false,
      }),
      ["good", "Settled"],
    );
    assert.deepEqual(
      describeHyp({
        hypothesisId: "hyp-4",
        status: "settled",
        roundsCount: 2,
        latestDecision: "support",
        latestCertainty: "verified",
        oscillating: false,
      }),
      ["good", "Supported"],
    );
  });

  it("renders optional Max AB/BA blocks Magnesium M.Select only in hill_climb mode (MED-05)", () => {
    const hcHtml = renderToStaticMarkup(
      createElement(campaignFieldsMod.CommandsAndScoreFields, {
        idPrefix: "test-hc",
        mode: "hill_climb",
        build: "",
        run: "node bench.mjs",
        check: "",
        metric: "time_ms",
        direction: "min",
        maxBlocks: 6,
        onChange: () => {},
      }),
    );
    assert.match(hcHtml, /data-testid="score-max-blocks-select"/);
    assert.match(hcHtml, /Max AB\/BA blocks/);
    assert.match(hcHtml, /value="4"/);
    assert.match(hcHtml, /value="6"/);
    assert.match(hcHtml, /value="8"/);

    const goalHtml = renderToStaticMarkup(
      createElement(campaignFieldsMod.CommandsAndScoreFields, {
        idPrefix: "test-goal",
        mode: "goal",
        build: "",
        run: "npm test",
        check: "",
        metric: "time_ms",
        direction: "min",
        maxBlocks: 6,
        onChange: () => {},
      }),
    );
    assert.doesNotMatch(goalHtml, /score-max-blocks-select/);
    assert.doesNotMatch(goalHtml, /Max AB\/BA blocks/);
  });

  it("renders held, invalidated, and declined Goal attempts with accurate status before verdictOutcome='pass' (HIGH-05)", () => {
    const baseAttempt = {
      attemptId: "att-g1",
      runId: "r-goal",
      laneId: "lane-1",
      commitRef: "abc1234",
      status: "held",
      promoted: false,
      verdictOutcome: "pass",
      createdAt: "2026-12-06T05:00:00.000Z",
    } as unknown as Api.AttemptRow;

    const vis = runViewMod.attemptVisual;

    assert.deepEqual(vis({ ...baseAttempt, status: "held" }, undefined, "goal"), {
      tone: "needs",
      label: "Held",
      chartStatus: "held",
    });
    assert.deepEqual(vis({ ...baseAttempt, status: "invalidated" }, undefined, "goal"), {
      tone: "wrong",
      label: "Invalidated",
      chartStatus: "invalid",
    });
    assert.deepEqual(vis({ ...baseAttempt, status: "declined" }, undefined, "goal"), {
      tone: "none",
      label: "Declined",
      chartStatus: "neutral",
    });
    assert.deepEqual(vis({ ...baseAttempt, status: "judged" }, undefined, "goal"), {
      tone: "good",
      label: "Passed",
      chartStatus: "promoted",
    });
    assert.deepEqual(
      vis({ ...baseAttempt, status: "judged", verdictOutcome: "fail" }, undefined, "goal"),
      {
        tone: "wrong",
        label: "Failed",
        chartStatus: "regressed",
      },
    );
  });

  it("renders aborted attempts honestly instead of zombie Measuring (GOAL-08 / REQ-092)", () => {
    const vis = runViewMod.attemptVisual;
    const canPromote = runViewMod.canManuallyPromoteAttempt;
    const baseAttempt = {
      attemptId: "att-ab",
      runId: "r-goal",
      laneId: "lane-1",
      commitRef: "abc1234",
      summary: "interrupted trial",
      status: "aborted",
      promoted: false,
    } as unknown as Api.AttemptRow;

    assert.deepEqual(
      vis(
        { ...baseAttempt, jobOutcome: "cancelled", abortedReason: "cancelled: run paused" },
        undefined,
        "goal",
      ),
      { tone: "none", label: "Aborted (Cancelled)", chartStatus: "neutral" },
    );
    assert.deepEqual(
      vis(
        {
          ...baseAttempt,
          jobOutcome: "timeout",
          abortedReason: "timeout: step build exceeded 600s",
        },
        undefined,
        "goal",
      ),
      { tone: "needs", label: "Aborted (Timeout)", chartStatus: "neutral" },
    );
    assert.deepEqual(
      vis(
        {
          ...baseAttempt,
          jobOutcome: "crash_infra",
          abortedReason: "crash_infra: wall probe failed",
        },
        undefined,
        "goal",
      ),
      { tone: "wrong", label: "Aborted (Infra error)", chartStatus: "invalid" },
    );
    assert.deepEqual(
      vis({ ...baseAttempt, abortedReason: "pre-dispatch abort" }, undefined, "goal"),
      {
        tone: "none",
        label: "Aborted",
        chartStatus: "neutral",
      },
    );

    assert.equal(
      canPromote(
        { mode: "goal", status: "running", championAttemptId: undefined, judgeEpoch: 1 },
        {
          attemptId: "att-ab",
          status: "aborted",
          promoted: false,
          verdictOutcome: undefined,
          judgeEpoch: 1,
        },
      ),
      false,
    );
  });

  it("renders GoalSummaryMain P0 statuses, untruncated details, skipped review, and calm Frontier bar without exit 1 fabrication (GOAL-09)", () => {
    const longDetail =
      "src/mma/warp_mma.cu(148): error: identifier __hmma_m16n8k16_ld_a is undefined on sm_70";
    // Verify all 10 GoalProgressStatus values exist and never fabricate "exit 1"
    for (const st of [
      "met",
      "carried_forward",
      "failing",
      "blocked_by_build",
      "building",
      "checking",
      "measuring",
      "skipped",
      "pending_validation",
      "unmeasured",
    ] as const) {
      const entry = runSummaryMod.GOAL_ST[st];
      assert.ok(entry, `missing GOAL_ST entry for ${st}`);
      assert.notEqual(entry[2], "exit 1", `GOAL_ST.${st} must not fabricate "exit 1"`);
    }

    // goalDist must never truncate g.detail at 24 chars
    const dist = runSummaryMod.goalDist({
      id: "sm70-build",
      status: "blocked_by_build",
      command: "ninja -C build test_sm70",
      detail: longDetail,
    });
    assert.equal(dist.text, longDetail);

    const run = {
      runId: "run-goal-p0",
      campaignId: "cmp-1",
      mode: "goal",
      status: "running",
      live: true,
      createdAt: "2026-12-07T00:00:00.000Z",
      attemptsCount: 2,
      promotedCount: 0,
      heldCount: 0,
      invalidCount: 1,
      openNeedsCount: 0,
      campaignRevision: 1,
      judgeEpoch: 1,
      config: {},
      infraCrashStreak: 0,
      activeCampaignRevision: 1,
      goalSummary: { met: 2, total: 6, failing: 0, measuring: 0, reviewPending: false },
      goalFrontier: {
        frontierAttemptId: "att-1",
        frontierStage: "check_ok_partial_goals",
        frontierMetMask: ["g-met", "g-carried"],
        frontierGeneration: 1,
        wipHeadAttemptId: "att-2",
        wipStreak: 1,
        wipLimit: 3,
        noProgressStreak: 1,
        epochBaseCommitRef: "8f4a21c90000",
      },
      goals: [
        {
          id: "g-met",
          status: "met",
          command: "pytest test_a.py",
          lastAttemptId: "att-1",
          reviewRequired: true,
          reviewStatus: "skipped",
        },
        {
          id: "g-carried",
          status: "carried_forward",
          command: "pytest test_b.py",
          detail: "Preserved from frontier #1",
          lastAttemptId: "att-1",
        },
        {
          id: "g-blocked",
          status: "blocked_by_build",
          command: "pytest test_c.py",
          detail: longDetail,
          lastAttemptId: "att-2",
        },
        {
          id: "g-building",
          status: "building",
          command: "pytest test_d.py",
          lastAttemptId: "att-2",
        },
        {
          id: "g-checking",
          status: "checking",
          command: "pytest test_e.py",
          lastAttemptId: "att-2",
        },
        {
          id: "g-skipped",
          status: "skipped",
          command: "pytest test_f.py",
          detail: "Skipped after upstream build failure",
          lastAttemptId: "att-2",
        },
      ],
    } as unknown as Api.RunDetail;

    const attempts = [
      {
        attemptId: "att-1",
        runId: "run-goal-p0",
        laneId: "lane-1",
        commitRef: "8f4a21c9aaaa",
        summary: "initial partial pass",
        status: "judged",
        promoted: false,
        isFrontier: true,
      },
      {
        attemptId: "att-2",
        runId: "run-goal-p0",
        laneId: "lane-1",
        commitRef: "99bbccddeeff",
        parentId: "att-1",
        summary: "WIP sm70 patch",
        status: "judged",
        promoted: false,
      },
    ] as unknown as Api.AttemptSummary[];

    const html = renderToStaticMarkup(
      createElement(runSummaryMod.GoalSummaryMain, {
        ctx: {
          run,
          attempts,
          openNeeds: [],
          selectedAttemptId: "att-2",
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );

    assert.match(html, /2 \/ 6 goals met/);
    assert.match(html, /1 blocked by build/);
    assert.match(html, /data-testid="goal-frontier-bar"/);
    assert.match(html, /Frontier #1/);
    assert.match(html, /base 8f4a21c9/);
    assert.match(html, /WIP 1\/3 \(#2\)/);
    assert.match(html, /preserved across build failure/);
    assert.match(html, /Carried forward/);
    assert.match(html, /Blocked by build/);
    assert.match(html, /Building/);
    assert.match(html, /Checking/);
    assert.match(html, /Skipped/);
    assert.ok(
      html.includes(longDetail),
      "full untruncated g.detail must appear in GoalSummaryMain",
    );
    assert.match(html, /Review panel: Skipped/);
    assert.doesNotMatch(html, /exit 1/, "GoalSummaryMain must not fabricate exit 1");
    // Ensure zero simultaneous left-borders on GoalSummaryMain rows or frontier bar
    assert.doesNotMatch(
      html,
      /shadow-\[inset_2px_0_0_var\(--brand-accent\)\]/,
      "GoalSummaryMain rows and Frontier bar must never apply static/multi-row left borders",
    );
  });

  it("renders AttemptsGridCard lineage & Frontier marker with strictly 1-of-1 selected left border, and AttemptDiffPanel inline errors + diff toggle (GOAL-09, GOAL-14)", () => {
    const att1 = {
      attemptId: "att-1",
      runId: "r-goal",
      laneId: "lane-1",
      commitRef: "1111aaaa2222",
      baseCommitRef: "0000base1111",
      summary: "frontier baseline patch",
      status: "judged",
      promoted: false,
      verdictOutcome: "fail",
      isFrontier: true,
      frontierStage: "check_ok_partial_goals",
      durationMs: 42_500,
      seq: 1,
    } as unknown as Api.AttemptSummary & { seq: number };
    const att2 = {
      attemptId: "att-2",
      runId: "r-goal",
      laneId: "lane-1",
      commitRef: "3333cccc4444",
      parentId: "att-1",
      baseCommitRef: "1111aaaa2222",
      summary: "WIP build failure attempt",
      status: "judged",
      promoted: false,
      verdictOutcome: "invalid",
      jobError: "nvcc exited 2 on sm_70",
      stepResults: [
        {
          id: "build",
          kind: "build",
          outcome: "invalid",
          exitCode: 2,
          durationMs: 12_400,
          error: "line 148: undefined intrinsic __hmma\nninja: build stopped",
        },
        {
          id: "unit",
          kind: "check",
          outcome: "skipped",
          durationMs: 0,
          detail: "Skipped after build failure",
        },
      ],
      goalChecks: [
        {
          goalId: "sm70-kernel",
          passed: false,
          command: "pytest test_sm70.py",
          detail: "AssertionError: max abs diff 0.142 exceeded 1e-3",
        },
      ],
      seq: 2,
    } as unknown as Api.AttemptSummary & { seq: number };
    const att3 = {
      attemptId: "att-3",
      runId: "r-goal",
      laneId: "lane-2",
      commitRef: "5555eeee6666",
      parentId: "att-1",
      summary: "infra-aborted attempt",
      status: "aborted",
      promoted: false,
      jobOutcome: "crash_infra",
      abortedReason: "crash_infra: container wall failed",
      seq: 3,
    } as unknown as Api.AttemptSummary & { seq: number };

    const seqById = new Map<string, number>([
      ["att-1", 1],
      ["att-2", 2],
      ["att-3", 3],
    ]);

    const gridHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptsGridCard, {
        attempts: [att3, att2, att1],
        selectedAttemptId: "att-2",
        frontierAttemptId: "att-1",
        seqById,
        mode: "goal",
        onSelect: () => {},
      }),
    );

    assert.match(gridHtml, /data-testid="attempt-frontier-att-1"/);
    assert.match(gridHtml, /base #1/);
    assert.match(gridHtml, /HEAD \(0000bas\)/);
    assert.match(gridHtml, /Aborted \(Infra error\)/);
    const leftBorderMatches = gridHtml.match(/shadow-\[inset_2px_0_0_var\(--brand-accent\)\]/g);
    assert.equal(leftBorderMatches?.length, 1, "strictly 1-of-1 selected row gets left border");

    const run = {
      runId: "r-goal",
      campaignId: "cmp-1",
      mode: "goal",
      status: "running",
      live: true,
      createdAt: "2026-12-07T00:00:00.000Z",
      attemptsCount: 3,
      promotedCount: 0,
      heldCount: 0,
      invalidCount: 1,
      openNeedsCount: 0,
      campaignRevision: 1,
      judgeEpoch: 1,
      hasRepository: true,
      config: {},
      infraCrashStreak: 0,
      activeCampaignRevision: 1,
      goalFrontier: {
        frontierAttemptId: "att-1",
        frontierGeneration: 1,
        wipStreak: 1,
        wipLimit: 3,
        noProgressStreak: 1,
        epochBaseCommitRef: "0000base1111",
      },
    } as unknown as Api.RunDetail;

    const panelHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptDiffPanel, {
        attempt: att2,
        run,
        seqById,
        compareTo: "epoch_base",
        onChangeCompareTo: () => {},
        diffEntry: {
          loading: false,
          data: {
            attemptId: "att-2",
            runId: "r-goal",
            commitRef: "3333cccc4444",
            parentRef: "att-1",
            // Control returns the attempt's direct parent SHA in parentCommitRef even when
            // compareTo === "epoch_base"; UI must display run.goalFrontier.epochBaseCommitRef.
            parentCommitRef: "1111aaaa2222",
            files: ["src/mma/warp_mma.cu"],
            diffText: "@@ -1 +1 @@\n-old\n+new\n",
          },
        },
        busy: false,
        onRejudge: () => {},
        onInvalidate: () => {},
        onPromote: () => {},
      }),
    );

    assert.match(panelHtml, /data-testid="attempt-job-error"/);
    assert.match(panelHtml, /nvcc exited 2 on sm_70/);
    assert.match(panelHtml, /data-testid="step-error-build"/);
    assert.match(panelHtml, /line 148: undefined intrinsic __hmma/);
    assert.match(panelHtml, /data-testid="goal-check-detail-sm70-kernel"/);
    assert.match(panelHtml, /AssertionError: max abs diff 0\.142 exceeded 1e-3/);
    assert.match(panelHtml, /Incremental vs Parent/);
    assert.match(panelHtml, /Cumulative vs Epoch Base/);
    assert.match(panelHtml, /Epoch base: 0000base11\.\.3333cccc44/);
    assert.doesNotMatch(panelHtml, /Epoch base: 1111aaaa22/);
    assert.match(panelHtml, /base #1/);

    const parentPanelHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptDiffPanel, {
        attempt: att2,
        run,
        seqById,
        compareTo: "parent",
        onChangeCompareTo: () => {},
        diffEntry: {
          loading: false,
          data: {
            attemptId: "att-2",
            runId: "r-goal",
            commitRef: "3333cccc4444",
            parentRef: "att-1",
            parentCommitRef: "1111aaaa2222",
            files: ["src/mma/warp_mma.cu"],
            diffText: "@@ -1 +1 @@\n-old\n+new\n",
          },
        },
        busy: false,
        onRejudge: () => {},
        onInvalidate: () => {},
        onPromote: () => {},
      }),
    );
    assert.match(parentPanelHtml, /Parent #1: 1111aaaa22\.\.3333cccc44/);
  });

  it("renders incremental Goal progress honestly: Frontier & Target passed instead of Failed, Checks passed for review-skipped met goals, and Not targeted neutral checks", () => {
    const frontierAtt = {
      attemptId: "att-fr",
      runId: "r-inc",
      laneId: "lane-1",
      commitRef: "aaaa1111bbbb",
      summary: "pass medium goal",
      status: "judged",
      promoted: false,
      isFrontier: true,
      frontierStage: "check_ok_partial_goals",
      verdictOutcome: "fail",
      verdictSummary: "Goal checks failed: verifiers, review",
      goalChecks: [
        { goalId: "g-build", command: "./build", passed: true },
        { goalId: "g-short", command: "./short", passed: true, carriedForward: true },
        { goalId: "g-med", command: "./med", passed: true },
        {
          goalId: "g-long",
          command: "./long",
          passed: false,
          notTargeted: true,
          detail: "Not targeted in this attempt",
        },
      ],
      seq: 2,
    } as unknown as Api.AttemptSummary & { seq: number };

    const priorTargetPassAtt = {
      attemptId: "att-prev",
      runId: "r-inc",
      laneId: "lane-1",
      commitRef: "00001111aaaa",
      summary: "pass short goal",
      status: "judged",
      promoted: false,
      isFrontier: false,
      frontierStage: "check_ok_partial_goals",
      verdictOutcome: "fail",
      verdictSummary: "Goal checks failed: verifiers, review",
      goalChecks: [
        { goalId: "g-build", command: "./build", passed: true },
        { goalId: "g-short", command: "./short", passed: true },
        {
          goalId: "g-med",
          command: "./med",
          passed: false,
          detail: "Not targeted in this attempt",
        },
        {
          goalId: "g-long",
          command: "./long",
          passed: false,
          detail: "Not targeted in this attempt",
        },
      ],
      seq: 1,
    } as unknown as Api.AttemptSummary & { seq: number };

    const realFailAtt = {
      attemptId: "att-real-fail",
      runId: "r-inc",
      laneId: "lane-1",
      commitRef: "9999deadbeef",
      summary: "regressed short goal",
      status: "judged",
      promoted: false,
      isFrontier: false,
      frontierStage: "check_ok_partial_goals",
      verdictOutcome: "fail",
      verdictSummary: "Goal checks failed: verifiers",
      goalChecks: [
        { goalId: "g-build", command: "./build", passed: true },
        { goalId: "g-short", command: "./short", passed: false, detail: "exit 1" },
        {
          goalId: "g-long",
          command: "./long",
          passed: false,
          notTargeted: true,
          detail: "Not targeted in this attempt",
        },
      ],
      seq: 3,
    } as unknown as Api.AttemptSummary & { seq: number };

    // attemptVisual must show green Frontier and green Target passed, NOT red Failed!
    assert.deepEqual(runViewMod.attemptVisual(frontierAtt, undefined, "goal", "att-fr"), {
      tone: "good",
      label: "Frontier",
      chartStatus: "promoted",
    });
    assert.deepEqual(runViewMod.attemptVisual(priorTargetPassAtt, undefined, "goal", "att-fr"), {
      tone: "good",
      label: "Target passed",
      chartStatus: "promoted",
    });
    assert.deepEqual(runViewMod.attemptVisual(realFailAtt, undefined, "goal", "att-fr"), {
      tone: "wrong",
      label: "Failed",
      chartStatus: "regressed",
    });

    // Failed filter must exclude Frontier and Target passed attempts, keeping only genuine failures
    const allAtts = [realFailAtt, frontierAtt, priorTargetPassAtt];
    assert.deepEqual(
      runViewMod
        .filterAttemptsByStatus(allAtts, "failed", { frontierAttemptId: "att-fr" })
        .map((a) => a.attemptId),
      ["att-real-fail"],
    );

    const run = {
      runId: "r-inc",
      campaignId: "cmp-inc",
      mode: "goal",
      status: "running",
      live: true,
      createdAt: "2026-12-22T00:00:00.000Z",
      attemptsCount: 3,
      promotedCount: 0,
      heldCount: 0,
      invalidCount: 0,
      openNeedsCount: 0,
      campaignRevision: 1,
      judgeEpoch: 1,
      hasRepository: true,
      config: {},
      infraCrashStreak: 0,
      goals: [
        {
          id: "g-ram",
          status: "met",
          command: "./ram",
          reviewRequired: true,
          reviewStatus: "skipped",
          lastAttemptId: "att-fr",
        },
        {
          id: "g-next",
          status: "unmeasured",
          command: "./next",
          dependsOn: ["g-ram"],
        },
        {
          id: "g-wait",
          status: "unmeasured",
          command: "./wait",
          dependsOn: ["g-next"],
          waitingOnGoalIds: ["g-next"],
        },
      ],
      goalSummary: { met: 1, total: 3, failing: 0, measuring: 0, reviewPending: false },
      goalFrontier: {
        frontierAttemptId: "att-fr",
        frontierStage: "check_ok_partial_goals",
        frontierMetMask: ["g-ram"],
        frontierGeneration: 2,
      },
    } as unknown as Api.RunDetail;

    const summaryHtml = renderToStaticMarkup(
      createElement(runSummaryMod.GoalSummaryMain, {
        ctx: {
          run,
          attempts: [priorTargetPassAtt, frontierAtt],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );
    assert.match(summaryHtml, /Checks passed/);
    assert.match(summaryHtml, /Awaiting review/);
    assert.match(summaryHtml, /Pending/);
    assert.match(summaryHtml, /Waiting/);
    assert.doesNotMatch(summaryHtml, /Not targeted in this attempt/);
    assert.doesNotMatch(summaryHtml, />Failing</);

    // AttemptDiffPanel renders neutral Not targeted check and honest verdict summary
    const seqById = new Map<string, number>([
      ["att-prev", 1],
      ["att-fr", 2],
      ["att-real-fail", 3],
    ]);
    const diffPanelHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptDiffPanel, {
        attempt: frontierAtt,
        run,
        seqById,
        compareTo: "parent",
        onChangeCompareTo: () => {},
        diffEntry: { loading: false },
        busy: false,
        onRejudge: () => {},
        onInvalidate: () => {},
        onPromote: () => {},
      }),
    );
    assert.match(
      diffPanelHtml,
      /Targeted goals passed \(3\/4 met; 1 not targeted in this attempt\)/,
    );
    assert.match(diffPanelHtml, /Goal checks \(3\/3 checked passed · 1 not targeted\)/);
    assert.match(diffPanelHtml, />Not targeted</);
    assert.match(diffPanelHtml, />Carried</);
    assert.doesNotMatch(diffPanelHtml, /data-testid="goal-check-detail-g-long"/);
  });
});
