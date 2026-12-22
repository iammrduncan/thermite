import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import type { DomainEvent, StoredEvent } from "@thermite/core/machine";
import {
  applySnapshot,
  classifyEventCategory,
  createInitialThreadState,
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_REASONING_BYTES,
  DEFAULT_MAX_TEXT_BYTES,
  DEFAULT_MAX_TOOL_PREVIEW_BYTES,
  DEFAULT_MAX_TURNS,
  handleSseStatusChange,
  type LiveMessage,
  type PersistedEventListItem,
  RUN_REFRESH_EVENT_KINDS,
  reduceLiveBatch,
  reduceLiveMessage,
  rehydrateAgentTraceLogs,
  seedPersistedEvents,
  seedPersistedTrace,
  selectActiveRunnerJob,
  selectEventCategoryCounts,
  selectEventRows,
  selectLanes,
  selectTurnsForLane,
  shouldTriggerRunRefresh,
  type ThreadToolCall,
  type TraceLogEntry,
} from "../src/app/agentThreadReducer.ts";

const subj = (ch = "harness") => `t.run.run_1.live.${ch}`;
const msg = (data: unknown, at = 1000, ch = "harness", id?: number): LiveMessage => ({
  ...(id !== undefined ? { id } : {}),
  subject: subj(ch),
  at,
  data,
});

