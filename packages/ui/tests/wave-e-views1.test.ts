import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ApiMod from "../src/app/api.ts";
import type * as CampaignFieldsMod from "../src/app/CampaignFields.tsx";
import type * as CampaignsMod from "../src/app/CampaignsView.tsx";
import type * as HomeMod from "../src/app/HomeView.tsx";
import type * as PickerMod from "../src/app/ResourceAllocationPicker.tsx";
import type * as RunSummaryMod from "../src/app/RunSummaryViews.tsx";
import type * as RunViewMod from "../src/app/RunView.tsx";
import type * as UiMod from "../src/app/ui.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = createThermiteClient({
  baseUrl: "http://127.0.0.1:8800",
  fetch: async () => new Response("{}", { status: 200 }),
});

function countPrimaryCtas(html: string): number {
  return (html.match(/(?:^|["\s])bg-primary(?=["\s]|$)/g) ?? []).length;
}

function makeHybridHostMachine(): ApiMod.MachineSummary {
  return {
    machineId: "mach_hybrid_1",
    name: "workstation-01",
    status: "online",
    wallPlugin: "container",
    wallVersion: "1.0.0",
    wallPassed: true,
    devices: [
      {
        id: "cuda-0",
        kind: "cuda",
        name: "NVIDIA RTX 4090",
        memoryBytes: 24 * 1024 ** 3,
        capabilities: ["cuda", "sm_89"],
        fractionalCapabilities: {
          supported: true,
          modes: ["mps_soft", "exclusive"],
          minMilliShare: 250,
          mpsPipeDir: "/tmp/nvidia-mps",
        },
      },
      {
        id: "cuda-1",
        kind: "cuda",
        name: "NVIDIA RTX 4090",
        memoryBytes: 24 * 1024 ** 3,
        capabilities: ["cuda", "sm_89"],
        fractionalCapabilities: {
          supported: true,
          modes: ["mps_soft", "exclusive"],
          minMilliShare: 250,
          mpsPipeDir: "/tmp/nvidia-mps",
        },
      },
      {
        id: "cpu-0",
        kind: "cpu",
        name: "AMD Threadripper (32 cores)",
        cpuCores: 32,
        memoryBytes: 128 * 1024 ** 3,
      },
    ],
    activeJobs: [],
    artifacts: [],
  };
}

function makeAttempt(
  overrides: Partial<ApiMod.AttemptSummary> & { attemptId: string },
): ApiMod.AttemptSummary {
  return {
    runId: "run_wave_e",
    laneId: "lane-1",
    commitRef: "abc1234567890",
    summary: `Attempt ${overrides.attemptId}`,
    status: "judged",
    promoted: false,
    createdAt: "2026-12-08T10:00:00.000Z",
    ...overrides,
  };
}

function makeRunDetail(overrides: Partial<ApiMod.RunDetail> = {}): ApiMod.RunDetail {
  return {
    runId: "run_wave_e",
    campaignId: "cmp_wave_e",
    campaignName: "matmul-cpu-demo",
    mode: "hill_climb",
    status: "running",
    live: false,
    createdAt: "2026-12-08T10:00:00.000Z",
    config: {},
    metricName: "time_ms",
    metricDirection: "min",
    baselineMetric: 18.4,
    championMetric: 7.12,
    championDeltaPct: 61.3,
    attemptsCount: 16,
    promotedCount: 8,
    ...overrides,
  };
}

