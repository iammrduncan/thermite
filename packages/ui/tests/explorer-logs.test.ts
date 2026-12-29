import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as AppMod from "../src/App.tsx";
import type * as ApiMod from "../src/app/api.ts";
import type * as ExplorerMod from "../src/app/ExplorerView.tsx";
import type * as PluginBridgeMod from "../src/app/plugin-bridge.ts";
import type * as RunViewMod from "../src/app/RunView.tsx";

const UI_ROOT = resolve(import.meta.dirname, "..");

describe("Explorer all-logs & Attempt Inspector Logs UI contracts (REQ-088)", () => {
  let vite: ViteDevServer;
  let appMod: typeof AppMod;
  let apiMod: typeof ApiMod;
  let explorerMod: typeof ExplorerMod;
  let pluginBridgeMod: typeof PluginBridgeMod;
  let runViewMod: typeof RunViewMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    appMod = (await vite.ssrLoadModule("/src/App.tsx")) as typeof AppMod;
    apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof ApiMod;
    explorerMod = (await vite.ssrLoadModule("/src/app/ExplorerView.tsx")) as typeof ExplorerMod;
    pluginBridgeMod = (await vite.ssrLoadModule(
      "/src/app/plugin-bridge.ts",
    )) as typeof PluginBridgeMod;
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("parses all 13 Explorer URL query params while preserving legacy ?run=... and Run ?attempt=... deep-links", () => {
    const legacy = appMod.parseHash("#/explorer?run=run_legacy_1");
    assert.equal(legacy.kind, "explorer");
    if (legacy.kind === "explorer") {
      assert.equal(legacy.runId, "run_legacy_1");
      assert.equal(legacy.query.run, "run_legacy_1");
    }

    const full = appMod.parseHash(
      "#/explorer?run=run_1&attempt=189575d6&job=job_9&step=goal_2&source=llm_request&stream=llm&level=warn&model=claude-sonnet-4&provider=anthropic&request=req_42&q=CUDA+error&from=1733558000000&to=1733559000000",
    );
    assert.equal(full.kind, "explorer");
    if (full.kind === "explorer") {
      assert.equal(full.runId, "run_1");
      assert.deepEqual(full.query, {
        run: "run_1",
        attempt: "189575d6",
        job: "job_9",
        step: "goal_2",
        source: "llm_request",
        stream: "llm",
        level: "warn",
        model: "claude-sonnet-4",
        provider: "anthropic",
        request: "req_42",
        q: "CUDA error",
        from: "1733558000000",
        to: "1733559000000",
      });
    }

    const runAttempt = appMod.parseHash("#/runs/run_1?attempt=189575d6");
    assert.equal(runAttempt.kind, "run");
    if (runAttempt.kind === "run") {
      assert.equal(runAttempt.runId, "run_1");
      assert.equal(runAttempt.attemptId, "189575d6");
    }
  });

  it("delegates all 6 telemetry client helpers through ThermiteClient.call and formats/parses SSE /v1/logs/live", async () => {
    const calls: Array<{ name: string; input: unknown }> = [];
    const mockClient = {
      async call(name: string, input: unknown) {
        calls.push({ name, input });
        return { ok: true };
      },
      async callAction() {
        return {};
      },
      async callPlugin() {
        return {};
      },
    } as unknown as ThermiteClient;

    await apiMod.queryLogs({ runId: "r1", exclude: ["stream:stdout"] }, mockClient);
    await apiMod.getLogFacets({ runId: "r1", buckets: 24 }, mockClient);
    await apiMod.getLogContext({ entryId: "chunk:1:0", before: 20, after: 20 }, mockClient);
    await apiMod.getAttemptLogs({ runId: "r1", attemptId: "a1", stepId: "goal_2" }, mockClient);
    await apiMod.listLlmRequests({ runId: "r1", errorsOnly: true }, mockClient);
    await apiMod.getLlmRequest("req_99", mockClient);

    assert.deepEqual(
      calls.map((c) => c.name),
      [
        "logs.query",
        "logs.facets",
        "logs.context",
        "attempts.logs",
        "llm_requests.list",
        "llm_requests.get",
      ],
    );
    assert.deepEqual(calls[5]?.input, { requestId: "req_99" });

    const liveUrl = apiMod.buildLogsLiveUrl({
      sources: ["attempt_log", "llm_request"],
      streams: ["stderr"],
      runId: "r1",
      attemptId: "a1",
      modelId: "claude-sonnet-4",
      q: "CUDA",
    });
    assert.equal(
      liveUrl,
      "/v1/logs/live?source=attempt_log&source=llm_request&stream=stderr&runId=r1&attemptId=a1&modelId=claude-sonnet-4&q=CUDA",
    );

    const sample = {
      id: "chunk:1:0",
      atMs: 1_733_558_400_000,
      seq: 1,
      source: "attempt_log",
      stream: "stderr",
      level: "error",
      runId: "r1",
      campaignId: "c1",
      attemptId: "a1",
      jobId: "j1",
      stepId: "goal_2",
      machineId: "m1",
      laneId: "lane-0",
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: "fail",
      message: "segfault",
    };
    assert.equal(apiMod.parseLogsLivePayload(JSON.stringify(sample)).length, 1);
    assert.equal(apiMod.parseLogsLivePayload(JSON.stringify({ entry: sample })).length, 1);
    assert.equal(apiMod.parseLogsLivePayload(JSON.stringify({ entries: [sample] })).length, 1);
    assert.equal(apiMod.parseLogsLivePayload("not json").length, 0);
  });

  it("hydrates Explorer URL params, builds scoped LogsFilter queries, and matches SSE frames", () => {
    const hydrated = explorerMod.hydrateExplorerQuery({
      run: "run_triton",
      attempt: "189575d6",
      step: "goal_2",
      source: "attempt_log",
      stream: "stderr",
      from: "1733558000000",
      to: "1733558600000",
      q: "CUDA",
    });
    assert.equal(hydrated.sourceTab, "attempt_log");
    assert.equal(hydrated.timeRange, "custom");
    assert.deepEqual(hydrated.customRangeMs, {
      fromMs: 1_733_558_000_000,
      toMs: 1_733_558_600_000,
    });

    const filter = explorerMod.buildLogsQueryParams({
      sourceTab: hydrated.sourceTab,
      chips: hydrated.chips,
      queryText: `${hydrated.queryText} -stream:stdout model:claude-sonnet-4`,
      timeRange: hydrated.timeRange,
      customRangeMs: hydrated.customRangeMs,
    });
    assert.deepEqual(filter.sources, ["attempt_log"]);
    assert.deepEqual(filter.streams, ["stderr"]);
    assert.equal(filter.runId, "run_triton");
    assert.equal(filter.attemptId, "189575d6");
    assert.equal(filter.stepId, "goal_2");
    assert.equal(filter.modelId, "claude-sonnet-4");
    assert.deepEqual(filter.exclude, ["stream:stdout"]);
    assert.equal(filter.q, "CUDA");
    assert.equal(filter.fromMs, 1_733_558_000_000);
    assert.equal(filter.toMs, 1_733_558_600_000);

    // Scoped grant detection hides System source & audit stream
    assert.equal(
      explorerMod.isScopedGrant({
        id: "g1",
        label: "scoped",
        principalKind: "operator_token",
        capabilities: ["runs:read"],
        scope: { runIds: ["run_triton"] },
        grantedBy: "owner",
      }),
      true,
    );
    assert.equal(explorerMod.isScopedGrant(null), false);
    assert.equal(explorerMod.SOURCE_TABS.length, 7);
  });

  it("renders 9-facet rail, 4-column stream table (strictly 1 selected left-border), Prompt/Response & Context ±20 inspectors with zero colored left borders on static callouts", () => {
    const attemptEntry: ApiMod.LogEntry = {
      id: "chunk:10:4",
      atMs: 1_733_558_400_000,
      seq: 42,
      source: "attempt_log",
      stream: "stderr",
      level: "error",
      runId: "run_triton",
      campaignId: "cmp_1",
      attemptId: "189575d6aabb",
      jobId: "job_189575d6",
      stepId: "goal_2",
      machineId: "m_gpu_1",
      laneId: "lane-0",
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: "fail",
      message: "RuntimeError: CUDA illegal memory access (exit 134)",
    };
    const llmEntry: ApiMod.LogEntry = {
      id: "llm:req_1",
      atMs: 1_733_558_390_000,
      seq: 41,
      source: "llm_request",
      stream: "llm",
      level: "info",
      runId: "run_triton",
      campaignId: "cmp_1",
      attemptId: "189575d6aabb",
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: "lane-0",
      modelId: "claude-sonnet-4",
      providerId: "anthropic",
      requestId: "req_1",
      outcome: "200",
      message: "claude-sonnet-4 · 3.2k in / 640 out · 1.85s · $0.0142",
      meta: { httpStatus: 200 },
    };

    const groups = explorerMod.buildFacetGroups(
      {
        source: [
          { value: "attempt_log", count: 5 },
          { value: "llm_request", count: 2 },
          { value: "system_log", count: 3 },
        ],
        stream: [
          { value: "stderr", count: 2 },
          { value: "audit", count: 1 },
        ],
        level: [{ value: "error", count: 2 }],
        runId: [{ value: "run_triton", count: 7 }],
        attemptId: [{ value: "189575d6aabb", count: 7 }],
        modelId: [{ value: "claude-sonnet-4", count: 2 }],
        providerId: [{ value: "anthropic", count: 2 }],
        stepId: [{ value: "goal_2", count: 2 }],
        machineId: [{ value: "m_gpu_1", count: 5 }],
        outcome: [{ value: "fail", count: 2 }],
      },
      new Map(),
      new Map(),
      false,
    );
    assert.equal(groups.length, 9);
    assert.deepEqual(
      groups.map((g) => g.label),
      [
        "Source",
        "Stream / Level",
        "Run",
        "Attempt",
        "Model",
        "Provider",
        "Step",
        "Machine",
        "Outcome",
      ],
    );

    const facetHtml = renderToStaticMarkup(
      createElement(explorerMod.FacetRailContent, {
        groups,
        chips: [{ key: "model", value: "claude-sonnet-4", exclude: false }],
        collapsed: {},
        onToggleGroup: () => {},
        onToggleChip: () => {},
        onClearChips: () => {},
      }),
    );
    assert.doesNotMatch(facetHtml, /<input[^>]+type="checkbox"/);
    assert.match(facetHtml, /claude-sonnet-4/);
    assert.match(facetHtml, /anthropic/);

    const tableHtml = renderToStaticMarkup(
      createElement(explorerMod.ExplorerStreamTable, {
        entries: [attemptEntry, llmEntry],
        selectedId: attemptEntry.id,
        density: "compact",
        runsById: new Map(),
        machinesById: new Map(),
        onSelect: () => {},
      }),
    );
    assert.match(tableHtml, /Time/);
    assert.match(tableHtml, /Source/);
    assert.match(tableHtml, /Scope \/ Step/);
    assert.match(tableHtml, /Message/);
    assert.match(tableHtml, /attempt·stderr/);
    assert.match(tableHtml, /llm·200/);
    // Strictly 1 selected left-border marker in single-layout stream table (never both desktop and mobile simultaneously, never on unselected rows)
    const leftBorders = tableHtml.match(/shadow-\[inset_2px_0_0_var\(--brand-accent\)\]/g);
    assert.equal(leftBorders?.length, 1);

    const llmDetail: ApiMod.LlmRequestDetail = {
      requestId: "req_1",
      runId: "run_triton",
      campaignId: "cmp_1",
      attemptId: "189575d6aabb",
      laneId: "lane-0",
      role: "worker",
      sessionId: "sess_1",
      turnId: "turn_3",
      providerId: "anthropic",
      modelId: "claude-sonnet-4",
      apiShape: "anthropic_messages",
      purpose: "worker_turn",
      retryAttempt: 0,
      httpStatus: 200,
      startedAtMs: 1_733_558_390_000,
      ttftMs: 420,
      durationMs: 1850,
      tokensIn: 3200,
      tokensOut: 640,
      totalTokens: 3840,
      cacheReadTokens: 1200,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      costUsd: 0.0142,
      stopReason: "tool_use",
      errorMessage: null,
      payloadMode: "truncated",
      requestBytes: 70_000,
      responseBytes: 2_400,
      requestTruncated: true,
      responseTruncated: false,
      requestBody: {
        system: "Optimize Triton kernel safely.",
        messages: [{ role: "user", content: "Fix goal_2 illegal memory access." }],
      },
      responseBody: {
        text: "I will guard the K-tile boundary.",
        toolCalls: [{ name: "write_file", args: '{"path":"kernel.py"}' }],
      },
      retainedUntilMs: 1_734_768_000_000,
    };

    const llmPanelHtml = renderToStaticMarkup(
      createElement(explorerMod.LlmPromptResponsePanel, {
        entry: llmEntry,
        detailEntry: { loading: false, data: llmDetail },
      }),
    );
    assert.match(llmPanelHtml, /data-testid="llm-prompt-response-panel"/);
    assert.match(
      llmPanelHtml,
      /Authorization &amp; API keys stripped before storage · Truncated at 64 KiB/,
    );
    assert.match(llmPanelHtml, /claude-sonnet-4/);
    assert.match(llmPanelHtml, /420 ms/);
    assert.match(llmPanelHtml, /1,850 ms/);
    assert.match(llmPanelHtml, /3,200 in \/ 640 out \/ 1,200 cache read/);
    assert.match(llmPanelHtml, /\$0\.014/);
    assert.match(llmPanelHtml, /200 OK/);
    assert.match(llmPanelHtml, /write_file/);
    assert.match(llmPanelHtml, /I will guard the K-tile boundary\./);
    assert.doesNotMatch(llmPanelHtml, /border-l-(?:needs|wrong|good|working|primary|brand-accent)/);

    const ctxPanelHtml = renderToStaticMarkup(
      createElement(explorerMod.LogContextPanel, {
        entry: attemptEntry,
        contextEntry: {
          loading: false,
          data: {
            targetId: attemptEntry.id,
            streamId: "stream_1",
            truncated: true,
            droppedBytes: 524_288,
            retainedUntilMs: 1_734_768_000_000,
            lines: [
              {
                ...attemptEntry,
                id: "chunk:10:3",
                seq: 41,
                stream: "stdout",
                level: "info",
                message: "step goal_2 start",
                isTarget: false,
              },
              { ...attemptEntry, isTarget: true },
            ],
          },
        },
      }),
    );
    assert.match(ctxPanelHtml, /data-testid="log-context-panel"/);
    assert.match(ctxPanelHtml, /data-testid="log-context-truncated"/);
    assert.match(ctxPanelHtml, /512 KiB omitted/);
    assert.match(ctxPanelHtml, /CUDA illegal memory access/);
    assert.doesNotMatch(ctxPanelHtml, /border-l-(?:needs|wrong|good|working|primary|brand-accent)/);

    // Regression: switching from an LLM request row (`inspectorTab === "prompt_response"`) to a
    // log tab must resolve to `"context"` and trigger `loadContext`, and `LogContextPanel` must
    // render a loading indicator (not "No surrounding lines") while `contextEntry` is undefined.
    assert.equal(explorerMod.resolveInspectorTab(false, "prompt_response"), "context");
    assert.equal(explorerMod.resolveInspectorTab(true, "context"), "prompt_response");
    assert.equal(explorerMod.resolveInspectorTab(false, "fields"), "fields");
    assert.equal(explorerMod.resolveInspectorTab(true, "json"), "json");
    assert.equal(
      explorerMod.shouldLoadInspectorContext({
        inspectorOpen: true,
        selectedEntry: attemptEntry,
        selectedRequestId: null,
        rawInspectorTab: "prompt_response",
      }),
      true,
    );
    assert.equal(
      explorerMod.shouldLoadInspectorContext({
        inspectorOpen: true,
        selectedEntry: attemptEntry,
        selectedRequestId: null,
        rawInspectorTab: "fields",
      }),
      false,
    );

    const ctxPendingHtml = renderToStaticMarkup(
      createElement(explorerMod.LogContextPanel, {
        entry: attemptEntry,
        contextEntry: undefined,
      }),
    );
    assert.match(ctxPendingHtml, /Loading surrounding context \(±20\)/);
    assert.doesNotMatch(ctxPendingHtml, /No surrounding lines available/);

    const llmPendingHtml = renderToStaticMarkup(
      createElement(explorerMod.LlmPromptResponsePanel, {
        entry: llmEntry,
        detailEntry: undefined,
      }),
    );
    assert.match(llmPendingHtml, /Loading scrubbed LLM prompt/);
  });

  it("renders AttemptDiffPanel Diff | Logs sub-tabs, clickable steps, truncated Logs banner, and Open in Explorer deep-link (Screen 2)", () => {
    assert.equal(
      runViewMod.buildAttemptExplorerHash("run_triton", "189575d6aabb"),
      "#/explorer?run=run_triton&attempt=189575d6aabb&source=attempt_log",
    );
    assert.equal(
      runViewMod.buildAttemptExplorerHash("run_triton", "189575d6aabb", "goal_2"),
      "#/explorer?run=run_triton&attempt=189575d6aabb&source=attempt_log&step=goal_2",
    );

    const run = {
      runId: "run_triton",
      campaignId: "cmp_1",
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
      hasRepository: true,
      config: {},
      infraCrashStreak: 0,
      activeCampaignRevision: 1,
    } as unknown as ApiMod.RunDetail;

    const attempt = {
      attemptId: "189575d6aabb",
      runId: "run_triton",
      laneId: "lane-0",
      commitRef: "3333cccc4444",
      summary: "tile K=64 kernel",
      status: "judged",
      promoted: false,
      verdictOutcome: "invalid",
      stepResults: [
        { id: "build", kind: "build", outcome: "ok", durationMs: 3200 },
        {
          id: "goal_2",
          kind: "goal",
          outcome: "fail",
          exitCode: 134,
          durationMs: 1400,
          error: "RuntimeError: CUDA illegal memory access",
        },
      ],
      seq: 2,
    } as unknown as ApiMod.AttemptSummary & { seq: number };

    const logsHtml = renderToStaticMarkup(
      createElement(runViewMod.AttemptDiffPanel, {
        attempt,
        run,
        compareTo: "parent",
        onChangeCompareTo: () => {},
        diffEntry: undefined,
        busy: false,
        onRejudge: () => {},
        onInvalidate: () => {},
        onPromote: () => {},
        initialSubTab: "logs",
        initialStepFilter: "goal_2",
        initialLogsState: {
          loading: false,
          data: {
            runId: "run_triton",
            attemptId: "189575d6aabb",
            streams: [
              {
                streamId: "stream_1",
                jobId: "job_189575d6",
                source: "attempt_log",
                machineId: "m_gpu_1",
                outcome: "fail",
                lineCount: 120,
                totalBytes: 3_000_000,
                keptBytes: 2_097_152,
                droppedBytes: 902_848,
                truncated: true,
                retainedUntilMs: 1_734_768_000_000,
              },
            ],
            entries: [
              {
                id: "chunk:10:4",
                atMs: 1_733_558_400_000,
                seq: 42,
                source: "attempt_log",
                stream: "stderr",
                level: "error",
                runId: "run_triton",
                campaignId: "cmp_1",
                attemptId: "189575d6aabb",
                jobId: "job_189575d6",
                stepId: "goal_2",
                machineId: "m_gpu_1",
                laneId: "lane-0",
                modelId: null,
                providerId: null,
                requestId: null,
                outcome: "fail",
                message: "RuntimeError: CUDA illegal memory access (exit 134)",
                truncated: true,
              },
            ],
            nextCursor: null,
            retentionDays: 14,
            maxJobLogBytes: 2_097_152,
          },
        },
      }),
    );

    assert.match(logsHtml, /Attempt detail view/);
    assert.match(logsHtml, /data-testid="btn-open-attempt-in-explorer"/);
    assert.match(logsHtml, /Open in Explorer/);
    assert.match(logsHtml, /data-testid="attempt-step-btn-goal_2"/);
    assert.match(logsHtml, /data-testid="step-error-goal_2"/);
    assert.match(logsHtml, /data-testid="attempt-logs-panel"/);
    assert.match(logsHtml, /data-testid="attempt-logs-truncated"/);
    assert.match(logsHtml, /Job log truncated at 2 MiB per-job cap · Retention 14d/);
    assert.match(logsHtml, /step:goal_2/);
    assert.match(logsHtml, /RuntimeError: CUDA illegal memory access \(exit 134\)/);
    assert.doesNotMatch(logsHtml, /border-l-(?:needs|wrong|good|working|primary|brand-accent)/);
  });

  it("formats all 11 P1 domain events with clear labels, streams, and semantic tones in Explorer", () => {
    const p1Cases: readonly {
      evType: string;
      expectedStream: string;
      expectedTone: string;
    }[] = [
      { evType: "idea.enqueued", expectedStream: "event·idea", expectedTone: "working" },
      { evType: "idea.updated", expectedStream: "event·idea", expectedTone: "none" },
      { evType: "idea.claimed", expectedStream: "event·idea", expectedTone: "working" },
      { evType: "idea.renewed", expectedStream: "event·idea", expectedTone: "none" },
      { evType: "idea.released", expectedStream: "event·idea", expectedTone: "needs" },
      { evType: "idea.completed", expectedStream: "event·idea", expectedTone: "good" },
      { evType: "idea.dismissed", expectedStream: "event·idea", expectedTone: "none" },
      { evType: "run.frontier_updated", expectedStream: "event·frontier", expectedTone: "good" },
      { evType: "run.directive_added", expectedStream: "event·steer", expectedTone: "working" },
      { evType: "teacher.triggered", expectedStream: "event·teacher", expectedTone: "working" },
      { evType: "teacher.timed_out", expectedStream: "event·teacher", expectedTone: "needs" },
    ];

    const entries: ApiMod.LogEntry[] = p1Cases.map((tc, i) => ({
      id: `ev:${i + 1}`,
      atMs: 1_733_558_500_000 + i * 1000,
      seq: 100 + i,
      source: "domain_event",
      stream: "event",
      level: "info",
      runId: "run_triton",
      campaignId: "cmp_1",
      attemptId: null,
      jobId: null,
      stepId: null,
      machineId: null,
      laneId: null,
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: null,
      message: `${tc.evType}: sample payload ${i}`,
      meta: { eventType: tc.evType },
    }));

    for (let i = 0; i < p1Cases.length; i += 1) {
      const tc = p1Cases[i];
      const entry = entries[i];
      assert.ok(tc && entry);
      const label = explorerMod.formatDomainEventLabel(tc.evType);
      assert.notEqual(label, tc.evType, `missing label for ${tc.evType}`);
      assert.equal(explorerMod.formatSourceStream(entry), tc.expectedStream);
      assert.equal(explorerMod.entryTone(entry), tc.expectedTone);
      assert.match(explorerMod.formatExplorerEntryMessage(entry), new RegExp(label));
    }

    const html = renderToStaticMarkup(
      createElement(explorerMod.ExplorerStreamTable, {
        entries,
        selectedId: entries[0]?.id ?? null,
        density: "compact",
        runsById: new Map(),
        machinesById: new Map(),
        onSelect: () => {},
      }),
    );
    assert.match(html, /event·idea/);
    assert.match(html, /event·frontier/);
    assert.match(html, /event·steer/);
    assert.match(html, /event·teacher/);
    assert.match(html, /Idea enqueued: sample payload 0/);
    assert.match(html, /Frontier updated: sample payload 7/);
    assert.match(html, /Teacher timed out: sample payload 10/);
  });

  it("Wave D: parses 14 Explorer query keys (view only, no mode/dashboard), plugin route query, Saved Views helpers, lazy loadCharts, and streaming ExportLogsDialog", async () => {
    // 1. EXPLORER_QUERY_KEYS = 14 (adds `view`, ignores `mode` and `dashboard`).
    const withView = appMod.parseHash(
      "#/explorer?view=builtin-errors-warnings&mode=dashboards&dashboard=foo&level=error,warn",
    );
    assert.equal(withView.kind, "explorer");
    if (withView.kind === "explorer") {
      assert.equal(withView.query.view, "builtin-errors-warnings");
      assert.equal(withView.query.level, "error,warn");
      assert.equal("mode" in withView.query, false);
      assert.equal("dashboard" in withView.query, false);
    }

    // 2. Plugin route parses optional query string (`#/plugins/dashboards?dashboard=<id>`).
    const dashRoute = appMod.parseHash(
      "#/plugins/dashboards?dashboard=builtin-token-llm-analytics",
    );
    assert.deepEqual(dashRoute, {
      kind: "plugin",
      pluginId: "dashboards",
      query: "dashboard=builtin-token-llm-analytics",
    });
    const barePluginRoute = appMod.parseHash("#/plugins/dashboards");
    assert.deepEqual(barePluginRoute, { kind: "plugin", pluginId: "dashboards" });

    // 3. Lazy loadCharts function exists on plugin-bridge and resolves @iammrduncan/magnesium/charts.
    assert.equal(typeof pluginBridgeMod.loadCharts, "function");
    const chartsMod = await pluginBridgeMod.loadCharts();
    assert.equal(typeof chartsMod.Chart, "function");
    assert.equal(typeof chartsMod.buildChartConfig, "function");

    // 4. Typed Wave D API wrappers use client.call(...) and exportExplorerLogs hits POST /v1/explorer/export.
    const calls: Array<{ name: string; input: unknown }> = [];
    const mockClient = {
      async call(name: string, input: unknown) {
        calls.push({ name, input });
        return { ok: true };
      },
      async callAction() {
        return {};
      },
      async callPlugin() {
        return {};
      },
    } as unknown as ThermiteClient;

    await apiMod.listExplorerViews({}, mockClient);
    await apiMod.saveExplorerView(
      { name: "Errors", description: "", querySpec: { levels: ["error"] } },
      mockClient,
    );
    await apiMod.deleteExplorerView("view_1", mockClient);
    await apiMod.runAnalyticsQuery(
      {
        dataset: "llm_requests",
        measures: [{ agg: "count", alias: "n" }],
        groupBy: [],
        filters: [],
        orderBy: [],
        limit: 50,
      },
      mockClient,
    );
    assert.deepEqual(
      calls.map((c) => c.name),
      ["explorer.views_list", "explorer.views_save", "explorer.views_delete", "analytics.query"],
    );

    let seenExportUrl = "";
    let seenExportBody = "";
    const exportRes = await apiMod.exportExplorerLogs(
      { format: "jsonl", runId: "run_1", includePayloads: true },
      {
        fetch: async (url, init) => {
          seenExportUrl = String(url);
          seenExportBody = String(init?.body ?? "");
          const trailer = JSON.stringify({
            _thermiteExportNotice: "truncated",
            reason: "max_rows",
            rowsWritten: 50_000,
            bytesWritten: 1024,
            nextCursor: "c1",
          });
          return new Response(`{"id":"1"}\n${trailer}\n`, {
            status: 200,
            headers: {
              "content-type": "application/x-ndjson; charset=utf-8",
              "content-disposition": 'attachment; filename="thermite-logs.jsonl"',
              "x-thermite-export-max-rows": "50000",
              "x-thermite-export-max-bytes": "104857600",
            },
          });
        },
      },
    );
    assert.equal(seenExportUrl, "/v1/explorer/export");
    assert.match(seenExportBody, /"includePayloads":true/);
    assert.equal(exportRes.filename, "thermite-logs.jsonl");
    assert.equal(exportRes.truncated, true);
    assert.equal(exportRes.truncationNotice?.reason, "max_rows");

    // 5. Saved views: built-in Errors & warnings uses valid comma-separated level:error,warn (no OR),
    //    applying resets prior chips/sourceTab, and saving never duplicates `level:`.
    const builtinErr = explorerMod.BUILTIN_EXPLORER_VIEWS.find(
      (v) => v.name === "Errors & warnings",
    );
    assert.ok(builtinErr);
    assert.equal(builtinErr.querySpec.q, "level:error,warn");
    assert.doesNotMatch(builtinErr.querySpec.q ?? "", /\bOR\b/);

    const applied = explorerMod.explorerViewToState(builtinErr.querySpec);
    assert.equal(applied.sourceTab, "all");
    assert.deepEqual(applied.chips, [{ key: "level", value: "error,warn", exclude: false }]);
    assert.equal(applied.queryText, "");

    const savedSpec = explorerMod.explorerStateToViewQuerySpec({
      sourceTab: "all",
      chips: [{ key: "level", value: "error,warn", exclude: false }],
      queryText: "level:error timeout",
      timeRange: "24h",
      sortOrder: "desc",
    });
    assert.deepEqual(savedSpec.levels, ["error", "warn"]);
    assert.equal(savedSpec.q, "timeout");
    assert.doesNotMatch(savedSpec.q ?? "", /level:/);

    // 6. Source check: ExplorerView.tsx has ZERO raw fetch() calls and zero raw POST /v1/explorer/export jargon.
    const explorerSrc = readFileSync(resolve(UI_ROOT, "src/app/ExplorerView.tsx"), "utf8");
    assert.doesNotMatch(explorerSrc, /\bfetch\s*\(/, "ExplorerView must not call raw fetch()");
    assert.doesNotMatch(
      explorerSrc,
      /ArrowRightIcon/,
      "ExplorerView Inspector must have zero decorative arrows",
    );
    assert.doesNotMatch(
      explorerSrc,
      /POST \/v1\/explorer\/export/,
      "Export UI must use plain user-facing copy",
    );

    // 7. ExportLogsDialog helper builds Plane 1 Git clone URL and payload cleanly.
    const sampleEntry: ApiMod.LogEntry = {
      id: "log:1",
      atMs: 1_733_558_400_000,
      seq: 1,
      source: "attempt_log",
      stream: "stderr",
      level: "error",
      runId: "run_wave_d",
      campaignId: "cmp_1",
      attemptId: "att_1",
      jobId: "job_1",
      stepId: "check",
      machineId: "m1",
      laneId: "lane-0",
      modelId: null,
      providerId: null,
      requestId: null,
      outcome: "fail",
      message: "=cmd|' /C calc'!A0",
    };
    const reqPayload = explorerMod.buildExportRequestPayload({
      format: "csv",
      filter: { runId: "run_wave_d", levels: ["error", "warn"] },
      order: "desc",
      includePayloads: true,
    });
    assert.deepEqual(reqPayload, {
      format: "csv",
      runId: "run_wave_d",
      levels: ["error", "warn"],
      order: "desc",
      includePayloads: true,
    });
    assert.equal(explorerMod.resolveExportGitRunId({}, undefined, [sampleEntry]), "run_wave_d");
    assert.equal(
      apiMod.buildPlane1GitCloneUrl("http://127.0.0.1:8800", "run_wave_d"),
      "http://127.0.0.1:8800/git/runs/run_wave_d.git",
    );
  });
});
