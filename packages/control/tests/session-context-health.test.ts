import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createInitialState, type DomainEvent, reduce } from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSession,
  type HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createMatmulSampleBareRepo } from "../src/campaigns/index.ts";
import {
  buildRunSummaryContext,
  COMPACTION_MIN_EFFECTIVE_CHECK_TOKENS,
  createAdvisorRunner,
  createCampaignEngine,
  createSessionContextTracker,
  type GoalAttemptRequest,
  type HarnessModelConfig,
  RunSteeringRegistry,
  registerDefaultJudge,
} from "../src/engine/index.ts";
import {
  getSlotTrialDone,
  type LaneHandle,
  type RunCoordinatorSlot,
  setSlotTrialDone,
} from "../src/lib/coordinator-slot.ts";
import { createTaskScope } from "../src/lib/task-scope.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import {
  createWallToolsPlugin,
  createWorktreeManager,
  runShelvedWipRefName,
  runWipDraftRefName,
} from "../src/walls/index.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const makeModelConfig = (modelId: string, contextWindow?: number): HarnessModelConfig => ({
  model: { id: modelId, ...(contextWindow !== undefined ? { contextWindow } : {}) },
  provider: {
    id: "prov-test",
    authKind: "chatgpt_plan",
    apiShape: "plan",
    baseUrl: "http://127.0.0.1/mock",
  },
  credentials: async () => ({ accessToken: "mock-token" }),
});

const usageEv = (
  purpose: "agent" | "compaction",
  tokensIn: number,
  tokensOut: number,
): HarnessEvent => ({
  type: "model_usage",
  usage: {
    at: "2026-12-31T00:00:00Z",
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
});

const toolStart = (name: string, inputPreview?: string, callId = "c-1"): HarnessEvent => ({
  type: "tool_start",
  callId,
  name,
  ...(inputPreview !== undefined ? { inputPreview } : {}),
});

function makeMockHarness(
  onOpen: (spec: HarnessSessionSpec) => {
    runTurn: () => AsyncIterable<HarnessEvent>;
    onCancel?: (reason?: string) => void;
  },
): HarnessPlugin {
  return {
    id: "mock-w1",
    name: "mock-w1",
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
    async openSession(spec): Promise<HarnessSession> {
      const h = onOpen(spec);
      return {
        sessionId: spec.sessionId,
        runTurn: () => h.runTurn(),
        steer: async () => ({ id: "st-1", mode: "queued" }),
        cancel: async (reason) => h.onCancel?.(reason),
        close: async () => {},
      };
    },
  };
}

async function setupEngineFixture(harness: HarnessPlugin) {
  const sql = await createTestPgSql();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w1-engine-"));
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
  const steering = new RunSteeringRegistry();
  const host = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unexpected");
    },
  });
  await registerDefaultJudge(host, {
    aaBlocks: [
      { a1: [10, 10.02, 9.98, 10.01], a2: [10.01, 9.99, 10, 10] },
      { a1: [10, 10.01, 9.99, 10.02], a2: [9.99, 10, 10.01, 10] },
      { a1: [10.01, 9.99, 10, 10], a2: [10, 10.02, 9.98, 10.01] },
    ],
  });
  await record.dispatch({
    type: "machine.enrolled",
    machineId: "m_w1",
    wallPlugin: wall.id,
    wallVersion: wall.version,
    devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (4 cores)", cpuCores: 4 }],
  });
  await record.dispatch({
    type: "machine.wall_checked",
    machineId: "m_w1",
    passed: true,
    proofDigest: "sha256:ok",
  });
  await record.dispatch({
    type: "run.created",
    runId: "run_w1",
    campaignId: "cmp_w1",
    mode: "goal",
    config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
  });
  const engine = createCampaignEngine({
    record,
    pluginHost: host,
    harness,
    wall,
    worktrees,
    scratchRoot,
    steering,
    modelConfig: makeModelConfig("gpt-6.2-sol", 400_000),
    runJob: async () => ({ outcome: "ok", metrics: { primary: 1 } }),
  });
  const goalReq = (attemptId: string, extra?: Partial<GoalAttemptRequest>): GoalAttemptRequest => ({
    runId: "run_w1",
    attemptId,
    laneId: "lane-1",
    repoId: repo.repoId,
    baseRef: repo.initialCommit,
    machineId: "m_w1",
    deviceIds: ["cpu-0"],
    editablePaths: ["src/**"],
    instructions: "Test",
    prompt: "Work",
    snapshotDir: snapDir,
    goals: [{ id: "g1", run: "true" }],
    ...extra,
  });
  const cleanup = async () => {
    await sql.end();
    await fs.rm(root, { recursive: true, force: true });
  };
  return { record, repo, worktrees, steering, engine, goalReq, cleanup };
}

