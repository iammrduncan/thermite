import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as Api from "../src/app/api.ts";
import type * as ComputeMod from "../src/app/ComputeView.tsx";
import type * as ExplorerMod from "../src/app/ExplorerView.tsx";
import type * as KnowledgeMod from "../src/app/KnowledgeView.tsx";
import type * as MachineDetailMod from "../src/app/MachineDetailView.tsx";
import type * as SetupMod from "../src/app/SetupView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

const MOCK_CLIENT = {
  call: async () => ({}),
  callPlugin: async () => ({}),
} as unknown as ThermiteClient;

describe("Wave E Part 2 (REQ-105): Compute, MachineDetail, Knowledge, Explorer & Setup parity", () => {
  let vite: ViteDevServer;
  let computeMod: typeof ComputeMod;
  let machineDetailMod: typeof MachineDetailMod;
  let knowledgeMod: typeof KnowledgeMod;
  let explorerMod: typeof ExplorerMod;
  let setupMod: typeof SetupMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    computeMod = (await vite.ssrLoadModule("/src/app/ComputeView.tsx")) as typeof ComputeMod;
    machineDetailMod = (await vite.ssrLoadModule(
      "/src/app/MachineDetailView.tsx",
    )) as typeof MachineDetailMod;
    knowledgeMod = (await vite.ssrLoadModule("/src/app/KnowledgeView.tsx")) as typeof KnowledgeMod;
    explorerMod = (await vite.ssrLoadModule("/src/app/ExplorerView.tsx")) as typeof ExplorerMod;
    setupMod = (await vite.ssrLoadModule("/src/app/SetupView.tsx")) as typeof SetupMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("ExplorerView keeps All tab count independent of active sourceTab and keeps Attempt facets distinguishable", () => {
    const allSourceFacets: Api.LogsFacetsResult = {
      totalMatched: 218,
      histogram: [],
      facets: {
        source: [
          { value: "attempt_log", count: 9 },
          { value: "llm_request", count: 180 },
          { value: "system_log", count: 29 },
        ],
        stream: [],
        level: [],
        runId: [],
        attemptId: [],
        modelId: [],
        providerId: [],
        stepId: [],
        machineId: [],
        outcome: [],
      },
    };
    const filteredAttemptFacets: Api.LogsFacetsResult = {
      totalMatched: 9,
      histogram: [],
      facets: {
        source: [{ value: "attempt_log", count: 9 }],
        stream: [],
        level: [],
        runId: [],
        attemptId: [],
        modelId: [],
        providerId: [],
        stepId: [],
        machineId: [],
        outcome: [],
      },
    };

    const tabsOnAttempt = explorerMod.buildSourceTabs({
      facetsData: filteredAttemptFacets,
      allSourceFacets,
      sourceTab: "attempt_log",
      scoped: false,
      totalMatched: 9,
    });
    const allTab = tabsOnAttempt.find((t) => t.id === "all");
    const attemptTab = tabsOnAttempt.find((t) => t.id === "attempt_log");
    const llmTab = tabsOnAttempt.find((t) => t.id === "llm_request");
    assert.equal(allTab?.count, 218);
    assert.equal(attemptTab?.count, 9);
    assert.equal(llmTab?.count, 180);

    const scopedTabs = explorerMod.buildSourceTabs({
      facetsData: filteredAttemptFacets,
      allSourceFacets,
      sourceTab: "attempt_log",
      scoped: true,
      totalMatched: 9,
    });
    assert.equal(
      scopedTabs.some((t) => t.id === "system_log"),
      false,
    );
    assert.equal(scopedTabs.find((t) => t.id === "all")?.count, 218);

    // Attempt facet labels preserve suffixes so sibling attempts never collide
    const seed08 = explorerMod.formatAttemptFacetLabel("att_seed_08", "kernel-goal-demo");
    const seed11 = explorerMod.formatAttemptFacetLabel("att_seed_11", "kernel-goal-demo");
    assert.equal(seed08.display, "att_seed_08");
    assert.equal(seed11.display, "att_seed_11");
    assert.notEqual(seed08.display, seed11.display);
    assert.equal(seed08.sublabel, "kernel-goal-demo");

    const longA = explorerMod.formatAttemptFacetLabel("att_20261208_cuda_9f41ab");
    const longB = explorerMod.formatAttemptFacetLabel("att_20261208_cuda_8c02de");
    assert.notEqual(longA.display, longB.display);
    assert.match(longA.display, /9f41ab$/);
    assert.match(longB.display, /8c02de$/);

    const attemptRunById = new Map<string, string>([
      ["att_seed_08", "kernel-goal-demo"],
      ["att_seed_11", "kernel-goal-demo"],
    ]);
    const groups = explorerMod.buildFacetGroups(
      {
        source: [],
        stream: [],
        level: [],
        runId: [],
        attemptId: [
          { value: "att_seed_08", count: 4 },
          { value: "att_seed_11", count: 3 },
        ],
        modelId: [],
        providerId: [],
        stepId: [],
        machineId: [],
        outcome: [],
      },
      new Map(),
      new Map(),
      false,
      attemptRunById,
    );
    const attemptGroup = groups.find((g) => g.id === "attempt");
    assert.deepEqual(
      attemptGroup?.items.map((i) => i.display),
      ["att_seed_08", "att_seed_11"],
    );
    assert.deepEqual(
      attemptGroup?.items.map((i) => i.sublabel),
      ["kernel-goal-demo", "kernel-goal-demo"],
    );

    const facetHtml = renderToStaticMarkup(
      createElement(explorerMod.FacetRailContent, {
        groups,
        chips: [],
        collapsed: {},
        onToggleGroup: () => {},
        onToggleChip: () => {},
        onClearChips: () => {},
      }),
    );
    assert.match(facetHtml, /att_seed_08/);
    assert.match(facetHtml, /att_seed_11/);
    assert.match(facetHtml, /kernel-goal-demo/);
  });

  it("ExplorerView exposes reachable mobile Facets button and wraps LLM Inspector facts without clipping", () => {
    const prevInnerWidth = (globalThis as { innerWidth?: number }).innerWidth;
    (globalThis as { innerWidth?: number }).innerWidth = 390;
    let viewHtml = "";
    try {
      viewHtml = renderToStaticMarkup(
        createElement(explorerMod.ExplorerView, { client: MOCK_CLIENT }),
      );
    } finally {
      if (prevInnerWidth === undefined) {
        delete (globalThis as { innerWidth?: number }).innerWidth;
      } else {
        (globalThis as { innerWidth?: number }).innerWidth = prevInnerWidth;
      }
    }
    assert.match(viewHtml, /data-testid="explorer-facets-btn"/);
    assert.match(viewHtml, /data-testid="explorer-histogram-btn"/);
    assert.match(viewHtml, /data-testid="explorer-inspector-btn"/);
    assert.match(viewHtml, /max-lg:flex-col/);
    assert.match(viewHtml, /data-testid="explorer-saved-views-select"/);

    const llmEntry: Api.LogEntry = {
      id: "llm:req_cuda_01",
      atMs: 1_733_558_390_000,
      seq: 12,
      source: "llm_request",
      stream: "llm",
      level: "info",
      runId: "run_goal_cuda",
      campaignId: "cmp_cuda",
      attemptId: "att_seed_08",
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: "lane-0",
      modelId: "qwen3-coder-next-q4",
      providerId: "llama-local",
      requestId: "req_cuda_01",
      outcome: "200",
      message: "qwen3-coder-next-q4 · 2.1k in / 420 out",
    };
    const llmDetail: Api.LlmRequestDetail = {
      requestId: "req_cuda_01",
      runId: "run_goal_cuda",
      campaignId: "cmp_cuda",
      attemptId: "att_seed_08",
      laneId: "lane-0",
      role: "worker",
      sessionId: "sess_1",
      turnId: "turn_1",
      providerId: "llama-local",
      modelId: "qwen3-coder-next-q4",
      apiShape: "openai_compatible",
      purpose: "worker_turn",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: 1_733_558_390_000,
      ttftMs: 180,
      durationMs: 1420,
      tokensIn: 2100,
      tokensOut: 420,
      totalTokens: 2520,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 0,
      stopReason: "stop",
      errorMessage: null,
      payloadMode: "full",
      requestBytes: 1200,
      responseBytes: 850,
      requestTruncated: false,
      responseTruncated: false,
      requestBody: { messages: [{ role: "user", content: "Profile warp occupancy" }] },
      responseBody: { text: "Check shared memory bank conflicts." },
      retainedUntilMs: 1_736_150_390_000,
    };

    const panelHtml = renderToStaticMarkup(
      createElement(explorerMod.LlmPromptResponsePanel, {
        entry: llmEntry,
        detailEntry: { loading: false, error: "", data: llmDetail },
        onRetry: () => {},
      }),
    );
    assert.match(panelHtml, /llama-local/);
    assert.match(panelHtml, /openai_compatible/);
    assert.match(panelHtml, /run_goal_cuda/);
    assert.match(panelHtml, /flex min-w-0 max-w-full flex-wrap/);
    assert.match(panelHtml, /\[overflow-wrap:anywhere\]/);
  });

  it("KnowledgeView reconciles tree vs header counts, collapses Recent documents by default, and supports Producer filter + scoped private tokens", () => {
    const colCamp: Api.KbCollection = {
      collectionId: "col_camp_kernel",
      name: "kernel-goal-demo",
      kind: "campaign",
      campaignId: "cmp_kernel_goal",
      itemCount: 0,
      updatedAt: "2026-12-08T00:00:00Z",
    };
    const colGeneral: Api.KbCollection = {
      collectionId: "col_general",
      name: "cuda-handbook",
      kind: "shared",
      autoGrantNewCampaigns: true,
      itemCount: 4,
      updatedAt: "2026-12-08T00:00:00Z",
    };
    const colPrivate: Api.KbCollection = {
      collectionId: "col_private_thermy",
      name: "thermy-memory",
      kind: "private",
      itemCount: 2,
      updatedAt: "2026-12-08T00:00:00Z",
    };
    const collections: Api.KbCollection[] = [colCamp, colGeneral, colPrivate];
    const runs = [{ campaignId: "cmp_kernel_goal", attemptsCount: 18 }];

    const reconciled = knowledgeMod.reconcileKbCollectionCounts({ collections, runs });
    assert.equal(reconciled.byCollectionId.col_camp_kernel, 19);
    assert.equal(reconciled.virtualByCollectionId.col_camp_kernel, 19);
    assert.equal(reconciled.byCollectionId.col_general, 4);
    assert.equal(reconciled.byCollectionId.col_private_thermy, 2);
    assert.equal(reconciled.totalDocs, 25);

    const allHeaderMeta = knowledgeMod.formatKbHeaderMeta({
      collections,
      scope: "all",
      selectedCol: null,
      reconciled,
      hasActiveFilter: false,
    });
    assert.equal(allHeaderMeta, "3 collections · 25 docs");

    const kernelHeaderMeta = knowledgeMod.formatKbHeaderMeta({
      collections,
      scope: "col:col_camp_kernel",
      selectedCol: colCamp,
      reconciled,
      hasActiveFilter: false,
    });
    assert.equal(kernelHeaderMeta, "19 docs (19 live)");

    const treeHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbTreeRail, {
        collections,
        countsByCollectionId: reconciled.byCollectionId,
        scope: "all",
        viewMode: "doc",
        activeFolder: "",
        selectedItemId: "",
        openCols: {},
        openFolders: {},
        treeCache: {},
        onSelectQuickScope: () => {},
        onToggleCol: () => {},
        onSelectCol: () => {},
        onToggleFolder: () => {},
        onSelectFolder: () => {},
        onSelectFile: () => {},
      }),
    );
    assert.match(treeHtml, /data-testid="kb-quick-scope-all-count"[^>]*>25</);
    assert.match(treeHtml, /data-testid="kb-tree-col-count-col_camp_kernel"[^>]*>19</);
    assert.match(treeHtml, /data-testid="kb-tree-col-count-col_general"[^>]*>4</);
    assert.match(treeHtml, /data-testid="kb-tree-col-count-col_private_thermy"[^>]*>2</);

    // Recent documents collapsed inside M.Fold (<details> without open) by default
    const ownerHit: Api.KbHit = {
      itemId: "1",
      collectionId: "col_general",
      slot: "owner",
      kind: "lesson",
      path: "lessons/sm70.md",
      title: "SM70 occupancy notes",
      snippet: "Keep registers under 64.",
      score: 0,
    };
    const virtualHit: Api.KbHit = {
      itemId: "virtual:att_1",
      collectionId: "col_camp_kernel",
      slot: "records",
      kind: "attempt_log",
      path: "attempt-log/run_1/att_1.md",
      virtual: true,
      title: "Attempt att_1 verdict",
      snippet: "Promoted +11%",
      score: 0,
    };
    const teacherHit: Api.KbHit = {
      itemId: "3",
      collectionId: "col_general",
      slot: "advisor:teacher",
      kind: "plan",
      path: "plans/tiling.md",
      title: "Tiling plan",
      snippet: "Try 32x32 tiles",
      score: 0,
    };
    const sampleHits: Api.KbHit[] = [ownerHit, virtualHit, teacherHit];
    const colById = new Map(collections.map((c) => [c.collectionId, c]));

    const collapsedHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbSearchResultsSection, {
        hits: sampleHits,
        colById,
        activeQuery: "",
        producer: "all",
        scopeChipLabel: "",
        includeTranscripts: false,
        viewMode: "doc",
        effectiveItemId: "1",
        onSelectHit: () => {},
      }),
    );
    assert.match(collapsedHtml, /data-recent-fold="true"/);
    assert.match(collapsedHtml, /<details(?![^>]*\bopen\b)[^>]*>/);
    assert.match(collapsedHtml, /Recent documents \(3\)/);

    // Searching or filtering by Producer expands results directly
    const filteredHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbSearchResultsSection, {
        hits: sampleHits.filter((h) => knowledgeMod.matchesKbProducer(h, "teacher")),
        colById,
        activeQuery: "",
        producer: "teacher",
        scopeChipLabel: "",
        includeTranscripts: false,
        viewMode: "doc",
        effectiveItemId: "3",
        onSelectHit: () => {},
      }),
    );
    assert.doesNotMatch(filteredHtml, /data-recent-fold="true"/);
    assert.match(filteredHtml, /Documents by Teacher/);
    assert.match(filteredHtml, /1 hit/);

    // Producer matcher coverage
    assert.equal(knowledgeMod.matchesKbProducer(ownerHit, "owner"), true);
    assert.equal(knowledgeMod.matchesKbProducer(virtualHit, "records"), true);
    assert.equal(knowledgeMod.matchesKbProducer(virtualHit, "owner"), false);
    assert.equal(knowledgeMod.matchesKbProducer(teacherHit, "teacher"), true);

    // Private vault scoped token visibility
    const grants: Api.PolicyGrant[] = [
      {
        id: "g_thermy",
        label: "thermy-ops",
        principalKind: "delegated_agent",
        capabilities: ["kb:read", "kb:write"],
        scope: { collectionIds: ["col_private_thermy"] },
        grantedBy: "owner",
        revoked: false,
      },
      {
        id: "g_revoked",
        label: "old-token",
        principalKind: "delegated_agent",
        capabilities: ["kb:read"],
        scope: { collectionIds: ["col_private_thermy"] },
        grantedBy: "owner",
        revoked: true,
      },
    ];
    const scopedTokens = knowledgeMod.getScopedTokensForCollection(grants, "col_private_thermy");
    assert.deepEqual(
      scopedTokens.map((t) => t.label),
      ["thermy-ops"],
    );

    const privBarHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbAccessBar, {
        collection: colPrivate,
        allCollections: collections,
        reads: [],
        readBy: [],
        scopedTokens,
        open: true,
        grantTargetId: "",
        onToggleOpen: () => {},
        onChangeGrantTarget: () => {},
        onAddGrant: () => {},
        onRevokeGrant: () => {},
        onToggleAutoGrant: () => {},
      }),
    );
    assert.match(privBarHtml, /data-testid="kb-private-scoped-summary"/);
    assert.match(privBarHtml, /data-testid="kb-private-token-chip-g_thermy"[^>]*>thermy-ops</);
    assert.match(privBarHtml, /data-testid="kb-private-token-g_thermy"/);
    assert.match(privBarHtml, /thermy-ops \(delegated_agent\)/);
    assert.doesNotMatch(privBarHtml, /old-token/);

    // Document pane stacks header actions cleanly on 390px
    const docHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KbDocumentPane, {
        collection: colGeneral,
        detail: {
          itemId: "1",
          collectionId: "col_general",
          slot: "owner",
          kind: "lesson",
          path: "lessons/cuda/sm70.md",
          version: 1,
          title: "SM70 occupancy notes",
          content: "Keep registers under 64.",
          authority: 1,
          updatedAt: "2026-12-08T00:00:00Z",
        },
        fallbackHit: null,
        loading: false,
        error: "",
        editing: false,
        saving: false,
        deleting: false,
        confirmDelete: false,
        editError: "",
        editDraft: { title: "", path: "", kind: "lesson", content: "" },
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
    assert.match(
      docHtml,
      /flex flex-col gap-2 border-b pb-3 sm:flex-row sm:items-start sm:justify-between/,
    );

    // Top-level KnowledgeView renders Producer filter, + Folder shortcut, and collapsed Recent documents
    const kbViewHtml = renderToStaticMarkup(
      createElement(knowledgeMod.KnowledgeView, { client: MOCK_CLIENT }),
    );
    assert.match(kbViewHtml, /data-testid="kb-producer-filter"/);
    assert.match(kbViewHtml, /data-testid="kb-new-folder-btn"/);
    assert.match(kbViewHtml, /data-recent-fold="true"/);
    assert.match(kbViewHtml, /<details(?![^>]*\bopen\b)[^>]*>/);
  });

  it("Setup Policy & Grants renders Active tokens above folded 5-row matrix with nowrap capabilities, and Git & Sync enforces max-1 primary CTA", () => {
    const tokensTabHtml = renderToStaticMarkup(
      createElement(setupMod.TokensTab, {
        client: MOCK_CLIENT,
        setErr: () => {},
        setNote: () => {},
      }),
    );
    const panelIdx = tokensTabHtml.indexOf('data-testid="policy-tokens-panel"');
    const createIdx = tokensTabHtml.indexOf("Create token");
    const foldIdx = tokensTabHtml.indexOf("<details");
    const matrixIdx = tokensTabHtml.indexOf('data-testid="policy-role-matrix"');
    assert.ok(panelIdx > -1, "Active tokens panel must render");
    assert.ok(createIdx > panelIdx, "Create token must sit inside Active tokens panel");
    assert.ok(foldIdx > createIdx, "Role capability matrix fold must render BELOW Active tokens");
    assert.ok(matrixIdx > foldIdx, "policy-role-matrix must sit inside M.Fold (<details>)");
    assert.match(tokensTabHtml, /<details(?![^>]*\bopen\b)[^>]*>/);
    // 5 role rows inside matrix
    for (const role of [
      "owner",
      "autonomous_delegate",
      "operator",
      "viewer",
      "run_worker / advisor",
    ]) {
      assert.ok(tokensTabHtml.includes(role), `Expected role row "${role}" in folded matrix`);
    }

    // Capability tokens keep whitespace-nowrap (no break-all mid-word splits on settings:read)
    const panelHtml = renderToStaticMarkup(
      createElement(setupMod.PolicyTokensPanel, {
        grants: [
          {
            id: "grant_ops",
            label: "ops-delegate",
            principalKind: "delegated_agent",
            capabilities: ["runs:read", "runs:write", "settings:read", "kb:read"],
            grantedBy: "owner",
            revoked: false,
          },
        ],
        collections: [],
        loading: false,
        error: "",
        onReload: () => {},
        onCreateOpen: () => {},
        onRevoke: () => {},
      }),
    );
    assert.match(panelHtml, /whitespace-nowrap[^>]*>settings:read/);
    assert.doesNotMatch(panelHtml, /break-all[^>]*>[^<]*settings:read/);

    // Setup > Git & Sync enforces max-1 primary orange CTA button (GAP-X06)
    const gitTabHtml = renderToStaticMarkup(
      createElement(setupMod.GitTab, {
        client: MOCK_CLIENT,
        setErr: () => {},
        setNote: () => {},
      }),
    );
    const primaryButtons = [
      ...gitTabHtml.matchAll(
        /<button\b[^>]*class="[^"]*(?<![:-])\bbg-primary\b[^"]*"[^>]*>([\s\S]*?)<\/button>/g,
      ),
    ];
    assert.equal(
      primaryButtons.length,
      1,
      `Expected at most 1 primary CTA button on Setup > Git & Sync, found ${primaryButtons.length}`,
    );
    assert.match(primaryButtons[0]?.[1] ?? "", /Save HTTPS token/);
    assert.match(gitTabHtml, /Save Git settings/);
    assert.doesNotMatch(
      gitTabHtml,
      /<button\b[^>]*class="[^"]*(?<![:-])\bbg-primary\b[^"]*"[^>]*>[^<]*Save Git settings/,
    );

    // Setup > Providers anchors ProviderMark icon cleanly for 390px mobile rows
    const setupSrc = readFileSync(resolve(UI_ROOT, "src/app/SetupView.tsx"), "utf8");
    assert.match(
      setupSrc,
      /data-testid=\{`provider-row-\$\{p\.id\}`\}[\s\S]*?flex-col gap-2\.5 sm:flex-row sm:items-start sm:justify-between[\s\S]*?flex min-w-0 flex-1 items-start gap-2\.5[\s\S]*?shrink-0[\s\S]*?<ProviderMark/,
    );
  });

  it("ComputeView & MachineDetailView render compact Host CPU row, responsive 390px tabs, and preserve CUDA vs Metal separation", () => {
    const cpuOnlyMachine: Pick<
      Api.MachineSummary,
      "machineId" | "status" | "devices" | "telemetry" | "deviceProbes" | "activeJobs"
    > = {
      machineId: "m_cpu_host",
      status: "online",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Host CPU (32 cores)",
          memoryBytes: 128 * 1024 ** 3,
          cpuCores: 32,
        },
      ],
      activeJobs: [],
    };
    const ledgerHtml = renderToStaticMarkup(
      createElement(machineDetailMod.MachineDevicesLedger, {
        machine: cpuOnlyMachine,
      }),
    );
    assert.match(ledgerHtml, /Host CPU/);
    assert.match(ledgerHtml, /32 cores/);
    assert.match(ledgerHtml, /128\.0 GiB RAM/);
    // Empty Probe / Load placeholders hide on mobile (< md) while keeping desktop columns aligned
    assert.match(ledgerHtml, /hidden md:block/);
    assert.match(ledgerHtml, /hidden md:flex/);

    // ComputeView pool filter preserves CUDA vs Apple Metal separation
    const baseMachine: Api.MachineSummary = {
      machineId: "m_base",
      name: "base-node",
      status: "online",
      wallPlugin: "docker",
      wallVersion: "1.0.0",
      wallPassed: true,
      devices: [],
      lastHeartbeatAt: "2026-12-08T00:00:00Z",
      activeJobs: [],
      deviceProbes: [],
      telemetry: [],
    };
    const cudaMachine: Api.MachineSummary = {
      ...baseMachine,
      machineId: "m_cuda",
      name: "cuda-node",
      devices: [{ id: "cuda-0", kind: "cuda", name: "NVIDIA RTX 4090" }],
    };
    const metalMachine: Api.MachineSummary = {
      ...baseMachine,
      machineId: "m_metal",
      name: "mac-studio",
      devices: [{ id: "metal-0", kind: "metal", name: "Apple M3 Ultra" }],
    };
    assert.equal(computeMod.matchesPoolFilter(cudaMachine, "cuda"), true);
    assert.equal(computeMod.matchesPoolFilter(metalMachine, "cuda"), false);
    assert.equal(computeMod.matchesPoolFilter(metalMachine, "mlx"), true);
    assert.equal(computeMod.matchesPoolFilter(cudaMachine, "mlx"), false);

    // ComputeView mobile tabs have spacing/right-padding so Local CPU badge never clips
    const computeHtml = renderToStaticMarkup(
      createElement(computeMod.ComputeView, { client: MOCK_CLIENT }),
    );
    assert.match(computeHtml, /max-md:gap-x-3\.5 max-md:pr-4/);
    const computePrimaryButtons = [
      ...computeHtml.matchAll(/<button\b[^>]*class="[^"]*(?<![:-])\bbg-primary\b[^"]*"[^>]*>/g),
    ];
    assert.equal(computePrimaryButtons.length, 1);
  });

  it("enforces Magnesium guardrails across all five Stage 5a Part 2 view files", () => {
    const ownedViews = [
      "src/app/ComputeView.tsx",
      "src/app/MachineDetailView.tsx",
      "src/app/KnowledgeView.tsx",
      "src/app/ExplorerView.tsx",
      "src/app/SetupView.tsx",
    ];
    for (const rel of ownedViews) {
      const src = readFileSync(resolve(UI_ROOT, rel), "utf8");
      assert.doesNotMatch(src, /\bfetch\s*\(/, `${rel} must not call raw fetch()`);
      assert.doesNotMatch(src, /<select\b/, `${rel} must not use raw <select>`);
      assert.doesNotMatch(
        src,
        /<input[^>]*type=["']checkbox["']/,
        `${rel} must not use raw checkbox inputs`,
      );
      assert.doesNotMatch(
        src,
        /\bborder-l-(?:2|4|primary|brand-accent|needs|wrong|good|working)\b/,
        `${rel} must not introduce static colored or thick left borders`,
      );
      assert.doesNotMatch(
        src,
        /\b(?:bg|text|border)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/,
        `${rel} must use Magnesium semantic tokens instead of raw Tailwind palette classes`,
      );
    }
  });
});
