import assert from "node:assert/strict";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as ApiMod from "../src/app/api.ts";
import type * as KnowledgeMod from "../src/app/KnowledgeView.tsx";
import type * as LiveTraceMod from "../src/app/LiveTracePanel.tsx";
import type * as PluginBridgeMod from "../src/app/plugin-bridge.ts";
import type * as RunSummaryMod from "../src/app/RunSummaryViews.tsx";
import type * as RunViewMod from "../src/app/RunView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = {
  async call() {
    return {};
  },
  async callAction() {
    return {};
  },
  async callPlugin() {
    return {};
  },
} as unknown as ThermiteClient;

describe("Wave 3B P1 UI contracts — Run Workspace (Queue, Frontier, Needs, Goal rows) & Hierarchical KB Explorer", () => {
  let vite: ViteDevServer;
  let apiMod: typeof ApiMod;
  let runViewMod: typeof RunViewMod;
  let runSummaryMod: typeof RunSummaryMod;
  let knowledgeMod: typeof KnowledgeMod;
  let liveTraceMod: typeof LiveTraceMod;
  let pluginBridgeMod: typeof PluginBridgeMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof ApiMod;
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
    runSummaryMod = (await vite.ssrLoadModule(
      "/src/app/RunSummaryViews.tsx",
    )) as typeof RunSummaryMod;
    knowledgeMod = (await vite.ssrLoadModule("/src/app/KnowledgeView.tsx")) as typeof KnowledgeMod;
    liveTraceMod = (await vite.ssrLoadModule("/src/app/LiveTracePanel.tsx")) as typeof LiveTraceMod;
    pluginBridgeMod = (await vite.ssrLoadModule(
      "/src/app/plugin-bridge.ts",
    )) as typeof PluginBridgeMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("renders Priority Idea Queue with producer badges, goal chips, claimed lane status, reprioritize/dismiss controls, and inline composer", () => {
    assert.equal(runViewMod.stepIdeaPriority("normal", "up"), "high");
    assert.equal(runViewMod.stepIdeaPriority("high", "up"), "urgent");
    assert.equal(runViewMod.stepIdeaPriority("urgent", "up"), null);
    assert.equal(runViewMod.stepIdeaPriority("normal", "down"), "low");
    assert.equal(runViewMod.stepIdeaPriority("low", "down"), null);

    assert.equal(runViewMod.formatIdeaProducer("teacher"), "Teacher");
    assert.equal(runViewMod.formatIdeaProducer("owner"), "Owner");
    assert.equal(runViewMod.formatIdeaProducer("reviewer"), "Reviewer");
    assert.equal(runViewMod.formatIdeaProducer("auditor"), "Auditor");
    assert.equal(runViewMod.formatIdeaProducer("worker"), "Worker");
    assert.equal(runViewMod.formatIdeaProducer("mcp"), "MCP");
    assert.equal(runViewMod.formatIdeaProducer("thermy"), "Thermy");

    const ideas: ApiMod.IdeaItem[] = [
      {
        ideaId: "idea_u1",
        runId: "run_goal_1",
        title: "Pad shared memory rows by +4 to eliminate bank conflicts",
        body: "Avoid 32-way bank collision on transpose store.",
        priority: "urgent",
        status: "claimed",
        claimedByLaneId: "lane-1",
        payload: { mode: "goal", targetGoalIds: ["g_latency", "g_accuracy"] },
        provenance: { producerKind: "teacher", producerId: "teacher-1" },
        dedupeKey: "k_pad",
        endorsements: 2,
        endorsedBy: ["teacher-1", "owner-1"],
        enqueuedAt: 1700000000000,
        updatedAt: 1700000001000,
        releaseRetries: 0,
      },
      {
        ideaId: "idea_n1",
        runId: "run_goal_1",
        title: "Vectorize epilogue load with float4",
        priority: "normal",
        status: "queued",
        payload: { mode: "goal", targetGoalIds: ["g_latency"] },
        provenance: { producerKind: "thermy", producerId: "thermy-1" },
        dedupeKey: "k_vec",
        endorsements: 1,
        endorsedBy: ["thermy-1"],
        enqueuedAt: 1700000002000,
        updatedAt: 1700000002000,
        releaseRetries: 0,
      },
      {
        ideaId: "idea_done",
        runId: "run_goal_1",
        title: "Old completed idea",
        priority: "low",
        status: "completed",
        payload: { mode: "goal" },
        provenance: { producerKind: "owner", producerId: "owner-1" },
        dedupeKey: "k_old",
        endorsements: 1,
        endorsedBy: ["owner-1"],
        enqueuedAt: 1700000000000,
        updatedAt: 1700000003000,
        releaseRetries: 0,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(runViewMod.IdeaQueuePanel, {
        run: {
          runId: "run_goal_1",
          mode: "goal",
          status: "running",
          goals: [
            { id: "g_latency", status: "failing", command: "bench latency" },
            { id: "g_accuracy", status: "met", command: "pytest tests/acc.py" },
          ],
        },
        ideas,
        initialComposerOpen: true,
        onEnqueue: async () => true,
        onReprioritize: () => {},
        onDismiss: () => {},
      }),
    );

    assert.match(html, /data-testid="idea-queue-panel"/);
    assert.match(html, /Urgent/);
    assert.match(html, /Normal/);
    assert.match(html, /Teacher/);
    assert.match(html, /Thermy/);
    assert.match(html, /data-testid="idea-claimed-idea_u1"/);
    assert.match(html, /lane-1/);
    assert.match(html, /g_latency/);
    assert.match(html, /g_accuracy/);
    assert.match(html, /data-testid="idea-enqueue-form"/);
    assert.match(html, /data-testid="idea-up-idea_n1"/);
    assert.match(html, /data-testid="idea-down-idea_n1"/);
    assert.match(html, /data-testid="idea-dismiss-idea_n1"/);
    assert.match(html, /Completed &amp; dismissed \(1\)/);
    // Strict Magnesium guardrails: zero colored left borders, zero raw checkboxes
    assert.doesNotMatch(html, /border-l-(?:needs|wrong|good|working|primary|brand-accent)/);
    assert.doesNotMatch(html, /<input[^>]+type="checkbox"/);
  });

  it("enforces Set as frontier eligibility & disables with clear tooltip on failed/aborted/unverified/already-frontier attempts", () => {
    const goalRun: ApiMod.RunDetail = {
      runId: "run_goal_1",
      campaignId: "cmp_1",
      campaignName: "Kernel Goals",
      mode: "goal",
      status: "running",
      live: true,
      config: {},
      judgeEpoch: 2,
      goalFrontier: {
        frontierAttemptId: "att_front",
        frontierStage: "check_ok_partial_goals",
      },
      createdAt: "2026-12-06T00:00:00Z",
    };

    // Eligible partial-progress Goal attempt (build OK, 2/3 goals passing)
    const partialOk = runViewMod.getSetFrontierEligibility(goalRun, {
      attemptId: "att_partial",
      status: "judged",
      verdictOutcome: "fail",
      frontierStage: "check_ok_partial_goals",
      judgeEpoch: 2,
    });
    assert.equal(partialOk.eligible, true);
    assert.equal(partialOk.isCurrentFrontier, false);

    // Already active frontier -> disabled with tooltip
    const alreadyFront = runViewMod.getSetFrontierEligibility(goalRun, {
      attemptId: "att_front",
      status: "judged",
      verdictOutcome: "fail",
      frontierStage: "check_ok_partial_goals",
      judgeEpoch: 2,
    });
    assert.equal(alreadyFront.eligible, false);
    assert.equal(alreadyFront.isCurrentFrontier, true);
    assert.match(alreadyFront.reason ?? "", /already pinned as the active Goal frontier/i);

    // Failed build -> disabled with tooltip
    const brokenBuild = runViewMod.getSetFrontierEligibility(goalRun, {
      attemptId: "att_broken",
      status: "judged",
      verdictOutcome: "fail",
      stepResults: [{ id: "build", kind: "build", outcome: "invalid" }],
      judgeEpoch: 2,
    });
    assert.equal(brokenBuild.eligible, false);
    assert.match(brokenBuild.reason ?? "", /broken-build|Failed/i);

    // Aborted attempt -> disabled
    const aborted = runViewMod.getSetFrontierEligibility(goalRun, {
      attemptId: "att_abort",
      status: "aborted",
      judgeEpoch: 2,
    });
    assert.equal(aborted.eligible, false);
    assert.match(aborted.reason ?? "", /Aborted/i);

    // Unverified (submitted) attempt -> disabled
    const unverified = runViewMod.getSetFrontierEligibility(goalRun, {
      attemptId: "att_sub",
      status: "submitted",
      judgeEpoch: 2,
    });
    assert.equal(unverified.eligible, false);
    assert.match(unverified.reason ?? "", /unverified/i);

    // Older Judge Epoch -> disabled
    const staleEpoch = runViewMod.getSetFrontierEligibility(goalRun, {
      attemptId: "att_old",
      status: "judged",
      verdictOutcome: "pass",
      judgeEpoch: 1,
    });
    assert.equal(staleEpoch.eligible, false);
    assert.match(staleEpoch.reason ?? "", /older Judge Epoch/i);

    // SSR render AttemptDiffPanel in Goal mode: shows Set as frontier button (enabled on partialOk, disabled with title on brokenBuild)
    const enabledHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptDiffPanel, {
        run: goalRun,
        attempt: {
          seq: 2,
          runId: "run_goal_1",
          attemptId: "att_partial",
          laneId: "lane-1",
          commitRef: "abc1234",
          summary: "2/3 goals passing",
          status: "judged",
          promoted: false,
          verdictOutcome: "fail",
          frontierStage: "check_ok_partial_goals",
          judgeEpoch: 2,
          createdAt: "2026-12-06T00:05:00Z",
        },
        compareTo: "parent",
        onChangeCompareTo: () => {},
        diffEntry: undefined,
        busy: false,
        onRejudge: () => {},
        onInvalidate: () => {},
        onPromote: () => {},
        onSetFrontier: () => {},
      }),
    );
    assert.match(enabledHtml, /data-testid="btn-set-frontier"/);
    assert.match(enabledHtml, /Set as frontier/);
    assert.doesNotMatch(enabledHtml, /data-testid="btn-set-frontier"[^>]*disabled/);

    const disabledHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptDiffPanel, {
        run: goalRun,
        attempt: {
          seq: 3,
          runId: "run_goal_1",
          attemptId: "att_broken",
          laneId: "lane-1",
          commitRef: "def5678",
          summary: "compile error",
          status: "judged",
          promoted: false,
          verdictOutcome: "fail",
          stepResults: [{ id: "build", kind: "build", outcome: "invalid" }],
          judgeEpoch: 2,
          createdAt: "2026-12-06T00:06:00Z",
        },
        compareTo: "parent",
        onChangeCompareTo: () => {},
        diffEntry: undefined,
        busy: false,
        onRejudge: () => {},
        onInvalidate: () => {},
        onPromote: () => {},
        onSetFrontier: () => {},
      }),
    );
    assert.match(disabledHtml, /data-testid="btn-set-frontier"/);
    assert.match(disabledHtml, /disabled=""/);
    assert.match(disabledHtml, /broken-build|Failed/);
  });

  it("produces strictly context-specific NeedCard resolution actions per Need kind (Subtraction #8)", () => {
    const buildLoop = apiMod.getNeedResolutionActions("build_loop");
    assert.deepEqual(
      buildLoop.map((a) => [a.resolution, a.label]),
      [
        ["override", "Override"],
        ["resume", "Resume lane"],
      ],
    );

    const stalled = apiMod.getNeedResolutionActions("goal_stalled");
    assert.deepEqual(
      stalled.map((a) => [a.resolution, a.label]),
      [
        ["override", "Override"],
        ["resume", "Resume lane"],
      ],
    );

    const auditHold = apiMod.getNeedResolutionActions("audit_hold");
    assert.deepEqual(
      auditHold.map((a) => [a.resolution, a.label]),
      [
        ["decline", "Decline attempt & continue"],
        ["approve", "Override hold & allow attempt"],
      ],
    );
    assert.ok(auditHold.every((a) => Boolean(a.description)));

    const auditTimeout = apiMod.getNeedResolutionActions("audit_timeout");
    assert.deepEqual(
      auditTimeout.map((a) => [a.resolution, a.label]),
      [
        ["decline", "Decline attempt & continue"],
        ["approve", "Allow attempt (skip audit)"],
      ],
    );

    const approval = apiMod.getNeedResolutionActions("approval");
    assert.deepEqual(
      approval.map((a) => [a.resolution, a.label]),
      [
        ["decline", "Decline attempt"],
        ["approve", "Approve attempt"],
      ],
    );

    const general = apiMod.getNeedResolutionActions("custom");
    assert.deepEqual(
      general.map((a) => [a.resolution, a.label]),
      [["dismiss", "Dismiss"]],
    );
  });

  it("renders calm 1-line Goal rows showing verifier type and exception badges ONLY for Hidden / Carried forward / Blocked by build", () => {
    const run: ApiMod.RunDetail = {
      runId: "run_goal_rows",
      campaignId: "cmp_1",
      campaignName: "Compiler Pass",
      mode: "goal",
      status: "running",
      live: true,
      createdAt: "2026-12-06T00:00:00Z",
      config: {
        goals: [
          { id: "g_unit", kind: "deterministic", hidden: false },
          { id: "g_hidden_perf", kind: "deterministic", hidden: true },
          { id: "g_review", kind: "llm", hidden: false },
          { id: "g_hybrid", kind: "hybrid", hidden: false },
        ],
      },
      goals: [
        { id: "g_unit", status: "met", command: "npm test", detail: "42/42 passed" },
        {
          id: "g_hidden_perf",
          status: "failing",
          command: "bench --hidden",
          detail: "Hidden check did not pass.",
        },
        {
          id: "g_review",
          status: "carried_forward",
          command: "",
          reviewRequired: true,
          detail: "Carried forward from previous frontier",
        },
        {
          id: "g_hybrid",
          status: "blocked_by_build",
          command: "npm run check",
          detail: "Build failed before check",
        },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(runSummaryMod.GoalSummaryMain, {
        ctx: {
          run,
          attempts: [],
          openNeeds: [],
          onSelectAttempt: () => {},
          onRefresh: () => {},
        },
      }),
    );

    assert.match(html, /data-testid="goal-row-g_unit"/);
    assert.match(html, /Deterministic/);
    assert.match(html, /LLM judge/);
    assert.match(html, /Hybrid/);
    assert.match(html, /Hidden/);
    assert.match(html, /Carried forward/);
    assert.match(html, /Blocked by build/);
    // Normal met row must NOT carry exception badges
    const unitSlice = html.slice(
      html.indexOf('data-testid="goal-row-g_unit"'),
      html.indexOf('data-testid="goal-row-g_hidden_perf"'),
    );
    assert.doesNotMatch(unitSlice, /Hidden|Carried forward|Blocked by build/);
    assert.doesNotMatch(html, /border-l-(?:needs|wrong|good|working|primary|brand-accent)/);
  });

  it("removes dead Planner & Strategist filter labels from RunView and LiveTracePanel", () => {
    assert.equal(
      runViewMod.JOURNAL_FILTERS.some((f) => /planner|strategist/i.test(f.label)),
      false,
    );
    assert.equal(
      runViewMod.JOURNAL_FILTERS.some((f) => /planner|strategist/i.test(f.id)),
      false,
    );
    assert.equal(
      runViewMod.journalWriterBucket({
        itemId: "1",
        collectionId: "c1",
        slot: "planner",
        kind: "plan",
        title: "Old plan",
        snippet: "",
        score: 0.5,
      }),
      "advisors",
    );
    assert.equal(
      runViewMod.journalWriterBucket({
        itemId: "2",
        collectionId: "c1",
        slot: "strategist",
        kind: "note",
        title: "Old strategy",
        snippet: "",
        score: 0.5,
      }),
      "advisors",
    );
    assert.ok(typeof liveTraceMod.LiveTracePanel === "function");
  });

  it("renders Multi-Scope Hierarchical KB Tree Rail (3 groups, strictly 1 selected left border, virtual attempt-log badge)", () => {
    const collections: ApiMod.KbCollection[] = [
      {
        collectionId: "col_camp",
        name: "triton-softmax",
        kind: "campaign",
        campaignId: "cmp_1",
        itemCount: 5,
        updatedAt: "2026-12-06T00:00:00Z",
      },
      {
        collectionId: "col_gen",
        name: "cuda-handbook",
        kind: "shared",
        autoGrantNewCampaigns: true,
        itemCount: 4,
        updatedAt: "2026-12-06T00:00:00Z",
      },
      {
        collectionId: "col_priv",
        name: "thermy-memory",
        kind: "private",
        itemCount: 2,
        updatedAt: "2026-12-06T00:00:00Z",
      },
    ];

    const grouped = knowledgeMod.groupKbCollections(collections);
    assert.equal(grouped.campaigns.length, 1);
    assert.equal(grouped.shared.length, 1);
    assert.equal(grouped.privateCols.length, 1);

    const html = renderToStaticMarkup(
      createElement(knowledgeMod.KbTreeRail, {
        collections,
        scope: "col:col_camp",
        viewMode: "doc",
        activeFolder: "attempt-log",
        selectedItemId: "att_log_1",
        openCols: { col_camp: true },
        openFolders: { "col_camp::attempt-log": true },
        treeCache: {
          "col_camp::": {
            loading: false,
            entries: [
              {
                path: "attempt-log",
                name: "attempt-log",
                type: "folder",
                virtual: true,
                childCount: 1,
              },
              { path: "lessons", name: "lessons", type: "folder", childCount: 2 },
            ],
          },
          "col_camp::attempt-log": {
            loading: false,
            entries: [
              {
                path: "attempt-log/run_1.md",
                name: "run_1.md",
                type: "file",
                itemId: "att_log_1",
                virtual: true,
              },
            ],
          },
        },
        onSelectQuickScope: () => {},
        onToggleCol: () => {},
        onSelectCol: () => {},
        onToggleFolder: () => {},
        onSelectFolder: () => {},
        onSelectFile: () => {},
      }),
    );

    assert.match(html, /data-testid="kb-group-campaigns"/);
    assert.match(html, /data-testid="kb-group-shared"/);
    assert.match(html, /data-testid="kb-group-private"/);
    assert.match(html, /Campaigns/);
    assert.match(html, /General \(No Campaign\)/);
    assert.match(html, /Private \/ Agents/);
    assert.match(html, /attempt-log\//);
    assert.match(html, /live/);
    assert.match(html, /auto/);
    // Strictly 1-of-1 selected item carries inset left-border accent
    const leftBorders = html.match(/shadow-\[inset_2px_0_0_var\(--brand-accent\)\]/g) ?? [];
    assert.equal(leftBorders.length, 1);
    assert.doesNotMatch(html, /border-l-(?:needs|wrong|good|working|primary|brand-accent)/);
  });

  it("renders KbAccessBar for campaign (kb_grants), shared (auto-grant switch), and private (Setup > Policy & Grants link)", () => {
    const campaignCol: ApiMod.KbCollection = {
      collectionId: "col_camp",
      name: "triton-softmax",
      kind: "campaign",
      updatedAt: "2026-12-06T00:00:00Z",
    };
    const sharedCol: ApiMod.KbCollection = {
      collectionId: "col_gen",
      name: "cuda-handbook",
      kind: "shared",
      autoGrantNewCampaigns: true,
      updatedAt: "2026-12-06T00:00:00Z",
    };
    const privateCol: ApiMod.KbCollection = {
      collectionId: "col_priv",
      name: "thermy-memory",
      kind: "private",
      updatedAt: "2026-12-06T00:00:00Z",
    };
    const allCols = [campaignCol, sharedCol, privateCol];

    const campHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbAccessBar, {
        collection: campaignCol,
        allCollections: allCols,
        reads: [],
        readBy: [],
        open: true,
        grantTargetId: "col_gen",
        onToggleOpen: () => {},
        onChangeGrantTarget: () => {},
        onAddGrant: () => {},
        onRevokeGrant: () => {},
        onToggleAutoGrant: () => {},
      }),
    );
    assert.match(campHtml, /Access \(0 granted\)/);
    assert.match(campHtml, /cuda-handbook \(General\)/);
    // Private collections must NEVER appear in campaign grant picker
    assert.doesNotMatch(campHtml, /thermy-memory/);

    const sharedHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbAccessBar, {
        collection: sharedCol,
        allCollections: allCols,
        reads: [],
        readBy: [],
        open: true,
        grantTargetId: "",
        onToggleOpen: () => {},
        onChangeGrantTarget: () => {},
        onAddGrant: () => {},
        onRevokeGrant: () => {},
        onToggleAutoGrant: () => {},
      }),
    );
    assert.match(sharedHtml, /Auto-grant to new campaigns/);
    assert.match(sharedHtml, /data-testid="kb-autogrant-switch"/);

    const privHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbAccessBar, {
        collection: privateCol,
        allCollections: allCols,
        reads: [],
        readBy: [],
        open: true,
        grantTargetId: "",
        onToggleOpen: () => {},
        onChangeGrantTarget: () => {},
        onAddGrant: () => {},
        onRevokeGrant: () => {},
        onToggleAutoGrant: () => {},
      }),
    );
    assert.match(privHtml, /data-testid="kb-link-policy-grants"/);
    assert.match(privHtml, /href="#\/setup\/tokens"/);
    assert.match(privHtml, /Setup › Policy &amp; Grants/);
    assert.doesNotMatch(privHtml, /border-l-(?:needs|wrong|good|working|primary|brand-accent)/);
  });

  it("renders KbDocumentPane read-only for virtual attempt-log/ items and mutable Edit/Move/Delete controls for normal docs", () => {
    const col: ApiMod.KbCollection = {
      collectionId: "col_camp",
      name: "triton-softmax",
      kind: "campaign",
      updatedAt: "2026-12-06T00:00:00Z",
    };

    const virtualHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbDocumentPane, {
        collection: col,
        detail: {
          itemId: "virtual:att_1",
          collectionId: "col_camp",
          slot: "judge",
          kind: "attempt_log",
          path: "attempt-log/run_1/att_1.md",
          virtual: true,
          version: 1,
          title: "Attempt att_1 verdict",
          content: "Promoted +12.4%",
          authority: 1,
          updatedAt: "2026-12-06T00:00:00Z",
        },
        fallbackHit: null,
        loading: false,
        error: "",
        editing: false,
        saving: false,
        deleting: false,
        confirmDelete: false,
        editError: "",
        editDraft: { title: "", path: "", kind: "note", content: "" },
        copiedUri: false,
        onRetry: () => {},
        onNavigateFolder: () => {},
        onCopyUri: () => {},
        onStartEdit: () => {},
        onCancelEdit: () => {},
        onChangeDraft: () => {},
        onSaveEdit: () => {},
        onRequestDelete: () => {},
        onConfirmDelete: () => {},
      }),
    );
    assert.match(virtualHtml, /data-testid="kb-readonly-badge"/);
    assert.match(virtualHtml, /Live view · Read-only/);
    assert.doesNotMatch(virtualHtml, /data-testid="kb-btn-edit"/);
    assert.doesNotMatch(virtualHtml, /data-testid="kb-btn-delete"/);

    const mutableHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbDocumentPane, {
        collection: col,
        detail: {
          itemId: "42",
          collectionId: "col_camp",
          slot: "owner",
          kind: "lesson",
          path: "lessons/cuda/warp.md",
          version: 2,
          title: "Warp mask",
          content: "Use `__ballot_sync`.",
          authority: 1,
          updatedAt: "2026-12-06T00:00:00Z",
        },
        fallbackHit: null,
        loading: false,
        error: "",
        editing: false,
        saving: false,
        deleting: false,
        confirmDelete: false,
        editError: "",
        editDraft: {
          title: "Warp mask",
          path: "lessons/cuda/warp.md",
          kind: "lesson",
          content: "Use `__ballot_sync`.",
        },
        copiedUri: false,
        onRetry: () => {},
        onNavigateFolder: () => {},
        onCopyUri: () => {},
        onStartEdit: () => {},
        onCancelEdit: () => {},
        onChangeDraft: () => {},
        onSaveEdit: () => {},
        onRequestDelete: () => {},
        onConfirmDelete: () => {},
      }),
    );
    assert.match(mutableHtml, /data-testid="kb-breadcrumbs"/);
    assert.match(mutableHtml, /lessons/);
    assert.match(mutableHtml, /cuda/);
    assert.match(mutableHtml, /warp\.md/);
    assert.match(mutableHtml, /data-testid="kb-btn-edit"/);
    assert.match(mutableHtml, /data-testid="kb-btn-delete"/);
    assert.doesNotMatch(mutableHtml, /data-testid="kb-readonly-badge"/);
  });

  it("builds scoped KB search inputs, encodes upload base64, and mounts usePluginSlots('knowledge.toolbar')", () => {
    const scoped = knowledgeMod.buildKbSearchInput({
      query: "warp",
      scope: "col:col_camp",
      activeFolder: "lessons/cuda",
      includeGranted: true,
      includeTranscripts: false,
    });
    assert.deepEqual(scoped.collectionIds, ["col_camp"]);
    assert.equal(scoped.includeGranted, true);
    assert.equal(scoped.pathPrefix, "lessons/cuda");
    assert.equal(scoped.include_transcripts, false);

    // Inline tokens override UI scope/path filters cleanly
    const inlineTokenQuery = knowledgeMod.buildKbSearchInput({
      query: "scope:general path:docs/ tensor",
      scope: "col:col_camp",
      activeFolder: "lessons/cuda",
      includeGranted: true,
      includeTranscripts: true,
    });
    assert.equal(inlineTokenQuery.collectionIds, undefined);
    assert.equal(inlineTokenQuery.pathPrefix, undefined);
    assert.equal(inlineTokenQuery.include_transcripts, true);

    assert.equal(
      knowledgeMod.bytesToBase64(new TextEncoder().encode("hello kb")),
      Buffer.from("hello kb").toString("base64"),
    );

    const dispose = pluginBridgeMod.registerSlot({
      id: "test-kb-toolbar-slot",
      slot: "knowledge.toolbar",
      pluginName: "knowledge-semantic",
      render: () => createElement("span", { "data-testid": "semantic-toggle" }, "Semantic ON"),
    });
    try {
      const html = renderToStaticMarkup(
        createElement(knowledgeMod.KnowledgeView, { client: MOCK_CLIENT }),
      );
      assert.match(html, /data-testid="kb-toolbar"/);
      assert.match(html, /data-testid="kb-exclude-transcripts"/);
      assert.match(html, /Exclude compaction transcripts/);
      assert.match(html, /data-testid="kb-plugin-toolbar-slot"/);
      assert.match(html, /data-testid="semantic-toggle"/);
      assert.match(html, /Semantic ON/);
      assert.match(html, /role="checkbox"/);
      assert.doesNotMatch(html, /<input(?![^>]*aria-hidden="true")[^>]*type="checkbox"/);
      assert.doesNotMatch(html, /border-l-(?:needs|wrong|good|working|primary|brand-accent)/);
    } finally {
      dispose();
    }
  });

  it("keeps Steer & rules mobile selects >= 16px, compacts Run Inspector tabs to avoid 1440px clipping, and refreshes nested KB tree prefixes after inline Move", () => {
    // 1. SteerPanel mobile >= 16px selects (text-base on < sm, text-xs on sm+)
    const steerHtml = renderToStaticMarkup(
      createElement(runViewMod.SteerPanel, {
        run: {
          runId: "run_goal_1",
          campaignId: "cmp_1",
          mode: "goal",
          status: "running",
          live: true,
          config: {},
          directives: [],
          createdAt: "2026-12-06T00:00:00Z",
        },
        lanes: ["lane-1", "lane-2"],
        steerLane: "",
        setSteerLane: () => {},
        steerKind: "focus",
        setSteerKind: () => {},
        steerText: "",
        setSteerText: () => {},
        keepAsRule: true,
        setKeepAsRule: () => {},
        sending: false,
        onSubmit: () => {},
        onRemoveRule: () => {},
        removingId: "",
        steerLog: [],
        inputRef: { current: null },
      }),
    );
    const mobileBaseSelects = steerHtml.match(/\[&amp;_select\]:text-base/g) ?? [];
    assert.equal(
      mobileBaseSelects.length,
      2,
      "both Steer & rules selects must be >= 16px on mobile",
    );
    assert.doesNotMatch(steerHtml, /(?<!sm:)\[&amp;_select\]:text-xs/);

    // 2. Compact Inspector tab labels so all 4 tabs fit cleanly inside 390px inspector at 1440px
    const summaryTabs = runViewMod.buildInspectorTabs({
      tab: "summary",
      selectedAttemptSeq: 1,
      activeIdeasCount: 2,
    });
    assert.deepEqual(
      summaryTabs.map((t) => t.label),
      ["Trace", "Diff #1", "Queue", "Steer & rules"],
    );
    assert.equal(summaryTabs[0]?.title, "Live trace");
    assert.equal(summaryTabs[1]?.title, "Attempt #1 diff");
    assert.equal(summaryTabs[2]?.count, 2);

    const liveTabs = runViewMod.buildInspectorTabs({
      tab: "live",
      selectedAttemptSeq: undefined,
      activeIdeasCount: 0,
    });
    assert.deepEqual(
      liveTabs.map((t) => t.label),
      ["Diff", "Queue", "Steer & rules"],
    );

    // 3. Inline KB Move refreshes root, cached/expanded nested prefixes, and old+new path ancestors
    const prefixes = knowledgeMod.collectKbTreePrefixesToRefresh({
      collectionId: "col_gen",
      treeCache: {
        "col_gen::": { loading: false, entries: [] },
        "col_gen::guides": { loading: false, entries: [] },
        "col_other::guides": { loading: false, entries: [] },
      },
      openFolders: {
        "col_gen::guides": true,
        "col_gen::notes/deep": true,
        "col_gen::closed-dir": false,
      },
      paths: ["guides/cache-blocking.md", "guides/tiling/cache-blocking.md"],
      activeFolder: "guides",
    });
    assert.deepEqual(
      prefixes,
      ["", "notes", "guides", "notes/deep", "guides/tiling"].sort(
        (a, b) => a.length - b.length || a.localeCompare(b),
      ),
    );
    assert.equal(prefixes.includes("closed-dir"), false);
  });
});