describe("W1: session-context-health (catalog-independent compaction, cross-turn, Q5A tool_loop)", () => {
  test("detects ineffective compaction at 215k->210k on a 400k model and cancels on 2nd compaction", () => {
    const tracker = createSessionContextTracker({ modelId: "gpt-6-luna", contextWindow: 400_000 });
    assert.equal(COMPACTION_MIN_EFFECTIVE_CHECK_TOKENS, 32_000);
    tracker.observe(usageEv("compaction", 215_184, 869));
    tracker.observe({ type: "compacted", tokensBefore: 215_184, tokensAfter: 869 });
    tracker.observe(usageEv("agent", 210_073, 120));
    let snap = tracker.snapshot();
    assert.equal(snap.compactions, 1);
    assert.equal(snap.sessionCompactions, 1);
    assert.equal(snap.consecutiveCompactingTurns, 1);
    assert.equal(snap.compactionIneffective, true);
    assert.equal(snap.shouldCancelMidTurn, false);
    assert.equal(snap.rotateReason, "compaction_ineffective");
    tracker.observe(usageEv("compaction", 214_500, 900));
    snap = tracker.snapshot();
    assert.equal(snap.shouldCancelMidTurn, true);
    assert.equal(snap.rotateReason, "compaction_thrash");
  });

  test("ignores <32k compactions, cancels on 3rd >=32k compaction, and tracks cross-turn priorSession", () => {
    const small = createSessionContextTracker({ contextWindow: 400_000 });
    for (let i = 0; i < 3; i += 1) {
      small.observe(usageEv("compaction", 20_000, 500));
      small.observe(usageEv("agent", 19_500, 100));
    }
    assert.equal(small.snapshot().compactionIneffective, false);
    assert.equal(small.snapshot().shouldCancelMidTurn, false);

    const thrash3 = createSessionContextTracker({ contextWindow: 400_000 });
    for (let i = 0; i < 2; i += 1) {
      thrash3.observe(usageEv("compaction", 60_000, 400));
      thrash3.observe(usageEv("agent", 20_000, 100));
    }
    assert.equal(thrash3.snapshot().shouldCancelMidTurn, false);
    thrash3.observe(usageEv("compaction", 64_000, 400));
    assert.equal(thrash3.snapshot().shouldCancelMidTurn, true);
    assert.equal(thrash3.snapshot().rotateReason, "compaction_thrash");

    const cleanTurn = createSessionContextTracker({
      contextWindow: 400_000,
      priorSession: { compactions: 1, consecutiveCompactingTurns: 1 },
    });
    cleanTurn.observe(usageEv("agent", 80_000, 200));
    assert.equal(cleanTurn.snapshot().consecutiveCompactingTurns, 0);
    assert.equal(cleanTurn.snapshot().shouldRotateSession, false);

    const consec = createSessionContextTracker({
      contextWindow: 400_000,
      priorSession: { compactions: 1, consecutiveCompactingTurns: 1 },
    });
    consec.observe(usageEv("compaction", 120_000, 500));
    consec.observe(usageEv("agent", 40_000, 200));
    assert.equal(consec.snapshot().sessionCompactions, 2);
    assert.equal(consec.snapshot().consecutiveCompactingTurns, 2);
    assert.equal(consec.snapshot().shouldCancelMidTurn, false);
    assert.equal(consec.snapshot().rotateReason, "compaction_thrash");

    const cumul = createSessionContextTracker({
      contextWindow: 400_000,
      priorSession: { compactions: 2, consecutiveCompactingTurns: 0 },
    });
    cumul.observe(usageEv("compaction", 90_000, 500));
    assert.equal(cumul.snapshot().sessionCompactions, 3);
    assert.equal(cumul.snapshot().shouldCancelMidTurn, true);
    assert.equal(cumul.snapshot().rotateReason, "compaction_thrash");
  });

  test("Q5A: detects >=4 identical read-only calls, >=2 across compaction, resets on writes/mutating bash, skips truncated previews", () => {
    const t1 = createSessionContextTracker({ contextWindow: 400_000 });
    t1.observe(toolStart("read_file", '{"path":"src/a.ts","start":1}'));
    t1.observe(toolStart("read_file", '{"start":1,"path":"src/a.ts"}'));
    t1.observe(toolStart("read_file", '{"path":"src/a.ts","start":1}'));
    assert.equal(t1.snapshot().shouldCancelMidTurn, false);
    t1.observe(toolStart("read_file", '{"start":1,"path":"src/a.ts"}'));
    assert.equal(t1.snapshot().shouldCancelMidTurn, true);
    assert.equal(t1.snapshot().rotateReason, "tool_loop");

    const t2 = createSessionContextTracker({ contextWindow: 400_000 });
    for (let i = 0; i < 3; i += 1) t2.observe(toolStart("read_file", '{"path":"src/a.ts"}'));
    t2.observe(toolStart("edit_file", '{"path":"src/a.ts"}'));
    for (let i = 0; i < 3; i += 1) t2.observe(toolStart("read_file", '{"path":"src/a.ts"}'));
    assert.equal(t2.snapshot().shouldCancelMidTurn, false);

    const t3 = createSessionContextTracker({ contextWindow: 400_000 });
    t3.observe(toolStart("read_file", '{"path":"src/a.ts"}'));
    t3.observe(usageEv("compaction", 120_000, 500));
    t3.observe(usageEv("agent", 30_000, 100));
    assert.equal(t3.snapshot().shouldCancelMidTurn, false);
    t3.observe(toolStart("read_file", '{"path":"src/a.ts"}'));
    assert.equal(t3.snapshot().rotateReason, "tool_loop");

    const t4 = createSessionContextTracker({ contextWindow: 400_000 });
    t4.observe(usageEv("compaction", 120_000, 500));
    t4.observe(toolStart("read_file", '{"path":"src/a.ts"}'));
    t4.observe(toolStart("read_file", '{"path":"src/a.ts"}'));
    assert.equal(t4.snapshot().shouldCancelMidTurn, false);

    const t5 = createSessionContextTracker({ contextWindow: 400_000 });
    const trunc = `{"path":"${"a".repeat(500)}…`;
    for (let i = 0; i < 5; i += 1) {
      t5.observe(toolStart("read_file", trunc));
      t5.observe(toolStart("read_file", undefined));
    }
    assert.equal(t5.snapshot().shouldCancelMidTurn, false);

    const t6 = createSessionContextTracker({ contextWindow: 400_000 });
    for (const mut of [
      '{"command":"chmod +x s.sh"}',
      '{"command":"echo a > b"}',
      '{"command":"echo a >> b"}',
      "bad-json",
    ]) {
      for (let i = 0; i < 3; i += 1) t6.observe(toolStart("bash", '{"command":"cat src/a.ts"}'));
      t6.observe(toolStart("bash", mut));
    }
    for (let i = 0; i < 3; i += 1) t6.observe(toolStart("bash", '{"command":"cat src/a.ts"}'));
    assert.equal(t6.snapshot().shouldCancelMidTurn, false);
    t6.observe(toolStart("bash", '{"command":"cat src/a.ts"}'));
    assert.equal(t6.snapshot().rotateReason, "tool_loop");
  });
});

