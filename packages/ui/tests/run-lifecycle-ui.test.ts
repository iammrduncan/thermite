import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ApiMod from "../src/app/api.ts";
import type * as BootstrapHelpersMod from "../src/app/bootstrap-helpers.ts";
import type * as OnboardingMod from "../src/app/Onboarding.tsx";
import type * as RunSummaryMod from "../src/app/RunSummaryViews.tsx";
import type * as RunViewMod from "../src/app/RunView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = createThermiteClient({
  baseUrl: "http://127.0.0.1:8800",
  fetch: async () => new Response("{}", { status: 200 }),
});

function countPrimaryCtas(html: string): number {
  return (html.match(/(?:^|["\s])bg-primary(?=["\s]|$)/g) ?? []).length;
}

function makeAttempt(
  overrides: Partial<ApiMod.AttemptSummary> & { attemptId: string },
): ApiMod.AttemptSummary {
  return {
    runId: "run_life_1",
    laneId: "lane-1",
    commitRef: "abc1234567890",
    summary: `Attempt ${overrides.attemptId}`,
    status: "judged",
    promoted: false,
    createdAt: "2026-12-20T10:00:00.000Z",
    ...overrides,
  };
}

function makeRunDetail(overrides: Partial<ApiMod.RunDetail> = {}): ApiMod.RunDetail {
  return {
    runId: "run_life_1",
    campaignId: "cmp_life_1",
    campaignName: "cuda-kernel-port",
    mode: "goal",
    status: "running",
    live: true,
    createdAt: "2026-12-20T10:00:00.000Z",
    config: {},
    attemptsCount: 0,
    promotedCount: 0,
    ...overrides,
  };
}

