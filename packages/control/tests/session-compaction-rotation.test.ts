import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createInitialState, reduce } from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSession,
  type HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createMatmulSampleBareRepo } from "../src/campaigns/index.ts";
import {
  createCampaignEngine,
  createSessionContextTracker,
  type HarnessModelConfig,
  registerDefaultJudge,
} from "../src/engine/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { createWallToolsPlugin, createWorktreeManager } from "../src/walls/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

function makeModelConfig(modelId: string, contextWindow?: number): HarnessModelConfig {
  return {
    model: { id: modelId, ...(contextWindow !== undefined ? { contextWindow } : {}) },
    provider: {
      id: "prov-test",
      authKind: "chatgpt_plan",
      apiShape: "plan",
      baseUrl: "http://127.0.0.1/mock",
    },
    credentials: async () => ({ accessToken: "mock-token" }),
  };
}

function usageEv(
  purpose: "agent" | "compaction",
  tokensIn: number,
  tokensOut: number,
  at = "2026-12-24T00:00:00Z",
): HarnessEvent {
  return {
    type: "model_usage",
    usage: {
      at,
      calls: 1,
      tokensIn,
      tokensOut,
      purpose,
      cachedIn: null,
      cacheWriteIn: null,
      reasoning: null,
      firstTokenMs: null,
      callMs: null,
    },
  };
}

test("createSessionContextTracker leaves healthy sessions and effective compactions alone", () => {
  const tracker = createSessionContextTracker({ modelId: "gpt-6.2-sol" });
  assert.equal(tracker.snapshot().contextWindow, 400_000);

  // Healthy turn: 50k input tokens, no compaction
  tracker.observe(usageEv("agent", 50_000, 300));
  let snap = tracker.snapshot();
  assert.equal(snap.shouldCancelMidTurn, false);
  assert.equal(snap.shouldRotateSession, false);
  assert.equal(snap.rotateReason, null);

  // Healthy compaction: 320k -> 45k agent input
  tracker.observe(usageEv("compaction", 320_000, 1_200, "2026-12-24T00:00:05Z"));
  tracker.observe({ type: "compacted", tokensBefore: 320_000, tokensAfter: 1_200 });
  tracker.observe(usageEv("agent", 45_000, 400, "2026-12-24T00:00:10Z"));
  snap = tracker.snapshot();
  assert.equal(snap.compactions, 1);
  assert.equal(snap.compactionIneffective, false);
  assert.equal(snap.shouldCancelMidTurn, false);
  assert.equal(snap.shouldRotateSession, false);
});

test("createSessionContextTracker detects ineffective compaction and cancels mid-turn on thrash", () => {
  const tracker = createSessionContextTracker({ modelId: "gpt-6.2-sol" });

  // Compaction #1 on bloated 465k session
  tracker.observe(usageEv("compaction", 465_167, 244));
  tracker.observe({ type: "compacted", tokensBefore: 465_167, tokensAfter: 244 });
  assert.equal(tracker.snapshot().shouldCancelMidTurn, false);

  // Next agent call STILL sends 463,918 tokens -> ineffective compaction!
  tracker.observe(usageEv("agent", 463_918, 27, "2026-12-24T00:00:03Z"));
  let snap = tracker.snapshot();
  assert.equal(snap.compactionIneffective, true);
  assert.equal(snap.shouldRotateSession, true);
  assert.equal(snap.shouldCancelMidTurn, false);
  assert.equal(snap.rotateReason, "compaction_ineffective");

  // Compaction #2 triggers in the SAME turn -> immediately cancel mid-turn!
  tracker.observe(usageEv("compaction", 465_070, 184, "2026-12-24T00:00:08Z"));
  snap = tracker.snapshot();
  assert.equal(snap.compactions, 2);
  assert.equal(snap.shouldCancelMidTurn, true);
  assert.equal(snap.shouldRotateSession, true);
  assert.equal(snap.rotateReason, "compaction_thrash");
});