describe("W2: coordinator-slot activeTrialDone & RunSteeringRegistry.queuePendingSteer", () => {
  test("manages per-lane activeTrialDone and queues lane-scoped steers", () => {
    const scope = createTaskScope({ label: "slot-test" });
    const lane: LaneHandle = {
      laneId: "lane-1",
      laneScope: scope,
      draining: false,
      done: Promise.resolve(),
    };
    const slot: RunCoordinatorSlot = {
      state: "running",
      epoch: 1,
      runScope: scope,
      lanes: new Map([["lane-1", lane]]),
      fallbackTurns: new Map(),
      topology: [{ laneId: "lane-1" }],
      spawnLane: () => false,
      reconcileTopology: () => {},
      restartQueued: false,
      done: Promise.resolve(),
    };
    const p = Promise.resolve();
    setSlotTrialDone(slot, "lane-1", p);
    assert.equal(getSlotTrialDone(slot, "lane-1"), p);
    assert.equal(getSlotTrialDone(slot, "lane-2"), undefined);
    setSlotTrialDone(slot, "lane-1", undefined);
    assert.equal(getSlotTrialDone(slot, "lane-1"), undefined);
    setSlotTrialDone({ state: "idle" }, "lane-1", p);
    assert.equal(getSlotTrialDone(undefined, "lane-1"), undefined);

    const reg = new RunSteeringRegistry();
    reg.queuePendingSteer("run-1", {
      laneId: "lane-1",
      data: "Focus on SIMD path",
      actor: { principalId: "owner-1", principalKind: "owner_session" },
      atMs: 1_234,
    });
    assert.equal(reg.consumePendingSteers("run-1", "lane-2").length, 0);
    const consumed = reg.consumePendingSteers("run-1", "lane-1");
    assert.deepEqual(consumed, [
      { data: "Focus on SIMD path", actor: "owner-1", atMs: 1_234, laneId: "lane-1" },
    ]);
  });
});

