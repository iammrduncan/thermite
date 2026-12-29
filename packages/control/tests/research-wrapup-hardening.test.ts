import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createThermiteClient } from "@thermite/core/client";
import type { HarnessEvent, HarnessPlugin } from "@thermite/core/plugin";
import { bootControlRuntime, type Clock, createWallToolsPlugin } from "../src/index.ts";
import { defaultInboxActions } from "../src/plugins/thermy/src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

class FakeClock implements Clock {
  #now: number;
  constructor(startMs = 1_780_200_000_000) {
    this.#now = startMs;
  }
  now(): number {
    return this.#now;
  }
  advance(ms: number): void {
    this.#now += ms;
  }
  async sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const realMs = Math.min(Math.max(5, ms), 50);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      }, realMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
  label: string | (() => string) = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  const msg = typeof label === "function" ? label() : label;
  throw new Error(`Timed out waiting for ${msg} after ${timeoutMs}ms`);
}

async function setupMockProvider(
  rt: Awaited<ReturnType<typeof bootControlRuntime>>,
  id = "prv_research_wrapup",
) {
  const store = rt.server.providerStore;
  assert.ok(store, "providerStore must exist");
  const prov = await store.connectProvider({
    id,
    kind: "ollama",
    name: "Research Mock Ollama",
    authKind: "local_http",
    apiShape: "openai_chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    config: { defaultModel: "research-mock", modelIds: ["research-mock"] },
    enabled: true,
  });
  await store.setWorkspaceDefaultProviderId(prov.id);
  return prov;
}

const SEED_URL = "https://research.example.org/paper.txt";
const SEED_QUOTE =
  "FP8 attention sinks hold 128k perplexity drift under 0.12 across long contexts.";
const SEED_BODY = `Primary Benchmark Notes\n\n${SEED_QUOTE}\n\nAdditional discussion follows.`;