test("createSessionContextTracker flags context saturation at >= 85% and handles unknown contextWindow", () => {
  const sat = createSessionContextTracker({ contextWindow: 200_000 });
  sat.observe(usageEv("agent", 172_000, 200));
  assert.equal(sat.snapshot().contextSaturated, true);
  assert.equal(sat.snapshot().shouldRotateSession, true);
  assert.equal(sat.snapshot().rotateReason, "context_saturated");

  const unk = createSessionContextTracker({ modelId: "custom-local-model" });
  assert.equal(unk.snapshot().contextWindow, null);
  unk.observe({ type: "compacted", tokensBefore: 160_000, tokensAfter: 300 });
  unk.observe(usageEv("agent", 155_000, 100, "2026-12-24T00:00:02Z"));
  assert.equal(unk.snapshot().compactionIneffective, true);
  assert.equal(unk.snapshot().shouldRotateSession, true);
});

test("lane.wip_updated persists sessionGen monotonically across state replay and DB reload", async () => {
  let state = createInitialState();
  state = reduce(
    state,
    {
      type: "run.created",
      runId: "run_sgen",
      campaignId: "cmp_sgen",
      mode: "goal",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
    },
    1000,
  ).state;

  state = reduce(
    state,
    { type: "lane.wip_updated", runId: "run_sgen", laneId: "lane-1", sessionGen: 2 },
    1001,
  ).state;
  assert.equal(state.runs.run_sgen?.lanes["lane-1"]?.sessionGen, 2);

  // Subsequent normal wip update without sessionGen preserves 2
  state = reduce(
    state,
    { type: "lane.wip_updated", runId: "run_sgen", laneId: "lane-1", incrementWipTurns: true },
    1002,
  ).state;
  assert.equal(state.runs.run_sgen?.lanes["lane-1"]?.sessionGen, 2);

  // Lower sessionGen never rewinds
  state = reduce(
    state,
    { type: "lane.wip_updated", runId: "run_sgen", laneId: "lane-1", sessionGen: 1 },
    1003,
  ).state;
  assert.equal(state.runs.run_sgen?.lanes["lane-1"]?.sessionGen, 2);

  // incrementSessionGen advances monotonically
  state = reduce(
    state,
    { type: "lane.wip_updated", runId: "run_sgen", laneId: "lane-1", incrementSessionGen: true },
    1004,
  ).state;
  assert.equal(state.runs.run_sgen?.lanes["lane-1"]?.sessionGen, 3);

  // Verify persistence across ControlRecord restart (replaying from Postgres)
  const sql = await createTestPgSql();
  try {
    await migrateControlDb(sql);
    const rec1 = await createControlRecord({ sql });
    await rec1.dispatch({
      type: "run.created",
      runId: "run_persist",
      campaignId: "cmp_persist",
      mode: "goal",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
    });
    await rec1.dispatch({
      type: "lane.wip_updated",
      runId: "run_persist",
      laneId: "lane-1",
      sessionGen: 4,
    });
    assert.equal(rec1.getState().runs.run_persist?.lanes["lane-1"]?.sessionGen, 4);

    // Cold reopen simulates Control process restart
    const rec2 = await createControlRecord({ sql });
    assert.equal(rec2.getState().runs.run_persist?.lanes["lane-1"]?.sessionGen, 4);
  } finally {
    await sql.end();
  }
});