describe("agentThreadReducer — pure Sans-I/O stream reducer", () => {
  it("initializes bounded multi-session state cleanly", () => {
    const s = createInitialThreadState();
    assert.deepEqual(s.turns, []);
    assert.deepEqual(s.activeTurnBySession, {});
    assert.deepEqual(s.events, []);
    assert.equal(s.maxTurns, DEFAULT_MAX_TURNS);
    assert.equal(s.maxEvents, DEFAULT_MAX_EVENTS);
    assert.equal(s.maxTextBytes, DEFAULT_MAX_TEXT_BYTES);
    assert.equal(s.maxReasoningBytes, DEFAULT_MAX_REASONING_BYTES);
    assert.equal(s.maxToolPreviewBytes, DEFAULT_MAX_TOOL_PREVIEW_BYTES);
    assert.equal(s.connected, false);
    assert.deepEqual(selectLanes(s), []);
    assert.deepEqual(selectTurnsForLane(s, "lane-1"), []);
  });

  it("isolates concurrent sessions (lane-1, lane-2, lane-10, advisor) with zero interleaving and folds legacy planner/strategist cleanly", () => {
    const s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg(
          {
            type: "text_delta",
            delta: "Lane 1 ",
            sessionId: "s1",
            role: "worker",
            laneId: "lane-1",
            attemptId: "a1",
          },
          1010,
        ),
        msg(
          {
            type: "text_delta",
            delta: "Lane 2 ",
            sessionId: "s2",
            role: "worker",
            laneId: "lane-2",
            attemptId: "a2",
          },
          1020,
        ),
        msg(
          {
            type: "text_delta",
            delta: "Lane 10",
            sessionId: "s10",
            role: "worker",
            laneId: "lane-10",
            attemptId: "a10",
          },
          1025,
        ),
        msg(
          { type: "reasoning_delta", delta: "Auditing diff...", sessionId: "sa", role: "advisor" },
          1030,
        ),
        msg(
          {
            type: "text_delta",
            delta: "step A",
            sessionId: "s1",
            role: "worker",
            laneId: "lane-1",
            attemptId: "a1",
          },
          1040,
        ),
        msg(
          {
            type: "text_delta",
            delta: "step B",
            sessionId: "s2",
            role: "worker",
            laneId: "lane-2",
            attemptId: "a2",
          },
          1050,
        ),
        msg(
          {
            type: "turn_end",
            stopReason: "end_turn",
            sessionId: "s1",
            role: "worker",
            laneId: "lane-1",
            attemptId: "a1",
          },
          1070,
        ),
        msg(
          {
            type: "text_delta",
            delta: " continues!",
            sessionId: "s2",
            role: "worker",
            laneId: "lane-2",
            attemptId: "a2",
          },
          1080,
        ),
      ],
      1000,
    );

    assert.equal(s.activeTurnBySession.s1, undefined);
    assert.ok(s.activeTurnBySession.s2 && s.activeTurnBySession.sa);
    const lanes = selectLanes(s);
    assert.deepEqual(
      lanes.map((l) => l.id),
      ["lane-1", "lane-2", "lane-10", "advisor"],
    );
    assert.equal(lanes.find((l) => l.id === "lane-1")?.streaming, false);
    assert.equal(lanes.find((l) => l.id === "lane-2")?.streaming, true);
    assert.equal(lanes.find((l) => l.id === "lane-2")?.lastActivityMs, 1080);

    assert.equal(selectTurnsForLane(s, "lane-1")[0]?.text, "Lane 1 step A");
    assert.equal(selectTurnsForLane(s, "lane-1")[0]?.status, "done");
    assert.equal(selectTurnsForLane(s, "lane-2")[0]?.text, "Lane 2 step B continues!");
    assert.equal(selectTurnsForLane(s, "lane-2")[0]?.status, "streaming");
    const advStep = selectTurnsForLane(s, "advisor")[0]?.steps[0];
    assert.equal(advStep?.type === "reasoning" ? advStep.text : "", "Auditing diff...");
    assert.deepEqual(selectTurnsForLane(s, "all"), []);
    assert.deepEqual(selectTurnsForLane(s, "*"), []);
  });

  it("falls back gracefully to subject suffix or 'agent' when attribution is absent", () => {
    const s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg({ type: "text_delta", delta: "hello" }, 100, "harness"),
        msg({ type: "text_delta", delta: "world" }, 110, "custom-worker"),
      ],
      100,
    );
    assert.deepEqual(
      selectLanes(s).map((l) => l.id),
      ["agent", "custom-worker"],
    );
    assert.equal(selectTurnsForLane(s, "agent")[0]?.text, "hello");
    assert.equal(selectTurnsForLane(s, "custom-worker")[0]?.text, "world");
  });

  it("enforces UTF-8 byte caps on text_delta, reasoning_delta, and tool previews without splitting surrogates", () => {
    const rocket = "🚀".repeat(2048); // 8 KiB each
    const big = "x".repeat(24 * 1024);
    const msgs: LiveMessage[] = [];
    for (let i = 0; i < 10; i += 1) {
      msgs.push(
        msg({ type: "text_delta", delta: rocket, sessionId: "sc", laneId: "lane-1" }, 1000 + i),
      );
      msgs.push(
        msg(
          { type: "reasoning_delta", delta: rocket, sessionId: "sc", laneId: "lane-1" },
          2000 + i,
        ),
      );
    }
    msgs.push(
      msg(
        {
          type: "tool_start",
          callId: "cb",
          name: "read_file",
          inputPreview: big,
          sessionId: "sc",
          laneId: "lane-1",
        },
        3000,
      ),
      msg(
        {
          type: "tool_end",
          callId: "cb",
          name: "read_file",
          isError: false,
          outputPreview: big,
          sessionId: "sc",
          laneId: "lane-1",
        },
        3050,
      ),
    );
    const s = reduceLiveBatch(createInitialThreadState(), msgs, 1000);
    const turn = selectTurnsForLane(s, "lane-1")[0];
    assert.ok(turn);
    assert.equal(turn.textTruncated, true);
    assert.ok(Buffer.byteLength(turn.text, "utf8") <= 64 * 1024);
    assert.equal(Buffer.from(turn.text, "utf8").toString("utf8"), turn.text);

    const r = turn.steps[0];
    assert.ok(r?.type === "reasoning" && r.truncated);
    assert.ok(Buffer.byteLength(r.text, "utf8") <= 64 * 1024);
    assert.equal(Buffer.from(r.text, "utf8").toString("utf8"), r.text);

    const t = turn.steps[1];
    assert.ok(t?.type === "tool" && t.inputPreview !== undefined && t.output !== undefined);
    assert.ok(Buffer.byteLength(t.inputPreview, "utf8") <= 16 * 1024);
    assert.ok(Buffer.byteLength(t.output, "utf8") <= 16 * 1024);
  });

  it("pairs tool_start/tool_end with durationMs, normalizes empty outputPreview to '', and handles orphan tool_end", () => {
    const s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg(
          {
            type: "tool_start",
            callId: "c-empty",
            name: "mkdir",
            inputPreview: '{"path":"tmp"}',
            sessionId: "s1",
            laneId: "lane-1",
          },
          5000,
        ),
        msg(
          {
            type: "tool_end",
            callId: "c-empty",
            name: "mkdir",
            isError: false,
            sessionId: "s1",
            laneId: "lane-1",
          },
          5145,
        ),
        msg(
          {
            type: "tool_end",
            callId: "c-orphan",
            name: "run_cmd",
            isError: false,
            outputPreview: "ok 12 tests",
            durationMs: 320,
            sessionId: "s1",
            laneId: "lane-1",
          },
          5200,
        ),
        msg(
          {
            type: "tool_start",
            callId: "c-fail",
            name: "edit_file",
            sessionId: "s1",
            laneId: "lane-1",
          },
          5300,
        ),
        msg(
          {
            type: "tool_end",
            callId: "c-fail",
            name: "edit_file",
            isError: true,
            outputPreview: "not found",
            sessionId: "s1",
            laneId: "lane-1",
          },
          5380,
        ),
        msg(
          {
            type: "tool_start",
            callId: "c-open",
            name: "slow_bench",
            sessionId: "s1",
            laneId: "lane-1",
          },
          5400,
        ),
        msg({ type: "turn_end", stopReason: "cancelled", sessionId: "s1", laneId: "lane-1" }, 5650),
      ],
      5000,
    );
    const turn = selectTurnsForLane(s, "lane-1")[0];
    assert.equal(turn?.status, "cancelled");
    const [tEmpty, tOrphan, tFail, tOpen] = (turn?.steps ?? []) as ThreadToolCall[];
    assert.deepEqual(
      [tEmpty?.done, tEmpty?.error, tEmpty?.output, tEmpty?.durationMs],
      [true, false, "", 145],
    );
    assert.deepEqual(
      [tOrphan?.id, tOrphan?.done, tOrphan?.output, tOrphan?.durationMs],
      ["c-orphan", true, "ok 12 tests", 320],
    );
    assert.deepEqual(
      [tFail?.done, tFail?.error, tFail?.output, tFail?.durationMs],
      [true, true, "not found", 80],
    );
    assert.deepEqual(
      [tOpen?.done, tOpen?.interrupted, tOpen?.output, tOpen?.durationMs],
      [true, true, undefined, 250],
    );
  });

  it("aggregates multiple model_usage calls into TurnUsageTotals", () => {
    const s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg({ type: "text_delta", delta: "Working", sessionId: "su", laneId: "lane-1" }, 1000),
        msg(
          {
            type: "model_usage",
            sessionId: "su",
            laneId: "lane-1",
            usage: {
              calls: 1,
              tokensIn: 1200,
              cachedIn: 800,
              cacheWriteIn: 200,
              tokensOut: 350,
              modelId: "sonnet",
              effort: "high",
              costUsd: 0.012,
            },
          },
          1100,
        ),
        msg(
          {
            type: "model_usage",
            sessionId: "su",
            laneId: "lane-1",
            usage: {
              calls: null,
              tokensIn: 2400,
              cachedIn: 1600,
              cacheWriteIn: 0,
              tokensOut: 500,
              modelId: "sonnet",
              costUsd: 0.023,
            },
          },
          1200,
        ),
        msg({ type: "turn_end", stopReason: "end_turn", sessionId: "su", laneId: "lane-1" }, 1300),
      ],
      1000,
    );
    const u = selectTurnsForLane(s, "lane-1")[0]?.usage;
    assert.ok(u);
    assert.deepEqual(
      [
        u.calls,
        u.inputTokens,
        u.outputTokens,
        u.cacheReadTokens,
        u.cacheWriteTokens,
        u.modelId,
        u.effort,
      ],
      [2, 3600, 850, 2400, 200, "sonnet", "high"],
    );
    assert.ok(Math.abs(u.costUsd - 0.035) < 1e-9);
  });

  it("handles compacted, provider_wait transitions, and all turn_end stop reasons", () => {
    let s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg({ type: "text_delta", delta: "Start", sessionId: "sw", laneId: "lane-1" }, 1000),
        msg(
          {
            type: "compacted",
            tokensBefore: 48000,
            tokensAfter: 12000,
            summary: "Trimmed",
            sessionId: "sw",
            laneId: "lane-1",
          },
          1050,
        ),
        msg(
          {
            type: "provider_wait",
            untilIso: "2026-12-04T06:40:00Z",
            reason: "429",
            sessionId: "sw",
            laneId: "lane-1",
          },
          1100,
        ),
      ],
      1000,
    );
    assert.equal(selectTurnsForLane(s, "lane-1")[0]?.status, "waiting");
    assert.equal(selectTurnsForLane(s, "lane-1")[0]?.notices[1]?.untilIso, "2026-12-04T06:40:00Z");
    assert.equal(selectLanes(s)[0]?.status, "waiting");

    s = reduceLiveMessage(
      s,
      msg({ type: "text_delta", delta: " resumed", sessionId: "sw", laneId: "lane-1" }, 1200),
      1200,
    );
    assert.equal(selectTurnsForLane(s, "lane-1")[0]?.status, "streaming");

    const stops: Array<[string, string, string?]> = [
      ["end_turn", "done"],
      ["turns_limit", "done"],
      ["wall_limit", "done"],
      ["token_limit", "done"],
      ["context_full", "done"],
      ["cancelled", "cancelled"],
      ["error", "error", "Upstream 502"],
    ];
    for (let i = 0; i < stops.length; i += 1) {
      const entry = stops[i];
      if (!entry) continue;
      const [stopReason, , err] = entry;
      s = reduceLiveBatch(
        s,
        [
          msg(
            { type: "text_delta", delta: stopReason, sessionId: `st-${i}`, laneId: "lane-2" },
            2000 + i * 10,
          ),
          msg(
            {
              type: "turn_end",
              stopReason,
              ...(err ? { error: err } : {}),
              sessionId: `st-${i}`,
              laneId: "lane-2",
            },
            2005 + i * 10,
          ),
        ],
        2000,
      );
    }
    const l2 = selectTurnsForLane(s, "lane-2");
    assert.deepEqual(
      l2.map((t) => [t.stopReason, t.status]),
      stops.map(([r, st]) => [r, st]),
    );
    assert.equal(l2.at(-1)?.error, "Upstream 502");
  });

  it("handles operator steer turns (.live.terminal) with live/queued/rule delivery and lane scoping", () => {
    const s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg({ type: "text_delta", delta: "L1", sessionId: "s1", laneId: "lane-1" }, 1000),
        msg({ type: "text_delta", delta: "L2", sessionId: "s2", laneId: "lane-2" }, 1001),
        msg(
          { laneId: "lane-1", data: "Try AVX2", actor: "owner", delivery: "live" },
          1010,
          "terminal",
        ),
        msg(
          { laneId: "lane-2", data: "Align cache", actor: "owner", delivery: "queued" },
          1020,
          "terminal",
        ),
        msg({ data: "Keep fixtures", actor: "owner", delivery: "rule" }, 1030, "terminal"),
      ],
      1000,
    );
    const l1Ops = selectTurnsForLane(s, "lane-1").filter((t) => t.kind === "operator");
    const l2Ops = selectTurnsForLane(s, "lane-2").filter((t) => t.kind === "operator");
    assert.deepEqual(
      l1Ops.map((t) => [t.delivery, t.laneId, t.text]),
      [
        ["live", "lane-1", "Try AVX2"],
        ["rule", undefined, "Keep fixtures"],
      ],
    );
    assert.deepEqual(
      l2Ops.map((t) => [t.delivery, t.laneId, t.text]),
      [
        ["queued", "lane-2", "Align cache"],
        ["rule", undefined, "Keep fixtures"],
      ],
    );
  });

  it("handles the full non-harness live-event inventory cleanly", () => {
    const inv: LiveMessage[] = [
      msg({ type: "control.started", mode: "hill_climb" }, 100, "control"),
      msg(
        { type: "control.blocked", reason: "no_machine", summary: "Waiting for GPU" },
        110,
        "control",
      ),
      msg({ type: "control.attempt_switched", attemptId: "a1", laneId: "lane-1" }, 120, "control"),
      msg(
        { type: "control.attempt_done", attemptId: "a1", verdict: "pass", promoted: true },
        130,
        "control",
      ),
      msg(
        {
          type: "control.trial_error",
          attemptId: "a2",
          laneId: "lane-2",
          message: "timeout",
          transient: true,
          retryInMs: 5000,
        },
        140,
        "control",
      ),
      msg(
        {
          type: "control.model_fallback",
          attemptId: "a2",
          laneId: "lane-2",
          fromModel: "m1",
          fallbackModel: { providerId: "openai", modelId: "gpt-4.1" },
          reason: "stream",
        },
        150,
        "control",
      ),
      msg({ type: "control.completed", reason: "goal_achieved" }, 160, "control"),
      msg({ type: "control.error", message: "coordinator panic" }, 170, "control"),
      msg(
        { type: "advisor.started", role: "teacher", targetId: "a1", teacherCount: 2 },
        180,
        "advisor",
      ),
      msg(
        { type: "advisor.completed", role: "teacher", targetId: "a1", directiveCount: 3 },
        190,
        "advisor",
      ),
      msg(
        { type: "bootstrap.stage", stage: "inspecting", message: "Inspecting repo" },
        200,
        "bootstrap",
      ),
      msg({ type: "bootstrap.error", error: "Clone failed" }, 210, "bootstrap"),
      msg(
        { type: "kb.index_requested", itemId: 42, collectionId: "papers", version: 1 },
        220,
        "kb",
      ),
      msg({ type: "notify_live", status: "paused", summary: "Run paused" }, 230, "run"),
    ];
    const s = reduceLiveBatch(createInitialThreadState(), inv, 100);
    assert.equal(s.events.length, inv.length);
    assert.ok(
      selectTurnsForLane(s, "lane-1").some((t) => t.attemptId === "a1" && t.badge === "Promoted"),
    );
    assert.equal(
      selectTurnsForLane(s, "lane-1").some((t) => t.attemptId === "a2"),
      false,
    );
    assert.ok(
      selectTurnsForLane(s, "lane-2").some((t) => t.attemptId === "a2" && t.badge === "Fallback"),
    );
    assert.ok(selectTurnsForLane(s, "teacher").some((t) => t.badge === "3 directives"));
  });

  it("hydrates completed/post-restart runs from persisted DomainEvents and deduplicates repeats", () => {
    const owner = { principalId: "owner", principalKind: "owner_session" as const };
    const domain: Array<DomainEvent & { seq: number; at: number }> = [
      {
        seq: 6,
        at: 6000,
        type: "run.status_changed",
        runId: "r1",
        status: "completed",
        reason: "goal_achieved",
        actor: owner,
      },
      {
        seq: 5,
        at: 5000,
        type: "need.resolved",
        runId: "r1",
        needId: "n1",
        resolution: "approve",
        note: "OK",
        actor: owner,
      },
      {
        seq: 4,
        at: 4000,
        type: "need.opened",
        runId: "r1",
        needId: "n1",
        kind: "approval",
        scope: { laneId: "lane-1" },
        summary: "Approve?",
      },
      {
        seq: 3,
        at: 3000,
        type: "advisor.completed",
        runId: "r1",
        role: "teacher",
        targetId: "a1",
        finding: { kind: "note", summary: "Vectorized" },
        directives: [
          {
            id: "d1",
            kind: "focus",
            instruction: "Unroll by 4",
            createdAt: 3000,
            sourceRole: "teacher",
          },
        ],
      },
      {
        seq: 2,
        at: 2000,
        type: "attempt.promoted",
        runId: "r1",
        attemptId: "a1",
        commitRef: "abc1234567890",
        metricDelta: 0.15,
        actor: { principalId: "judge", principalKind: "system" },
      },
      {
        seq: 1,
        at: 1000,
        type: "attempt.submitted",
        runId: "r1",
        attemptId: "a1",
        laneId: "lane-1",
        commitRef: "abc1234567890",
        summary: "SIMD matmul",
      },
    ];
    const judgedItem: PersistedEventListItem = {
      seq: 1.5,
      at: 1500,
      type: "attempt.judged",
      runId: "r1",
      machineId: null,
      payload: {
        attemptId: "a1",
        verdict: { outcome: "improve", metricDelta: 0.15, summary: "+15%" },
        judgePlugin: "default",
        judgeVersion: "1",
      },
    };
    const storedPlan: StoredEvent = {
      seq: 0,
      at: 500,
      event: {
        type: "planner.epoch_completed",
        runId: "r1",
        epoch: 1,
        valid: true,
        assignments: [{ laneId: "lane-1", goal: "Optimize matmul" }],
      },
    };

    let s = seedPersistedEvents(createInitialThreadState(), [...domain, judgedItem, storedPlan], 0);
    const [tCount, eCount] = [s.turns.length, s.events.length];
    s = seedPersistedEvents(s, [...domain, judgedItem, storedPlan], 0);
    assert.deepEqual([s.turns.length, s.events.length], [tCount, eCount]);
    assert.deepEqual(
      selectLanes(s).map((l) => l.id),
      ["lane-1", "teacher"],
    );
    // Historical planner.epoch_completed replays gracefully in Events without spawning a dead planner lane
    assert.ok(
      s.events.some(
        (e) =>
          e.kind === "planner.epoch_completed" && e.category === "control" && e.laneKey === "*",
      ),
    );
    const l1 = selectTurnsForLane(s, "lane-1");
    assert.ok(l1.some((t) => t.source === "domain" && t.text.includes("SIMD matmul")));
    assert.ok(l1.some((t) => t.badge === "improve") && l1.some((t) => t.badge === "Promoted"));
    // Run-wide lifecycle events (need.opened/resolved, run.status_changed) live strictly in Events view
    assert.equal(
      l1.some(
        (t) => t.badge === "Needs input" || t.badge === "Resolved" || t.badge === "completed",
      ),
      false,
    );
    assert.ok(s.events.some((e) => e.kind === "need.opened" && e.category === "needs"));
    assert.ok(s.events.some((e) => e.kind === "need.resolved" && e.category === "needs"));
    assert.ok(s.events.some((e) => e.kind === "run.status_changed" && e.category === "control"));
    assert.ok(selectTurnsForLane(s, "teacher").some((t) => t.text.includes("Unroll by 4")));
  });

  it("hydrates from inline SSE snapshot without duplicating persisted DomainEvents or overlapping live frames", () => {
    let s = seedPersistedEvents(
      createInitialThreadState(),
      [
        {
          seq: 1,
          at: 1000,
          type: "attempt.submitted",
          runId: "r1",
          attemptId: "a1",
          laneId: "lane-1",
          commitRef: "aaa",
          summary: "Terse summary",
        },
        {
          seq: 2,
          at: 2000,
          type: "attempt.promoted",
          runId: "r1",
          attemptId: "a1",
          commitRef: "aaa",
          metricDelta: 0.2,
          actor: { principalId: "judge", principalKind: "system" },
        },
      ],
      1000,
    );
    const snap = [
      msg(
        {
          type: "text_delta",
          delta: "Rich markdown a1",
          sessionId: "sa1",
          role: "worker",
          laneId: "lane-1",
          attemptId: "a1",
        },
        900,
        "harness",
        101,
      ),
      msg(
        {
          type: "turn_end",
          stopReason: "end_turn",
          sessionId: "sa1",
          role: "worker",
          laneId: "lane-1",
          attemptId: "a1",
        },
        950,
        "harness",
        102,
      ),
      msg(
        {
          type: "text_delta",
          delta: "In-flight a2 ",
          sessionId: "sa2",
          role: "worker",
          laneId: "lane-1",
          attemptId: "a2",
        },
        3000,
        "harness",
        103,
      ),
    ];
    s = applySnapshot(s, { entries: snap }, 3000);
    s = applySnapshot(s, snap, 3000);
    // Also verify RunLiveSnapshot `{ seq }` deduplicates against live `{ data.liveSeq }`
    s = applySnapshot(
      s,
      {
        entries: [
          {
            seq: 500,
            subject: subj("harness"),
            at: 3020,
            data: {
              type: "text_delta",
              delta: "mid ",
              sessionId: "sa2",
              role: "worker",
              laneId: "lane-1",
              attemptId: "a2",
            },
          },
        ],
      },
      3020,
    );
    s = reduceLiveMessage(
      s,
      msg(
        {
          type: "text_delta",
          delta: "mid ",
          liveSeq: 500,
          sessionId: "sa2",
          role: "worker",
          laneId: "lane-1",
          attemptId: "a2",
        },
        3021,
        "harness",
        999,
      ),
      3021,
    );
    const overlap = snap[2];
    assert.ok(overlap);
    s = reduceLiveMessage(s, overlap, 3001);
    s = reduceLiveMessage(
      s,
      msg(
        {
          type: "text_delta",
          delta: "continues.",
          sessionId: "sa2",
          role: "worker",
          laneId: "lane-1",
          attemptId: "a2",
        },
        3050,
        "harness",
        104,
      ),
      3050,
    );

    const l1 = selectTurnsForLane(s, "lane-1");
    const a1Agents = l1.filter((t) => t.kind === "agent" && t.attemptId === "a1");
    assert.equal(a1Agents.length, 1);
    assert.equal(a1Agents[0]?.source, "live");
    assert.equal(a1Agents[0]?.text, "Rich markdown a1");
    assert.ok(l1.some((t) => t.kind === "milestone" && t.badge === "Promoted"));
    assert.equal(l1.find((t) => t.attemptId === "a2")?.text, "In-flight a2 mid continues.");
  });

  it("recovers cleanly on SSE disconnect/reconnect without hanging streaming cursors", () => {
    let s = handleSseStatusChange(
      handleSseStatusChange(createInitialThreadState(), "connecting", 100),
      "open",
      200,
    );
    assert.equal(s.connected, true);
    s = reduceLiveBatch(
      s,
      [
        msg({ type: "text_delta", delta: "Partial", sessionId: "sd", laneId: "lane-1" }, 300),
        msg(
          { type: "tool_start", callId: "co", name: "bash", sessionId: "sd", laneId: "lane-1" },
          310,
        ),
      ],
      300,
    );
    assert.equal(selectLanes(s)[0]?.streaming, true);

    s = handleSseStatusChange(s, "error", 500);
    assert.equal(s.connected, false);
    s = handleSseStatusChange(s, "open", 700);
    assert.deepEqual(s.activeTurnBySession, {});
    assert.equal(selectLanes(s)[0]?.streaming, false);
    const prev = selectTurnsForLane(s, "lane-1")[0];
    assert.equal(prev?.status, "interrupted");
    assert.equal((prev?.steps[0] as ThreadToolCall | undefined)?.interrupted, true);

    s = reduceLiveMessage(
      s,
      msg({ type: "text_delta", delta: "Fresh", sessionId: "sd", laneId: "lane-1" }, 800),
      800,
    );
    assert.equal(selectTurnsForLane(s, "lane-1").length, 2);
    assert.equal(selectTurnsForLane(s, "lane-1")[1]?.status, "streaming");
  });

  it("coalesces consecutive deltas chronologically and supports 300-row windowed tail + filtering", () => {
    let s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg({ type: "text_delta", delta: "A", sessionId: "s1", laneId: "lane-1" }, 100),
        msg({ type: "text_delta", delta: "B", sessionId: "s1", laneId: "lane-1" }, 110),
        msg({ type: "text_delta", delta: "C", sessionId: "s1", laneId: "lane-1" }, 120),
        msg({ type: "reasoning_delta", delta: "R1", sessionId: "s1", laneId: "lane-1" }, 130),
        msg({ type: "reasoning_delta", delta: "R2", sessionId: "s1", laneId: "lane-1" }, 140),
        msg({ type: "text_delta", delta: "X", sessionId: "s2", laneId: "lane-2" }, 150),
      ],
      100,
    );
    assert.equal(s.events.length, 3);
    assert.deepEqual(
      [s.events[0]?.coalescedCount, s.events[0]?.body, s.events[0]?.atMs],
      [3, "ABC", 120],
    );
    assert.deepEqual([s.events[1]?.coalescedCount, s.events[1]?.body], [2, "R1R2"]);
    assert.equal(s.events[2]?.laneKey, "lane-2");

    const tools: LiveMessage[] = [];
    for (let i = 0; i < 450; i += 1) {
      tools.push(
        msg(
          {
            type: "tool_start",
            callId: `c-${i}`,
            name: "read_file",
            inputPreview: `file-${i}.ts`,
            sessionId: i % 2 === 0 ? "s1" : "s2",
            laneId: i % 2 === 0 ? "lane-1" : "lane-2",
          },
          1000 + i,
        ),
      );
    }
    s = reduceLiveBatch(s, tools, 1000);

    const w300 = selectEventRows(s);
    assert.deepEqual([w300.totalCount, w300.rows.length, w300.hiddenCount], [453, 300, 153]);
    assert.ok(w300.rows.at(-1)?.summary.includes("file-449.ts"));
    assert.ok((w300.rows[0]?.atMs ?? 0) < (w300.rows.at(-1)?.atMs ?? 0));
    assert.equal(selectEventRows(s, { visibleLimit: 600 }).hiddenCount, 0);

    const filt = selectEventRows(s, { laneFilter: "lane-2", search: "file-44", visibleLimit: 300 });
    assert.ok(
      filt.rows.length > 0 &&
        filt.rows.every((r) => r.laneKey === "lane-2" && r.summary.includes("file-44")),
    );
  });

  it("bounds maxTurns and maxEvents cleanly without leaking stale activeTurnBySession keys", () => {
    const msgs = Array.from({ length: 12 }, (_, i) =>
      msg(
        { type: "text_delta", delta: `turn-${i}`, sessionId: `s-${i}`, laneId: "lane-1" },
        100 + i,
      ),
    );
    const s = reduceLiveBatch(createInitialThreadState({ maxTurns: 5, maxEvents: 10 }), msgs, 100);
    assert.equal(s.turns.length, 5);
    assert.equal(s.turns[0]?.text, "turn-7");
    assert.equal(s.turns[4]?.text, "turn-11");
    assert.equal(Object.keys(s.activeTurnBySession).length, 5);
    assert.equal(s.activeTurnBySession["s-0"], undefined);
    assert.equal(s.events.length, 10);
  });

  it("sustains 1,000-delta burst throughput under 50ms (batch and sequential)", () => {
    const burst = Array.from({ length: 1000 }, (_, i) =>
      msg(
        {
          type: "text_delta",
          delta: "tok ",
          sessionId: "sb",
          role: "worker",
          laneId: "lane-1",
          attemptId: "ab",
        },
        10_000 + i,
      ),
    );
    reduceLiveBatch(createInitialThreadState(), burst.slice(0, 50), 10_000);

    const t0 = performance.now();
    const batch = reduceLiveBatch(createInitialThreadState(), burst, 10_000);
    const batchMs = performance.now() - t0;
    assert.ok(batchMs < 50, `reduceLiveBatch(1000) took ${batchMs.toFixed(2)}ms`);
    assert.equal(batch.turns[0]?.text.length, 4000);
    assert.equal(batch.events[0]?.coalescedCount, 1000);

    const t1 = performance.now();
    let seq = createInitialThreadState();
    for (const m of burst) seq = reduceLiveMessage(seq, m, 10_000);
    const seqMs = performance.now() - t1;
    assert.ok(seqMs < 50, `1000 sequential reduceLiveMessage took ${seqMs.toFixed(2)}ms`);
    assert.equal(seq.turns[0]?.text.length, 4000);
    assert.equal(seq.events[0]?.coalescedCount, 1000);
  });

  it("segments active turns chronologically across mid-turn milestones/steers and resolves pre-split tools in place", () => {
    const w = (data: Record<string, unknown>, at: number, sid = "s1") =>
      msg({ sessionId: sid, role: "worker", laneId: "lane-1", ...data }, at);
    const s = reduceLiveBatch(
      createInitialThreadState(),
      [
        w({ type: "text_delta", delta: "Checking kernel ", attemptId: "a1" }, 1000),
        w({ type: "tool_start", callId: "c-pre", name: "read_file", attemptId: "a1" }, 1010),
        w({ type: "tool_start", callId: "c-hanging", name: "bench", attemptId: "a1" }, 1015),
        msg(
          { type: "need.resolved", runId: "run_1", needId: "n-mid", resolution: "dismiss" },
          1020,
          "need",
        ),
        msg(
          { type: "run.status_changed", runId: "run_1", status: "running", reason: "resume" },
          1025,
          "status",
        ),
        msg(
          { laneId: "lane-1", data: "Try tiling", actor: "owner", delivery: "live" },
          1030,
          "terminal",
        ),
        w(
          {
            type: "tool_end",
            callId: "c-pre",
            name: "read_file",
            isError: false,
            outputPreview: "ok",
          },
          1040,
        ),
        w({ type: "tool_start", callId: "c-post", name: "edit_file" }, 1050),
        w({ type: "reasoning_delta", delta: "Applying tile 16" }, 1060),
        w(
          { type: "provider_wait", reason: "stream_retry", untilIso: "2026-12-04T01:38:00Z" },
          1070,
        ),
        w({ type: "turn_end", stopReason: "end_turn" }, 1080),
      ],
      1000,
    );

    const l1 = selectTurnsForLane(s, "lane-1");
    assert.deepEqual(
      l1.map((t) => t.kind),
      ["agent", "operator", "agent"],
    );
    for (let i = 1; i < l1.length; i += 1) {
      assert.ok((l1[i - 1]?.startedAtMs ?? 0) <= (l1[i]?.startedAtMs ?? 0));
    }
    const [seg1, steer, seg2] = l1;
    assert.ok(seg1 && steer?.kind === "operator" && seg2);
    assert.equal(seg1.status, "done");
    const preTools = seg1.steps.filter((st): st is ThreadToolCall => st.type === "tool");
    assert.deepEqual(
      preTools.map((t) => [t.id, t.done, t.output, t.durationMs, t.interrupted]),
      [
        ["c-pre", true, "ok", 30, undefined],
        ["c-hanging", true, undefined, 65, true],
      ],
    );
    assert.deepEqual(
      [seg2.startedAtMs, seg2.attemptId, seg2.status, seg2.stopReason],
      [1050, "a1", "done", "end_turn"],
    );
    assert.equal(
      seg2.steps.some((st) => st.type === "tool" && st.id === "c-pre"),
      false,
    );
    assert.ok(seg2.steps.some((st) => st.type === "tool" && st.id === "c-post" && st.interrupted));
    assert.ok(seg2.steps.some((st) => st.type === "reasoning" && st.text === "Applying tile 16"));
    assert.ok(seg2.notices.some((n) => n.kind === "provider_wait" && n.atMs === 1070));
    assert.ok(l1.indexOf(seg2) > l1.indexOf(steer));
    assert.ok(s.events.some((e) => e.kind === "need.resolved" && e.category === "needs"));
    assert.ok(s.events.some((e) => e.kind === "run.status_changed" && e.category === "control"));

    // Late tool_end after an operator steer continuation resolves in place without re-streaming seg1
    const sLate = reduceLiveBatch(
      createInitialThreadState(),
      [
        w({ type: "tool_start", callId: "c-late", name: "grep" }, 2000, "s2"),
        msg(
          { laneId: "lane-1", data: "Check grep hits", actor: "owner", delivery: "live" },
          2010,
          "terminal",
        ),
        w({ type: "reasoning_delta", delta: "Still thinking" }, 2020, "s2"),
        w(
          {
            type: "tool_end",
            callId: "c-late",
            name: "grep",
            isError: false,
            outputPreview: "3 hits",
          },
          2030,
          "s2",
        ),
      ],
      2000,
    );
    const l1Late = selectTurnsForLane(sLate, "lane-1");
    const lateTool = l1Late[0]?.steps[0] as ThreadToolCall | undefined;
    assert.equal(l1Late[0]?.status, "done");
    assert.deepEqual(
      [lateTool?.id, lateTool?.done, lateTool?.output, lateTool?.durationMs],
      ["c-late", true, "3 hits", 30],
    );
    assert.equal(l1Late[2]?.status, "streaming");
    assert.equal(
      l1Late[2]?.steps.some((st) => st.type === "tool"),
      false,
    );
  });

  it("deduplicates live and persisted DomainEvents via canonical sem:* keys in both arrival orders and suppresses usage/job turn leakage", () => {
    const usage = { calls: 1, tokensIn: 500, tokensOut: 120, costUsd: 0.01 };
    const ev = (
      seq: number,
      at: number,
      type: string,
      payload: Record<string, unknown>,
    ): PersistedEventListItem => ({
      seq,
      at,
      type,
      runId: "r1",
      payload,
    });
    const liveMsgs: LiveMessage[] = [
      msg(
        {
          type: "need.resolved",
          runId: "r1",
          needId: "n42",
          resolution: "dismiss",
          note: "Handled",
        },
        5005,
        "need",
      ),
      msg(
        {
          type: "usage.recorded",
          runId: "r1",
          attemptId: "a1",
          laneId: "lane-1",
          role: "worker",
          usage,
        },
        5015,
        "usage",
      ),
      msg(
        { type: "job.dispatched", runId: "r1", jobId: "j99", machineId: "m1", attemptId: "a1" },
        5025,
        "job",
      ),
      msg(
        { type: "job.finished", runId: "r1", jobId: "j99", machineId: "m1", outcome: "ok" },
        5035,
        "job",
      ),
      msg(
        { type: "run.status_changed", runId: "r1", status: "running", reason: "resume" },
        2003,
        "status",
      ),
    ];
    const persisted = [
      ev(10, 5000, "need.resolved", { needId: "n42", resolution: "dismiss", note: "Handled" }),
      ev(11, 5010, "usage.recorded", { attemptId: "a1", laneId: "lane-1", role: "worker", usage }),
      ev(12, 5020, "job.dispatched", { jobId: "j99", machineId: "m1", attemptId: "a1" }),
      ev(13, 5030, "job.finished", { jobId: "j99", machineId: "m1", outcome: "ok" }),
      ev(14, 1998, "run.status_changed", { status: "running", reason: "resume" }),
    ];

    for (const [label, state] of [
      [
        "live->persisted",
        seedPersistedEvents(
          reduceLiveBatch(createInitialThreadState(), liveMsgs, 5000),
          persisted,
          5000,
        ),
      ],
      [
        "persisted->live",
        reduceLiveBatch(
          seedPersistedEvents(createInitialThreadState(), persisted, 5000),
          liveMsgs,
          5000,
        ),
      ],
    ] as const) {
      assert.equal(
        state.turns.length,
        0,
        `${label}: run-wide need/status/usage/job events must stay strictly out of Agent turns`,
      );
      const resolvedEvents = state.events.filter((e) => e.kind === "need.resolved");
      assert.equal(
        resolvedEvents.length,
        1,
        `${label}: expected 1 deduplicated need.resolved event`,
      );
      assert.equal(resolvedEvents[0]?.tone, "good");
      assert.equal(resolvedEvents[0]?.category, "needs");
      assert.match(resolvedEvents[0]?.summary ?? "", /Need resolved \(dismiss\): Handled/);
      assert.ok(resolvedEvents[0]?.body?.includes("n42"), `${label}: event must keep body`);
      assert.equal(state.events.length, 5, `${label}: expected 5 deduplicated event rows`);
    }
  });

  it("maintains strict chronological order across applySnapshot and seedPersistedEvents in both orders", () => {
    const ev = (
      seq: number,
      at: number,
      type: string,
      payload: Record<string, unknown>,
    ): PersistedEventListItem => ({
      seq,
      at,
      type,
      runId: "r1",
      payload,
    });
    const persisted = [
      ev(1, 920, "run.status_changed", { status: "running", reason: "start" }),
      ev(2, 1000, "attempt.submitted", {
        attemptId: "a1",
        laneId: "lane-1",
        commitRef: "abc123",
        summary: "Terse a1",
      }),
      ev(3, 1500, "need.opened", { needId: "n1", kind: "approval", summary: "Approve?" }),
      ev(4, 2500, "attempt.promoted", { attemptId: "a1", commitRef: "abc123", metricDelta: 0.12 }),
      ev(5, 3500, "need.resolved", { needId: "n1", resolution: "approve" }),
    ];
    const snap = (seq: number, at: number, data: Record<string, unknown>): LiveMessage => ({
      seq,
      subject: subj("harness"),
      at,
      data: { role: "worker", laneId: "lane-1", ...data },
    });
    const snapshot = [
      snap(101, 900, { type: "text_delta", delta: "First ", sessionId: "sa1", attemptId: "a1" }),
      snap(102, 950, { type: "text_delta", delta: "part", sessionId: "sa1", attemptId: "a1" }),
      snap(103, 980, {
        type: "turn_end",
        stopReason: "end_turn",
        sessionId: "sa1",
        attemptId: "a1",
      }),
      snap(104, 3000, {
        type: "text_delta",
        delta: "Before need ",
        sessionId: "sa2",
        attemptId: "a2",
      }),
      snap(105, 4000, {
        type: "text_delta",
        delta: "After need",
        sessionId: "sa2",
        attemptId: "a2",
      }),
    ];

    const snapFirst = seedPersistedEvents(
      applySnapshot(createInitialThreadState(), { entries: snapshot }, 4000),
      persisted,
      4000,
    );
    const persistedFirst = applySnapshot(
      seedPersistedEvents(createInitialThreadState(), persisted, 4000),
      { entries: snapshot },
      4000,
    );
    for (const [label, state] of [
      ["snapshot->persisted", snapFirst],
      ["persisted->snapshot", persistedFirst],
    ] as const) {
      for (let i = 1; i < state.turns.length; i += 1) {
        assert.ok(
          (state.turns[i - 1]?.startedAtMs ?? 0) <= (state.turns[i]?.startedAtMs ?? 0),
          `${label}: turns[${i}]`,
        );
      }
      for (let i = 1; i < state.events.length; i += 1) {
        assert.ok(
          (state.events[i - 1]?.atMs ?? 0) <= (state.events[i]?.atMs ?? 0),
          `${label}: events[${i}]`,
        );
      }
      assert.ok(
        selectTurnsForLane(state, "lane-1").some(
          (t) => t.kind === "agent" && t.attemptId === "a1" && t.source === "live",
        ),
      );
    }
    // Because need.resolved no longer enters Agent turns, sa2 stays unshattered as one streaming turn!
    const a2Segs = selectTurnsForLane(persistedFirst, "lane-1").filter(
      (t) => t.kind === "agent" && t.attemptId === "a2",
    );
    assert.deepEqual(
      a2Segs.map((t) => [t.startedAtMs, t.text]),
      [[3000, "Before need After need"]],
    );
  });

  it("formats live runner .job stdout/stderr and [prepare_runtime] chunks cleanly instead of notify_live (job)", () => {
    const s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg(
          {
            jobId: "job:run_1:eb_2_abc123",
            stream: "stdout",
            data: "[step:build] Compiling CUDA sm_70 kernels\nLinking tensorfold-native\n",
          },
          5000,
          "job",
        ),
        msg(
          {
            jobId: "job:run_1:eb_2_abc123",
            stream: "stderr",
            data: "warning: unused variable\n",
          },
          5010,
          "job",
        ),
        msg(
          {
            jobId: "job:run_1:eb_2_abc123",
            stream: "stdout",
            data: "   \n",
          },
          5020,
          "job",
        ),
        msg(
          {
            jobId: "job:run_1:eb_2_abc123",
            stream: "stdout",
            data: "[prepare_runtime] stage=ready tag=localhost/thermite-rt:1234",
          },
          5030,
          "job",
        ),
      ],
      5000,
    );
    const rows = selectEventRows(s).rows;
    assert.equal(rows.length, 3);
    assert.equal(rows[0]?.summary, "[step:build] Compiling CUDA sm_70 kernels (+1 lines)");
    assert.equal(rows[0]?.kind, "job.output");
    assert.equal(rows[1]?.summary, "warning: unused variable");
    assert.equal(rows[1]?.tone, "needs");
    assert.equal(rows[2]?.kind, "prepare_runtime");
    assert.equal(rows[2]?.category, "jobs");
    assert.equal(
      rows.some((r) => r.summary.includes("notify_live")),
      false,
    );
    assert.equal(s.turns.length, 0);
  });

  it("enforces strict Agent-only allowlist: 150 .job stderr chunks + kb/prepare/need/control events never enter turns, evict, or shatter active agent turns", () => {
    const msgs: LiveMessage[] = [
      msg(
        {
          type: "reasoning_delta",
          delta: "Planning kernel optimization ",
          sessionId: "s-live",
          role: "worker",
          laneId: "lane-1",
          attemptId: "a-live",
        },
        1000,
      ),
      msg(
        {
          type: "text_delta",
          delta: "Part 1 ",
          sessionId: "s-live",
          role: "worker",
          laneId: "lane-1",
          attemptId: "a-live",
        },
        1010,
      ),
    ];
    for (let i = 0; i < 150; i += 1) {
      msgs.push(
        msg(
          {
            jobId: "job:run_1:eval_1",
            machineId: "gpu-node-01",
            stream: "stderr",
            data: `ptxas info : register line ${i}\n`,
          },
          1020 + i,
          "job",
        ),
      );
    }
    msgs.push(
      msg(
        { type: "kb.index_requested", itemId: 7, collectionId: "notes", title: "Kernel notes" },
        1300,
        "kb",
      ),
      msg(
        {
          type: "run.runtime_prepare_updated",
          status: "failed",
          stage: "prepare_artifacts",
          machineId: "gpu-node-01",
          detail: "HTTP 502",
        },
        1310,
        "status",
      ),
      msg({ type: "notify_live", status: "paused", summary: "Noise" }, 1320, "run"),
      msg({ type: "baseline_drift_warning", summary: "Baseline drifted" }, 1330, "control"),
      msg(
        { type: "need.opened", needId: "n-1", kind: "custom", summary: "Need input" },
        1340,
        "need",
      ),
      msg(
        { type: "control.blocked", reason: "artifact_sync_failed", summary: "Sync failed" },
        1350,
        "control",
      ),
      msg({ type: "machine.wall_checked", machineId: "gpu-node-01", ok: true }, 1360, "machine"),
      // Unattributed verdict without laneId or known attemptLane must stay out of state.turns
      msg(
        { type: "attempt.judged", attemptId: "orphan-att", verdict: { outcome: "pass" } },
        1370,
        "judge",
      ),
      // Continuation delta on active agent turn must stay in the SAME unshattered turn!
      msg(
        {
          type: "text_delta",
          delta: "Part 2.",
          sessionId: "s-live",
          role: "worker",
          laneId: "lane-1",
          attemptId: "a-live",
        },
        1400,
      ),
    );

    const s = reduceLiveBatch(createInitialThreadState(), msgs, 1000);
    const l1 = selectTurnsForLane(s, "lane-1");
    assert.equal(s.turns.length, 1, "only the real agent turn should enter state.turns");
    assert.equal(l1.length, 1, "active agent turn must not be evicted or shattered");
    assert.equal(l1[0]?.text, "Part 1 Part 2.");
    assert.equal(l1[0]?.status, "streaming");
    assert.equal(s.activeTurnBySession["s-live"], l1[0]?.id);

    // Consecutive 150 .job stderr chunks coalesce into 1 expandable Jobs event row
    const jobsOnly = selectEventRows(s, { category: "jobs" });
    assert.equal(jobsOnly.rows.length, 1);
    assert.equal(jobsOnly.rows[0]?.coalescedCount, 150);
    assert.equal(jobsOnly.rows[0]?.stream, "stderr");
    assert.equal(jobsOnly.rows[0]?.jobId, "job:run_1:eval_1");
    assert.match(jobsOnly.rows[0]?.summary ?? "", /ptxas info : register line 0 \(\+149 lines\)/);
    assert.ok(jobsOnly.rows[0]?.body?.includes("register line 0"));

    // Event categories & counts are accurate
    const counts = selectEventCategoryCounts(s);
    assert.equal(counts.jobs, 1);
    assert.equal(counts.kb, 1);
    assert.equal(counts.needs, 1);
    assert.equal(counts.machines, 1);
    assert.equal(counts.control, 4); // runtime_prepare_updated, notify_live, baseline_drift_warning, control.blocked
    assert.ok(counts.agent >= 4); // reasoning_delta, text_delta (2), orphan attempt.judged
    assert.equal(
      counts.all,
      counts.agent + counts.jobs + counts.control + counts.kb + counts.needs + counts.machines,
    );
    assert.equal(selectEventRows(s, { category: "kb" }).rows[0]?.kind, "kb.index_requested");
    assert.equal(selectEventRows(s, { category: "needs" }).rows[0]?.kind, "need.opened");
    assert.equal(
      selectEventRows(s, { category: "machines" }).rows[0]?.kind,
      "machine.wall_checked",
    );
    assert.equal(classifyEventCategory("run.runtime_prepare_updated"), "control");
  });

  it("preserves persisted advisor.completed full findings alongside live summary (MED-04) and isolates bootstrap turns (MED-03)", () => {
    let s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg(
          {
            type: "text_delta",
            delta: "Inspecting repo...",
            sessionId: "boot-r1-1",
            role: "advisor",
          },
          1000,
          "bootstrap.harness",
        ),
        msg(
          { type: "advisor.completed", role: "teacher", targetId: "a1", directiveCount: 1 },
          2000,
          "advisor",
        ),
      ],
      1000,
    );
    // Bootstrap harness turn stays isolated from advisor and agent lanes
    assert.equal(selectTurnsForLane(s, "bootstrap").length, 1);
    assert.equal(selectTurnsForLane(s, "bootstrap")[0]?.text, "Inspecting repo...");
    assert.equal(
      selectTurnsForLane(s, "teacher").some((t) => t.text.includes("Inspecting repo")),
      false,
    );
    assert.equal(selectTurnsForLane(s, "agent").length, 0);

    // Persisted full advisor.completed must NOT be suppressed by prior live summary
    s = seedPersistedEvents(
      s,
      [
        {
          seq: 20,
          at: 2050,
          type: "advisor.completed",
          runId: "r1",
          payload: {
            role: "teacher",
            targetId: "a1",
            finding: { kind: "insight", summary: "Bank conflict on tile K=32" },
            directives: [{ kind: "focus", instruction: "Pad shared memory stride by +8" }],
          },
        },
      ],
      2050,
    );
    const teacherTurns = selectTurnsForLane(s, "teacher");
    assert.ok(
      teacherTurns.some((t) => t.text.includes("Bank conflict on tile K=32")),
      "persisted full advisor finding must not be suppressed by live summary",
    );
    assert.ok(teacherTurns.some((t) => t.text.includes("Pad shared memory stride by +8")));
  });

  it("tracks active runner job evaluation accurately via selectActiveRunnerJob", () => {
    let s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg(
          {
            type: "job.dispatched",
            jobId: "job-eval-1",
            machineId: "gpu-node-01",
            attemptId: "a2",
            laneId: "lane-1",
          },
          3000,
          "job",
        ),
      ],
      3000,
    );
    const active = selectActiveRunnerJob(s, "lane-1");
    assert.ok(active);
    assert.equal(active.jobId, "job-eval-1");
    assert.equal(active.laneKey, "lane-1");

    s = reduceLiveMessage(
      s,
      msg(
        { type: "job.finished", jobId: "job-eval-1", machineId: "gpu-node-01", outcome: "ok" },
        4000,
        "job",
      ),
      4000,
    );
    assert.equal(selectActiveRunnerJob(s, "lane-1"), null);
  });

  it("identifies state-mutating live events via shouldTriggerRunRefresh (HIGH-04)", async () => {
    const mod = (await import("../src/app/agentThreadReducer.ts")) as Record<string, unknown>;
    const shouldTriggerRunRefresh = mod.shouldTriggerRunRefresh as
      | ((ev: { kind?: string; subject?: string; data?: unknown }) => boolean)
      | undefined;
    assert.equal(
      typeof shouldTriggerRunRefresh,
      "function",
      "shouldTriggerRunRefresh must be exported",
    );

    for (const kind of [
      "attempt.submitted",
      "attempt.judged",
      "attempt.promoted",
      "attempt.invalidated",
      "attempt.rejudge_requested",
      "attempt.aborted",
      "need.opened",
      "need.resolved",
      "run.status_changed",
      "run.campaign_updated",
      "run.config_updated",
      "advisor.completed",
      "advisor.failed",
      "research.round_recorded",
      "control.blocked",
    ]) {
      assert.equal(
        shouldTriggerRunRefresh?.({ kind, subject: "t.live.r1.event" }),
        true,
        `expected refresh for ${kind}`,
      );
    }

    // Raw LiveMessage shape
    assert.equal(
      shouldTriggerRunRefresh?.({
        subject: "t.live.r1.advisor",
        data: { type: "advisor.completed", role: "teacher" },
      }),
      true,
    );

    // Non-mutating / noisy streams must NOT trigger refresh
    assert.equal(
      shouldTriggerRunRefresh?.({ kind: "text_delta", subject: "t.live.r1.lane-1" }),
      false,
    );
    assert.equal(
      shouldTriggerRunRefresh?.({
        subject: "t.live.r1.job",
        data: { type: "job.stderr", line: "compiling..." },
      }),
      false,
    );
    assert.equal(
      shouldTriggerRunRefresh?.({ kind: "attempt.promoted", subject: "domain.attempt.promoted" }),
      false,
      "persisted replay events must not re-trigger live refresh",
    );
  });

  it("isolates multi-lane Research turns & research.round_recorded by hypothesisId (MED-06)", () => {
    const s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg(
          {
            type: "text_delta",
            delta: "Investigating warp divergence...",
            laneId: "hyp-2",
            role: "research",
            sessionId: "sess-hyp-2",
          },
          1000,
          "hyp-2",
        ),
        msg(
          {
            type: "text_delta",
            delta: "Investigating shared memory bank conflicts...",
            laneId: "hyp-1",
            role: "research",
            sessionId: "sess-hyp-1",
          },
          1010,
          "hyp-1",
        ),
        msg(
          {
            type: "research.round_recorded",
            hypothesisId: "hyp-1",
            round: 1,
            decision: "support",
            certainty: "high",
            settled: true,
            summary: "Confirmed via benchmark trace",
          },
          1050,
          "research",
        ),
        msg(
          {
            type: "research.round_recorded",
            hypothesisId: "hyp-10",
            round: 2,
            decision: "inconclusive",
            certainty: "medium",
            summary: "Needs additional citation",
          },
          1060,
          "research",
        ),
        msg(
          {
            type: "text_delta",
            delta: "Synthesizing all verified quotes...",
            laneId: "synthesis",
            role: "research",
            sessionId: "sess-synth",
          },
          1100,
          "synthesis",
        ),
      ],
      1000,
    );

    const lanes = selectLanes(s);
    assert.deepEqual(
      lanes.map((l) => l.id),
      ["hyp-1", "hyp-2", "hyp-10", "synthesis"],
    );
    assert.equal(lanes.find((l) => l.id === "synthesis")?.label, "Synthesis");
    assert.equal(lanes.find((l) => l.id === "hyp-10")?.role, "research");

    const hyp1Turns = selectTurnsForLane(s, "hyp-1");
    assert.ok(hyp1Turns.some((t) => t.text.includes("shared memory bank conflicts")));
    assert.ok(hyp1Turns.some((t) => t.text.includes("Confirmed via benchmark trace")));
    assert.equal(
      selectTurnsForLane(s, "hyp-2").some((t) => t.text.includes("Confirmed via benchmark trace")),
      false,
      "hyp-1 round milestone must not leak into hyp-2",
    );
  });

  it("handles all 11 P1 domain events (ideas, frontier, directives, teacher) in refresh set & persisted replay without shattering turns", () => {
    const p1Kinds = [
      "idea.enqueued",
      "idea.updated",
      "idea.claimed",
      "idea.renewed",
      "idea.released",
      "idea.completed",
      "idea.dismissed",
      "run.frontier_updated",
      "run.directive_added",
      "teacher.triggered",
      "teacher.timed_out",
    ] as const;

    for (const kind of p1Kinds) {
      assert.equal(
        RUN_REFRESH_EVENT_KINDS.has(kind),
        true,
        `RUN_REFRESH_EVENT_KINDS missing ${kind}`,
      );
      assert.equal(
        shouldTriggerRunRefresh({ kind, subject: `runs.r1.live.control` }),
        true,
        `shouldTriggerRunRefresh false for ${kind}`,
      );
      assert.equal(
        shouldTriggerRunRefresh({ kind, subject: `domain.${kind}` }),
        false,
        `persisted domain.${kind} should not trigger live refresh`,
      );
    }

    // Start an active streaming worker turn so we prove P1 control/queue events never shatter it
    let s = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg(
          {
            type: "text_delta",
            delta: "Working on kernel...",
            sessionId: "w1",
            role: "worker",
            laneId: "lane-1",
          },
          1000,
        ),
      ],
      1000,
    );

    const p1Events: PersistedEventListItem[] = [
      {
        seq: 101,
        at: 1100,
        type: "idea.enqueued",
        runId: "r1",
        payload: {
          ideaId: "idea_1",
          title: "Fuse Softmax epilogue",
          priority: "urgent",
          provenance: { producer: "teacher" },
        },
      },
      {
        seq: 102,
        at: 1120,
        type: "idea.updated",
        runId: "r1",
        payload: { ideaId: "idea_1", priority: "high", title: "Fuse Softmax epilogue" },
      },
      {
        seq: 103,
        at: 1140,
        type: "idea.claimed",
        runId: "r1",
        payload: { ideaId: "idea_1", laneId: "lane-1" },
      },
      {
        seq: 104,
        at: 1160,
        type: "idea.renewed",
        runId: "r1",
        payload: { ideaId: "idea_1", laneId: "lane-1", claimToken: 1 },
      },
      {
        seq: 105,
        at: 1180,
        type: "idea.released",
        runId: "r1",
        payload: { ideaId: "idea_1", reason: "worker preempted" },
      },
      {
        seq: 106,
        at: 1200,
        type: "idea.completed",
        runId: "r1",
        payload: { ideaId: "idea_1", attemptId: "att_9", outcome: "pass" },
      },
      {
        seq: 107,
        at: 1220,
        type: "idea.dismissed",
        runId: "r1",
        payload: { ideaId: "idea_2", reason: "duplicate approach" },
      },
      {
        seq: 108,
        at: 1240,
        type: "run.frontier_updated",
        runId: "r1",
        payload: { attemptId: "att_9", reason: "manual pin" },
      },
      {
        seq: 109,
        at: 1260,
        type: "run.directive_added",
        runId: "r1",
        payload: {
          directive: {
            id: "dir_9",
            kind: "focus",
            instruction: "Keep smem <= 48 KiB",
            scope: "run",
          },
        },
      },
      {
        seq: 110,
        at: 1280,
        type: "teacher.triggered",
        runId: "r1",
        payload: { token: "tch_1", reason: "goal_stalled", targetId: "att_9" },
      },
      {
        seq: 111,
        at: 1300,
        type: "teacher.timed_out",
        runId: "r1",
        payload: { token: "tch_1", reason: "deadline exceeded" },
      },
    ];

    s = seedPersistedEvents(s, p1Events, 1300);
    // Re-seeding identical events is idempotent
    const countAfterFirst = s.events.length;
    s = seedPersistedEvents(s, p1Events, 1300);
    assert.equal(s.events.length, countAfterFirst);

    for (const kind of p1Kinds) {
      assert.ok(
        s.events.some((e) => e.kind === kind),
        `expected seeded EventRow for ${kind}`,
      );
    }

    // Active worker turn remains intact (never shattered by P1 events)
    const lane1Turns = selectTurnsForLane(s, "lane-1");
    assert.equal(lane1Turns.length, 1);
    assert.equal(lane1Turns[0]?.text, "Working on kernel...");
    assert.equal(lane1Turns[0]?.status, "streaming");

    // Historical strategist live messages fold into advisor lane, and planner folds into control (never creating a dead planner lane)
    const legacy = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg(
          { type: "text_delta", delta: "Legacy advice", sessionId: "leg1", role: "strategist" },
          2000,
        ),
        msg({ type: "text_delta", delta: "Legacy plan", sessionId: "leg2", role: "planner" }, 2010),
      ],
      2000,
    );
    const legacyLaneIds = selectLanes(legacy).map((l) => l.id);
    assert.equal(legacyLaneIds.includes("planner"), false);
    assert.equal(legacyLaneIds.includes("strategist"), false);
    assert.equal(legacyLaneIds.includes("advisor"), true);
  });

  it("keeps teacher, reviewer, auditor, combiner, and bootstrap on their real role lanes while retaining legacy advisor fallback", () => {
    let s = createInitialThreadState();
    s = reduceLiveBatch(
      s,
      [
        msg(
          {
            type: "text_delta",
            delta: "Mentoring workers...",
            sessionId: "s-t",
            role: "teacher",
            laneId: "teacher",
          },
          100,
          "harness",
        ),
        msg(
          {
            type: "turn_end",
            stopReason: "end_turn",
            sessionId: "s-t",
            role: "teacher",
            laneId: "teacher",
          },
          105,
          "harness",
        ),
        msg(
          {
            type: "text_delta",
            delta: "Grading research answer...",
            sessionId: "s-r",
            role: "reviewer",
            laneId: "reviewer",
          },
          110,
          "harness",
        ),
        msg(
          {
            type: "turn_end",
            stopReason: "end_turn",
            sessionId: "s-r",
            role: "reviewer",
            laneId: "reviewer",
          },
          115,
          "harness",
        ),
        msg(
          {
            type: "text_delta",
            delta: "Auditing promotion diff...",
            sessionId: "s-a",
            role: "auditor",
            laneId: "auditor",
          },
          120,
          "harness",
        ),
        msg(
          {
            type: "turn_end",
            stopReason: "end_turn",
            sessionId: "s-a",
            role: "auditor",
            laneId: "auditor",
          },
          125,
          "harness",
        ),
        msg(
          {
            type: "text_delta",
            delta: "Merging directives...",
            sessionId: "s-c",
            role: "combiner",
            laneId: "combiner",
          },
          130,
          "harness",
        ),
        msg(
          {
            type: "turn_end",
            stopReason: "end_turn",
            sessionId: "s-c",
            role: "combiner",
            laneId: "combiner",
          },
          135,
          "harness",
        ),
        msg(
          {
            type: "text_delta",
            delta: "Inspecting repository...",
            sessionId: "boot-r1-1",
            role: "bootstrap",
            laneId: "bootstrap",
          },
          140,
          "harness",
        ),
        msg(
          {
            type: "turn_end",
            stopReason: "end_turn",
            sessionId: "boot-r1-1",
            role: "bootstrap",
            laneId: "bootstrap",
          },
          145,
          "harness",
        ),
        msg({ type: "advisor.started", role: "auditor", targetId: "att-7" }, 150, "control"),
      ],
      160,
    );

    s = seedPersistedEvents(s, [
      {
        seq: 10,
        at: 200,
        type: "advisor.completed",
        payload: {
          role: "teacher",
          directives: [{ kind: "focus", instruction: "Wire native ITL timing" }],
        },
      },
      {
        seq: 11,
        at: 210,
        type: "advisor.completed",
        payload: {
          role: "auditor",
          targetId: "att-7",
          finding: { kind: "clean", summary: "Diff is clean" },
        },
      },
      {
        seq: 12,
        at: 220,
        type: "teacher.triggered",
        payload: { reason: "periodic" },
      },
      {
        seq: 13,
        at: 230,
        type: "research.grade_updated",
        payload: { questionId: "q1", grade: "solid", rationale: "Verified" },
      },
      // Legacy persisted advisor event must still render cleanly under "advisor"
      {
        seq: 14,
        at: 240,
        type: "advisor.completed",
        payload: {
          role: "advisor",
          finding: { kind: "note", summary: "Historical advisor finding" },
        },
      },
    ]);

    const lanes = selectLanes(s);
    assert.deepEqual(
      lanes.map((l) => `${l.id}:${l.label}`),
      [
        "teacher:Teacher",
        "reviewer:Reviewer",
        "auditor:Auditor",
        "combiner:Combiner",
        "advisor:Advisor",
        "bootstrap:Bootstrap",
      ],
    );
    const teacherTurns = selectTurnsForLane(s, "teacher");
    assert.equal(
      teacherTurns.length,
      1,
      "teacher live turn and advisor.completed merge into 1 turn",
    );
    assert.ok(teacherTurns[0]?.text.includes("Mentoring workers..."));
    assert.ok(
      teacherTurns[0]?.advisorOutcome?.directives.some((d) =>
        d.instruction.includes("Wire native ITL timing"),
      ),
    );
    const auditorTurns = selectTurnsForLane(s, "auditor");
    assert.equal(
      auditorTurns.length,
      1,
      "auditor live turn and advisor.completed merge into 1 turn",
    );
    assert.ok(auditorTurns[0]?.text.includes("Auditing promotion diff..."));
    assert.equal(auditorTurns[0]?.advisorOutcome?.findingSummary, "Diff is clean");
    assert.ok(
      selectTurnsForLane(s, "reviewer").some((t) => t.text.includes("Grading research answer")),
    );
    assert.ok(selectTurnsForLane(s, "combiner").some((t) => t.text.includes("Merging directives")));
    assert.ok(
      selectTurnsForLane(s, "advisor").some((t) => t.text.includes("Historical advisor finding")),
    );

    const teacherEvents = selectEventRows(s, { laneFilter: "teacher" }).rows;
    assert.ok(teacherEvents.some((e) => e.kind === "teacher.triggered"));
    const reviewerEvents = selectEventRows(s, { laneFilter: "reviewer" }).rows;
    assert.ok(reviewerEvents.some((e) => e.kind === "research.grade_updated"));
    const auditorEvents = selectEventRows(s, { laneFilter: "auditor" }).rows;
    assert.ok(
      auditorEvents.some(
        (e) => e.kind === "advisor.started" && e.summary.startsWith("Auditor started"),
      ),
    );
  });

  it("handles run.archived_changed in refresh set and persisted event stream", () => {
    assert.equal(RUN_REFRESH_EVENT_KINDS.has("run.archived_changed"), true);
    assert.equal(
      shouldTriggerRunRefresh(
        msg({ type: "run.archived_changed", archived: true }, 100, "control"),
      ),
      true,
    );
    const s = seedPersistedEvents(createInitialThreadState(), [
      {
        seq: 1,
        at: 100,
        type: "run.archived_changed",
        payload: { archived: true },
      },
      {
        seq: 2,
        at: 200,
        type: "run.archived_changed",
        payload: { archived: false },
      },
    ]);
    assert.ok(
      s.events.some((e) => e.kind === "run.archived_changed" && /archived/i.test(e.summary)),
    );
    assert.ok(
      s.events.some((e) => e.kind === "run.archived_changed" && /unarchived/i.test(e.summary)),
    );
  });

  it("aggregates serverCompletionMs into serverTpsSum/serverTpsCount while excluding untimed calls", () => {
    const s = reduceLiveBatch(createInitialThreadState(), [
      msg(
        {
          type: "model_usage",
          sessionId: "s-speed",
          laneId: "lane-1",
          usage: {
            calls: 1,
            tokensIn: 500,
            tokensOut: 400,
            serverCompletionMs: 200,
            modelId: "fast-model",
          },
        },
        1000,
      ),
      msg(
        {
          type: "model_usage",
          sessionId: "s-speed",
          laneId: "lane-1",
          usage: {
            calls: 1,
            tokensIn: 600,
            tokensOut: 300,
            modelId: "fast-model",
          },
        },
        1200,
      ),
      msg(
        {
          type: "model_usage",
          sessionId: "s-speed",
          laneId: "lane-1",
          usage: {
            calls: 1,
            tokensIn: 700,
            tokensOut: 600,
            serverCompletionMs: 400,
            modelId: "fast-model",
          },
        },
        1400,
      ),
    ]);
    const turn = s.turns.find((t) => t.sessionId === "s-speed");
    assert.ok(turn?.usage);
    assert.equal(turn.usage.calls, 3);
    assert.equal(turn.usage.outputTokens, 1300);
    assert.equal(turn.usage.serverTpsCount, 2);
    assert.equal(turn.usage.serverCompletionMs, 600);
    // Call 1: 400 / 0.2s = 2000 tok/s; Call 3: 600 / 0.4s = 1500 tok/s -> mean = 1750 tok/s
    assert.equal(
      Math.round((turn.usage.serverTpsSum ?? 0) / (turn.usage.serverTpsCount ?? 1)),
      1750,
    );
  });

  it("REQ-127: rehydrateAgentTraceLogs reconstructs structured meta turns (tools, durations, errors, multiline output, reasoning, usage, notices)", () => {
    const entries: TraceLogEntry[] = [
      // Deliberately passed out-of-order (descending, matching logs.query order: 'desc')
      {
        id: "c:8",
        atMs: 5000,
        seq: 8,
        source: "agent_trace",
        laneId: "teacher",
        message: "[teacher] turn_end stop=end_turn",
        meta: {
          role: "teacher",
          sessionId: "run_1-teacher-1-abc-1",
          evType: "turn_end",
          stopReason: "end_turn",
        },
      },
      {
        id: "c:7",
        atMs: 4800,
        seq: 7,
        source: "agent_trace",
        level: "debug",
        laneId: "teacher",
        message: "[teacher] model_usage 12400 in / 420 out (claude-sonnet-4)",
        meta: {
          role: "teacher",
          sessionId: "run_1-teacher-1-abc-1",
          evType: "model_usage",
          modelId: "claude-sonnet-4",
          effort: "medium",
          tokensIn: 12400,
          tokensOut: 420,
          cacheReadTokens: 8000,
          cacheWriteTokens: 1200,
          costUsd: 0.042,
          serverCompletionMs: 2100,
        },
      },
      {
        id: "c:6",
        atMs: 4600,
        seq: 6,
        source: "agent_trace",
        laneId: "teacher",
        message: "Second line of Teacher summary.",
        meta: { role: "teacher", sessionId: "run_1-teacher-1-abc-1", evType: "text" },
      },
      {
        id: "c:5",
        atMs: 4500,
        seq: 5,
        source: "agent_trace",
        laneId: "teacher",
        message: "[teacher:text] Inspected kernel WIP diff.",
        meta: { role: "teacher", sessionId: "run_1-teacher-1-abc-1", evType: "text" },
      },
      {
        id: "c:4",
        atMs: 4300,
        seq: 4,
        source: "agent_trace",
        level: "error",
        laneId: "teacher",
        message: "[teacher] tool_end read_wip_diff (error) missing ref",
        meta: {
          role: "teacher",
          sessionId: "run_1-teacher-1-abc-1",
          evType: "tool_end",
          callId: "call-2",
          toolName: "read_wip_diff",
          isError: true,
          durationMs: 18,
        },
      },
      {
        id: "c:3b",
        atMs: 4200,
        seq: 3,
        source: "agent_trace",
        laneId: "teacher",
        message: "+return fast_path();",
        meta: {
          role: "teacher",
          sessionId: "run_1-teacher-1-abc-1",
          evType: "tool_end",
          callId: "call-1",
          toolName: "read_file",
          isError: false,
          durationMs: 45,
        },
      },
      {
        id: "c:3a",
        atMs: 4150,
        seq: 2,
        source: "agent_trace",
        laneId: "teacher",
        message: "[teacher] tool_end read_file int main() {",
        meta: {
          role: "teacher",
          sessionId: "run_1-teacher-1-abc-1",
          evType: "tool_end",
          callId: "call-1",
          toolName: "read_file",
          isError: false,
          durationMs: 45,
        },
      },
      {
        id: "c:2",
        atMs: 4100,
        seq: 1,
        source: "agent_trace",
        laneId: "teacher",
        message: '[teacher] tool_start read_file {"path":"src/kernel.c"}',
        meta: {
          role: "teacher",
          sessionId: "run_1-teacher-1-abc-1",
          evType: "tool_start",
          callId: "call-1",
          toolName: "read_file",
        },
      },
      {
        id: "c:1",
        atMs: 4000,
        seq: 0,
        source: "agent_trace",
        laneId: "teacher",
        message: "[teacher:reasoning] Checking active lane diff first.",
        meta: { role: "teacher", sessionId: "run_1-teacher-1-abc-1", evType: "reasoning" },
      },
      // Non-agent_trace entry must be ignored
      {
        id: "c:99",
        atMs: 4050,
        seq: 99,
        source: "attempt_log",
        laneId: "teacher",
        message: "build stdout noise",
      },
    ];

    const turns = rehydrateAgentTraceLogs(entries, "teacher");
    assert.equal(turns.length, 1);
    const turn = turns[0];
    assert.ok(turn);
    assert.equal(turn.source, "trace");
    assert.equal(turn.sessionId, "run_1-teacher-1-abc-1");
    assert.equal(turn.status, "done");
    assert.equal(turn.stopReason, "end_turn");
    assert.equal(turn.startedAtMs, 4000);
    assert.equal(turn.endedAtMs, 5000);
    assert.equal(turn.text, "Inspected kernel WIP diff.\nSecond line of Teacher summary.");
    assert.equal(turn.steps.length, 3);
    assert.deepEqual(turn.steps[0], {
      type: "reasoning",
      text: "Checking active lane diff first.",
    });
    const tool1 = turn.steps[1] as ThreadToolCall;
    assert.equal(tool1.id, "call-1");
    assert.equal(tool1.name, "read_file");
    assert.equal(tool1.inputPreview, '{"path":"src/kernel.c"}');
    assert.equal(tool1.output, "int main() {\n+return fast_path();");
    assert.equal(tool1.durationMs, 45);
    assert.equal(tool1.error, false);
    assert.equal(tool1.done, true);
    const tool2 = turn.steps[2] as ThreadToolCall;
    assert.equal(tool2.id, "call-2");
    assert.equal(tool2.name, "read_wip_diff");
    assert.equal(tool2.error, true);
    assert.equal(tool2.durationMs, 18);
    assert.equal(turn.usage?.inputTokens, 12400);
    assert.equal(turn.usage?.outputTokens, 420);
    assert.equal(turn.usage?.cacheReadTokens, 8000);
    assert.equal(turn.usage?.modelId, "claude-sonnet-4");
    assert.equal(turn.usage?.serverCompletionMs, 2100);
  });

  it("REQ-127: rehydrateAgentTraceLogs parses legacy flat-line agent_trace and splits colliding sessionIds at turn_end", () => {
    const legacySid = "run_old-teacher-1-2";
    const entries: TraceLogEntry[] = [
      // Round 1 (no meta.evType, colliding legacy sessionId)
      {
        atMs: 10_000,
        seq: 1,
        message: '[teacher] tool_start search_files {"pattern":"tile_k"}',
        meta: { role: "teacher", sessionId: legacySid },
      },
      {
        atMs: 10_120,
        seq: 2,
        message: "[teacher] tool_end search_files src/gemm.cu:42",
        meta: { role: "teacher", sessionId: legacySid },
      },
      {
        atMs: 10_125,
        seq: 3,
        message: "src/gemm.cu:88",
        meta: { role: "teacher", sessionId: legacySid },
      },
      {
        atMs: 10_200,
        seq: 4,
        message: "[teacher:text] Round 1 summary line 1",
        meta: { role: "teacher", sessionId: legacySid },
      },
      {
        atMs: 10_205,
        seq: 5,
        message: "Round 1 summary line 2",
        meta: { role: "teacher", sessionId: legacySid },
      },
      {
        atMs: 10_300,
        seq: 6,
        message: "[teacher] turn_end stop=end_turn",
        meta: { role: "teacher", sessionId: legacySid },
      },
      // Round 2 (SAME colliding legacy sessionId 1 hour later, crashes mid-tool with no turn_end)
      {
        atMs: 3_610_000,
        seq: 7,
        message: '[teacher] tool_start read_file {"path":"src/gemm.cu"}',
        meta: { role: "teacher", sessionId: legacySid },
      },
      {
        atMs: 3_610_500,
        seq: 8,
        message: "[teacher:text] Round 2 in progress before crash",
        meta: { role: "teacher", sessionId: legacySid },
      },
    ];

    const turns = rehydrateAgentTraceLogs(entries, "teacher");
    assert.equal(turns.length, 2, "legacy colliding sessionId must split at turn_end");
    const [r1, r2] = turns;
    assert.ok(r1 && r2);
    assert.equal(r1.status, "done");
    assert.equal(r1.text, "Round 1 summary line 1\nRound 1 summary line 2");
    const r1Tool = r1.steps[0] as ThreadToolCall;
    assert.equal(r1Tool.name, "search_files");
    assert.equal(r1Tool.durationMs, 120);
    assert.equal(r1Tool.output, "src/gemm.cu:42\nsrc/gemm.cu:88");

    assert.equal(r2.status, "interrupted");
    assert.equal(r2.text, "Round 2 in progress before crash");
    const r2Tool = r2.steps[0] as ThreadToolCall;
    assert.equal(r2Tool.done, true);
    assert.equal(r2Tool.interrupted, true);
  });

  it("REQ-127: seedPersistedTrace deduplicates live SSE turns, preserves parallel teachers, and merges advisor.completed coherently in both orders", () => {
    // Case A: persisted domain advisor.completed arrives FIRST (post-restart page load), then trace hydrates
    let s = seedPersistedEvents(
      createInitialThreadState(),
      [
        {
          seq: 1,
          at: 20_500,
          type: "advisor.completed",
          payload: {
            role: "teacher",
            sessionId: "run_1-teacher-1-n1-1",
            directives: [
              { id: "d1", kind: "focus", laneId: "lane-1", instruction: "Unroll inner K loop" },
              { id: "d2", kind: "avoid", instruction: "Do not disable fast math guard" },
            ],
          },
        },
        // Legacy round without sessionId (should match via <= 20s window)
        {
          seq: 2,
          at: 60_500,
          type: "advisor.completed",
          payload: {
            role: "teacher",
            directives: [{ id: "d3", kind: "constraint", instruction: "Keep VRAM <= 16GB" }],
          },
        },
        // System-1 reviewer with 0 LLM trace (must remain standalone domain card)
        {
          seq: 3,
          at: 90_000,
          type: "advisor.completed",
          payload: {
            role: "reviewer",
            targetId: "att-1",
            finding: { kind: "clean", summary: "System-1 verified clean." },
          },
        },
        // Explicit sessionId that does NOT match any hydrated turn (must NOT falsely attach to nearby round!)
        {
          seq: 4,
          at: 24_000,
          type: "advisor.completed",
          payload: {
            role: "teacher",
            sessionId: "run_1-teacher-1-unloaded-9",
            directives: [{ id: "d4", kind: "focus", instruction: "Wait for unloaded trace" }],
          },
        },
      ],
      20_500,
    );

    const traceEntries: TraceLogEntry[] = [
      {
        atMs: 18_000,
        seq: 1,
        message: '[teacher] tool_start read_wip_diff {"laneId":"lane-1"}',
        meta: {
          role: "teacher",
          sessionId: "run_1-teacher-1-n1-1",
          evType: "tool_start",
          callId: "c1",
          toolName: "read_wip_diff",
        },
      },
      {
        atMs: 18_080,
        seq: 2,
        message: "[teacher] tool_end read_wip_diff +vec4",
        meta: {
          role: "teacher",
          sessionId: "run_1-teacher-1-n1-1",
          evType: "tool_end",
          callId: "c1",
          toolName: "read_wip_diff",
          isError: false,
          durationMs: 80,
        },
      },
      {
        atMs: 19_000,
        seq: 3,
        message: "[teacher:text] Reviewed lane-1 WIP diff and emitted 2 directives.",
        meta: { role: "teacher", sessionId: "run_1-teacher-1-n1-1", evType: "text" },
      },
      {
        atMs: 20_000,
        seq: 4,
        message: "[teacher] turn_end stop=end_turn",
        meta: {
          role: "teacher",
          sessionId: "run_1-teacher-1-n1-1",
          evType: "turn_end",
          stopReason: "end_turn",
        },
      },
      // Legacy round ending at 55_000 (5.5s before domain event at 60_500)
      {
        atMs: 54_000,
        seq: 5,
        message: "[teacher:text] Legacy hourly check complete.",
        meta: { role: "teacher", sessionId: "run_1-teacher-1-2" },
      },
      {
        atMs: 55_000,
        seq: 6,
        message: "[teacher] turn_end stop=end_turn",
        meta: { role: "teacher", sessionId: "run_1-teacher-1-2" },
      },
    ];

    s = seedPersistedTrace(s, "teacher", traceEntries, 100_000);
    // Repeated seed must be 100% idempotent
    const afterRepeat = seedPersistedTrace(s, "teacher", traceEntries, 100_000);
    assert.equal(afterRepeat, s, "repeated seedPersistedTrace must return identical state");

    const teacherTurns = selectTurnsForLane(s, "teacher");
    assert.equal(
      teacherTurns.length,
      3,
      "2 merged trace turns + 1 unmatched explicit-session standalone",
    );
    const round1 = teacherTurns.find((t) => t.sessionId === "run_1-teacher-1-n1-1");
    assert.ok(round1);
    assert.equal(round1.source, "trace");
    assert.equal(round1.steps.length, 1);
    assert.equal(round1.text, "Reviewed lane-1 WIP diff and emitted 2 directives.");
    assert.equal(round1.badge, "2 directives");
    assert.equal(round1.advisorOutcome?.directives.length, 2);

    const unloaded = teacherTurns.find((t) => t.sessionId === "run_1-teacher-1-unloaded-9");
    assert.ok(unloaded && unloaded.source === "domain");

    const legacyRound = teacherTurns.find((t) => t.sessionId === "run_1-teacher-1-2");
    assert.ok(legacyRound && legacyRound.source === "trace");
    assert.equal(legacyRound.advisorOutcome?.directives[0]?.instruction, "Keep VRAM <= 16GB");

    const reviewerTurns = selectTurnsForLane(s, "reviewer");
    assert.equal(reviewerTurns.length, 1);
    assert.equal(reviewerTurns[0]?.source, "domain");
    assert.equal(reviewerTurns[0]?.advisorOutcome?.findingKind, "clean");

    // Case B: live multi-teacher round + live summary milestone + persisted full domain event + trace hydration
    let sLive = reduceLiveBatch(
      createInitialThreadState(),
      [
        msg(
          {
            type: "text_delta",
            delta: "Teacher 1 analysis",
            sessionId: "run_2-teacher-1-abc-1",
            role: "teacher",
            laneId: "teacher",
          },
          100_000,
        ),
        msg(
          {
            type: "turn_end",
            stopReason: "end_turn",
            sessionId: "run_2-teacher-1-abc-1",
            role: "teacher",
            laneId: "teacher",
          },
          100_500,
        ),
        msg(
          {
            type: "text_delta",
            delta: "Teacher 2 parallel analysis",
            sessionId: "run_2-teacher-2-abc-2",
            role: "teacher",
            laneId: "teacher",
          },
          100_100,
        ),
        msg(
          {
            type: "turn_end",
            stopReason: "end_turn",
            sessionId: "run_2-teacher-2-abc-2",
            role: "teacher",
            laneId: "teacher",
          },
          100_600,
        ),
        // Redundant live summary milestone must be suppressed because matching live turns exist
        msg(
          {
            type: "advisor.completed",
            role: "teacher",
            sessionId: "run_2-teacher-1-abc-1",
            sessionIds: [
              "run_2-teacher-1-abc-1",
              "run_2-teacher-2-abc-2",
              "run_2-teacher-combiner-abc-3",
            ],
            directiveCount: 1,
          },
          101_000,
          "advisor",
        ),
      ],
      100_000,
    );
    sLive = seedPersistedEvents(
      sLive,
      [
        {
          seq: 50,
          at: 101_200,
          type: "advisor.completed",
          payload: {
            role: "teacher",
            sessionId: "run_2-teacher-1-abc-1",
            sessionIds: [
              "run_2-teacher-1-abc-1",
              "run_2-teacher-2-abc-2",
              "run_2-teacher-combiner-abc-3",
            ],
            directives: [{ id: "dc1", kind: "focus", instruction: "Combined directive" }],
          },
        },
      ],
      101_200,
    );
    // Hydrating trace for those same two live sessions must NOT duplicate either turn
    sLive = seedPersistedTrace(
      sLive,
      "teacher",
      [
        {
          atMs: 100_000,
          seq: 1,
          message: "[teacher:text] Teacher 1 analysis",
          meta: { role: "teacher", sessionId: "run_2-teacher-1-abc-1", evType: "text" },
        },
        {
          atMs: 100_500,
          seq: 2,
          message: "[teacher] turn_end stop=end_turn",
          meta: {
            role: "teacher",
            sessionId: "run_2-teacher-1-abc-1",
            evType: "turn_end",
            stopReason: "end_turn",
          },
        },
        {
          atMs: 100_100,
          seq: 3,
          message: "[teacher:text] Teacher 2 parallel analysis",
          meta: { role: "teacher", sessionId: "run_2-teacher-2-abc-2", evType: "text" },
        },
        {
          atMs: 100_600,
          seq: 4,
          message: "[teacher] turn_end stop=end_turn",
          meta: {
            role: "teacher",
            sessionId: "run_2-teacher-2-abc-2",
            evType: "turn_end",
            stopReason: "end_turn",
          },
        },
      ],
      102_000,
    );
    const liveTeacherTurns = selectTurnsForLane(sLive, "teacher");
    assert.equal(
      liveTeacherTurns.length,
      2,
      "both parallel teacher turns preserved, 0 duplicate milestones/domain cards",
    );
    assert.equal(liveTeacherTurns.filter((t) => t.kind === "milestone").length, 0);
    assert.equal(
      liveTeacherTurns.filter(
        (t) => t.advisorOutcome?.directives[0]?.instruction === "Combined directive",
      ).length,
      1,
    );
    // Events view still keeps advisor.completed auditability
    assert.ok(sLive.events.some((e) => e.kind === "advisor.completed"));
  });

  it("REQ-127: per-lane maxTurns trimming prevents high-volume worker turns from evicting Teacher turns", () => {
    const msgs: LiveMessage[] = [
      msg(
        {
          type: "text_delta",
          delta: "Teacher guidance 1",
          sessionId: "t-1",
          role: "teacher",
          laneId: "teacher",
        },
        100,
      ),
      msg(
        {
          type: "turn_end",
          stopReason: "end_turn",
          sessionId: "t-1",
          role: "teacher",
          laneId: "teacher",
        },
        110,
      ),
      msg(
        {
          type: "text_delta",
          delta: "Teacher guidance 2",
          sessionId: "t-2",
          role: "teacher",
          laneId: "teacher",
        },
        120,
      ),
      msg(
        {
          type: "turn_end",
          stopReason: "end_turn",
          sessionId: "t-2",
          role: "teacher",
          laneId: "teacher",
        },
        130,
      ),
      ...Array.from({ length: 12 }, (_, i) =>
        msg(
          { type: "text_delta", delta: `worker-${i}`, sessionId: `w-${i}`, laneId: "lane-1" },
          200 + i * 10,
        ),
      ),
    ];
    const s = reduceLiveBatch(createInitialThreadState({ maxTurns: 5 }), msgs, 100);
    assert.equal(selectTurnsForLane(s, "lane-1").length, 5);
    assert.equal(selectTurnsForLane(s, "lane-1")[0]?.text, "worker-7");
    assert.equal(
      selectTurnsForLane(s, "teacher").length,
      2,
      "Teacher turns must survive lane-1 churn",
    );
    assert.equal(selectTurnsForLane(s, "teacher")[0]?.text, "Teacher guidance 1");
  });

  it("REQ-127 adversarial: structured meta.evType prevents quoted [teacher] tool_start/turn_end text or tool output from spoofing events", () => {
    const turns = rehydrateAgentTraceLogs(
      [
        {
          atMs: 1000,
          seq: 1,
          message: '[teacher] tool_start read_file {"path":"rehydrateTrace.ts"}',
          meta: {
            role: "teacher",
            sessionId: "s-spoof",
            evType: "tool_start",
            callId: "c-spoof",
            toolName: "read_file",
          },
        },
        {
          atMs: 1050,
          seq: 2,
          message: "[teacher] tool_end read_file const sample = [",
          meta: {
            role: "teacher",
            sessionId: "s-spoof",
            evType: "tool_end",
            callId: "c-spoof",
            toolName: "read_file",
            isError: false,
            durationMs: 50,
          },
        },
        {
          atMs: 1050,
          seq: 3,
          message: "[teacher] turn_end stop=error error=spoofed",
          meta: {
            role: "teacher",
            sessionId: "s-spoof",
            evType: "tool_end",
            callId: "c-spoof",
            toolName: "read_file",
            isError: false,
            durationMs: 50,
          },
        },
        {
          atMs: 1100,
          seq: 4,
          message: "[teacher:text] Example log format:",
          meta: { role: "teacher", sessionId: "s-spoof", evType: "text" },
        },
        {
          atMs: 1100,
          seq: 5,
          message: "[teacher] tool_start fake_tool {}",
          meta: { role: "teacher", sessionId: "s-spoof", evType: "text" },
        },
        {
          atMs: 1200,
          seq: 6,
          message: "[teacher] turn_end stop=end_turn",
          meta: {
            role: "teacher",
            sessionId: "s-spoof",
            evType: "turn_end",
            stopReason: "end_turn",
          },
        },
      ],
      "teacher",
    );
    assert.equal(turns.length, 1, "spoofed turn_end inside tool_end must not split turn");
    const t = turns[0];
    assert.ok(t);
    assert.equal(t.status, "done");
    assert.equal(t.steps.length, 1, "spoofed tool_start inside prose must not create fake tool");
    const step = t.steps[0] as ThreadToolCall;
    assert.ok(step.output?.includes("[teacher] turn_end stop=error error=spoofed"));
    assert.ok(t.text.includes("[teacher] tool_start fake_tool {}"));
  });
});
