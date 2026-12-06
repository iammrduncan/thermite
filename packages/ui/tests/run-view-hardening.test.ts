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
import { createRunLiveStore } from "../src/app/useRunLiveStream.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

describe("RunView P3 state-machine hardening UI contracts (HIGH-04, HIGH-05, MED-06)", () => {
  let vite: ViteDevServer;
  let runViewMod: typeof RunViewMod;
  let runSummaryMod: typeof RunSummaryMod;
  let campaignFieldsMod: typeof CampaignFieldsMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof runViewMod;
    runSummaryMod = (await vite.ssrLoadModule(
      "/src/app/RunSummaryViews.tsx",
    )) as typeof runSummaryMod;
    campaignFieldsMod = (await vite.ssrLoadModule(
      "/src/app/CampaignFields.tsx",
    )) as typeof CampaignFieldsMod;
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
});