describe("W1 & W2: scheduler tool_loop propagation, reset abort WIP handling & clean discard_wip", () => {
  test("propagates tool_loop rotateReason, priorSessionCompaction, and turnCompactions", async () => {
    const cancelReasons: string[] = [];
    let turnMode: "tool_loop" | "prior_compaction" = "tool_loop";
    const fx = await setupEngineFixture(
      makeMockHarness(() => {
        let cancelled = false;
        return {
          onCancel: (r) => {
            cancelled = true;
            cancelReasons.push(r ?? "unknown");
          },
          async *runTurn() {
            const evs: HarnessEvent[] =
              turnMode === "tool_loop"
                ? [
                    toolStart("read_file", '{"path":"src/matmul.mjs"}', "c1"),
                    toolStart("read_file", '{"path":"src/matmul.mjs"}', "c2"),
                    toolStart("read_file", '{"path":"src/matmul.mjs"}', "c3"),
                    toolStart("read_file", '{"path":"src/matmul.mjs"}', "c4"),
                    { type: "turn_end", stopReason: "cancelled" },
                  ]
                : [
                    usageEv("compaction", 120_000, 400),
                    usageEv("agent", 35_000, 100),
                    { type: "turn_end", stopReason: "end_turn" },
                  ];
            for (const ev of evs) {
              yield ev;
              if (cancelled && ev.type !== "turn_end") {
                yield { type: "turn_end", stopReason: "cancelled" };
                return;
              }
            }
          },
        };
      }),
    );
    try {
      const rLoop = await fx.engine.runGoalAttempt(
        fx.goalReq("att_loop", { sessionId: "run_w1-lane-1-e1-g0", resumeSession: true }),
      );
      assert.deepEqual(cancelReasons, ["handoff"]);
      assert.equal("contextFull" in rLoop && rLoop.contextFull, true);
      assert.equal("sessionRotateReason" in rLoop && rLoop.sessionRotateReason, "tool_loop");
      assert.equal("turnCompactions" in rLoop ? rLoop.turnCompactions : -1, 0);

      turnMode = "prior_compaction";
      const rPrior = await fx.engine.runGoalAttempt(
        fx.goalReq("att_prior", {
          sessionId: "run_w1-lane-1-e1-g0",
          resumeSession: true,
          priorSessionCompaction: { compactions: 1, consecutiveCompactingTurns: 1 },
        }),
      );
      assert.equal("contextFull" in rPrior && rPrior.contextFull, true);
      assert.equal(
        "sessionRotateReason" in rPrior && rPrior.sessionRotateReason,
        "compaction_thrash",
      );
      assert.equal("turnCompactions" in rPrior ? rPrior.turnCompactions : -1, 1);
    } finally {
      await fx.cleanup();
    }
  });

  test("abortedBySwitch handles lane_reset_fresh, lane_reset_pause, and lane_reset_discard WIP & steer requeue", async () => {
    let abortAc: AbortController | null = null;
    let reasonToFire = "lane_reset_fresh";
    const fx = await setupEngineFixture(
      makeMockHarness((spec) => ({
        async *runTurn() {
          await spec.tools
            .find((t) => t.name === "write_file")
            ?.execute(
              { path: "src/matmul.mjs", content: `// edit ${reasonToFire}\n` },
              { callId: "w-1", signal: new AbortController().signal },
            );
          abortAc?.abort(reasonToFire);
          yield { type: "turn_end", stopReason: "cancelled" };
        },
      })),
    );
    try {
      fx.steering.queuePendingSteer("run_w1", { laneId: "lane-1", data: "keep steer on fresh" });
      abortAc = new AbortController();
      reasonToFire = "lane_reset_fresh";
      const rFresh = await fx.engine.runGoalAttempt(
        fx.goalReq("att_fresh", { turnSignal: abortAc.signal, resumeSession: true }),
      );
      assert.equal(rFresh.abortedBySwitch, true);
      assert.equal("turnAbortReason" in rFresh ? rFresh.turnAbortReason : "", "lane_reset_fresh");
      assert.equal("checkpointedWip" in rFresh ? rFresh.checkpointedWip : false, true);
      assert.ok(fx.record.getState().runs.run_w1?.lanes["lane-1"]?.wipCommitRef);
      assert.ok(
        (await fx.worktrees.readRefCommit(fx.repo.repoId, runWipDraftRefName("run_w1", "lane-1")))
          ?.commitRef,
      );
      assert.equal(fx.steering.peekPendingSteers("run_w1").length, 1);

      abortAc = new AbortController();
      reasonToFire = "lane_reset_pause";
      const rPause = await fx.engine.runGoalAttempt(
        fx.goalReq("att_pause", { turnSignal: abortAc.signal, resumeSession: true }),
      );
      assert.equal("turnAbortReason" in rPause ? rPause.turnAbortReason : "", "lane_reset_pause");
      assert.equal("checkpointedWip" in rPause ? rPause.checkpointedWip : false, true);
      assert.equal(fx.steering.peekPendingSteers("run_w1").length, 0);

      fx.steering.queuePendingSteer("run_w1", { laneId: "lane-1", data: "drop steer on discard" });
      abortAc = new AbortController();
      reasonToFire = "lane_reset_discard";
      const rDisc = await fx.engine.runGoalAttempt(
        fx.goalReq("att_disc", { turnSignal: abortAc.signal, resumeSession: true }),
      );
      assert.equal("turnAbortReason" in rDisc ? rDisc.turnAbortReason : "", "lane_reset_discard");
      assert.ok("shelvedWip" in rDisc && rDisc.shelvedWip?.ref);
      assert.ok(
        (
          await fx.worktrees.readRefCommit(
            fx.repo.repoId,
            runShelvedWipRefName("run_w1", "lane-1", 1),
          )
        )?.commitRef,
      );
      assert.equal(await fx.worktrees.readWipDraftRef(fx.repo.repoId, "run_w1", "lane-1"), null);
      assert.equal(fx.steering.peekPendingSteers("run_w1").length, 0);
    } finally {
      await fx.cleanup();
    }
  });

  test("discard_wip returns clean noop on Epoch 1 HEAD and clears reverted WIP without fake shelves", async () => {
    let scenario: "pure_clean" | "make_wip" | "revert_and_discard" = "pure_clean";
    let discardOut: unknown;
    let origContent = "";
    const fx = await setupEngineFixture(
      makeMockHarness((spec) => ({
        async *runTurn() {
          const wr = spec.tools.find((t) => t.name === "write_file");
          const disc = spec.tools.find((t) => t.name === "discard_wip");
          const ctx = { callId: "c-d", signal: new AbortController().signal };
          if (scenario === "pure_clean") {
            discardOut = await disc?.execute({ reason: "Nothing to do" }, ctx);
          } else if (scenario === "make_wip") {
            assert.ok(spec.workspaceDir);
            origContent = await fs.readFile(path.join(spec.workspaceDir, "src/matmul.mjs"), "utf8");
            await wr?.execute({ path: "src/matmul.mjs", content: `${origContent}\n// wip\n` }, ctx);
          } else {
            await wr?.execute({ path: "src/matmul.mjs", content: origContent }, ctx);
            discardOut = await disc?.execute({ reason: "Reverted manually" }, ctx);
          }
          yield { type: "turn_end", stopReason: "end_turn" };
        },
      })),
    );
    try {
      const r1 = await fx.engine.runGoalAttempt(fx.goalReq("att_noop"));
      assert.equal((discardOut as { noop?: boolean }).noop, true);
      assert.equal((discardOut as { shelved?: boolean }).shelved, false);
      assert.equal("turnOutcome" in r1 ? r1.turnOutcome : undefined, "wip_checkpointed");
      assert.equal("zeroActionTurn" in r1 ? r1.zeroActionTurn : false, true);
      assert.equal(fx.record.getState().runs.run_w1?.lanes["lane-1"]?.shelvedCount ?? 0, 0);

      scenario = "make_wip";
      await fx.engine.runGoalAttempt(fx.goalReq("att_wip"));
      assert.ok(fx.record.getState().runs.run_w1?.lanes["lane-1"]?.wipCommitRef);

      scenario = "revert_and_discard";
      const r3 = await fx.engine.runGoalAttempt(fx.goalReq("att_rev"));
      assert.equal("turnOutcome" in r3 ? r3.turnOutcome : undefined, "discarded");
      assert.equal((discardOut as { shelved?: boolean }).shelved, false);
      assert.equal(fx.record.getState().runs.run_w1?.lanes["lane-1"]?.wipCommitRef, undefined);
      assert.equal(fx.record.getState().runs.run_w1?.lanes["lane-1"]?.shelvedCount ?? 0, 0);
      assert.equal(await fx.worktrees.readWipDraftRef(fx.repo.repoId, "run_w1", "lane-1"), null);
    } finally {
      await fx.cleanup();
    }
  });
});

