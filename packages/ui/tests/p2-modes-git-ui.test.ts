import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import {
  createInitialThreadState,
  RUN_REFRESH_EVENT_KINDS,
  reduceLiveMessage,
  seedPersistedEvents,
  shouldTriggerRunRefresh,
} from "../src/app/agentThreadReducer.ts";
import type * as Api from "../src/app/api.ts";
import type * as CampaignsMod from "../src/app/CampaignsView.tsx";
import {
  buildStructuredYaml,
  createRuntimeDraft,
  EMPTY_KNOWLEDGE,
  INITIAL_DRAFT,
  parsePoolsAndParallelismFromYaml,
  parseYamlToStructured,
  validateSystem1Draft,
} from "../src/app/campaign-draft.ts";
import type * as ExplorerMod from "../src/app/ExplorerView.tsx";
import type * as RunSummaryMod from "../src/app/RunSummaryViews.tsx";
import type * as RunViewMod from "../src/app/RunView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const DUMMY_CLIENT = createThermiteClient({
  baseUrl: "http://127.0.0.1:8800",
  fetch: async () => new Response("{}", { status: 200 }),
});

function makeGitCred(overrides: Partial<Api.GitCredentialSummary> = {}): Api.GitCredentialSummary {
  return {
    id: "gcr_gh_fork",
    name: "Personal Fork PAT",
    kind: "https_pat",
    forge: "github",
    host: "github.com",
    pathPrefix: "user",
    username: "x-access-token",
    sshPublicKey: null,
    fingerprint: null,
    knownHosts: null,
    apiBase: null,
    hasSecret: true,
    isDefault: true,
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    ...overrides,
  };
}

function makeRunDetail(overrides: Partial<Api.RunDetail> = {}): Api.RunDetail {
  return {
    runId: "run_p2_demo",
    campaignId: "cmp_p2",
    campaignName: "p2-demo",
    mode: "research",
    status: "running",
    live: true,
    createdAt: "2026-12-07T00:00:00.000Z",
    config: {},
    lanes: [{ laneId: "lane-1", status: "running" }],
    gitMode: "internal_mirror",
    gitOnChampion: "none",
    gitBranch: "thermite/champion",
    ...overrides,
  } as Api.RunDetail;
}

