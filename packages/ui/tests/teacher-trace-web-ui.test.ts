import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import type { ThermiteClient } from "@thermite/core/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as AgentThreadMod from "../src/app/AgentThreadView.tsx";
import type { ThreadTurn } from "../src/app/agentThreadReducer.ts";
import type * as ApiMod from "../src/app/api.ts";
import type * as CampaignsMod from "../src/app/CampaignsView.tsx";
import type * as LiveTraceMod from "../src/app/LiveTracePanel.tsx";
import type * as RunViewMod from "../src/app/RunView.tsx";
import type * as LiveStreamMod from "../src/app/useRunLiveStream.ts";

const UI_ROOT = resolve(import.meta.dirname, "..");

function makeTraceEntry(
  overrides: Partial<ApiMod.LogEntry> & { atMs: number; seq: number; message: string },
): ApiMod.LogEntry {
  return {
    id: `log_${overrides.seq}`,
    source: "agent_trace",
    stream: "trace",
    level: "info",
    runId: "run_teacher_1",
    campaignId: "cmp_1",
    attemptId: null,
    jobId: null,
    stepId: null,
    machineId: null,
    laneId: "teacher",
    modelId: null,
    providerId: null,
    requestId: null,
    outcome: null,
    ...overrides,
  };
}

describe("Teacher Trace Hydration, Run Teacher Trigger & Web Provenance UI (REQ-132, REQ-137, REQ-138)", () => {
  let vite: ViteDevServer;
  let apiMod: typeof ApiMod;
  let agentThreadMod: typeof AgentThreadMod;
  let liveTraceMod: typeof LiveTraceMod;
  let liveStreamMod: typeof LiveStreamMod;
  let runViewMod: typeof RunViewMod;
  let campaignsMod: typeof CampaignsMod;

  before(async () => {
    vite = await createServer({
      root: UI_ROOT,
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
    });
    apiMod = (await vite.ssrLoadModule("/src/app/api.ts")) as typeof ApiMod;
    agentThreadMod = (await vite.ssrLoadModule(
      "/src/app/AgentThreadView.tsx",
    )) as typeof AgentThreadMod;
    liveTraceMod = (await vite.ssrLoadModule("/src/app/LiveTracePanel.tsx")) as typeof LiveTraceMod;
    liveStreamMod = (await vite.ssrLoadModule(
      "/src/app/useRunLiveStream.ts",
    )) as typeof LiveStreamMod;
    runViewMod = (await vite.ssrLoadModule("/src/app/RunView.tsx")) as typeof RunViewMod;
    campaignsMod = (await vite.ssrLoadModule("/src/app/CampaignsView.tsx")) as typeof CampaignsMod;
  });

  after(async () => {
    await vite?.close();
  });

  it("lazily hydrates per-lane persisted agent_trace via logs.query and paginates Load earlier history with cursors", async () => {
    const queryCalls: ApiMod.LogsQueryInput[] = [];
    const client = {
      async call(action: string, input: unknown) {
        assert.equal(action, "logs.query");
        const q = input as ApiMod.LogsQueryInput;
        queryCalls.push(q);
        if (!q.cursor) {
          return {
            entries: [
              makeTraceEntry({
                atMs: 2_000,
                seq: 20,
                message: '[teacher] tool_start web_search {"query":"CUTLASS FP8 swizzle"}',
                meta: {
                  role: "teacher",
                  sessionId: "run_teacher_1-teacher-r2",
                  evType: "tool_start",
                  callId: "c2",
                  toolName: "web_search",
                },
              }),
              makeTraceEntry({
                atMs: 2_250,
                seq: 21,
                message: "[teacher] tool_end web_search 3 results",
                meta: {
                  role: "teacher",
                  sessionId: "run_teacher_1-teacher-r2",
                  evType: "tool_end",
                  callId: "c2",
                  toolName: "web_search",
                  isError: false,
                  durationMs: 250,
                },
              }),
              makeTraceEntry({
                atMs: 2_400,
                seq: 22,
                message: "[teacher:text] Distilled swizzle guide into research/fp8-swizzle.md.",
                meta: {
                  role: "teacher",
                  sessionId: "run_teacher_1-teacher-r2",
                  evType: "text",
                },
              }),
              makeTraceEntry({
                atMs: 2_500,
                seq: 23,
                message: "[teacher] turn_end stop=end_turn",
                meta: {
                  role: "teacher",
                  sessionId: "run_teacher_1-teacher-r2",
                  evType: "turn_end",
                  stopReason: "end_turn",
                },
              }),
            ],
            nextCursor: "cur-older-1",
            retentionDays: 14,
            maxJobLogBytes: 1_000_000,
            backend: "pg" as const,
          };
        }
        assert.equal(q.cursor, "cur-older-1");
        return {
          entries: [
            makeTraceEntry({
              atMs: 1_000,
              seq: 10,
              message: '[teacher] tool_start read_wip_diff {"laneId":"lane-1"}',
              meta: {
                role: "teacher",
                sessionId: "run_teacher_1-teacher-r1",
                evType: "tool_start",
                callId: "c1",
                toolName: "read_wip_diff",
              },
            }),
            makeTraceEntry({
              atMs: 1_100,
              seq: 11,
              message: "[teacher] tool_end read_wip_diff diff ok",
              meta: {
                role: "teacher",
                sessionId: "run_teacher_1-teacher-r1",
                evType: "tool_end",
                callId: "c1",
                toolName: "read_wip_diff",
                isError: false,
                durationMs: 100,
              },
            }),
            makeTraceEntry({
              atMs: 1_200,
              seq: 12,
              message: "[teacher] turn_end stop=end_turn",
              meta: {
                role: "teacher",
                sessionId: "run_teacher_1-teacher-r1",
                evType: "turn_end",
                stopReason: "end_turn",
              },
            }),
          ],
          nextCursor: null,
          retentionDays: 14,
          maxJobLogBytes: 1_000_000,
          backend: "pg" as const,
        };
      },
    } as unknown as ThermiteClient;

    const store = liveStreamMod.createRunLiveStore({
      initialRunId: "run_teacher_1",
      fetchTracePage: () => (input) => apiMod.queryLogs(input, client),
    });

    // Seed a persisted advisor.completed domain event BEFORE trace hydration;
    // trace hydration should merge the directives cleanly onto the hydrated round-2 trace turn.
    store.seedPersisted([
      {
        seq: 5,
        at: 2_600,
        type: "advisor.completed",
        runId: "run_teacher_1",
        machineId: null,
        payload: {
          role: "teacher",
          sessionId: "run_teacher_1-teacher-r2",
          directives: [
            { id: "dir_1", kind: "focus", laneId: "lane-1", instruction: "Use 128B swizzle." },
          ],
        },
      },
    ]);

    // Non-hydratable lanes are skipped cleanly.
    await store.ensureLaneTraceHydrated("run_teacher_1", "control");
    await store.ensureLaneTraceHydrated("run_teacher_1", "bootstrap");
    assert.equal(queryCalls.length, 0);

    // First hydration of teacher lane calls logs.query with exact per-lane parameters.
    await store.ensureLaneTraceHydrated("run_teacher_1", "teacher");
    assert.equal(queryCalls.length, 1);
    assert.deepEqual(queryCalls[0], {
      runId: "run_teacher_1",
      sources: ["agent_trace"],
      laneId: "teacher",
      order: "desc",
      limit: 300,
      includeHistogram: false,
    });

    // Repeat hydration is a clean idempotent no-op once loaded.
    await store.ensureLaneTraceHydrated("run_teacher_1", "teacher");
    assert.equal(queryCalls.length, 1);

    const hyd1 = store.getTraceHydrationSnapshot().teacher;
    assert.deepEqual(hyd1, {
      loading: false,
      loaded: true,
      nextCursor: "cur-older-1",
      error: null,
    });
    const afterPage1 = store.getSnapshot().turns.filter((t) => t.laneKey === "teacher");
    assert.equal(afterPage1.length, 1);
    assert.equal(afterPage1[0]?.source, "trace");
    assert.equal(afterPage1[0]?.steps.length, 1);
    assert.equal(afterPage1[0]?.advisorOutcome?.directives.length, 1);
    assert.equal(afterPage1[0]?.advisorOutcome?.directives[0]?.instruction, "Use 128B swizzle.");

    // Load earlier history paginates using nextCursor and prepends older round chronologically.
    await store.loadEarlierLaneTrace("run_teacher_1", "teacher");
    assert.equal(queryCalls.length, 2);
    assert.equal(queryCalls[1]?.cursor, "cur-older-1");

    const hyd2 = store.getTraceHydrationSnapshot().teacher;
    assert.deepEqual(hyd2, {
      loading: false,
      loaded: true,
      nextCursor: null,
      error: null,
    });
    const afterPage2 = store.getSnapshot().turns.filter((t) => t.laneKey === "teacher");
    assert.equal(afterPage2.length, 2);
    assert.equal(afterPage2[0]?.sessionId, "run_teacher_1-teacher-r1");
    assert.equal(afterPage2[1]?.sessionId, "run_teacher_1-teacher-r2");
  });

  it("enforces race safety across run switches and stops auto-retrying after an error until forced retry", async () => {
    let resolveRunA!: (v: Pick<ApiMod.LogsQueryResult, "entries" | "nextCursor">) => void;
    let calls = 0;
    let shouldFail = false;

    const store = liveStreamMod.createRunLiveStore({
      initialRunId: "run_A",
      fetchTracePage: () => async (input) => {
        calls += 1;
        if (input.runId === "run_A") {
          return await new Promise((res) => {
            resolveRunA = res;
          });
        }
        if (shouldFail) {
          throw new Error("503 telemetry unavailable");
        }
        return {
          entries: [
            makeTraceEntry({
              runId: "run_B",
              atMs: 5_000,
              seq: 1,
              message: "[teacher:text] Fresh run B trace.",
              meta: { role: "teacher", sessionId: "run_B-t1", evType: "text" },
            }),
            makeTraceEntry({
              runId: "run_B",
              atMs: 5_100,
              seq: 2,
              message: "[teacher] turn_end stop=end_turn",
              meta: {
                role: "teacher",
                sessionId: "run_B-t1",
                evType: "turn_end",
                stopReason: "end_turn",
              },
            }),
          ],
          nextCursor: null,
        };
      },
    });

    // Start run_A fetch, switch to run_B mid-flight, then resolve stale run_A response.
    const pendingRunA = store.ensureLaneTraceHydrated("run_A", "teacher");
    shouldFail = true;
    await store.ensureLaneTraceHydrated("run_B", "teacher");
    resolveRunA({
      entries: [
        makeTraceEntry({
          runId: "run_A",
          atMs: 1_000,
          seq: 1,
          message: "[teacher:text] Stale run A trace that must never leak.",
          meta: { role: "teacher", sessionId: "run_A-t1", evType: "text" },
        }),
      ],
      nextCursor: "stale-cursor",
    });
    await pendingRunA;

    assert.equal(store.getSnapshot().turns.length, 0);
    assert.equal(store.getTraceHydrationSnapshot().teacher?.error, "503 telemetry unavailable");
    assert.equal(store.getTraceHydrationSnapshot().teacher?.nextCursor, null);

    // Calling ensureLaneTraceHydrated again without force does NOT loop on error.
    const callsBefore = calls;
    await store.ensureLaneTraceHydrated("run_B", "teacher");
    assert.equal(calls, callsBefore);

    // Explicit Retry ({ force: true }) succeeds and clears error.
    shouldFail = false;
    await store.ensureLaneTraceHydrated("run_B", "teacher", { force: true });
    assert.equal(calls, callsBefore + 1);
    assert.equal(store.getTraceHydrationSnapshot().teacher?.error, null);
    assert.equal(store.getTraceHydrationSnapshot().teacher?.loaded, true);
    assert.equal(store.getSnapshot().turns.length, 1);
    assert.equal(store.getSnapshot().turns[0]?.text, "Fresh run B trace.");
  });

  it("renders AgentThreadView cohesive turns, AGENT_TOOL_LABELS, compact collapse, Load earlier history, and skips duplicate domain text", () => {
    const requiredToolKeys = [
      "read_file",
      "search_files",
      "list_files",
      "kb_search",
      "kb_read",
      "kb_write",
      "list_ideas",
      "propose_idea",
      "update_idea",
      "dismiss_idea",
      "list_attempts",
      "read_attempt_diff",
      "read_attempt_logs",
      "read_wip_diff",
      "read_lane_preview_logs",
      "submit_advisor_output",
      "web_search",
      "web_fetch",
      "web_research",
      "request_research",
    ];
    for (const key of requiredToolKeys) {
      assert.ok(
        agentThreadMod.AGENT_TOOL_LABELS[key],
        `Missing AGENT_TOOL_LABELS entry for ${key}`,
      );
    }

    const cohesiveTurn: ThreadTurn = {
      id: "trace:teacher:s1:1:1000",
      kind: "agent",
      sessionId: "s1",
      actor: "teacher",
      laneKey: "teacher",
      role: "teacher",
      source: "trace",
      startedAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_005_000,
      endedAtMs: 1_700_000_005_000,
      status: "done",
      text: "Verified FP8 scaling behavior from primary paper and updated KB.",
      badge: "2 directives",
      tone: "good",
      notices: [],
      steps: [
        {
          type: "tool",
          id: "t1",
          name: "web_search",
          input: { query: "CUTLASS FP8 block scaling" },
          output: '{"results":3}',
          done: true,
          durationMs: 240,
        },
        {
          type: "tool",
          id: "t2",
          name: "web_fetch",
          input: { url: "https://docs.nvidia.com/cutlass/fp8-gemm" },
          output: "# FP8",
          done: true,
          durationMs: 410,
        },
        {
          type: "tool",
          id: "t3",
          name: "kb_write",
          input: { path: "research/fp8-scaling.md" },
          output: '{"ok":true}',
          done: true,
          durationMs: 12,
        },
        {
          type: "tool",
          id: "t4",
          name: "read_wip_diff",
          input: { laneId: "lane-1" },
          output: "diff --git a/kernel.cu b/kernel.cu",
          done: true,
          durationMs: 18,
        },
      ],
      advisorOutcome: {
        directives: [
          {
            id: "d1",
            kind: "focus",
            laneId: "lane-1",
            instruction: "Apply 128B swizzle on tile B.",
          },
          { id: "d2", kind: "avoid", instruction: "Do not drop shared-memory padding." },
        ],
      },
    };

    // Full-page mode: cohesive turn expands AdvisorOutcomeFooter + renders Load earlier history button.
    const fullHtml = renderToStaticMarkup(
      createElement(agentThreadMod.AgentThreadView, {
        turns: [cohesiveTurn],
        laneLabel: "Teacher",
        sseStatus: "open",
        scrollKey: "run-1:agent:teacher",
        compact: false,
        hasEarlierHistory: true,
        loadingHistory: false,
        onLoadEarlier: () => {},
      }),
    );
    assert.match(fullHtml, /data-testid="load-earlier-history-btn"/);
    assert.match(fullHtml, /Load earlier history/);
    assert.match(fullHtml, /web_search/);
    assert.match(fullHtml, /CUTLASS FP8 block scaling/);
    assert.match(fullHtml, /docs\.nvidia\.com\/cutlass\/fp8-gemm/);
    assert.match(fullHtml, /research\/fp8-scaling\.md/);
    assert.match(fullHtml, /read_wip_diff/);
    assert.match(fullHtml, /data-testid="advisor-outcome-footer"/);
    assert.match(fullHtml, /aria-expanded="true"/);
    assert.match(fullHtml, /2 directives emitted/);
    assert.match(fullHtml, /Apply 128B swizzle on tile B\./);
    assert.doesNotMatch(fullHtml, /border-l-(?:needs|wrong|good|working|primary|brand-accent)/);

    // Compact Inspector mode with trace context + >= 2 directives: footer starts collapsed so tool calls stay visible.
    const compactHtml = renderToStaticMarkup(
      createElement(agentThreadMod.AgentThreadView, {
        turns: [cohesiveTurn],
        laneLabel: "Teacher",
        sseStatus: "open",
        scrollKey: "run-1:agent:teacher:compact",
        compact: true,
      }),
    );
    assert.match(compactHtml, /data-testid="advisor-outcome-footer"/);
    assert.match(compactHtml, /aria-expanded="false"/);
    assert.doesNotMatch(compactHtml, /Apply 128B swizzle on tile B\./);
    assert.doesNotMatch(compactHtml, /data-testid="load-earlier-history-btn"/);

    // Standalone domain advisor.completed fallback: skips duplicate turn.text (#18) and stays expanded even in compact mode.
    const uniqueInstruction = "Unique directive instruction alpha-942";
    const domainFallbackTurn: ThreadTurn = {
      id: "domain:advisor.completed:1",
      kind: "agent",
      actor: "teacher",
      laneKey: "teacher",
      role: "teacher",
      source: "domain",
      startedAtMs: 1_700_000_000_000,
      updatedAtMs: 1_700_000_000_000,
      endedAtMs: 1_700_000_000_000,
      status: "done",
      steps: [],
      text: `- [focus] ${uniqueInstruction}`,
      badge: "1 directive",
      tone: "good",
      notices: [],
      advisorOutcome: {
        directives: [
          { id: "d-only", kind: "focus", laneId: "lane-1", instruction: uniqueInstruction },
        ],
      },
    };
    const fallbackHtml = renderToStaticMarkup(
      createElement(agentThreadMod.AgentThreadView, {
        turns: [domainFallbackTurn],
        laneLabel: "Teacher",
        sseStatus: "open",
        scrollKey: "run-1:agent:teacher:fallback",
        compact: true,
        historyError: "timeout",
        onRetryHistory: () => {},
      }),
    );
    const occurrences = fallbackHtml.split(uniqueInstruction).length - 1;
    assert.equal(
      occurrences,
      1,
      "Standalone domain advisor fallback must not double-print directives",
    );
    assert.match(fallbackHtml, /aria-expanded="true"/);
    assert.match(fallbackHtml, /data-testid="trace-history-error"/);
    assert.match(fallbackHtml, /data-testid="retry-trace-history-btn"/);

    // Reviewer/Auditor finding without directives + loading-history cue on empty lane.
    const findingTurn: ThreadTurn = {
      id: "trace:reviewer:r1:1:2000",
      kind: "agent",
      actor: "reviewer",
      laneKey: "reviewer",
      role: "reviewer",
      source: "trace",
      startedAtMs: 1_700_000_002_000,
      updatedAtMs: 1_700_000_003_000,
      endedAtMs: 1_700_000_003_000,
      status: "done",
      steps: [],
      text: "",
      notices: [],
      advisorOutcome: {
        findingKind: "clean",
        findingSummary: "Verified diff against public tests with no regressions.",
        directives: [],
      },
    };
    const findingHtml = renderToStaticMarkup(
      createElement(agentThreadMod.AgentThreadView, {
        turns: [findingTurn],
        laneLabel: "Reviewer",
        sseStatus: "open",
        scrollKey: "run-1:agent:reviewer",
      }),
    );
    assert.match(findingHtml, /Finding · clean/);
    assert.match(findingHtml, /Verified diff against public tests/);

    const loadingEmptyHtml = renderToStaticMarkup(
      createElement(agentThreadMod.AgentThreadView, {
        turns: [],
        laneLabel: "Teacher",
        sseStatus: "open",
        scrollKey: "run-1:agent:teacher:loading",
        loadingHistory: true,
      }),
    );
    assert.match(loadingEmptyHtml, /data-testid="loading-trace-history"/);
    assert.match(loadingEmptyHtml, /Loading trace history/);
  });

  it("wires Api.triggerTeacher via @thermite/core/client and formats already_running gracefully in LiveTracePanel", async () => {
    const calls: Array<{ action: string; input: unknown }> = [];
    const client = {
      async call(action: string, input: unknown) {
        calls.push({ action, input });
        return { triggered: false, runId: "run_42", reason: "already_running" };
      },
    } as unknown as ThermiteClient;

    const res = await apiMod.triggerTeacher(
      { runId: "run_42", topic: "Check Triton autotune cache" },
      client,
    );
    assert.deepEqual(calls, [
      {
        action: "runs.trigger_teacher",
        input: { runId: "run_42", topic: "Check Triton autotune cache" },
      },
    ]);
    assert.equal(res.triggered, false);
    assert.equal(res.reason, "already_running");

    // Verify RunView uses @thermite/core/client (never raw fetch for trigger-teacher).
    const runViewSrc = readFileSync(resolve(UI_ROOT, "src/app/RunView.tsx"), "utf8");
    assert.doesNotMatch(runViewSrc, /\/trigger-teacher/);
    assert.match(runViewSrc, /Api\.triggerTeacher/);

    // Verify formatTriggerTeacherNotice handles all response branches cleanly.
    const alreadyRunning = liveTraceMod.formatTriggerTeacherNotice(
      { triggered: false, runId: "run_42", reason: "already_running" },
      "FP8",
    );
    assert.equal(alreadyRunning.tone, "needs");
    assert.match(alreadyRunning.text, /already running/i);

    const skippedOther = liveTraceMod.formatTriggerTeacherNotice({
      triggered: false,
      runId: "run_42",
      reason: "advisors_paused",
    });
    assert.equal(skippedOther.tone, "needs");
    assert.match(skippedOther.text, /advisors_paused/);

    const okWithTopic = liveTraceMod.formatTriggerTeacherNotice(
      { triggered: true, runId: "run_42", token: "tok_1" },
      "CUTLASS FP8",
    );
    assert.equal(okWithTopic.tone, "good");
    assert.match(okWithTopic.text, /CUTLASS FP8/);

    const okDefault = liveTraceMod.formatTriggerTeacherNotice({
      triggered: true,
      runId: "run_42",
      token: "tok_2",
    });
    assert.equal(okDefault.tone, "good");
    assert.match(okDefault.text, /Teacher research round triggered/);

    // Render LiveTracePanel on the Teacher lane: shows Run Teacher on active writable run, hides on readOnly/terminal.
    const store = liveStreamMod.createRunLiveStore({ initialRunId: "run_42" });
    store.seedPersisted([
      {
        seq: 1,
        at: 10_000,
        type: "advisor.completed",
        runId: "run_42",
        machineId: null,
        payload: {
          role: "teacher",
          directives: [{ id: "d1", kind: "focus", instruction: "Investigate warp occupancy." }],
        },
      },
    ]);

    const activeHtml = renderToStaticMarkup(
      createElement(liveTraceMod.LiveTracePanel, {
        runId: "run_42",
        runStatus: "running",
        knownLanes: [],
        liveStore: store,
        includeTeacherLane: true,
        onTriggerTeacher: async () => ({ triggered: true, runId: "run_42" }),
      }),
    );
    assert.match(activeHtml, /data-testid="run-teacher-trigger-btn"/);
    assert.match(activeHtml, /Run Teacher/);

    const readOnlyHtml = renderToStaticMarkup(
      createElement(liveTraceMod.LiveTracePanel, {
        runId: "run_42",
        runStatus: "running",
        knownLanes: [],
        liveStore: store,
        readOnly: true,
        includeTeacherLane: true,
        onTriggerTeacher: async () => ({ triggered: true, runId: "run_42" }),
      }),
    );
    assert.doesNotMatch(readOnlyHtml, /data-testid="run-teacher-trigger-btn"/);

    const completedHtml = renderToStaticMarkup(
      createElement(liveTraceMod.LiveTracePanel, {
        runId: "run_42",
        runStatus: "completed",
        knownLanes: [],
        liveStore: store,
        includeTeacherLane: true,
        onTriggerTeacher: async () => ({ triggered: true, runId: "run_42" }),
      }),
    );
    assert.doesNotMatch(completedHtml, /data-testid="run-teacher-trigger-btn"/);
  });

  it("evaluates Workers: web provenance predicate matching Core's role-first and entry-first break-glass shapes", () => {
    const check = runViewMod.hasNonAirGappedWebWorkers;

    assert.equal(check(undefined), false);
    assert.equal(check({}), false);
    assert.equal(check({ web: { enabled: true } }), false);
    assert.equal(
      check({ web: { enabled: false, roleOverrides: { worker_code: { web_search: true } } } }),
      false,
    );
    assert.equal(
      check({ web: { enabled: true, roleOverrides: { teacher: { web_search: true } } } }),
      false,
    );
    assert.equal(
      check({
        web: {
          enabled: true,
          roleOverrides: { worker_code: { web_search: false, web_fetch: false } },
        },
      }),
      false,
    );
    // Role-first explicit false beats entry-first true (matching Core precedence).
    assert.equal(
      check({
        web: {
          enabled: true,
          roleOverrides: {
            worker_code: { web_search: false },
            web_search: { worker_code: true },
          },
        },
      }),
      false,
    );

    const optInKeys = ["web_search", "web_fetch", "web_research", "web", "enabled", "all"] as const;
    for (const key of optInKeys) {
      assert.equal(
        check({ web: { roleOverrides: { worker_code: { [key]: true } } } }),
        true,
        `Expected role-first worker_code.${key}=true to be true`,
      );
      assert.equal(
        check({ web: { enabled: true, roleOverrides: { [key]: { worker_code: true } } } }),
        true,
        `Expected entry-first ${key}.worker_code=true to be true`,
      );
    }
  });

  it("detects ?advanced=1 deep link cleanly in CampaignsView", () => {
    assert.equal(campaignsMod.isAdvancedCampaignDeepLink("#/campaigns/new?advanced=1"), true);
    assert.equal(
      campaignsMod.isAdvancedCampaignDeepLink("#/campaigns/new?mode=goal&advanced=1"),
      true,
    );
    assert.equal(campaignsMod.isAdvancedCampaignDeepLink("#/campaigns/new"), false);
    assert.equal(campaignsMod.isAdvancedCampaignDeepLink("#/campaigns/new?advanced=0"), false);
    assert.equal(campaignsMod.isAdvancedCampaignDeepLink(""), false);
  });
});