test("REQ-173..176 (Control): runs.wrap_up drain/immediate/paused, persisted citation hydration across restart, live research.* campaign sync, security guards & Thermy Inbox actions", async () => {
  // 1. Thermy defaultInboxActions provides explicit research_oscillation actions
  const oscActions = defaultInboxActions({
    needId: "need:osc:1",
    runId: "r-1",
    kind: "research_oscillation",
    scope: { hypothesisId: "q1" },
    summary: "Plateaued",
    status: "open",
    openedAt: 1_000,
    advisory: true,
  });
  assert.deepEqual(oscActions, [
    { resolution: "resume", label: "Keep researching", primary: true },
    { resolution: "dismiss", label: "Accept grade & settle" },
  ]);

  const dataDir = await mkdtemp(join(tmpdir(), "thermite-research-wrapup-"));
  const sql = await createTestPgSql();
  const clock = new FakeClock(1_780_200_000_000);

  let workerRounds = 0;
  let synthesisPrompts: string[] = [];
  let blockWorkerTurn = false;
  const releaseCallbacks: Array<() => void> = [];
  let workerTurnStarted = false;

  const makeHarness = (): HarnessPlugin => ({
    id: "mock-research-wrapup",
    name: "Mock Research Wrap-Up",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "live",
      durableResume: false,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: true,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(_prompt, opts) {
          if (
            spec.role === "teacher" ||
            spec.role === "reviewer" ||
            spec.role === "auditor" ||
            spec.role === "combiner" ||
            spec.role === "advisor"
          ) {
            const sub = spec.tools.find((t) => t.name === "submit_advisor_output");
            if (sub) {
              await sub.execute(
                {
                  finding: {
                    kind: "clean",
                    summary: "Solid evidence recorded, target still thorough.",
                  },
                  answerGrade: "solid",
                },
                { callId: `rev-${spec.sessionId}`, signal: new AbortController().signal },
              );
            }
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            return;
          }
          if (spec.laneId === "synthesis") {
            synthesisPrompts.push(typeof _prompt === "string" ? _prompt : "");
            yield {
              type: "text_delta",
              delta: "# Synthesized Research Report\n\nVerified findings summarized.",
            } as HarnessEvent;
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            return;
          }

          workerRounds += 1;
          workerTurnStarted = true;
          if (blockWorkerTurn) {
            const cancelled = await new Promise<boolean>((resolve) => {
              const sig = opts?.signal;
              if (sig?.aborted) {
                resolve(true);
                return;
              }
              const onAbort = () => {
                resolve(true);
              };
              sig?.addEventListener("abort", onAbort, { once: true });
              releaseCallbacks.push(() => {
                sig?.removeEventListener("abort", onAbort);
                resolve(false);
              });
            });
            if (cancelled) {
              yield { type: "turn_end", stopReason: "cancelled" } as HarnessEvent;
              return;
            }
          }

          // Cite archived primary source so verifiedCitations persist in round history
          const listTool = spec.tools.find((t) => t.name === "list_sources");
          const citeTool = spec.tools.find((t) => t.name === "record_citation");
          if (listTool && citeTool) {
            const listed = (await listTool.execute(
              {},
              { callId: `list-${workerRounds}`, signal: new AbortController().signal },
            )) as Array<{ sourceId: string }> | { sources?: Array<{ sourceId: string }> };
            const rows = Array.isArray(listed) ? listed : (listed.sources ?? []);
            const sid = rows[0]?.sourceId;
            if (sid) {
              await citeTool.execute(
                { sourceId: sid, quote: SEED_QUOTE, claim: "FP8 sinks stabilize 128k PPL" },
                { callId: `cite-${workerRounds}`, signal: new AbortController().signal },
              );
            }
          }
          const recTool = spec.tools.find((t) => t.name === "record_hypothesis_round");
          if (recTool) {
            await recTool.execute(
              {
                decision: workerRounds % 2 === 1 ? "support" : "refute",
                certainty: "high",
                summary: `Round ${workerRounds} verified findings`,
              },
              { callId: `hyp-${workerRounds}`, signal: new AbortController().signal },
            );
          }
          yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
        },
        async steer(_text, id) {
          return { id: id ?? "s1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  });

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/models")) return Response.json({ data: [{ id: "research-mock" }] });
    if (url === SEED_URL) {
      return new Response(SEED_BODY, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  let rt = await bootControlRuntime({
    dataDir,
    sql,
    bus: createTestBus(),
    harness: makeHarness(),
    wall: createWallToolsPlugin(),
    clock,
    clockTickMs: 80,
    trialPollMs: 40,
    port: 0,
    noAuthLoopback: true,
    allowLoopbackGit: true,
    fetch: mockFetch,
    resolveHost: async () => ["203.0.113.10"],
  });

  try {
    await setupMockProvider(rt);
    const client = createThermiteClient({ baseUrl: rt.url });

    // 2. Non-Research run rejected with 409 CONFLICT
    const hcCmp = await client.call("campaigns.create", {
      name: "hc-reject-wrapup",
      yaml: [
        "name: hc-reject-wrapup",
        "mode: hill_climb",
        "device: cpu",
        "editable_paths: [src/**]",
        "run: echo '{\"time_ms\": 10}'",
        "score:",
        "  metric: time_ms",
        "  direction: min",
      ].join("\n"),
    });
    const hcRun = await client.call("runs.start", { campaignId: hcCmp.campaignId });
    await assert.rejects(
      () => client.call("runs.wrap_up", { runId: hcRun.runId, mode: "drain" }),
      (err: unknown) =>
        err instanceof Error && /only supported for Research runs/i.test(err.message),
      "runs.wrap_up must reject non-Research runs with 409",
    );

    // 3. Internal worker/advisor principal denied with 403 FORBIDDEN on runs.wrap_up
    const resCmp = await client.call("campaigns.create", {
      name: "res-wrap-drain",
      yaml: [
        "name: res-wrap-drain",
        "mode: research",
        "objective: Evaluate FP8 sink tokens",
        `seeds: ["${SEED_URL}"]`,
        "research:",
        "  min_duration_ms: 3600000",
        "  target_grade: thorough",
        "  questions:",
        "    - id: q1",
        "      text: Do FP8 sinks prevent 128k PPL collapse?",
        "      target_grade: thorough",
      ].join("\n"),
    });

    // Case A: Drain wrap-up + live runs.update_campaign research.* sync
    const runDrain = await client.call("runs.start", { campaignId: resCmp.campaignId });
    await waitUntil(
      () =>
        (rt.server.record.getState().runs[runDrain.runId]?.hypotheses.q1?.history.length ?? 0) >= 1,
      8_000,
      "first round recorded on runDrain",
    );

    // Verify internal run_worker is structurally denied on runs.wrap_up
    const workerAuth = {
      callerKind: "run_worker" as const,
      principalId: "worker:hyp-0",
      principalKind: "delegated_agent" as const,
      nowMs: clock.now(),
      grant: {
        id: "g-worker",
        label: "Worker test grant",
        principalId: "worker:hyp-0",
        principalKind: "delegated_agent" as const,
        grantedBy: "owner",
        capabilities: ["*" as const],
      },
    };
    await assert.rejects(
      () =>
        rt.server.door.execute(
          "runs.wrap_up",
          { runId: runDrain.runId, mode: "drain" },
          workerAuth,
        ),
      (err: unknown) =>
        typeof err === "object" &&
        err !== null &&
        (err as { code?: string; status?: number }).code === "FORBIDDEN" &&
        (err as { status?: number }).status === 403,
      "run_worker must be structurally denied (403 FORBIDDEN) on runs.wrap_up",
    );

    // Verify runs.update_campaign syncs research.no_progress_cooldown_ms live onto researchProgressClock
    const upd = await client.call("runs.update_campaign", {
      runId: runDrain.runId,
      patch: { research: { noProgressCooldownMs: 120_000 } },
    });
    assert.equal(upd.changed, true);
    assert.equal(
      rt.server.record.getState().runs[runDrain.runId]?.researchProgressClock?.noProgressCooldownMs,
      120_000,
    );

    // Request drain wrap-up -> runs synthesis and completes with operator_wrap_up
    const wrapRes = await client.call("runs.wrap_up", {
      runId: runDrain.runId,
      mode: "drain",
      reason: "solid findings collected",
    });
    assert.equal(wrapRes.wrapUpReason, "operator_requested");
    assert.equal(wrapRes.mode, "drain");
    assert.equal(wrapRes.alreadyRequested, false);
    assert.equal(wrapRes.resumedFromPause, false);

    await waitUntil(
      () => rt.server.record.getState().runs[runDrain.runId]?.status === "completed",
      10_000,
      "runDrain completed after synthesis",
    );
    const drainReportAttempt = Object.values(rt.server.record.getState().attempts).find(
      (a) => a.runId === runDrain.runId && a.laneId === "synthesis",
    );
    assert.ok(drainReportAttempt, "synthesis attempt must be recorded");
    assert.equal(drainReportAttempt.verdict?.outcome, "pass");
    assert.ok(
      synthesisPrompts.some((p) => /Recorded lane citations: [1-9]/.test(p)),
      "synthesis prompt must include recorded lane citations",
    );

    // Calling runs.wrap_up on completed run rejects with 409
    await assert.rejects(
      () => client.call("runs.wrap_up", { runId: runDrain.runId }),
      (err: unknown) => err instanceof Error && /already completed/i.test(err.message),
    );

    // Case B: Immediate wrap-up aborts an in-flight slow worker turn cleanly & synthesizes
    blockWorkerTurn = true;
    workerTurnStarted = false;
    const runImm = await client.call("runs.start", { campaignId: resCmp.campaignId });
    await waitUntil(() => workerTurnStarted, 8_000, "runImm worker turn started");

    const immRes = await client.call("runs.wrap_up", {
      runId: runImm.runId,
      mode: "immediate",
      reason: "stop active round immediately",
    });
    assert.equal(immRes.mode, "immediate");
    await waitUntil(
      () => rt.server.record.getState().runs[runImm.runId]?.status === "completed",
      10_000,
      "runImm completed immediately without research_lane_error",
    );
    assert.equal(
      Object.values(rt.server.record.getState().needs).some(
        (n) => n.runId === runImm.runId && n.summary.includes("Research lane error"),
      ),
      false,
      "immediate abort must never trip research_lane_error",
    );
    blockWorkerTurn = false;
    while (releaseCallbacks.length > 0) releaseCallbacks.pop()?.();

    // Case C: Paused run + simulated Control restart (cold researchEpochCache) hydrates persisted verifiedCitations and runs 0 extra worker rounds
    const runPaused = await client.call("runs.start", { campaignId: resCmp.campaignId });
    await waitUntil(
      () =>
        (rt.server.record.getState().runs[runPaused.runId]?.hypotheses.q1?.history.length ?? 0) >=
        1,
      8_000,
      "first round with verified citations recorded on runPaused",
    );
    await client.call("runs.pause", { runId: runPaused.runId, reason: "operator pause" });
    await waitUntil(
      () => rt.server.record.getState().runs[runPaused.runId]?.status === "paused",
      5_000,
      "runPaused is paused",
    );
    const roundsBeforeRestart =
      rt.server.record.getState().runs[runPaused.runId]?.hypotheses.q1?.history.length ?? 0;
    assert.ok(roundsBeforeRestart >= 1);

    // Restart Control runtime on same PG DB so in-memory researchEpochCache is 100% cold!
    await rt.close();
    const workerRoundsBeforePausedWrap = workerRounds;
    synthesisPrompts = [];

    rt = await bootControlRuntime({
      dataDir,
      sql,
      bus: createTestBus(),
      harness: makeHarness(),
      wall: createWallToolsPlugin(),
      clock,
      clockTickMs: 80,
      trialPollMs: 40,
      port: 0,
      noAuthLoopback: true,
      allowLoopbackGit: true,
      fetch: mockFetch,
      resolveHost: async () => ["203.0.113.10"],
    });
    const clientAfterRestart = createThermiteClient({ baseUrl: rt.url });
    const pausedWrap = await clientAfterRestart.call("runs.wrap_up", {
      runId: runPaused.runId,
      mode: "drain",
      reason: "synthesize paused run after restart",
    });
    assert.equal(pausedWrap.resumedFromPause, true);
    assert.equal(pausedWrap.mode, "immediate");

    await waitUntil(
      () => rt.server.record.getState().runs[runPaused.runId]?.status === "completed",
      10_000,
      "runPaused completed directly into synthesis after restart",
    );
    assert.equal(
      workerRounds,
      workerRoundsBeforePausedWrap,
      "wrapping up a paused Research run must execute 0 extra worker rounds",
    );
    assert.ok(
      synthesisPrompts.some((p) => /Recorded lane citations: [1-9]/.test(p)),
      "synthesis after pause + Control restart MUST hydrate persisted verifiedCitations from run state",
    );
    const pausedSynthAttempt = Object.values(rt.server.record.getState().attempts).find(
      (a) => a.runId === runPaused.runId && a.laneId === "synthesis",
    );
    assert.ok(pausedSynthAttempt, "synthesis attempt must exist for wrapped paused run");
    assert.equal(pausedSynthAttempt.verdict?.outcome, "pass");
  } finally {
    await rt.close().catch(() => {});
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});