describe("Wave 4B P2 UI: campaign-draft YAML parity, 3-state Git preflight, modes, System-1, RunView & Explorer events", () => {
  let vite: ViteDevServer;
  let campaignsMod: typeof CampaignsMod;
  let runViewMod: typeof RunViewMod;
  let summaryMod: typeof RunSummaryMod;
  let explorerMod: typeof ExplorerMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    campaignsMod = (await vite.ssrLoadModule("/src/app/CampaignsView.tsx")) as typeof CampaignsMod;
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
    summaryMod = (await vite.ssrLoadModule("/src/app/RunSummaryViews.tsx")) as typeof RunSummaryMod;
    explorerMod = (await vite.ssrLoadModule("/src/app/ExplorerView.tsx")) as typeof ExplorerMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("emits strict Goal, Research, Hill-Climb, pools/parallelism, requireRemotePush, and judge.system1 YAML (GOAL-17, REQ-097..100)", () => {
    // 1. Goal mode (GOAL-17): omits score:, incomplete (metric, op) without value, and Hill-Climb-only fields while preserving guards
    const goalYaml = buildStructuredYaml({
      ...INITIAL_DRAFT,
      mode: "goal",
      name: "sm70-port",
      device: "cuda",
      objective: "Pass all SM70 kernel checks",
      build: "cmake --build build -j",
      check: "ctest --test-dir build -R smoke",
      run: "should-never-emit",
      metric: "time_ms",
      scoreTarget: "10",
      scoreTargetOp: "<=",
      maxFailedAttempts: "5",
      casesBlock: "  c1: { n: 64 }",
      secondaryMetrics: [{ key: "s1", metric: "vram_mb", direction: "min", unit: "MB", label: "" }],
      tertiaryMetrics: [{ key: "t1", metric: "l2_hit", direction: "max", unit: "%", label: "" }],
      guards: [{ key: "gr1", metric: "vram_mb", op: "<=", value: "24000", label: "" }],
      requireRemotePush: true,
      runtime: createRuntimeDraft({ bootstrap: false }),
      goals: [
        {
          key: "g1",
          id: "incomplete-triple",
          run: "ctest -R unit",
          metric: "time_ms",
          op: "<=",
          value: "",
          review: false,
          kind: "deterministic",
          watchPaths: "src/**",
        },
        {
          key: "g2",
          id: "complete-triple",
          run: "./bench --ctx 8192",
          metric: "tok_s",
          op: ">=",
          value: "150",
          review: false,
          kind: "hybrid",
          judgeId: "decision-s1",
          timeoutMs: "90000",
          continueOnFail: true,
          watchPaths: "src/mma/**",
        },
      ],
    });
    assert.doesNotMatch(goalYaml, /^score:/m);
    assert.doesNotMatch(goalYaml, /^cases:/m);
    assert.doesNotMatch(goalYaml, /^secondaryMetrics:|^secondary_metrics:/m);
    assert.doesNotMatch(goalYaml, /^informationalMetrics:|^tertiary_metrics:/m);
    assert.doesNotMatch(goalYaml, /^limits:/m);
    assert.doesNotMatch(goalYaml, /metric:\s*time_ms/);
    assert.match(goalYaml, /^guards:/m);
    assert.match(goalYaml, /^requireRemotePush: true$/m);
    assert.match(goalYaml, /timeoutMs: 90000/);
    assert.match(goalYaml, /continueOnFail: true/);
    assert.match(goalYaml, /judgeId: decision-s1/);

    const parsedGoalCore = parseCampaignYaml(goalYaml, { strict: true });
    assert.equal(parsedGoalCore.valid, true, parsedGoalCore.errors.join("; "));
    assert.equal(parsedGoalCore.manifest?.scoreExplicit, undefined);
    assert.equal(parsedGoalCore.manifest?.requireRemotePush, true);
    assert.equal(parsedGoalCore.manifest?.goals?.[0]?.metric, undefined);
    assert.equal(parsedGoalCore.manifest?.goals?.[1]?.value, 150);
    assert.equal(parsedGoalCore.manifest?.goals?.[1]?.timeoutMs, 90000);
    assert.equal(parsedGoalCore.manifest?.goals?.[1]?.continueOnFail, true);

    const reparsedGoal = parseYamlToStructured(goalYaml, INITIAL_DRAFT);
    assert.equal(reparsedGoal.requireRemotePush, true);
    assert.equal(reparsedGoal.goals[1]?.judgeId, "decision-s1");
    assert.equal(reparsedGoal.goals[1]?.timeoutMs, "90000");
    assert.equal(reparsedGoal.goals[1]?.continueOnFail, true);

    // 2. Research mode parity: objective, thesis, structured questions, research pacing config
    const researchYaml = buildStructuredYaml({
      ...INITIAL_DRAFT,
      mode: "research",
      name: "attn-survey",
      objective: "Evaluate sub-quadratic attention variants for 32k context",
      thesis: "Online-tiled block-sparse attention with FP8 KV-cache halves VRAM.",
      researchQuestions: [
        {
          key: "rq1",
          id: "q1",
          text: "Which FP8 scales preserve long-context retrieval?",
          kind: "question",
          targetGrade: "verified",
        },
        {
          key: "rq2",
          id: "q2",
          text: "SM70 synchronous tiles stay within 15% of cp.async.",
          kind: "hypothesis",
          targetGrade: "thorough",
        },
      ],
      research: {
        minDurationMs: 7_200_000,
        noProgressCooldownMs: 1_800_000,
        targetGrade: "thorough",
        allowAgentProposedQuestions: true,
      },
      seeds: "https://example.org/paper",
    });
    assert.match(researchYaml, /^objective: /m);
    assert.match(researchYaml, /^thesis: /m);
    assert.match(researchYaml, /^research:$/m);
    assert.match(researchYaml, /minDurationMs: 7200000/);
    assert.match(researchYaml, /noProgressCooldownMs: 1800000/);
    assert.match(researchYaml, /targetGrade: thorough/);
    assert.match(researchYaml, /allowAgentProposedQuestions: true/);

    const parsedResearchCore = parseCampaignYaml(researchYaml, { strict: true });
    assert.equal(parsedResearchCore.valid, true, parsedResearchCore.errors.join("; "));
    assert.equal(parsedResearchCore.manifest?.thesis?.includes("FP8 KV-cache"), true);
    assert.equal(parsedResearchCore.manifest?.research?.minDurationMs, 7_200_000);
    assert.equal(parsedResearchCore.manifest?.research?.noProgressCooldownMs, 1_800_000);
    assert.equal(parsedResearchCore.manifest?.research?.targetGrade, "thorough");
    assert.equal(parsedResearchCore.manifest?.research?.allowAgentProposedQuestions, true);

    const reparsedResearch = parseYamlToStructured(researchYaml, INITIAL_DRAFT);
    assert.equal(reparsedResearch.mode, "research");
    assert.equal(
      reparsedResearch.thesis,
      "Online-tiled block-sparse attention with FP8 KV-cache halves VRAM.",
    );
    assert.equal(reparsedResearch.researchQuestions.length, 2);
    assert.equal(reparsedResearch.researchQuestions[0]?.targetGrade, "verified");
    assert.equal(reparsedResearch.researchQuestions[1]?.kind, "hypothesis");
    assert.equal(reparsedResearch.research.minDurationMs, 7_200_000);
    assert.equal(reparsedResearch.research.noProgressCooldownMs, 1_800_000);
    assert.equal(reparsedResearch.research.targetGrade, "thorough");
    assert.equal(reparsedResearch.research.allowAgentProposedQuestions, true);

    // 3. Hill-Climb mode + pools + parallelism + judge.system1
    const pools: Api.ResourcePoolEntry[] = [
      {
        poolId: "worker-pool",
        role: "worker",
        machineId: "gpu-01",
        deviceIds: ["cuda-0", "cuda-1"],
        gpuShare: 0.5,
      },
      {
        poolId: "judge-pool",
        role: "judge",
        machineId: "gpu-02",
        deviceIds: ["cuda-0"],
        gpuShare: 1,
        isolationPreference: "mig",
      },
    ];
    const parallelism: Api.RunParallelismConfig = {
      workerLanes: 4,
      judgeConcurrency: 2,
      experimentDemand: { gpuShare: 0.5 },
      laneSubmitPolicy: "async_continue",
    };
    const hcYaml = buildStructuredYaml(
      {
        ...INITIAL_DRAFT,
        mode: "hill_climb",
        name: "kv-quant",
        device: "cuda",
        run: "python bench.py",
        metric: "tokens_per_sec",
        direction: "max",
        scoreTarget: "2400",
        scoreTargetOp: ">=",
        maxFailedAttempts: "12",
        secondaryMetrics: [
          { key: "s1", metric: "peak_vram_gb", direction: "min", unit: "GiB", label: "" },
        ],
        tertiaryMetrics: [
          { key: "t1", metric: "l2_hit_pct", direction: "max", unit: "%", label: "" },
        ],
        guards: [{ key: "gr1", metric: "ppl_delta", op: "<=", value: "0.02", label: "" }],
        system1: {
          mode: "prejudge",
          target: "both",
          judgeId: "decision-s1",
          passThreshold: "0.9",
          failThreshold: "0.15",
        },
        runtime: createRuntimeDraft({ bootstrap: false }),
      },
      { pools },
      {},
      [],
      undefined,
      EMPTY_KNOWLEDGE,
      parallelism,
    );
    assert.match(
      hcYaml,
      /^score: \{ metric: tokens_per_sec, direction: max, target: 2400, targetOp: ">=" \}$/m,
    );
    assert.match(hcYaml, /^secondaryMetrics:$/m);
    assert.match(hcYaml, /^informationalMetrics:$/m);
    assert.match(hcYaml, /^limits:\n {2}maxFailedAttempts: 12$/m);
    assert.match(
      hcYaml,
      /^judge:\n {2}system1: \{ mode: prejudge, target: both, judgeId: decision-s1, passThreshold: 0\.9, failThreshold: 0\.15 \}$/m,
    );
    assert.match(hcYaml, /^resources:\n {2}pools:/m);
    assert.match(hcYaml, /^parallelism:\n {2}workerLanes: 4/m);

    const parsedHcCore = parseCampaignYaml(hcYaml, { strict: true });
    assert.equal(parsedHcCore.valid, true, parsedHcCore.errors.join("; "));
    assert.equal(parsedHcCore.manifest?.score.target, 2400);
    assert.equal(parsedHcCore.manifest?.score.targetOp, ">=");
    assert.equal(parsedHcCore.manifest?.limits?.maxFailedAttempts, 12);
    assert.equal(parsedHcCore.manifest?.informationalMetrics?.[0]?.metric, "l2_hit_pct");
    assert.equal(parsedHcCore.manifest?.judge?.system1?.mode, "prejudge");
    assert.equal(parsedHcCore.manifest?.judge?.system1?.target, "both");
    assert.equal(parsedHcCore.manifest?.judge?.system1?.passThreshold, 0.9);
    assert.equal(parsedHcCore.manifest?.judge?.system1?.failThreshold, 0.15);
    assert.equal(parsedHcCore.manifest?.resources?.pools?.length, 2);
    assert.equal(parsedHcCore.manifest?.parallelism?.workerLanes, 4);

    const reparsedHc = parseYamlToStructured(hcYaml, INITIAL_DRAFT);
    assert.equal(reparsedHc.scoreTarget, "2400");
    assert.equal(reparsedHc.scoreTargetOp, ">=");
    assert.equal(reparsedHc.maxFailedAttempts, "12");
    assert.equal(reparsedHc.system1.mode, "prejudge");
    assert.equal(reparsedHc.system1.target, "both");
    assert.equal(reparsedHc.system1.judgeId, "decision-s1");
    assert.equal(reparsedHc.system1.passThreshold, "0.9");
    assert.equal(reparsedHc.system1.failThreshold, "0.15");

    const parsedPoolsPar = parsePoolsAndParallelismFromYaml(hcYaml);
    assert.equal(parsedPoolsPar.pools?.length, 2);
    assert.equal(parsedPoolsPar.parallelism?.workerLanes, 4);

    // Invalid System-1 threshold validation catches failThreshold > passThreshold
    assert.match(
      validateSystem1Draft({
        mode: "prejudge",
        target: "reviewer",
        judgeId: "",
        passThreshold: "0.4",
        failThreshold: "0.8",
      }) ?? "",
      /failThreshold cannot exceed passThreshold/,
    );
    // Hill-Climb omits limits.maxFailedAttempts by default (Tenet #7)
    const defaultHcYaml = buildStructuredYaml({
      ...INITIAL_DRAFT,
      mode: "hill_climb",
      name: "no-cap",
      run: "python bench.py",
      runtime: createRuntimeDraft({ bootstrap: false }),
    });
    assert.doesNotMatch(defaultHcYaml, /maxFailedAttempts/);
  });

  it("renders 3-state Git Preflight banners (Pushable, Read-only Auto Internal Mirror, Ready Auto Internal Repo) and mode editors", () => {
    const emptyAuth = campaignsMod.resolveCampaignGitAuth("", [], "auto", "none");
    const internalHtml = renderToStaticMarkup(
      createElement(campaignsMod.GitPreflightStatusBanner, {
        repoUrl: "",
        authState: emptyAuth,
      }),
    );
    assert.match(internalHtml, /data-testid="git-preflight-internal-managed"/);
    assert.match(internalHtml, /Ready · Auto Internal Repo/);
    assert.match(internalHtml, /\/git\/runs\/&lt;runId&gt;\.git/);

    const repoUrl = "https://github.com/thermite-examples/cuda-port";
    const pubAuth = campaignsMod.resolveCampaignGitAuth(repoUrl, [], "auto", "none");

    const pushableHtml = renderToStaticMarkup(
      createElement(campaignsMod.GitPreflightStatusBanner, {
        repoUrl,
        authState: pubAuth,
        gitCheck: {
          ok: true,
          readable: true,
          pushable: true,
          resolvedGitMode: "remote_push",
          summary: "Read and push access verified.",
        },
      }),
    );
    assert.match(pushableHtml, /data-testid="git-preflight-remote-push"/);
    assert.match(pushableHtml, />Pushable</);

    const mirrorHtml = renderToStaticMarkup(
      createElement(campaignsMod.GitPreflightStatusBanner, {
        repoUrl,
        authState: pubAuth,
        origin: "https://control.example.com",
        gitCheck: {
          ok: true,
          readable: true,
          pushable: false,
          resolvedGitMode: "internal_mirror",
          clonePath: "/git/runs/<runId>.git",
          summary: "Upstream is read-only; Control will mirror internally.",
        },
      }),
    );
    assert.match(mirrorHtml, /data-testid="git-preflight-internal-mirror"/);
    assert.match(
      mirrorHtml,
      /<strong[^>]*text-needs[^>]*>Read-only upstream → Auto Internal Mirror<\/strong>/,
    );
    assert.match(mirrorHtml, /https:\/\/control\.example\.com\/git\/runs\/&lt;runId&gt;\.git/);
    assert.match(mirrorHtml, /Require remote push/);
    assert.doesNotMatch(mirrorHtml, /border-l-[24]|border-l-needs/);
    // Strictly one leading dot from M.Callout — never double nested amber dots from M.Status
    assert.equal(
      (mirrorHtml.match(/rounded-full[^"]*bg-needs|bg-needs[^"]*rounded-full/g) ?? []).length,
      1,
      "internal_mirror callout must render exactly one amber dot",
    );

    // DryRunGitCheckItems surfaces resolvedGitMode badge + clonePath and deduplicates warnings matching summary
    const dryMirrorHtml = renderToStaticMarkup(
      createElement(
        "ul",
        null,
        createElement(campaignsMod.DryRunGitCheckItems, {
          gitCheck: {
            ok: true,
            readable: true,
            pushable: false,
            resolvedGitMode: "internal_mirror",
            clonePath: "/git/runs/run_1.git",
            summary: "Read-only upstream detected.",
            warnings: [
              "Read-only upstream detected.",
              "  Read-only upstream detected.  ",
              "Mirror falls back to runs:read clone URL.",
              "Mirror falls back to runs:read clone URL.",
            ],
          },
        }),
      ),
    );
    assert.match(dryMirrorHtml, /data-testid="dry-run-git-mode-badge"/);
    assert.match(dryMirrorHtml, /Auto Internal Mirror/);
    assert.match(dryMirrorHtml, /\/git\/runs\/run_1\.git/);
    assert.equal(
      (dryMirrorHtml.match(/data-testid="dry-run-git-warning"/g) ?? []).length,
      1,
      "DryRunGitCheckItems must deduplicate warnings matching summary and duplicate entries",
    );
    assert.match(dryMirrorHtml, /Mirror falls back to runs:read clone URL\./);

    // Research questions, pacing & System-1 editors render with Magnesium controls and >=16px mobile inputs
    const rqHtml = renderToStaticMarkup(
      createElement(campaignsMod.ResearchQuestionsEditor, {
        items: [
          {
            key: "rq-1",
            id: "q1",
            text: "Does FP8 KV-cache preserve recall?",
            kind: "hypothesis",
            targetGrade: "verified",
          },
        ],
        onChange: () => {},
      }),
    );
    assert.match(rqHtml, /Research questions \(1\)/);
    assert.match(rqHtml, /Does FP8 KV-cache preserve recall\?/);
    assert.match(rqHtml, /text-base/);

    const pacingHtml = renderToStaticMarkup(
      createElement(campaignsMod.ResearchPacingEditor, {
        value: {
          minDurationMs: 7_200_000,
          noProgressCooldownMs: 1_800_000,
          targetGrade: "thorough",
          allowAgentProposedQuestions: true,
        },
        onChange: () => {},
      }),
    );
    assert.match(pacingHtml, /minDurationMs/);
    assert.match(pacingHtml, /noProgressCooldownMs/);
    assert.match(pacingHtml, /targetGrade/);
    assert.match(pacingHtml, /data-testid="checkbox-allow-agent-questions"/);

    const s1Html = renderToStaticMarkup(
      createElement(campaignsMod.System1JudgeEditor, {
        value: {
          mode: "replace",
          target: "auditor",
          judgeId: "decision-s1",
          passThreshold: "0.9",
          failThreshold: "0.1",
        },
        onChange: () => {},
      }),
    );
    assert.match(s1Html, /data-testid="system1-judge-editor"/);
    assert.match(s1Html, /data-testid="system1-judge-config"/);
    assert.match(s1Html, /Direct Replace: fail-closed/);
    assert.match(s1Html, /calibrateAA/);
  });

  it("renders RunView git-sync popover (gitMode, /git/runs clone URL, Push to remote), research_question_proposal NeedCard, and ResearchSummaryMain (AnswerGrade, clock, handoffRef)", () => {
    const creds = [makeGitCred()];

    // 1. Internal mirror popover renders gitMode, clone URL, and Push to remote form
    const mirrorPopHtml = renderToStaticMarkup(
      createElement(runViewMod.RunGitSyncPopoverPanel, {
        runId: "run_mirror_1",
        run: makeRunDetail({ gitMode: "internal_mirror" }),
        client: DUMMY_CLIENT,
        gitCredentials: creds,
        origin: "https://control.example.com",
        onCopy: () => {},
        onEditSyncMode: () => {},
      }),
    );
    assert.match(mirrorPopHtml, /data-testid="git-sync-mode-status"/);
    assert.match(mirrorPopHtml, /Internal mirror/);
    assert.match(mirrorPopHtml, /https:\/\/control\.example\.com\/git\/runs\/run_mirror_1\.git/);
    assert.match(mirrorPopHtml, /data-testid="git-push-to-remote-form"/);
    assert.match(mirrorPopHtml, /data-testid="input-push-remote-url"/);
    assert.match(mirrorPopHtml, /data-testid="input-push-branch"/);
    assert.match(mirrorPopHtml, /data-testid="select-push-credential"/);
    assert.match(mirrorPopHtml, /Personal Fork PAT/);
    assert.match(mirrorPopHtml, /Push to remote/);
    // Mobile >= 16px controls inside RunGitSyncPopoverPanel (for ResponsiveDialog at 390px)
    const mobileDialogPopHtml = renderToStaticMarkup(
      createElement(runViewMod.RunGitSyncPopoverPanel, {
        runId: "run_mirror_1",
        run: makeRunDetail({ gitMode: "internal_managed" }),
        client: DUMMY_CLIENT,
        gitCredentials: creds,
        hideHeading: true,
        origin: "https://control.example.com",
        onCopy: () => {},
        onEditSyncMode: () => {},
      }),
    );
    assert.match(mobileDialogPopHtml, /Repository mode/);
    assert.match(mobileDialogPopHtml, /Internal managed/);
    assert.match(mobileDialogPopHtml, /text-base/);
    assert.match(mobileDialogPopHtml, /\[&amp;_select\]:text-base/);

    // Remote push popover hides Push to remote form while preserving clone URL
    const remotePopHtml = renderToStaticMarkup(
      createElement(runViewMod.RunGitSyncPopoverPanel, {
        runId: "run_remote_1",
        run: makeRunDetail({ gitMode: "remote_push", gitOnChampion: "pr" }),
        client: DUMMY_CLIENT,
        origin: "https://control.example.com",
        onCopy: () => {},
        onEditSyncMode: () => {},
      }),
    );
    assert.match(remotePopHtml, /Remote push/);
    assert.match(remotePopHtml, /https:\/\/control\.example\.com\/git\/runs\/run_remote_1\.git/);
    assert.doesNotMatch(remotePopHtml, /data-testid="git-push-to-remote-form"/);

    // 2. research_question_proposal NeedCard shows proposed question + rationale + Add to research / Dismiss
    const needHtml = renderToStaticMarkup(
      createElement(runViewMod.RunNeedCard, {
        need: {
          needId: "need_rq_1",
          runId: "run_p2_demo",
          kind: "research_question_proposal",
          scope: { kind: "run" },
          summary: "Observed bimodal tail latency in archived benchmark tables.",
          status: "open",
          createdAt: "2026-12-07T00:00:00.000Z",
          questionProposal: {
            id: "q4",
            text: "Does paged KV-cache fragmentation explain the 32k latency spike?",
            kind: "hypothesis",
            targetGrade: "thorough",
            proposedBy: "worker_research",
          },
        } as Api.NeedSummary,
        note: "",
        onNoteChange: () => {},
        onResolve: () => {},
      }),
    );
    assert.match(needHtml, /Proposed research question/);
    assert.match(needHtml, /data-testid="need-question-proposal-need_rq_1"/);
    assert.match(needHtml, /Does paged KV-cache fragmentation explain the 32k latency spike\?/);
    assert.match(needHtml, /Observed bimodal tail latency in archived benchmark tables\./);
    assert.match(needHtml, /data-testid="need-action-need_rq_1-approve"/);
    assert.match(needHtml, /Add to research/);
    assert.match(needHtml, /data-testid="need-action-need_rq_1-dismiss"/);
    assert.match(needHtml, /Dismiss/);

    // 3. ResearchSummaryMain renders AnswerGrade badges (Unanswered -> Verified), active clock, and handoffRef
    const researchRun = makeRunDetail({
      status: "completed",
      objective: "Evaluate sub-quadratic attention variants",
      researchQuestions: [
        {
          id: "q1",
          text: "Memory bandwidth ceiling on 32 GiB GPUs?",
          grade: "verified",
          targetGrade: "verified",
        },
        {
          id: "q2",
          text: "FP8 scales for needle retrieval?",
          grade: "thorough",
          targetGrade: "thorough",
        },
        {
          id: "q3",
          text: "SM70 vs SM80 pipeline throughput?",
          grade: "solid",
          targetGrade: "thorough",
        },
        {
          id: "q4",
          text: "Paged KV fragmentation impact?",
          kind: "hypothesis",
          grade: "minimal",
          proposedBy: "teacher",
        },
        {
          id: "q5",
          text: "Cold-start compilation overhead?",
          grade: "unanswered",
          targetGrade: "solid",
        },
      ],
      researchProgressClock: {
        activeElapsedMs: 7_500_000,
        lastProgressAt: 1_700_000_000_000,
        minDurationMs: 7_200_000,
        noProgressCooldownMs: 1_800_000,
        wrapUpRequestedAt: 1_700_000_005_000,
      },
      handoffRef: "handoff/campaign-output.v1.json",
      research: {
        topic: "Evaluate sub-quadratic attention variants",
        questions: [],
        hypotheses: [
          {
            hypothesisId: "q1",
            status: "settled",
            roundsCount: 3,
            latestDecision: "support",
            latestSummary: "Confirmed via roofline measurements.",
          },
        ],
        evidence: { verifiedQuotes: 9, rejectedQuotes: 0, sourcesArchived: 4, seedsBlocked: 0 },
        sources: [],
      },
    });

    const summaryHtml = renderToStaticMarkup(
      createElement(summaryMod.ResearchSummaryMain, {
        client: DUMMY_CLIENT,
        ctx: {
          run: researchRun,
          attempts: [],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );
    assert.match(summaryHtml, /data-testid="answer-grade-verified"/);
    assert.match(summaryHtml, /data-testid="answer-grade-thorough"/);
    assert.match(summaryHtml, /data-testid="answer-grade-solid"/);
    assert.match(summaryHtml, /data-testid="answer-grade-minimal"/);
    assert.match(summaryHtml, /data-testid="answer-grade-unanswered"/);
    assert.match(summaryHtml, /data-testid="research-clock-bar"/);
    assert.match(summaryHtml, /Active 2h 5m/);
    assert.match(summaryHtml, /Min runtime 2h \(met\)/);
    assert.match(summaryHtml, /Cooldown 30m/);
    assert.match(summaryHtml, /Wrap-up requested/);
    assert.match(summaryHtml, /data-testid="research-handoff-bar"/);
    assert.match(summaryHtml, /handoff\/campaign-output\.v1\.json/);
    assert.match(summaryHtml, /data-testid="btn-copy-handoff"/);
    assert.match(summaryHtml, /data-testid="link-handoff-explorer"/);
  });

  it("handles all 4 P2 domain events in agentThreadReducer and ExplorerView labels/streams/tones", () => {
    const p2Types = [
      "run.handoff_recorded",
      "research.question_proposed",
      "research.grade_updated",
      "research.wrap_up_requested",
    ] as const;

    for (const kind of p2Types) {
      assert.equal(
        RUN_REFRESH_EVENT_KINDS.has(kind),
        true,
        `${kind} missing from RUN_REFRESH_EVENT_KINDS`,
      );
      assert.equal(
        shouldTriggerRunRefresh({ kind }),
        true,
        `${kind} should trigger RunView refresh`,
      );
      assert.ok(
        explorerMod.DOMAIN_EVENT_LABELS[kind],
        `${kind} missing from Explorer DOMAIN_EVENT_LABELS`,
      );
    }

    // Hydrate persisted P2 events and confirm deduplication against identical live arrival
    let st = createInitialThreadState();
    st = seedPersistedEvents(st, [
      {
        seq: 1,
        at: 1_000,
        type: "run.handoff_recorded",
        runId: "run_p2",
        machineId: null,
        payload: {
          handoffRef: "handoff/campaign-output.v1.json",
          handoffSummary: "4 goals proposed",
        },
      },
      {
        seq: 2,
        at: 2_000,
        type: "research.question_proposed",
        runId: "run_p2",
        machineId: null,
        payload: { question: { id: "q4", text: "Check L2 thrashing" }, needId: "need_1" },
      },
      {
        seq: 3,
        at: 3_000,
        type: "research.grade_updated",
        runId: "run_p2",
        machineId: null,
        payload: { questionId: "q1", grade: "verified", rationale: "3 independent quotes" },
      },
      {
        seq: 4,
        at: 4_000,
        type: "research.wrap_up_requested",
        runId: "run_p2",
        machineId: null,
        payload: { reason: "target_grades_met", activeElapsedMs: 7_200_000 },
      },
    ]);
    assert.equal(st.events.length, 4);
    assert.match(
      st.events[0]?.summary ?? "",
      /Handoff recorded.*handoff\/campaign-output\.v1\.json/,
    );
    assert.match(st.events[1]?.summary ?? "", /Research question proposed.*Check L2 thrashing/);
    assert.match(st.events[2]?.summary ?? "", /Question q1 graded verified/);
    assert.match(st.events[3]?.summary ?? "", /Research wrap-up requested \(target grades met\)/);

    // Duplicate live arrival with same semantic key does not duplicate event rows
    st = reduceLiveMessage(st, {
      id: 99,
      subject: "t.live.run_p2.control",
      at: new Date(1_000).toISOString(),
      data: {
        type: "run.handoff_recorded",
        handoffRef: "handoff/campaign-output.v1.json",
        handoffSummary: "4 goals proposed",
      },
    });
    assert.equal(st.events.length, 4);

    // Explorer stream & tone formatting
    const mkLog = (evType: string, message: string): Api.LogEntry => ({
      id: `log_${evType}`,
      atMs: 1_700_000_000_000,
      seq: 1,
      source: "domain_event",
      stream: "event",
      level: "info",
      runId: "run_p2",
      campaignId: "cmp_p2",
      attemptId: null,
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: null,
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: null,
      message,
      meta: { eventType: evType },
    });
    assert.equal(
      explorerMod.formatSourceStream(mkLog("run.handoff_recorded", "")),
      "event·handoff",
    );
    assert.equal(explorerMod.entryTone(mkLog("run.handoff_recorded", "")), "good");
    assert.equal(
      explorerMod.formatSourceStream(mkLog("research.question_proposed", "")),
      "event·research",
    );
    assert.equal(explorerMod.entryTone(mkLog("research.question_proposed", "")), "needs");
    assert.equal(explorerMod.entryTone(mkLog("research.grade_updated", "")), "good");
    assert.equal(explorerMod.entryTone(mkLog("research.wrap_up_requested", "")), "working");
    assert.match(
      explorerMod.formatExplorerEntryMessage(
        mkLog("research.grade_updated", "research.grade_updated: q1 -> verified"),
      ),
      /^Research grade updated: q1 -> verified$/,
    );
  });

  it("wires FractionalPoolAllocator, RunConfigSheet §4 compute scaling chip, and strict Magnesium Tenet #6 rules across all owned UI files", () => {
    const ownedFiles = [
      "src/app/CampaignsView.tsx",
      "src/app/campaign-draft.ts",
      "src/app/RunView.tsx",
      "src/app/RunSummaryViews.tsx",
      "src/app/ExplorerView.tsx",
      "src/app/agentThreadReducer.ts",
    ] as const;

    const campSrc = readFileSync(resolve(UI_ROOT, "src/app/CampaignsView.tsx"), "utf8");
    const runSrc = readFileSync(resolve(UI_ROOT, "src/app/RunView.tsx"), "utf8");

    // CampaignsView wires ResourceAllocationPicker with pools/parallelism/mode and passes them to runs.start
    assert.match(campSrc, /pools=\{allocation\.pools\}/);
    assert.match(campSrc, /onPoolsChange=\{onPoolsChange\}/);
    assert.match(campSrc, /parallelism=\{parallelism\}/);
    assert.match(campSrc, /onParallelismChange=\{onParallelismChange\}/);
    assert.match(campSrc, /mode=\{draft\.mode\}/);
    assert.match(campSrc, /requireRemotePush: true/);
    assert.match(campSrc, /dryRun\.poolCheck/);

    // RunView wires 1-click run-ops-rail chip directly to RunConfigSheet §4 ("compute") and mobile Git & Mirror ResponsiveDialog
    assert.match(runSrc, /data-testid="ops-rail-scale-chip"/);
    assert.match(runSrc, /openConfigSheet\("compute"\)/);
    assert.match(runSrc, /Api\.pushRunToRemote/);
    assert.equal(
      (runSrc.match(/data-testid="menu-item-git-sync"/g) ?? []).length,
      2,
      "Both runOverflowMenu and mobileLiveOverflowMenu must expose menu-item-git-sync",
    );
    assert.match(
      runSrc,
      /<M\.ResponsiveDialog[\s\S]*open=\{gitDialogOpen\}[\s\S]*title="Git & Mirror"/,
    );

    // Strict Magnesium guardrails across all 6 owned UI files
    for (const rel of ownedFiles) {
      const src = readFileSync(resolve(UI_ROOT, rel), "utf8");
      assert.doesNotMatch(src, /<select\b/, `${rel}: raw <select> forbidden`);
      assert.doesNotMatch(
        src,
        /<input\b[^>]*type=["']checkbox["']/,
        `${rel}: raw checkbox forbidden`,
      );
      assert.doesNotMatch(
        src,
        /\bborder-[ls]-(?:needs|wrong|good|working|destructive|primary|brand-accent)\b/,
        `${rel}: static colored left-border forbidden`,
      );
      assert.doesNotMatch(
        src,
        /from\s+["'](?:@radix-ui\/|radix-ui|class-variance-authority)/,
        `${rel}: direct radix/cva import forbidden`,
      );
      assert.doesNotMatch(
        src,
        /\b(?:bg|text|border)-(?:red|green|blue|amber|yellow|slate|zinc|gray|emerald|rose|orange|indigo|purple|violet|pink|cyan|teal)-\d{2,3}\b/,
        `${rel}: raw Tailwind palette color forbidden`,
      );
    }
  });
});