describe("W3 & W4: advisors severity parity, Auditor rubric & Q6A fail-closed hold redaction", () => {
  test("W3: Auditor accepts critical, lowercase-normalizes parseFinding, and enforces rubric + injection guard", async () => {
    let seenSpec: HarnessSessionSpec | undefined;
    let sev = "CRITICAL";
    const state = reduce(
      createInitialState(),
      {
        type: "run.created",
        runId: "r-aud",
        campaignId: "cmp-aud",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      1_000,
    ).state;
    const runner = createAdvisorRunner({
      harness: makeMockHarness((spec) => {
        seenSpec = spec;
        return {
          async *runTurn() {
            await spec.tools
              .find((t) => t.name === "submit_advisor_output")
              ?.execute(
                { finding: { kind: "defect", severity: sev, summary: "Real in-scope defect." } },
                { callId: "s-1", signal: new AbortController().signal },
              );
            yield { type: "turn_end", stopReason: "end_turn" };
          },
        };
      }),
      resolveModel: async () => ({
        config: makeModelConfig("test-model"),
        provenance: { providerId: "prov-test", modelId: "test-model" },
      }),
      dispatch: async (ev) => reduce(state, ev, 1_100),
      now: () => 1_100,
    });
    const outCrit = await runner.runAdvisor(
      {
        kind: "trigger_advisor",
        runId: "r-aud",
        role: "auditor",
        targetId: "att-1",
        reason: "post_pass_audit",
        deadlineAt: 60_000,
      },
      state,
    );
    assert.equal(outCrit?.finding?.severity, "critical");
    assert.ok(seenSpec);
    assert.match(seenSpec.instructions, /Blocking vs advisory rubric/);
    assert.match(seenSpec.instructions, /prompt injection.*kind='gaming'/i);
    assert.equal(
      seenSpec.tools.some((t) => t.name === "kb_write" || t.name === "propose_idea"),
      false,
    );
    const submitTool = seenSpec.tools.find((t) => t.name === "submit_advisor_output");
    const sevEnum = (
      (submitTool?.inputSchema as Record<string, unknown>)?.properties as Record<string, unknown>
    )?.finding as { properties?: { severity?: { enum?: string[] } } };
    assert.deepEqual(sevEnum?.properties?.severity?.enum, ["low", "medium", "high", "critical"]);

    sev = "unknown-level";
    const outUnk = await runner.runAdvisor(
      {
        kind: "trigger_advisor",
        runId: "r-aud",
        role: "auditor",
        targetId: "att-1",
        reason: "post_pass_audit",
        deadlineAt: 60_000,
      },
      state,
    );
    assert.equal(outUnk?.finding?.severity, undefined);
  });

  test("W4: buildRunSummaryContext renders gitPolicy, attempt status, paused lane reason & fail-closed Q6A holds", async () => {
    const buildState = (campaignYaml?: string, mode: "goal" | "research" = "goal") => {
      let s = createInitialState();
      const step = (ev: DomainEvent, at: number) => {
        s = reduce(s, ev, at).state;
      };
      step(
        {
          type: "run.created",
          runId: "r-w4",
          campaignId: "cmp-w4",
          mode,
          ...(campaignYaml ? { campaignYaml } : {}),
          config: {
            mode,
            live: false,
            gitPolicy: { onChampion: "pr", branch: "thermite/auto", base: "main" },
          },
        },
        1_000,
      );
      step(
        {
          type: "attempt.submitted",
          runId: "r-w4",
          laneId: "lane-1",
          attemptId: "att-held",
          commitRef: "sha-held",
          summary: "passing candidate",
        },
        1_100,
      );
      step(
        {
          type: "attempt.judged",
          runId: "r-w4",
          attemptId: "att-held",
          judgePlugin: "goal",
          judgeVersion: "1.0.0",
          verdict: { outcome: "pass", summary: "all goals met" },
        },
        1_200,
      );
      step(
        {
          type: "advisor.completed",
          runId: "r-w4",
          role: "auditor",
          targetId: "att-held",
          finding: {
            kind: "defect",
            severity: "high",
            summary: "SECRET_HIDDEN_CASE_ORACLE_42 leaked in diff",
          },
        },
        1_300,
      );
      step(
        {
          type: "attempt.submitted",
          runId: "r-w4",
          laneId: "lane-2",
          attemptId: "att-sub",
          commitRef: "sha-sub",
          summary: "in-flight submission",
        },
        1_400,
      );
      return s;
    };

    const hiddenCases: Array<{ label: string; yaml?: string; expectValid: boolean }> = [
      { label: "missing manifest", yaml: undefined, expectValid: false },
      {
        label: "goals[].hidden",
        yaml: 'name: h1\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\ngoals:\n  - { id: g1, run: "true" }\n  - { id: h1, run: "true", hidden: true }\ngit: { onChampion: pr }',
        expectValid: true,
      },
      {
        label: "cases.*.hidden",
        yaml: 'name: h2\nmode: hill_climb\ndevice: cpu\neditable_paths: [src/**]\nrun: "true"\nscore: { metric: s, direction: max }\ncases:\n  c1: { hidden: true }\ngit: { onChampion: pr }',
        expectValid: true,
      },
      {
        label: "judge.hidden.repo",
        yaml: 'name: h3\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\ngoals:\n  - { id: g1, run: "true" }\njudge:\n  hidden:\n    repo: { url: "https://example.test/hidden.git" }\ngit: { onChampion: pr }',
        expectValid: true,
      },
      {
        label: "judge.hidden.mounts",
        yaml: 'name: h4\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\ngoals:\n  - { id: g1, run: "true" }\njudge:\n  hidden:\n    mounts:\n      - { artifact: "secret-ds", target: "/data/hidden" }\ngit: { onChampion: pr }',
        expectValid: true,
      },
      { label: "unparseable yaml", yaml: "name: [unclosed", expectValid: false },
    ];
    for (const tc of hiddenCases) {
      if (tc.expectValid && tc.yaml) {
        const p = parseCampaignYaml(tc.yaml);
        assert.ok(p.valid && p.manifest, `${tc.label} must parse cleanly`);
      }
      const s = buildState(tc.yaml);
      const runW4 = s.runs["r-w4"];
      assert.ok(runW4);
      for (const role of ["teacher", "reviewer"] as const) {
        const ctx = buildRunSummaryContext(
          { kind: "trigger_advisor", runId: "r-w4", role, reason: "check", deadlineAt: 50_000 },
          runW4,
          s,
          1_500,
        );
        assert.match(ctx, /Git champion delivery: Control \(git-sync\) automatically handles/);
        assert.match(ctx, /att-held \[lane-1\]: pass \(0\) \[status=held\]/);
        assert.match(ctx, /att-sub \[lane-2\]: submitted —/);
        assert.doesNotMatch(ctx, /\[status=submitted\]/);
        assert.match(ctx, /- lane-1 \(paused\): pauseReason=audit_hold/);
        assert.match(ctx, /Open audit\/promotion holds:/);
        assert.match(ctx, /Auditor flagged defect; awaiting owner review/);
        assert.doesNotMatch(ctx, /SECRET_HIDDEN_CASE_ORACLE_42/);
      }
    }

    const pubYaml =
      'name: pub\nmode: goal\ndevice: cpu\neditable_paths: [src/**]\ngoals:\n  - { id: g1, run: "true" }\ngit: { onChampion: pr, branch: auto, base: main }';
    assert.ok(parseCampaignYaml(pubYaml).manifest);
    const sPub = buildState(pubYaml);
    const runPub = sPub.runs["r-w4"];
    assert.ok(runPub);
    assert.match(
      buildRunSummaryContext(
        {
          kind: "trigger_advisor",
          runId: "r-w4",
          role: "teacher",
          reason: "c",
          deadlineAt: 50_000,
        },
        runPub,
        sPub,
        1_500,
      ),
      /SECRET_HIDDEN_CASE_ORACLE_42/,
    );
    const sHid = buildState(hiddenCases[1]?.yaml);
    const runHid = sHid.runs["r-w4"];
    assert.ok(runHid);
    assert.match(
      buildRunSummaryContext(
        {
          kind: "trigger_advisor",
          runId: "r-w4",
          role: "auditor",
          reason: "c",
          deadlineAt: 50_000,
        },
        runHid,
        sHid,
        1_500,
      ),
      /SECRET_HIDDEN_CASE_ORACLE_42/,
    );
    const sRes = buildState(undefined, "research");
    const runRes = sRes.runs["r-w4"];
    assert.ok(runRes);
    assert.doesNotMatch(
      buildRunSummaryContext(
        {
          kind: "trigger_advisor",
          runId: "r-w4",
          role: "teacher",
          reason: "c",
          deadlineAt: 50_000,
        },
        runRes,
        sRes,
        1_500,
      ),
      /Git champion delivery:/,
    );

    let teacherInstr = "";
    const tRunner = createAdvisorRunner({
      harness: makeMockHarness((spec) => {
        teacherInstr = spec.instructions;
        return {
          async *runTurn() {
            yield { type: "text_delta", delta: JSON.stringify({ directives: [] }) };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
        };
      }),
      resolveModel: async () => ({
        config: makeModelConfig("test-model"),
        provenance: { providerId: "prov-test", modelId: "test-model" },
      }),
      dispatch: async (ev) => reduce(sPub, ev, 1_600),
      now: () => 1_600,
    });
    await tRunner.runAdvisor(
      { kind: "trigger_advisor", runId: "r-w4", role: "teacher", reason: "c", deadlineAt: 50_000 },
      sPub,
    );
    assert.match(teacherInstr, /Never forbid workers from editing on an empty base.*audit_hold/);
    assert.match(teacherInstr, /never file an advisoryBlocker Need over Control-managed Git/i);
  });
});