describe("Wave E Stage 5a Part 1 — Home, Campaigns, RunView, RunSummaryViews, RunConfigSheet & ResourceAllocationPicker (REQ-105)", () => {
  let vite: ViteDevServer;
  let uiMod: typeof UiMod;
  let homeMod: typeof HomeMod;
  let campaignsMod: typeof CampaignsMod;
  let campaignFieldsMod: typeof CampaignFieldsMod;
  let runViewMod: typeof RunViewMod;
  let runSummaryMod: typeof RunSummaryMod;
  let pickerMod: typeof PickerMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    uiMod = (await vite.ssrLoadModule("/src/app/ui.tsx")) as typeof UiMod;
    homeMod = (await vite.ssrLoadModule("/src/app/HomeView.tsx")) as typeof HomeMod;
    campaignsMod = (await vite.ssrLoadModule("/src/app/CampaignsView.tsx")) as typeof CampaignsMod;
    campaignFieldsMod = (await vite.ssrLoadModule(
      "/src/app/CampaignFields.tsx",
    )) as typeof CampaignFieldsMod;
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
    runSummaryMod = (await vite.ssrLoadModule(
      "/src/app/RunSummaryViews.tsx",
    )) as typeof RunSummaryMod;
    pickerMod = (await vite.ssrLoadModule(
      "/src/app/ResourceAllocationPicker.tsx",
    )) as typeof PickerMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("resolves RunView ?attempt= deep-links without racing against default attempt selection", () => {
    const a1 = makeAttempt({ attemptId: "att_seed_01", status: "judged" });
    const a8 = makeAttempt({ attemptId: "att_seed_08", status: "promoted", promoted: true });
    const a16 = makeAttempt({ attemptId: "att_seed_16", status: "promoted", promoted: true });
    const chrono = [a1, a8, a16];
    const newestFirst = [a16, a8, a1];

    // 1. Before attempts load, do not apply deep-link key prematurely
    const loadingRes = runViewMod.resolveAttemptSelection({
      attempts: [],
      attemptsNewestFirst: [],
      currentSelectedId: "",
      initialAttemptId: "att_seed_08",
      deepLinkAppliedKey: "",
      runId: "run_1",
      championAttemptId: "att_seed_16",
    });
    assert.equal(loadingRes.nextSelectedId, null);
    assert.equal(loadingRes.applyDeepLinkKey, null);

    // 2. Once attempts load, select #8 and mark deep-link applied (never clobbered by champion #16!)
    const loadedRes = runViewMod.resolveAttemptSelection({
      attempts: chrono,
      attemptsNewestFirst: newestFirst,
      currentSelectedId: "",
      initialAttemptId: "att_seed_08",
      deepLinkAppliedKey: "",
      runId: "run_1",
      championAttemptId: "att_seed_16",
    });
    assert.equal(loadedRes.nextSelectedId, "att_seed_08");
    assert.equal(loadedRes.applyDeepLinkKey, "run_1:att_seed_08");

    // 3. Subsequent render after state update keeps #8 selected and does not re-trigger deep-link
    const stableRes = runViewMod.resolveAttemptSelection({
      attempts: chrono,
      attemptsNewestFirst: newestFirst,
      currentSelectedId: "att_seed_08",
      initialAttemptId: "att_seed_08",
      deepLinkAppliedKey: "run_1:att_seed_08",
      runId: "run_1",
      championAttemptId: "att_seed_16",
    });
    assert.equal(stableRes.nextSelectedId, null);
    assert.equal(stableRes.applyDeepLinkKey, null);

    // 4. User manually selecting #1 after deep-link is respected (not overridden by #8 or #16)
    const userClickRes = runViewMod.resolveAttemptSelection({
      attempts: chrono,
      attemptsNewestFirst: newestFirst,
      currentSelectedId: "att_seed_01",
      initialAttemptId: "att_seed_08",
      deepLinkAppliedKey: "run_1:att_seed_08",
      runId: "run_1",
      championAttemptId: "att_seed_16",
    });
    assert.equal(userClickRes.nextSelectedId, null);
    assert.equal(userClickRes.applyDeepLinkKey, null);

    // 5. Navigating to a new ?attempt= prefix on the same run selects the new attempt
    const prefixRes = runViewMod.resolveAttemptSelection({
      attempts: chrono,
      attemptsNewestFirst: newestFirst,
      currentSelectedId: "att_seed_08",
      initialAttemptId: "att_seed_01",
      deepLinkAppliedKey: "run_1:att_seed_08",
      runId: "run_1",
      championAttemptId: "att_seed_16",
    });
    assert.equal(prefixRes.nextSelectedId, "att_seed_01");
    assert.equal(prefixRes.applyDeepLinkKey, "run_1:att_seed_01");

    // 6. Without ?attempt=, falls back to champion -> held -> newest
    const defaultRes = runViewMod.resolveAttemptSelection({
      attempts: chrono,
      attemptsNewestFirst: newestFirst,
      currentSelectedId: "",
      deepLinkAppliedKey: "",
      runId: "run_1",
      championAttemptId: "att_seed_16",
    });
    assert.equal(defaultRes.nextSelectedId, "att_seed_16");
    assert.equal(defaultRes.applyDeepLinkKey, null);
  });

  it("enforces Control's improvement-positive delta contract across ui.tsx, RunSummaryViews, and RunView", () => {
    // Control always orients metricDelta and championDeltaPct as improvement-positive
    // (+ = improvement, - = regression) for BOTH direction: "min" and direction: "max".
    assert.equal(uiMod.deltaTone(61.3, "min"), "good");
    assert.equal(uiMod.deltaTone(-9.0, "min"), "wrong");
    assert.equal(uiMod.deltaTone(0, "min"), "none");
    assert.equal(uiMod.deltaTone(undefined, "min"), "none");
    assert.equal(uiMod.deltaTone(Number.NaN, "min"), "none");

    assert.equal(uiMod.deltaTone(14.2, "max"), "good");
    assert.equal(uiMod.deltaTone(-8.5, "max"), "wrong");
    assert.equal(uiMod.deltaTone(14.2), "good");
    assert.equal(uiMod.deltaTone(-8.5), "wrong");

    assert.equal(runViewMod.deltaColorClass(61.3, "min"), "text-good");
    assert.equal(runViewMod.deltaColorClass(-9.0, "min"), "text-wrong");
    assert.equal(runViewMod.deltaColorClass(14.2, "max"), "text-good");
    assert.equal(runViewMod.deltaColorClass(-8.5, "max"), "text-wrong");

    // RunList renders text-good for positive improvement delta on direction: "min"
    // and keeps 8/16 promoted progress visible alongside championMetric & championDeltaPct.
    const runListHtml = renderToStaticMarkup(
      createElement(uiMod.RunList, {
        runs: [
          makeRunDetail({
            championDeltaPct: 61.3,
            championMetric: 7.12,
            metricDirection: "min",
            attemptsCount: 16,
            promotedCount: 8,
          }),
          makeRunDetail({
            runId: "run_regressed",
            championDeltaPct: -9.0,
            championMetric: 20.1,
            metricDirection: "min",
            attemptsCount: 4,
            promotedCount: 0,
          }),
        ],
        emptyText: "none",
      }),
    );
    assert.match(runListHtml, /text-good[^>]*>\+61\.3%</);
    assert.doesNotMatch(runListHtml, /text-wrong[^>]*>\+61\.3%</);
    assert.match(runListHtml, /8\/16 promoted/);
    assert.match(runListHtml, /text-wrong[^>]*>-9\.0%</);

    // HillClimbSummaryMain renders green +61.3% vs baseline and marks negative-delta attempts as regressed
    const hillHtml = renderToStaticMarkup(
      createElement(runSummaryMod.HillClimbSummaryMain, {
        ctx: {
          run: makeRunDetail({ championDeltaPct: 61.3, metricDirection: "min" }),
          attempts: [
            makeAttempt({
              attemptId: "att_1",
              candidatePrimary: 7.12,
              metricDelta: 14.2,
              status: "promoted",
              promoted: true,
            }),
            makeAttempt({
              attemptId: "att_2",
              candidatePrimary: 20.06,
              metricDelta: -9.0,
              status: "judged",
              promoted: false,
            }),
          ],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );
    assert.match(hillHtml, /text-good[^>]*>\+61\.3% vs baseline/);
    assert.match(hillHtml, /#2 \(#2\):[^<]*· regressed/);
    assert.doesNotMatch(hillHtml, /#2 \(#2\):[^<]*· neutral/);

    // AttemptsGridCard renders text-good for +14.2% and text-wrong for -9.0% when metricDirection === "min"
    const hillAttempts = [
      { ...makeAttempt({ attemptId: "att_imp", metricDelta: 14.2, promoted: true }), seq: 1 },
      { ...makeAttempt({ attemptId: "att_reg", metricDelta: -9.0 }), seq: 2 },
    ];
    const gridHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptsGridCard, {
        attempts: hillAttempts,
        mode: "hill_climb",
        metricDirection: "min",
        onSelect: () => {},
      }),
    );
    assert.match(gridHtml, /text-good[^>]*>\+14\.2%</);
    assert.doesNotMatch(gridHtml, /text-wrong[^>]*>\+14\.2%</);
    assert.match(gridHtml, /text-wrong[^>]*>-9\.0%</);
    assert.doesNotMatch(gridHtml, /text-good[^>]*>-9\.0%</);

    // "Regressed" filter matches negative metricDelta (< 0) for BOTH direction: "min" and "max"
    assert.deepEqual(
      runViewMod
        .filterAttemptsByStatus(hillAttempts, "regressed", { metricDirection: "min" })
        .map((a) => a.attemptId),
      ["att_reg"],
    );
    assert.deepEqual(
      runViewMod
        .filterAttemptsByStatus(hillAttempts, "regressed", { metricDirection: "max" })
        .map((a) => a.attemptId),
      ["att_reg"],
    );
  });

  it("enforces max-1 primary CTA on HomeView & RunView, compacts sidebar/activity text, and polishes Goal/Attempts UX", () => {
    // HomeView renders strictly 1 primary CTA (New campaign) and zero decorative arrows
    const homeHtml = renderToStaticMarkup(
      createElement(homeMod.HomeView, {
        client: MOCK_CLIENT,
      }),
    );
    assert.equal(countPrimaryCtas(homeHtml), 1, "HomeView must render strictly 1 bg-primary CTA");
    assert.match(homeHtml, /New campaign/);
    const homeSrc = readFileSync(resolve(UI_ROOT, "src/app/HomeView.tsx"), "utf8");
    assert.doesNotMatch(homeSrc, /View all →|Open Explorer →/);
    assert.equal(
      (homeSrc.match(/look="main"/g) ?? []).length,
      1,
      'HomeView.tsx must declare only 1 look="main" CTA',
    );

    // Compact sidebar status word prevents squishing long run names
    assert.equal(
      uiMod.formatRunSidebarWord({
        ...makeRunDetail({
          mode: "research",
          championDeltaPct: undefined,
          progressSummary: "2 hypotheses active · 3 sources archived",
        }),
      }),
      "2 hyp",
    );
    assert.equal(
      uiMod.formatRunSidebarWord({
        ...makeRunDetail({
          mode: "goal",
          championDeltaPct: undefined,
          goalSummary: { met: 3, total: 5, failing: 1, measuring: 1, reviewPending: false },
        }),
      }),
      "3/5",
    );

    // Compact human activity summaries for research.* and idea.* events (zero raw slugs or JSON dumps)
    const runNames = new Map([["run_r1", "kv-cache-research"]]);
    const propSummary = uiMod.formatEventSummary(
      {
        seq: 10,
        at: Date.now(),
        type: "research.question_proposed",
        runId: "run_r1",
        machineId: null,
        payload: {
          question: { id: "q4", text: "Does FP8 outperform INT4 at 128k?" },
        },
      },
      runNames,
    );
    assert.match(
      propSummary,
      /kv-cache-research: Proposed question \(q4\): Does FP8 outperform INT4/,
    );
    assert.doesNotMatch(propSummary, /research\.question_proposed/);
    assert.equal(uiMod.eventTone({ type: "research.question_proposed", payload: {} }), "needs");

    const gradeSummary = uiMod.formatEventSummary(
      {
        seq: 11,
        at: Date.now(),
        type: "research.grade_updated",
        runId: "run_r1",
        machineId: null,
        payload: {
          questionId: "q1",
          grade: "thorough",
          rationale: "Verified against archived tables.",
        },
      },
      runNames,
    );
    assert.match(gradeSummary, /Graded q1 → Thorough/);
    assert.equal(
      uiMod.eventTone({ type: "research.grade_updated", payload: { grade: "thorough" } }),
      "good",
    );

    const jsonDumpSummary = uiMod.formatEventSummary({
      seq: 12,
      at: Date.now(),
      type: "attempt.submitted",
      runId: "run_r1",
      machineId: null,
      payload: { laneId: "lane-1", summary: '{"raw":"noise","tokens":999}' },
    });
    assert.doesNotMatch(jsonDumpSummary, /\{"raw"/);

    // RunNeedCard never emits a competing bg-primary CTA, deduplicates redundant proposal summary,
    // and classifyRunNeedStatus classifies research_question_proposal as Running · Needs review
    const dupProposalHtml = renderToStaticMarkup(
      createElement(runViewMod.RunNeedCard, {
        need: {
          needId: "need_rq_dup",
          runId: "run_r1",
          kind: "research_question_proposal",
          scope: { kind: "run" },
          summary:
            "Propose research hypothesis q4: Does FP8 E4M3 KV-cache quantization outperform INT4 at 128k context?",
          status: "open",
          createdAt: "2026-12-08T10:00:00.000Z",
          questionProposal: {
            id: "q4",
            text: "Does FP8 E4M3 KV-cache quantization outperform INT4 in tail latency at 128k context?",
            kind: "hypothesis",
            targetGrade: "solid",
            proposedBy: "worker:q1",
          },
        } as ApiMod.NeedSummary,
        note: "",
        onNoteChange: () => {},
        onResolve: () => {},
      }),
    );
    assert.equal(countPrimaryCtas(dupProposalHtml), 0, "RunNeedCard must not emit bg-primary CTAs");
    assert.doesNotMatch(dupProposalHtml, /Propose research hypothesis q4:/);

    const needClassification = runViewMod.classifyRunNeedStatus("running", [
      { kind: "research_question_proposal" },
    ]);
    assert.equal(needClassification.isBlocked, false);
    assert.equal(needClassification.label, "Running · Needs review");

    // GoalSummaryMain: collapsible 4-step pipeline, Frontier Revert button, and System-1 verifier badge
    const goalRun = makeRunDetail({
      mode: "goal",
      status: "running",
      goalFrontier: {
        frontierAttemptId: "att_f2",
        frontierStage: "check_ok_partial_goals",
        frontierMetMask: ["g1"],
        wipStreak: 1,
        wipLimit: 3,
      },
      goals: [
        {
          id: "g1",
          status: "met",
          command: "pytest",
          lastAttemptId: "att_f2",
        },
        {
          id: "g2",
          status: "checking",
          command: "bench",
          reviewRequired: true,
        },
      ],
      config: {
        goals: [
          { id: "g1", kind: "deterministic" },
          { id: "g2", kind: "hybrid", judgeId: "decision-s1" },
        ],
      },
    });
    const goalHtml = renderToStaticMarkup(
      createElement(runSummaryMod.GoalSummaryMain, {
        client: MOCK_CLIENT,
        ctx: {
          run: goalRun,
          attempts: [makeAttempt({ attemptId: "att_f2", isFrontier: true })],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );
    assert.match(goalHtml, /data-testid="goal-pipeline-fold"/);
    assert.doesNotMatch(goalHtml, /data-testid="goal-pipeline-fold"[^>]*\bopen\b/);
    assert.match(goalHtml, /data-testid="goal-pipeline-step-patch"/);
    assert.match(goalHtml, /data-testid="goal-pipeline-step-building"/);
    assert.match(goalHtml, /data-testid="goal-pipeline-step-verifying"/);
    assert.match(goalHtml, /data-testid="goal-pipeline-step-judging"/);
    assert.match(goalHtml, /data-testid="btn-inspect-frontier"/);
    assert.match(goalHtml, /data-testid="btn-revert-frontier"/);
    assert.match(goalHtml, /Revert/);
    assert.match(goalHtml, /data-testid="goal-system1-badge-g2"/);
    assert.equal(
      runSummaryMod.formatGoalVerifierType({ reviewRequired: false }, { judgeId: "decision-s1" }),
      "System-1",
    );

    // GoalListEditor includes System-1 judge option and renders System-1 badge & judgeId input
    const goalEditorHtml = renderToStaticMarkup(
      createElement(campaignFieldsMod.GoalListEditor, {
        idPrefix: "g",
        defaultExpandedKeys: ["k1"],
        items: [
          {
            key: "k1",
            id: "latency",
            run: "bench",
            metric: "",
            op: "",
            value: "",
            review: false,
            kind: "hybrid",
            judgeId: "decision-s1",
          },
        ],
        onChange: () => {},
      }),
    );
    assert.match(goalEditorHtml, /<option[^>]*value="system1"[^>]*>System-1<\/option>/);
    assert.match(goalEditorHtml, /data-testid="g-kind-badge-0"[^>]*>System-1</);
    assert.match(goalEditorHtml, /System-1 judge ID/);

    // AttemptsGridCard renders Goal status filter controls and filters accurately
    const goalAttempts = [
      { ...makeAttempt({ attemptId: "att_f", isFrontier: true }), seq: 1 },
      {
        ...makeAttempt({ attemptId: "att_p", frontierStage: "check_ok_partial_goals" }),
        seq: 2,
      },
      { ...makeAttempt({ attemptId: "att_fail", verdictOutcome: "fail" }), seq: 3 },
      { ...makeAttempt({ attemptId: "att_ab", status: "aborted" }), seq: 4 },
    ];
    assert.deepEqual(
      runViewMod
        .filterAttemptsByStatus(goalAttempts, "frontier", { frontierAttemptId: "att_f" })
        .map((a) => a.attemptId),
      ["att_f"],
    );
    assert.deepEqual(
      runViewMod.filterAttemptsByStatus(goalAttempts, "partial").map((a) => a.attemptId),
      ["att_p"],
    );
    assert.deepEqual(
      runViewMod.filterAttemptsByStatus(goalAttempts, "failed").map((a) => a.attemptId),
      ["att_fail"],
    );
    assert.deepEqual(
      runViewMod.filterAttemptsByStatus(goalAttempts, "aborted").map((a) => a.attemptId),
      ["att_ab"],
    );
    const goalGridHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptsGridCard, {
        attempts: goalAttempts,
        mode: "goal",
        onSelect: () => {},
      }),
    );
    assert.match(goalGridHtml, /data-testid="attempts-filter-bar"/);
    assert.match(goalGridHtml, />Frontier</);
    assert.match(goalGridHtml, />Partial</);
    assert.match(goalGridHtml, />Failed</);
    assert.match(goalGridHtml, />Aborted</);
  });

  it("splits #/campaigns index cleanly from #/campaigns/new creation workbench while preserving Wave A & Wave C seams", () => {
    // #/campaigns (isNew undefined / false) renders index view, zero creator form, sole primary CTA
    const indexHtml = renderToStaticMarkup(
      createElement(campaignsMod.CampaignsView, {
        client: MOCK_CLIENT,
        onNavigate: () => {},
      }),
    );
    assert.match(indexHtml, /data-testid="campaigns-index-view"/);
    assert.match(indexHtml, />Campaigns</);
    assert.match(indexHtml, /New campaign/);
    assert.equal(countPrimaryCtas(indexHtml), 1, "Campaigns index must have 1 primary CTA");
    assert.doesNotMatch(indexHtml, /data-testid="campaigns-create-view"/);
    assert.doesNotMatch(indexHtml, /data-testid="fold-advanced"/);

    // filterCampaignIndexRuns filters by mode and query
    const sampleRuns = [
      makeRunDetail({ runId: "r_hc", campaignName: "matmul-cpu", mode: "hill_climb" }),
      makeRunDetail({ runId: "r_goal", campaignName: "cuda-fp8", mode: "goal" }),
      makeRunDetail({ runId: "r_res", campaignName: "kv-survey", mode: "research" }),
    ];
    assert.deepEqual(
      campaignsMod
        .filterCampaignIndexRuns(sampleRuns, { mode: "goal", query: "" })
        .map((r) => r.runId),
      ["r_goal"],
    );
    assert.deepEqual(
      campaignsMod
        .filterCampaignIndexRuns(sampleRuns, { mode: "all", query: "kv-survey" })
        .map((r) => r.runId),
      ["r_res"],
    );

    // #/campaigns/new (isNew: true) renders creator workbench, Wave A picker button, Wave C fold-advanced,
    // emits onChampion: none when repo is blank, and deduplicates blank-repo Ready banner
    const createHtml = renderToStaticMarkup(
      createElement(campaignsMod.CampaignsView, {
        client: MOCK_CLIENT,
        onNavigate: () => {},
        isNew: true,
      }),
    );
    assert.match(createHtml, /data-testid="campaigns-create-view"/);
    assert.match(createHtml, /data-testid="campaigns-change-template-btn"/);
    assert.match(createHtml, /data-testid="fold-advanced"/);
    assert.match(createHtml, /onChampion:\s*none/);
    assert.match(createHtml, /data-testid="git-preflight-internal-managed"/);
    assert.doesNotMatch(createHtml, /data-testid="preflight-aside-internal-repo"/);
    assert.equal(countPrimaryCtas(createHtml), 1, "New campaign workbench must have 1 primary CTA");
  });

  it("computes mode-aware CPU vs GPU vs Research slot math in ResourceAllocationPicker and upholds Magnesium guardrails", () => {
    const hybrid = makeHybridHostMachine();

    // 1. CPU-targeted run on a host that ALSO has 2 GPUs must NOT partition GPUs
    const cpuPools = pickerMod.buildAutoBalancedPools([hybrid], "cpu", 1);
    assert.equal(cpuPools.length, 1);
    assert.equal(cpuPools[0]?.role, "shared");
    assert.equal(cpuPools[0]?.gpuShare, 0);
    assert.equal(cpuPools[0]?.devices, undefined);

    const cpuHtml = renderToStaticMarkup(
      createElement(pickerMod.FractionalPoolAllocator, {
        multiMachine: true,
        compact: true,
        mode: "goal",
        targetDevice: "cpu",
        machines: [hybrid],
        runs: [],
        value: {},
        onChange: () => {},
        parallelism: { workerLanes: 1, judgeConcurrency: 1 },
        liveUtilization: {
          workerLanes: 1,
          activeWorkerLanes: 1,
          judgeConcurrency: 1,
          workerSlotsTotal: 28,
          workerSlotsUsed: 1,
          judgeSlotsTotal: 28,
          judgeSlotsUsed: 0,
        },
      }),
    );
    assert.match(cpuHtml, /CPU pool → 28 worker \+ 28 judge slots/);
    assert.match(cpuHtml, /CPU host pool · 1 lane/);
    assert.doesNotMatch(cpuHtml, /GPUs? @/);
    assert.doesNotMatch(cpuHtml, /dedicated GPU/);
    assert.doesNotMatch(cpuHtml, /GPU Share per experiment/);

    // 2. CUDA-targeted run on the exact same machine partitions both GPUs properly
    const cudaPools = pickerMod.buildAutoBalancedPools([hybrid], "cuda", 0.5);
    assert.equal(cudaPools.length, 2);
    assert.ok(cudaPools.some((p) => p.role === "worker" && p.devices?.length === 1));
    assert.ok(cudaPools.some((p) => p.role === "judge" && p.devices?.length === 1));

    const cudaHtml = renderToStaticMarkup(
      createElement(pickerMod.FractionalPoolAllocator, {
        multiMachine: true,
        compact: true,
        mode: "goal",
        targetDevice: "cuda",
        machines: [hybrid],
        runs: [],
        value: {},
        onChange: () => {},
        parallelism: { workerLanes: 2, judgeConcurrency: 1, experimentDemand: { gpuShare: 0.5 } },
      }),
    );
    assert.match(cudaHtml, /2 GPUs @ 0\.5× → 2 worker \+ 2 judge slots/);
    assert.match(cudaHtml, /GPU Share per experiment/);

    // 3. Research mode reports no GPU hardware pool required
    const researchHtml = renderToStaticMarkup(
      createElement(pickerMod.FractionalPoolAllocator, {
        multiMachine: true,
        compact: true,
        mode: "research",
        targetDevice: "cpu",
        machines: [hybrid],
        runs: [],
        value: {},
        onChange: () => {},
      }),
    );
    assert.match(researchHtml, /No GPU hardware pool required in Research mode/);

    // 4. Static invariants across all 8 owned source files
    const ownedFiles = [
      "src/app/HomeView.tsx",
      "src/app/ui.tsx",
      "src/app/CampaignsView.tsx",
      "src/app/CampaignFields.tsx",
      "src/app/RunView.tsx",
      "src/app/RunSummaryViews.tsx",
      "src/app/RunConfigSheet.tsx",
      "src/app/ResourceAllocationPicker.tsx",
    ] as const;
    for (const rel of ownedFiles) {
      const src = readFileSync(resolve(UI_ROOT, rel), "utf8");
      assert.doesNotMatch(src, /\bfetch\s*\(/, `${rel}: raw fetch() forbidden`);
      assert.doesNotMatch(src, /<select\b/, `${rel}: raw <select> forbidden`);
      assert.doesNotMatch(
        src,
        /<input\b[^>]*type=["']checkbox["']/,
        `${rel}: raw checkbox forbidden`,
      );
      assert.doesNotMatch(
        src,
        /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent)\b/,
        `${rel}: static colored left border forbidden`,
      );
    }

    const runConfigSrc = readFileSync(resolve(UI_ROOT, "src/app/RunConfigSheet.tsx"), "utf8");
    assert.equal(
      (runConfigSrc.match(/slot="campaign\.advanced\.section"/g) ?? []).length,
      2,
      "RunConfigSheet must preserve campaign.advanced.section in both Advanced folds",
    );
  });
});
