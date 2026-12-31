import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as AppMod from "../src/App.tsx";
import type * as AgentThreadMod from "../src/app/AgentThreadView.tsx";
import type * as ApiMod from "../src/app/api.ts";
import type * as HomeViewMod from "../src/app/HomeView.tsx";
import type * as RunSummaryMod from "../src/app/RunSummaryViews.tsx";
import type * as RunViewMod from "../src/app/RunView.tsx";
import type * as RunBreakersMod from "../src/app/run-breakers.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

describe("Worker-Verified Submission Loop UI contracts (M4 / REQ-115)", () => {
  let vite: ViteDevServer;
  let apiMod: typeof ApiMod;
  let appMod: typeof AppMod;
  let homeViewMod: typeof HomeViewMod;
  let runBreakersMod: typeof RunBreakersMod;
  let runSummaryMod: typeof RunSummaryMod;
  let runViewMod: typeof RunViewMod;
  let agentThreadMod: typeof AgentThreadMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof ApiMod;
    appMod = (await vite.ssrLoadModule("/src/App.tsx")) as typeof AppMod;
    homeViewMod = (await vite.ssrLoadModule("/src/app/HomeView.tsx")) as typeof HomeViewMod;
    runBreakersMod = (await vite.ssrLoadModule(
      "/src/app/run-breakers.ts",
    )) as typeof RunBreakersMod;
    runSummaryMod = (await vite.ssrLoadModule(
      "/src/app/RunSummaryViews.tsx",
    )) as typeof RunSummaryMod;
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
    agentThreadMod = (await vite.ssrLoadModule(
      "/src/app/AgentThreadView.tsx",
    )) as typeof AgentThreadMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("routes Api.getRun and Api.listNeeds strictly through @thermite/core/client (UI-on-Top)", async () => {
    const calls: Array<{ action: string; input: unknown }> = [];
    const client = {
      async call(action: string, input: unknown) {
        calls.push({ action, input });
        if (action === "runs.get") {
          return {
            runId: "run_wvs_1",
            campaignId: "camp_1",
            mode: "hill_climb",
            status: "running",
            live: true,
            createdAt: "2026-12-10T00:00:00Z",
            config: {},
            lanes: [
              {
                laneId: "lane-1",
                status: "active",
                workingPhase: "ready",
                activeIdeaId: "idea_fp8_1",
                lastPreview: {
                  treeHash: "4e91b0a123456789",
                  commitRef: "refs/thermite/runs/run_wvs_1/wip/lane-1/1",
                  outcome: "ok",
                  targetIdeaId: "idea_fp8_1",
                  at: 1700000000000,
                },
              },
            ],
          };
        }
        return {
          needs: [
            {
              needId: "need_wb_1",
              runId: "run_wvs_1",
              kind: "worker_blocked",
              summary: "Missing fixture file",
              status: "open",
              scope: { laneId: "lane-1", goalId: "smoke-short" },
              blocker: {
                category: "missing_asset",
                laneId: "lane-1",
                goalId: "smoke-short",
                deviceLabel: "cuda-1",
                evidence: "ENOENT: /data/fixture.bin",
                judgeJobsWasted: 0,
              },
            },
          ],
        };
      },
    } as unknown as ThermiteClient;

    const run = await apiMod.getRun(client, "run_wvs_1");
    const needs = await apiMod.listNeeds(client, { status: "open" });

    assert.deepEqual(calls, [
      { action: "runs.get", input: { runId: "run_wvs_1" } },
      { action: "needs.list", input: { status: "open" } },
    ]);
    assert.equal(run.lanes?.[0]?.activeIdeaId, "idea_fp8_1");
    assert.equal(run.lanes?.[0]?.lastPreview?.targetIdeaId, "idea_fp8_1");
    assert.equal(needs.needs[0]?.blocker?.category, "missing_asset");
    assert.equal(needs.needs[0]?.scope?.goalId, "smoke-short");
  });

  it("scopes worker_blocked redirect action strictly to Goal blockers and parses #/runs/:id?tab=", () => {
    const goalActions = apiMod.getNeedResolutionActions("worker_blocked", {
      goalId: "smoke-short",
    });
    assert.deepEqual(
      goalActions.map((a) => [a.resolution, a.label]),
      [
        ["dismiss", "Dismiss"],
        ["override", "Redirect lane to other goal"],
        ["resume", "Resolve & resume lane"],
      ],
    );

    const hcActions = apiMod.getNeedResolutionActions("worker_blocked");
    assert.deepEqual(
      hcActions.map((a) => [a.resolution, a.label]),
      [
        ["dismiss", "Dismiss"],
        ["resume", "Resolve & resume lane"],
      ],
    );

    assert.deepEqual(appMod.parseHash("#/runs/run_goal_1?tab=live&attempt=att_7"), {
      kind: "run",
      runId: "run_goal_1",
      attemptId: "att_7",
      tab: "live",
    });
  });

  it("renders GoalSummaryMain Lab Bench strip, dependsOn sublines, and omits strip for legacy runs", () => {
    const legacyRun: ApiMod.RunDetail = {
      runId: "run_legacy",
      campaignId: "camp_legacy",
      mode: "goal",
      status: "running",
      live: true,
      createdAt: "2026-12-10T00:00:00Z",
      config: {},
      lanes: [{ laneId: "lane-1", status: "active" }],
      goals: [{ id: "g1", status: "failing", command: "pytest" }],
    };
    const legacyHtml = renderToStaticMarkup(
      createElement(runSummaryMod.GoalSummaryMain, {
        ctx: {
          run: legacyRun,
          attempts: [],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );
    assert.doesNotMatch(legacyHtml, /data-testid="goal-lanes-lab-strip"/);
    assert.doesNotMatch(legacyHtml, /data-testid="goal-pipeline-fold"/);

    const wvsRun: ApiMod.RunDetail = {
      runId: "run_goal_wvs",
      campaignId: "camp_goal",
      mode: "goal",
      status: "running",
      live: true,
      createdAt: "2026-12-10T00:00:00Z",
      assignedDeviceLabel: "cuda-0 (judge), cuda-1 (worker)",
      config: {},
      lanes: [
        {
          laneId: "lane-1",
          status: "active",
          workingPhase: "previewing",
          activeGoalId: "smoke-short",
          workerDeviceLabel: "cuda-1",
          judgeDeviceLabel: "cuda-0",
          wipTreeHash: "8f3a1c29d4b1e770",
          wipTurns: 2,
          shelvedCount: 1,
          lastPreview: {
            treeHash: "8f3a1c29d4b1e770",
            commitRef: "refs/thermite/runs/run_goal_wvs/wip/lane-1/2",
            outcome: "invalid",
            matchesWorktree: true,
            buildPassed: true,
            checkPassed: true,
            passedGoalIds: [],
            failedGoalIds: ["smoke-short"],
            targetGoalId: "smoke-short",
            checksPassed: 2,
            checksTotal: 3,
            deviceLabel: "cuda-1",
            judgeUntouched: true,
            at: 1700000000000,
          },
        },
      ],
      goals: [
        { id: "build-sm90", status: "met", command: "./verify_ptx" },
        {
          id: "smoke-short",
          status: "failing",
          command: "./smoke_short",
          dependsOn: ["build-sm90"],
          activeLaneId: "lane-1",
        },
        {
          id: "throughput-medium",
          status: "unmeasured",
          command: "./bench_medium",
          dependsOn: ["smoke-short"],
          waitingOnGoalIds: ["smoke-short"],
        },
      ],
    };
    const wvsHtml = renderToStaticMarkup(
      createElement(runSummaryMod.GoalSummaryMain, {
        ctx: {
          run: wvsRun,
          attempts: [],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );
    assert.match(wvsHtml, /data-testid="goal-lanes-lab-strip"/);
    assert.match(wvsHtml, /smoke-short/);
    assert.match(wvsHtml, /build ✓/);
    assert.match(wvsHtml, /check ✓/);
    assert.match(wvsHtml, /2 WIP checkpoints · 1 shelved/);
    assert.match(wvsHtml, /after: build-sm90 ✓/);
    assert.match(wvsHtml, /waiting on: smoke-short/);
    assert.doesNotMatch(wvsHtml, /data-testid="goal-pipeline-fold"/);
  });

  it("renders HillClimbSummaryMain Lab Bench delta and shelved discard_wip row", () => {
    const hcRun: ApiMod.RunDetail = {
      runId: "run_hc_wvs",
      campaignId: "camp_hc",
      mode: "hill_climb",
      status: "running",
      live: true,
      createdAt: "2026-12-10T00:00:00Z",
      metricName: "time_ms",
      metricDirection: "min",
      assignedDeviceLabel: "cuda-0 (judge), cuda-1 (worker)",
      config: {},
      lanes: [
        {
          laneId: "lane-1",
          status: "active",
          workingPhase: "ready",
          activeIdeaId: "idea_wmma",
          workerDeviceLabel: "cuda-1",
          judgeDeviceLabel: "cuda-0",
          wipTreeHash: "4e91b0a77",
          wipTurns: 1,
          shelvedCount: 1,
          lastPreview: {
            treeHash: "4e91b0a77",
            commitRef: "refs/thermite/runs/run_hc_wvs/wip/lane-1/1",
            outcome: "ok",
            matchesWorktree: true,
            buildPassed: true,
            checkPassed: true,
            targetIdeaId: "idea_wmma",
            primary: 37.8,
            baselinePrimary: 41.2,
            relativeDeltaPct: 8.3,
            guardsOk: true,
            metricUnit: "ms",
            metricDirection: "min",
            judgeLabel: "cuda-0",
            judgeUntouched: false,
            at: 1700000000000,
          },
          recentShelved: [
            {
              seq: 1,
              ref: "shelved/lane-1/1",
              reason: "Regressed +9.0% on worker GPU",
              primary: 44.9,
              baselinePrimary: 41.2,
              relativeDeltaPct: -9.0,
              metricSummary: "44.9 ms (+9.0%)",
              at: 1700000000000,
            },
          ],
        },
      ],
    };
    const hcHtml = renderToStaticMarkup(
      createElement(runSummaryMod.HillClimbSummaryMain, {
        ctx: {
          run: hcRun,
          attempts: [],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );
    assert.match(hcHtml, /data-testid="hill-lab-bench-strip"/);
    assert.match(hcHtml, /41\.2 ms/);
    assert.match(hcHtml, /37\.8 ms/);
    assert.match(hcHtml, /-8\.3%/);
    assert.match(hcHtml, /tree 4e91b0a verified/);
    assert.match(hcHtml, /data-testid="hill-shelved-wip-row"/);
    assert.match(hcHtml, /0 Judge trials burned/);
  });

  it("renders RunNeedCard worker_blocked metadata and scopes redirect via blocker or scope goalId", () => {
    const goalBlockedNeed: ApiMod.NeedSummary = {
      needId: "need_wb_goal",
      runId: "run_goal_wvs",
      kind: "worker_blocked",
      summary: "Tokenizer file missing in mounted dataset",
      status: "open",
      scope: { laneId: "lane-1", goalId: "smoke-short" },
      blocker: {
        category: "missing_asset",
        laneId: "lane-1",
        goalId: "smoke-short",
        deviceLabel: "cuda-1",
        evidence: "FileNotFoundError: /models/tokenizer.json",
        judgeJobsWasted: 0,
      },
    };
    const goalNeedHtml = renderToStaticMarkup(
      createElement(runViewMod.RunNeedCard, {
        need: goalBlockedNeed,
        note: "",
        onNoteChange: () => {},
        onResolve: () => {},
      }),
    );
    assert.match(goalNeedHtml, /Worker blocked/);
    assert.match(goalNeedHtml, /lane-1/);
    assert.match(goalNeedHtml, /smoke-short/);
    assert.match(goalNeedHtml, /category: missing_asset/);
    assert.match(goalNeedHtml, /0 Judge jobs wasted/);
    assert.match(goalNeedHtml, /Redirect lane to other goal/);
    assert.match(goalNeedHtml, /Resolve &amp; resume lane/);

    const hcBlockedNeed: ApiMod.NeedSummary = {
      needId: "need_wb_hc",
      runId: "run_hc_wvs",
      kind: "worker_blocked",
      summary: "CUDA toolkit mismatch on worker node",
      status: "open",
      scope: { laneId: "lane-1" },
      blocker: {
        category: "toolchain_error",
        laneId: "lane-1",
        deviceLabel: "cuda-1",
        evidence: "nvcc fatal: unsupported compute_90",
        judgeJobsWasted: 0,
      },
    };
    const hcNeedHtml = renderToStaticMarkup(
      createElement(runViewMod.RunNeedCard, {
        need: hcBlockedNeed,
        note: "",
        onNoteChange: () => {},
        onResolve: () => {},
      }),
    );
    assert.match(hcNeedHtml, /category: toolchain_error/);
    assert.doesNotMatch(hcNeedHtml, /Redirect lane to other goal/);

    // Non-blocking advisory worker_blocked Need renders a Non-blocking badge and Acknowledge action
    const advBlockedNeed: ApiMod.NeedSummary = {
      needId: "need_wb_adv",
      runId: "run_goal_wvs",
      kind: "worker_blocked",
      advisory: true,
      summary: "Lane lane-1 stalled on scaffold-and-pin (non-blocking advisory)",
      status: "open",
      scope: { laneId: "lane-1", goalId: "scaffold-and-pin" },
      blocker: {
        category: "toolchain_error",
        laneId: "lane-1",
        goalId: "scaffold-and-pin",
        evidence: "12 turns without a verified submission",
        judgeJobsWasted: 0,
      },
    };
    const advNeedHtml = renderToStaticMarkup(
      createElement(runViewMod.RunNeedCard, {
        need: advBlockedNeed,
        note: "",
        onNoteChange: () => {},
        onResolve: () => {},
      }),
    );
    assert.match(advNeedHtml, /Non-blocking/);
    assert.match(advNeedHtml, /Acknowledge/);
    assert.doesNotMatch(advNeedHtml, /Resolve &amp; resume lane/);
    assert.match(advNeedHtml, /Redirect lane to other goal/);

    // Fallback HomeView (HomeNeedCard) forwards advisory: need.advisory === true (Should-fix #10)
    assert.deepEqual(
      apiMod
        .getNeedResolutionActions("worker_blocked", {
          goalId: "scaffold-and-pin",
          advisory: true,
        })
        .map((a) => [a.resolution, a.label]),
      [
        ["override", "Redirect lane to other goal"],
        ["dismiss", "Acknowledge"],
      ],
    );
    assert.deepEqual(
      apiMod
        .getNeedResolutionActions("worker_blocked", { advisory: true })
        .map((a) => [a.resolution, a.label]),
      [["dismiss", "Acknowledge"]],
    );

    const homeAdvGoalHtml = renderToStaticMarkup(
      createElement(homeViewMod.HomeNeedCard, {
        need: advBlockedNeed,
        campaignName: "gpu-kernel-goals",
        note: "",
        showNote: false,
        busy: false,
        onNoteChange: () => {},
        onToggleNote: () => {},
        onResolve: () => {},
      }),
    );
    assert.match(
      homeAdvGoalHtml,
      /data-testid="need-action-need_wb_adv-dismiss"[^>]*>Acknowledge</,
    );
    assert.match(homeAdvGoalHtml, /Redirect lane to other goal/);
    assert.doesNotMatch(homeAdvGoalHtml, /Resolve &amp; resume lane/);
    assert.doesNotMatch(homeAdvGoalHtml, /data-testid="need-action-need_wb_adv-resume"/);

    const homeAdvNoGoalHtml = renderToStaticMarkup(
      createElement(homeViewMod.HomeNeedCard, {
        need: {
          ...advBlockedNeed,
          needId: "need_wb_adv_hc",
          scope: { laneId: "lane-1" },
          blocker: undefined,
        },
        note: "",
        showNote: false,
        busy: false,
        onNoteChange: () => {},
        onToggleNote: () => {},
        onResolve: () => {},
      }),
    );
    assert.match(
      homeAdvNoGoalHtml,
      /data-testid="need-action-need_wb_adv_hc-dismiss"[^>]*>Acknowledge</,
    );
    assert.doesNotMatch(homeAdvNoGoalHtml, /Resolve &amp; resume lane/);
    assert.doesNotMatch(homeAdvNoGoalHtml, /Redirect lane to other goal/);

    const homeBlockingHtml = renderToStaticMarkup(
      createElement(homeViewMod.HomeNeedCard, {
        need: goalBlockedNeed,
        note: "",
        showNote: false,
        busy: false,
        onNoteChange: () => {},
        onToggleNote: () => {},
        onResolve: () => {},
      }),
    );
    assert.match(
      homeBlockingHtml,
      /data-testid="need-action-need_wb_goal-resume"[^>]*>Resolve &amp; resume lane</,
    );

    // Breaker summary surfaces open advisory worker_blocked Need without marking run tripped or blocked
    const advSummary = runBreakersMod.evaluateNoiseBreakers({
      run: {
        status: "running",
        lanes: [{ laneId: "lane-1", status: "active", workingPhase: "working" }],
      },
      openNeeds: [advBlockedNeed],
      events: [],
    });
    assert.equal(advSummary.value, "Advisory");
    assert.equal(advSummary.tripped, false);
    assert.equal(advSummary.delta, "stalled lane");
    assert.equal(
      runBreakersMod.computeBlockedRunIds(
        [advBlockedNeed],
        [{ runId: "run_goal_wvs", status: "running" }],
      ).size,
      0,
    );
    const runStatusBadge = runViewMod.classifyRunNeedStatus("running", [advBlockedNeed]);
    assert.equal(runStatusBadge.isBlocked, false);
    assert.equal(runStatusBadge.needsReview, true);
    assert.equal(runStatusBadge.label, "Running · Needs review");
  });

  it("labels all worker submission tools cleanly in AgentThreadView TraceSteps", () => {
    const html = renderToStaticMarkup(
      createElement(agentThreadMod.AgentThreadView, {
        laneLabel: "lane-1",
        sseStatus: "open",
        scrollKey: "test-wvs",
        turns: [
          {
            id: "turn-1",
            kind: "agent",
            actor: "lane-1",
            laneKey: "lane-1",
            laneId: "lane-1",
            source: "live",
            startedAtMs: 1700000000000,
            updatedAtMs: 1700000001000,
            status: "done",
            text: "Verified patch and submitted.",
            notices: [],
            steps: [
              {
                type: "tool",
                id: "t1",
                name: "checkpoint_wip",
                input: { summary: "Add warp shuffle" },
                output: '{"ok":true}',
                done: true,
              },
              {
                type: "tool",
                id: "t2",
                name: "run_experiment",
                input: { goalId: "smoke-short" },
                output: '{"outcome":"ok"}',
                done: true,
              },
              {
                type: "tool",
                id: "t3",
                name: "run_experiment",
                input: { ideaId: "idea_wmma", caseName: "fp8_m4096" },
                output: '{"outcome":"ok"}',
                done: true,
              },
              {
                type: "tool",
                id: "t4",
                name: "submit_attempt",
                input: { goalId: "smoke-short", summary: "Stale submit" },
                output: '{"code":"NOT_READY"}',
                error: true,
                done: true,
              },
              {
                type: "tool",
                id: "t5",
                name: "run_probe",
                input: { command: "nvidia-smi --query-gpu=name" },
                output: '{"exitCode":0}',
                done: true,
              },
            ],
          },
        ],
      }),
    );
    assert.match(html, /checkpoint_wip/);
    assert.match(html, /Add warp shuffle/);
    assert.match(html, /smoke-short/);
    assert.match(html, /idea_wmma · fp8_m4096/);
    assert.match(html, /submit_attempt · NOT_READY/);
    assert.match(html, /run_probe/);
  });
});