test("runGoalAttempt cancels mid-turn on compaction thrash and returns clean contextFull WIP handoff", async () => {
  const sql = await createTestPgSql();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-thrash-test-"));

  try {
    await migrateControlDb(sql);
    const record = await createControlRecord({ sql });
    const reposDir = path.join(root, "repos");
    const wtDir = path.join(root, "wt");
    const scratchRoot = path.join(root, "scratch");
    const snapDir = path.join(root, "snap");
    await fs.mkdir(snapDir, { recursive: true });
    const repo = await createMatmulSampleBareRepo(reposDir);
    const worktrees = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir: wtDir });
    const wall = createWallToolsPlugin();
    const host = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unexpected");
      },
    });
    await registerDefaultJudge(host, {
      aaBlocks: [
        { a1: [10.0, 10.02, 9.98, 10.01], a2: [10.01, 9.99, 10.0, 10.0] },
        { a1: [10.0, 10.01, 9.99, 10.02], a2: [9.99, 10.0, 10.01, 10.0] },
        { a1: [10.01, 9.99, 10.0, 10.0], a2: [10.0, 10.02, 9.98, 10.01] },
        { a1: [9.99, 10.0, 10.01, 10.0], a2: [10.0, 10.01, 9.99, 10.02] },
      ],
    });

    await record.dispatch({
      type: "machine.enrolled",
      machineId: "m_thrash",
      wallPlugin: wall.id,
      wallVersion: wall.version,
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (4 cores)", cpuCores: 4 }],
    });
    await record.dispatch({
      type: "machine.wall_checked",
      machineId: "m_thrash",
      passed: true,
      proofDigest: "sha256:ok",
    });
    await record.dispatch({
      type: "run.created",
      runId: "run_thrash",
      campaignId: "cmp_thrash",
      mode: "goal",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
    });

    const cancelReasons: string[] = [];
    const thrashHarness: HarnessPlugin = {
      id: "fake-thrash-harness",
      name: "fake-thrash-harness",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "live",
        durableResume: true,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: false,
      },
      supportsAuth: () => true,
      async openSession(spec: HarnessSessionSpec): Promise<HarnessSession> {
        let cancelled = false;
        return {
          sessionId: spec.sessionId,
          runTurn() {
            const scripted: HarnessEvent[] = [
              usageEv("compaction", 465_167, 244),
              { type: "compacted", tokensBefore: 465_167, tokensAfter: 244 },
              usageEv("agent", 463_918, 27, "2026-12-24T00:00:03Z"),
              usageEv("compaction", 465_070, 184, "2026-12-24T00:00:08Z"),
              { type: "turn_end", stopReason: "cancelled" },
            ];
            return {
              async *[Symbol.asyncIterator]() {
                for (const ev of scripted) {
                  yield ev;
                  if (cancelled && ev.type !== "turn_end") {
                    yield { type: "turn_end", stopReason: "cancelled" };
                    return;
                  }
                }
              },
            };
          },
          async steer() {
            return { id: "st-1", mode: "queued" };
          },
          async cancel(reason) {
            cancelled = true;
            cancelReasons.push(reason ?? "unknown");
          },
          async close() {},
        };
      },
    };

    const engine = createCampaignEngine({
      record,
      pluginHost: host,
      harness: thrashHarness,
      wall,
      worktrees,
      scratchRoot,
      modelConfig: makeModelConfig("gpt-6.2-sol", 400_000),
      runJob: async () => ({ outcome: "ok", metrics: { primary: 1 } }),
    });

    const res = await engine.runGoalAttempt({
      runId: "run_thrash",
      attemptId: "att_thrash_1",
      laneId: "lane-1",
      repoId: repo.repoId,
      baseRef: repo.initialCommit,
      machineId: "m_thrash",
      deviceIds: ["cpu-0"],
      editablePaths: ["src/**"],
      instructions: "Test worker",
      prompt: "Work on goal",
      snapshotDir: snapDir,
      sessionId: "run_thrash-lane-1-e1-g0",
      resumeSession: true,
      goals: [{ id: "g1", run: "true" }],
    });

    assert.deepEqual(cancelReasons, ["handoff"]);
    assert.equal("turnOutcome" in res && res.turnOutcome, "wip_checkpointed");
    assert.equal("contextFull" in res && res.contextFull, true);
    assert.equal("sessionRotateReason" in res && res.sessionRotateReason, "compaction_thrash");
  } finally {
    await sql.end();
    await fs.rm(root, { recursive: true, force: true });
  }
});