describe("Batch 2 ui-run — Login, Unified Run Startup, Single-Line Top Bar, Git in Config & Goal Calm+5", () => {
  let vite: ViteDevServer;
  let onboardingMod: typeof OnboardingMod;
  let bootstrapHelpersMod: typeof BootstrapHelpersMod;
  let runViewMod: typeof RunViewMod;
  let runSummaryMod: typeof RunSummaryMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    onboardingMod = (await vite.ssrLoadModule("/src/app/Onboarding.tsx")) as typeof OnboardingMod;
    bootstrapHelpersMod = (await vite.ssrLoadModule(
      "/src/app/bootstrap-helpers.ts",
    )) as typeof BootstrapHelpersMod;
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
    runSummaryMod = (await vite.ssrLoadModule(
      "/src/app/RunSummaryViews.tsx",
    )) as typeof RunSummaryMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("Bug #3: returning login hides Onboarding StepFlow, centers 128px Blue Flame Thermy, and drops duplicate Step 2 Continue CTA", () => {
    const baseProps = {
      onboarding: { step: 1 as const, completed: false },
      client: MOCK_CLIENT,
      onAuthenticated: async () => {},
      onOnboardingChange: () => {},
      onComplete: () => {},
    };

    // Returning owner sign-in: auth.hasOwner = true, authenticated = false
    const loginHtml = renderToStaticMarkup(
      createElement(onboardingMod.Onboarding, {
        ...baseProps,
        auth: { hasOwner: true, authenticated: false, noAuthLoopback: false },
      }),
    );
    assert.doesNotMatch(
      loginHtml,
      /data-testid="onboarding-step-flow"/,
      "Returning owner login must NOT render the 3-step onboarding StepFlow",
    );
    assert.match(loginHtml, /Sign in to Thermite/);
    assert.match(
      loginHtml,
      /<svg[^>]*width="128"[^>]*height="128"/,
      "Login screen must center live 128px Blue Flame Thermy",
    );

    // First-run owner setup: auth.hasOwner = false, authenticated = false
    const setupHtml = renderToStaticMarkup(
      createElement(onboardingMod.Onboarding, {
        ...baseProps,
        auth: { hasOwner: false, authenticated: false, noAuthLoopback: false },
      }),
    );
    assert.match(
      setupHtml,
      /data-testid="onboarding-step-flow"/,
      "First-run owner setup must still display the 3-step onboarding StepFlow",
    );
    assert.match(setupHtml, /Create owner account/);
    assert.match(setupHtml, /<svg[^>]*width="128"[^>]*height="128"/);

    // Step 2 has at most one Continue button (no duplicate look="main" Continue in connected-providers row)
    const onboardingSrc = readFileSync(resolve(UI_ROOT, "src/app/Onboarding.tsx"), "utf8");
    const step2Slice = onboardingSrc.slice(
      onboardingSrc.indexOf("{step === 2 &&"),
      onboardingSrc.indexOf("{step === 3 &&"),
    );
    const continueMatches = step2Slice.match(/>\s*Continue\s*</g) ?? [];
    assert.equal(
      continueMatches.length,
      1,
      "Step 2 must render only a single Continue button (no duplicate look='main' CTA)",
    );
  });

  it("Bugs #4 & #5: shouldShowRunInitializingScreen / shouldShowRuntimePrepareScreen gate strictly on startup.stage !== 'ready' and never flip mid-run", () => {
    const fn = bootstrapHelpersMod.shouldShowRunInitializingScreen;
    const compatFn = bootstrapHelpersMod.shouldShowRuntimePrepareScreen;
    assert.equal(typeof fn, "function", "shouldShowRunInitializingScreen must be exported");

    const activePrep: ApiMod.RunRuntimePrepareState = {
      status: "preparing",
      stage: "prepare_artifacts",
      machineId: "gpu-node-01",
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_005_000,
    };
    const failedPrep: ApiMod.RunRuntimePrepareState = {
      ...activePrep,
      status: "failed",
      detail: "HTTP 502 while staging artifact",
      updatedAt: 1_700_000_020_000,
    };

    // Bug #5: fresh run stays on unified initialization screen through every pre-ready startup stage
    for (const stage of [
      "queued",
      "waiting_machine",
      "mirroring_repo",
      "preparing_runtime",
      "running_baseline",
    ] as const) {
      const initRun = {
        runId: "r_init",
        status: "running" as const,
        judgeEpoch: 1,
        startup: { stage, epoch: 1, startedAt: 1_700_000_000_000, updatedAt: 1_700_000_001_000 },
      };
      assert.equal(fn(initRun), true, `Expected startup stage "${stage}" to show init screen`);
      assert.equal(compatFn(initRun, 0), true, `Compat gate must also show init for "${stage}"`);
    }

    // Quiet "Open workspace" peek toggle dismisses active startup for the current epoch,
    // while a new epoch (Tier 3 edit) re-opens startup cleanly.
    const startupKeyEpoch1 = bootstrapHelpersMod.runStartupKey("r_init", { epoch: 1 }, 1);
    assert.equal(
      fn(
        {
          runId: "r_init",
          status: "running",
          judgeEpoch: 1,
          startup: { stage: "mirroring_repo", epoch: 1, startedAt: 1, updatedAt: 2 },
        },
        { dismissedStartupKey: startupKeyEpoch1 },
      ),
      false,
    );
    assert.equal(
      fn(
        {
          runId: "r_init",
          status: "running",
          judgeEpoch: 2,
          startup: { stage: "preparing_runtime", epoch: 2, startedAt: 10, updatedAt: 11 },
        },
        { dismissedStartupKey: startupKeyEpoch1 },
      ),
      true,
    );

    // Explicit failure while startup.stage !== "ready" stays visible (even when paused), supports dismiss & fresh retry
    const failedInitRun = {
      runId: "r_fail",
      status: "paused" as const,
      judgeEpoch: 1,
      startup: {
        stage: "preparing_runtime" as const,
        epoch: 1,
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_020_000,
      },
      runtimePrepare: failedPrep,
    };
    assert.equal(fn(failedInitRun), true);
    const failKey = bootstrapHelpersMod.runtimePrepareFailureKey("r_fail", failedPrep);
    assert.equal(fn(failedInitRun, { dismissedFailedPrepKey: failKey }), false);
    assert.equal(
      fn(
        {
          ...failedInitRun,
          runtimePrepare: { ...failedPrep, updatedAt: 1_700_000_099_000 },
        },
        { dismissedFailedPrepKey: failKey },
      ),
      true,
    );

    // Bug #4: once startup.stage === "ready", NEVER flip mid-run on attemptsCount === 0,
    // runtimePrepare.status === "preparing" | "failed", or latestAttemptEpoch < judgeEpoch!
    const readyRun = {
      runId: "r_ready",
      status: "running" as const,
      judgeEpoch: 2,
      startup: { stage: "ready" as const, epoch: 2, startedAt: 1, updatedAt: 2 },
      runtimePrepare: activePrep,
    };
    assert.equal(compatFn(readyRun, 0), false, "Ready run with 0 attempts must NEVER flip");
    assert.equal(
      compatFn(readyRun, 3, { latestAttemptEpoch: 1 }),
      false,
      "Ready run on Epoch 2 with Epoch 1 attempts must NEVER flip",
    );
    assert.equal(
      compatFn({ ...readyRun, runtimePrepare: failedPrep }, 0),
      false,
      "Ready run must NEVER flip even if mid-run preview runtimePrepare reports failed",
    );

    // Legacy runs (startup === undefined) treat startup.stage as "ready" and NEVER flip mid-run
    const legacyRun = {
      runId: "r_legacy",
      status: "running" as const,
      judgeEpoch: 2,
      runtimePrepare: activePrep,
    };
    assert.equal(
      compatFn(legacyRun, 0),
      false,
      "Legacy run (startup undefined) must treat stage as ready and never flip on attemptsCount===0",
    );
    assert.equal(
      compatFn(legacyRun, 3, { latestAttemptEpoch: 1 }),
      false,
      "Legacy run must never flip on latestAttemptEpoch < judgeEpoch",
    );
    assert.equal(
      compatFn({ ...legacyRun, status: "paused", runtimePrepare: failedPrep }, 0),
      false,
      "Legacy run without non-ready startup must never flip on stale runtimePrepare failure",
    );

    // Terminal runs never show init screen
    assert.equal(
      fn({
        runId: "r_closed",
        status: "closed",
        judgeEpoch: 1,
        startup: { stage: "preparing_runtime", epoch: 1, startedAt: 1, updatedAt: 2 },
        runtimePrepare: failedPrep,
      }),
      false,
    );
  });

  it("Bug #5: RunInitializingView renders unified 5-stage StepFlow, artifacts, elapsed timer, peek toggle, and failure actions", () => {
    const initPrep: NonNullable<ApiMod.RunDetail["runtimePrepare"]> = {
      status: "preparing",
      stage: "prepare_artifacts",
      machineId: "gpu-box-01",
      image: "ghcr.io/thermite-demo/cuda:12.4",
      artifacts: [
        {
          artifact: "weights-fp8",
          stage: "downloading",
          bytesDone: 500_000_000,
          bytesTotal: 1_000_000_000,
          rateBps: 100_000_000,
        },
      ],
      startedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_012_000,
    };
    const initRun = makeRunDetail({
      status: "running",
      assignedMachineName: "gpu-box-01",
      startup: {
        stage: "preparing_runtime",
        epoch: 1,
        detail: "Downloading weights & building CUDA image",
        startedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_012_000,
      },
      runtime: {
        image: "ghcr.io/thermite-demo/cuda:12.4",
        mounts: [{ artifact: "weights-fp8", target: "/models/fp8" }],
        tmpfsMb: 512,
        tmpfsExec: false,
        maxProcs: 256,
        prepareTimeoutMs: 1_800_000,
      },
      runtimePrepare: initPrep,
    });

    const initHtml = renderToStaticMarkup(
      createElement(runViewMod.RunInitializingView, {
        run: initRun,
        openNeeds: [],
        canWriteRun: true,
        busy: "",
        onRefresh: () => {},
        onRetryPrepare: () => {},
        onEditRuntimeConfig: () => {},
        onOpenRun: () => {},
      }),
    );

    assert.match(initHtml, /data-testid="run-initializing-screen"/);
    assert.match(initHtml, /Wait for compute/);
    assert.match(initHtml, /Mirror repository/);
    assert.match(initHtml, /Prepare runtime &amp; artifacts/);
    assert.match(initHtml, /Run epoch baseline/);
    assert.match(initHtml, /Launch workers/);
    assert.match(initHtml, /data-testid="runtime-prepare-elapsed"/);
    assert.match(initHtml, /data-testid="runtime-prepare-artifacts"/);
    assert.match(initHtml, /weights-fp8/);
    assert.match(initHtml, /data-testid="startup-open-workspace-btn"/);
    assert.match(initHtml, /Open workspace/);

    // Failure state preserves Retry / Edit config / Open workspace
    const failedHtml = renderToStaticMarkup(
      createElement(runViewMod.RunInitializingView, {
        run: {
          ...initRun,
          status: "paused",
          runtimePrepare: {
            ...initPrep,
            status: "failed",
            detail: "OCI build exited 1",
          },
        },
        openNeeds: [],
        canWriteRun: true,
        busy: "",
        onRefresh: () => {},
        onRetryPrepare: () => {},
        onEditRuntimeConfig: () => {},
        onOpenRun: () => {},
      }),
    );
    assert.match(failedHtml, /data-testid="prepare-error-callout"/);
    assert.match(failedHtml, /data-testid="prepare-retry-btn"/);
    assert.match(failedHtml, /data-testid="prepare-edit-config-btn"/);
    assert.match(failedHtml, /data-testid="prepare-open-run-btn"/);
    assert.match(failedHtml, /Open workspace/);
  });

  it("Requirement #3 & #4: Single-line top bar, Git in RunConfigSheet, smart Inspector docking, Live Trace pane, and NeedCard primary CTA", () => {
    const runSrc = readFileSync(resolve(UI_ROOT, "src/app/RunView.tsx"), "utf8");
    const cfgSrc = readFileSync(resolve(UI_ROOT, "src/app/RunConfigSheet.tsx"), "utf8");
    const liveSrc = readFileSync(resolve(UI_ROOT, "src/app/LiveTracePanel.tsx"), "utf8");

    // Single-line top bar across modes + overflow menu items + run-ops-rail identity/runtime
    assert.match(runSrc, /data-testid="run-single-topbar"/);
    assert.match(runSrc, /data-testid="run-single-topbar-actions"/);
    assert.match(runSrc, /data-testid="menu-item-model"/);
    assert.match(runSrc, /data-testid="menu-item-live-switch"/);
    assert.match(runSrc, /data-testid="menu-item-explorer"/);
    assert.match(runSrc, /data-testid="menu-item-git-sync"/);
    assert.match(runSrc, /openConfigSheet\("git"\)/);
    assert.match(runSrc, /data-testid="ops-rail-identity"/);
    assert.match(runSrc, /data-testid="ops-rail-runtime-chip"/);

    // Subtracted legacy banners & strips
    assert.doesNotMatch(
      runSrc,
      /Broadcasting sanitized stream/,
      "Always-on green Live broadcast callout must be subtracted",
    );
    assert.doesNotMatch(
      runSrc,
      /data-testid="runtime-provenance-strip"/,
      "Standalone runtime-provenance-strip must be subtracted from Summary",
    );

    // Never fabricate "1 worker" when run.lanes is empty
    assert.doesNotMatch(
      runSrc,
      /Math\.max\(1,\s*run\?\.lanes\?\.length\s*\?\?\s*1\)/,
      "Must not fabricate 1 worker when run.lanes is empty",
    );
    assert.match(runSrc, /Starting workers…/);

    // Smart Inspector docking (>= 1280px), Inspector tab strip overflow-y-hidden, Live Trace pane, Journal @container
    assert.match(runSrc, /window\.innerWidth >= 1280/);
    assert.match(runSrc, /data-testid="run-inspector-header"/);
    assert.match(runSrc, /no-scrollbar[\s\S]*overflow-y-hidden/);
    assert.match(runSrc, /data-testid="live-trace-pane"[\s\S]*data-mg-surface="pane"/);
    assert.match(runSrc, /@\[780px\]:grid-cols-/);
    assert.match(liveSrc, /no-scrollbar[\s\S]*overflow-y-hidden/);

    // RunConfigSheet: dedicated Git & Mirror section + horizontal tab bar no-scrollbar overflow-y-hidden
    assert.match(
      cfgSrc,
      /RunConfigFocusSection\s*=\s*ConfigFocusSection\s*\|\s*"compute"\s*\|\s*"git"/,
    );
    assert.match(cfgSrc, /gitPanel\?:\s*ReactNode/);
    assert.match(cfgSrc, /data-testid="config-git-section"/);
    assert.match(cfgSrc, /4\. Git &amp; Mirror/);
    assert.match(cfgSrc, /5\. Models &amp; Compute/);
    assert.match(cfgSrc, /no-scrollbar[\s\S]*overflow-y-hidden/);

    // P2: RunNeedCard primary action sets look="main" (bg-primary)
    const needHtml = renderToStaticMarkup(
      createElement(runViewMod.RunNeedCard, {
        need: {
          needId: "need_p2_1",
          runId: "run_life_1",
          kind: "worker_blocked",
          scope: { laneId: "lane-1", goalId: "g_cuda" },
          summary: "Header mismatch on sm_89",
          status: "open",
          blocker: {
            category: "env_broken",
            laneId: "lane-1",
            goalId: "g_cuda",
            evidence: "nvcc failed: cuda_fp8.h missing",
            judgeJobsWasted: 0,
          },
        } satisfies ApiMod.NeedSummary,
        note: "",
        onNoteChange: () => {},
        onResolve: () => {},
      }),
    );
    assert.equal(
      countPrimaryCtas(needHtml),
      1,
      "RunNeedCard primary resolution action must set look='main' (1 bg-primary CTA)",
    );
  });

  it("Bug #6: Decluttered Goal Calm+5 Summary, @container G_GOAL, inline Frontier Hero, 1-line lab strip & AttemptsGridCard", () => {
    const longObjective =
      "Port the FP8 matrix kernel from Triton to native CUDA with strict numerical accuracy and zero performance regressions across sm_80 and sm_89.";
    const longDetail =
      "nvcc compiled cleanly; accuracy max abs error 1.4e-4 exceeded threshold 1.0e-4 on batch=16 seq=4096 head_dim=128";

    const goalRun = makeRunDetail({
      objective: longObjective,
      startup: { stage: "ready", epoch: 1, startedAt: 1, updatedAt: 2 },
      goalFrontier: {
        frontierAttemptId: "att-1",
        frontierStage: "check_ok_partial_goals",
        frontierMetMask: ["g1"],
        wipStreak: 1,
        wipLimit: 3,
      },
      lanes: [
        {
          laneId: "lane-1",
          status: "active",
          workingPhase: "editing",
          activeGoalId: "g2",
          wipTurns: 2,
          lastPreview: {
            treeHash: "abcdef1234567",
            buildOk: true,
            checkOk: true,
            targetGoalOk: false,
          },
        } as unknown as ApiMod.RunLaneDetail,
      ],
      goals: [
        { id: "g1", status: "met", command: "pytest -k g1", lastAttemptId: "att-1" },
        {
          id: "g2",
          status: "failing",
          command: "pytest -k g2",
          detail: longDetail,
          lastAttemptId: "att-1",
        },
      ],
    });

    const goalHtml = renderToStaticMarkup(
      createElement(runSummaryMod.GoalSummaryMain, {
        client: MOCK_CLIENT,
        ctx: {
          run: goalRun,
          attempts: [makeAttempt({ attemptId: "att-1", isFrontier: true })],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );

    // Subtracted goal-pipeline-fold
    assert.doesNotMatch(
      goalHtml,
      /data-testid="goal-pipeline-fold"/,
      "goal-pipeline-fold must be subtracted from GoalSummaryMain",
    );
    // @container G_GOAL + wrapped goal-segmented-bar + 2-line clamps on objective & cleanDetail
    assert.match(goalHtml, /@container/);
    assert.match(goalHtml, /@\[680px\]:grid/);
    assert.match(goalHtml, /data-testid="goal-segmented-bar"[^>]*flex-wrap/);
    assert.match(goalHtml, /line-clamp-2/);
    assert.ok(goalHtml.includes(longObjective), "Full objective remains in DOM");
    assert.ok(goalHtml.includes(longDetail), "Full cleanDetail remains in DOM");
    // Merged inline Frontier status/actions inside Hero (no standalone border-b bg-surface-header bar)
    assert.match(goalHtml, /data-testid="goal-frontier-bar"/);
    assert.doesNotMatch(
      goalHtml,
      /data-testid="goal-frontier-bar"[^>]*border-b/,
      "Frontier status must sit inline in Goal Hero rather than as a separate bordered band",
    );
    assert.match(goalHtml, /data-testid="btn-inspect-frontier"/);
    assert.match(goalHtml, /data-testid="btn-revert-frontier"/);

    // Stop claiming "Patch: Drafting diff" while initializing
    const initSteps = runSummaryMod.deriveGoalPipelineSteps({
      runStatus: "running",
      startupStage: "preparing_runtime",
      attemptsCount: 0,
      met: 0,
      total: 2,
      blockedCount: 0,
      buildingCount: 0,
      checkingCount: 0,
      measuringCount: 0,
      hasRev: false,
      revPass: false,
      revFail: false,
      hasFrontier: false,
    });
    assert.notEqual(
      initSteps[0]?.detail,
      "Drafting diff",
      "Must not claim 'Drafting diff' while startupStage !== 'ready'",
    );

    const initGoalHtml = renderToStaticMarkup(
      createElement(runSummaryMod.GoalSummaryMain, {
        client: MOCK_CLIENT,
        ctx: {
          run: makeRunDetail({
            startup: { stage: "preparing_runtime", epoch: 1, startedAt: 1, updatedAt: 2 },
            goals: [{ id: "g1", status: "unmeasured", command: "pytest" }],
          }),
          attempts: [],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );
    assert.match(initGoalHtml, /Initializing run/);
    assert.doesNotMatch(initGoalHtml, /Waiting for first attempt/);

    // Calm+5 AttemptsGridCard: slices to 5 rows, shows View all N link, clean header hierarchy & @container
    const eightAttempts = Array.from({ length: 8 }, (_, idx) => ({
      ...makeAttempt({
        attemptId: `att-${8 - idx}`,
        summary: `Candidate patch #${8 - idx}`,
        model: {
          providerId: "p1",
          providerKind: "openai",
          modelId: idx < 4 ? "gpt-5.4" : "gpt-5.3",
        },
      }),
      seq: 8 - idx,
    }));

    const calm5Html = renderToStaticMarkup(
      createElement(runViewMod.AttemptsGridCard, {
        title: "Latest attempts",
        attempts: eightAttempts,
        mode: "goal",
        maxVisible: 5,
        onViewAll: () => {},
        onSelect: () => {},
      }),
    );

    assert.match(calm5Html, /@container/);
    assert.match(calm5Html, /@\[620px\]:grid-cols-/);
    assert.match(calm5Html, /View all 8/);
    assert.match(calm5Html, /Show all 8 attempts in Attempts tab/);
    assert.doesNotMatch(
      calm5Html,
      /data-testid="attempts-filter-bar"/,
      "Calm+5 preview hides the redundant filter bar in favor of View all N",
    );
    assert.ok(calm5Html.includes("Candidate patch #8"));
    assert.ok(calm5Html.includes("Candidate patch #4"));
    assert.ok(!calm5Html.includes("Candidate patch #3"), "Calm+5 must render at most 5 attempts");
    assert.match(
      calm5Html,
      /bg-surface-header\/60/,
      "Model switch divider uses soft surface-header/60",
    );
    assert.doesNotMatch(
      calm5Html,
      /aria-pressed="false"[^>]*bg-background/,
      "Unselected attempt rows must inherit pure card fill on Cozy/Glass rather than bg-background",
    );
  });
});
