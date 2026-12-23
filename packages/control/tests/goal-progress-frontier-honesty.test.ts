import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { parseCampaignYaml, selectNextGoalForLane } from "@thermite/core/campaign";
import * as M from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import { buildRunDetailProgress, summarizeRunForList } from "../src/campaigns/progress.ts";
import {
  createCampaignEngine,
  createControlServer,
  createMatmulSampleBareRepo,
  createWallToolsPlugin,
  createWorktreeManager,
  registerDefaultJudge,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const MODEL_CFG = {
  model: { id: "test-model", contextWindow: 16_384, maxOutputTokens: 1024 },
  provider: {
    id: "test-prov",
    authKind: "api_key" as const,
    apiShape: "openai_chat" as const,
    baseUrl: "http://127.0.0.1:9",
  },
  credentials: async () => ({ apiKey: ["mock", "test", "key", "goal-honesty"].join("-") }),
};

function makeHarness(
  onTurn: (spec: Parameters<HarnessPlugin["openSession"]>[0]) => Promise<{ text: string }>,
): HarnessPlugin {
  return {
    id: "test-harness-honesty",
    name: "Test Harness Honesty",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: true,
      interactiveTerminal: false,
      compactionControl: "native_only",
      supportsResearch: true,
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(_prompt, turnOpts): AsyncIterable<HarnessEvent> {
          if (turnOpts?.signal?.aborted) {
            yield { type: "turn_end", stopReason: "cancelled" };
            return;
          }
          const out = await onTurn(spec);
          if (out.text) yield { type: "text_delta", delta: out.text };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "st-gh", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

async function seedEnv(tmp: string) {
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
  await registerDefaultJudge(pluginHost, {
    aaBlocks: [
      { a1: [10, 10.1], a2: [10.05, 9.95] },
      { a1: [10.02, 9.98], a2: [10.01, 9.99] },
      { a1: [9.97, 10.03], a2: [10.0, 10.02] },
    ],
  });
  const reposDir = path.join(tmp, "repos");
  const wtRoot = path.join(tmp, "wt");
  const snapshotDir = path.join(tmp, "snap");
  const scratchRoot = path.join(tmp, "scratch");
  await fs.mkdir(snapshotDir, { recursive: true });
  await fs.mkdir(scratchRoot, { recursive: true });
  const srv = await createControlServer({
    sql,
    bus,
    pluginHost,
    port: 0,
    noAuthLoopback: true,
    reposDir,
  });
  const worktrees = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir: wtRoot });
  await srv.record.dispatch({
    type: "machine.enrolled",
    machineId: "m-gh",
    devices: [{ id: "cpu-0", kind: "cpu", name: "CPU-0", cpuCores: 4, memoryBytes: 8e9 }],
    wallPlugin: "wall-host",
    wallVersion: "1.0.0",
  });
  await srv.record.dispatch({
    type: "machine.wall_checked",
    machineId: "m-gh",
    passed: true,
    proofDigest: "a".repeat(64),
  });
  await srv.record.dispatch({
    type: "machine.heartbeat",
    machineId: "m-gh",
    devices: [{ id: "cpu-0", drained: true }],
    activeJobs: [],
  });
  return { sql, bus, pluginHost, srv, worktrees, snapshotDir, scratchRoot };
}

describe("Goal progress, review+DAG frontier, and WIP regression honesty", () => {
  test("1. Deterministic + review goal (ram-offload) advances frontier on skipped review, unlocks downstream depends_on (receipts), marks untargeted goals unmeasured (not failing), and still requires review to promote", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gh-dag-"));
    const env = await seedEnv(tmp);
    try {
      const bareDir = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-gh-dag");
      const repoId = "repo-gh-dag";
      await env.worktrees.ensureBareMirror(repoId, bareDir.bareRepoPath);
      const yaml = [
        "name: goal-dag-honesty",
        "mode: goal",
        "device: cpu",
        "build: echo build-ok",
        "check: echo check-ok",
        "goals:",
        '  - { id: core-build, run: "./core-build" }',
        '  - { id: short-run, run: "./short-run", depends_on: [core-build] }',
        '  - { id: ram-offload, run: "./ram-offload", depends_on: [short-run], review: true }',
        '  - { id: receipts, run: "./receipts", depends_on: [short-run, ram-offload], review: true }',
        "git: { onChampion: none }",
      ].join("\n");
      const parsed = parseCampaignYaml(yaml);
      assert.ok(parsed.valid && parsed.manifest);
      const manifest = parsed.manifest;
      const runId = "run-gh-dag";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-gh-dag",
        mode: "goal",
        campaignYaml: yaml,
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      const goals = [
        { id: "core-build", run: "./core-build" },
        { id: "short-run", run: "./short-run" },
        { id: "ram-offload", run: "./ram-offload", review: true },
        { id: "receipts", run: "./receipts", review: true },
      ];
      let stepIdx = 0;
      let targetGoal = "ram-offload";
      let reviewerCalled = 0;
      let cleanRoomCalled = 0;
      const engine = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          stepIdx += 1;
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: `export const step = ${stepIdx};\n` },
            { callId: `w-dag-${stepIdx}`, signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: targetGoal,
            summary: `pass ${targetGoal}`,
            callIdPrefix: `dag-${stepIdx}`,
          });
          return { text: `done ${targetGoal}` };
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        onAdvisor: async (ef) => {
          if (ef.role === "reviewer") {
            reviewerCalled += 1;
            return { finding: { kind: "clean", severity: "low", summary: "All checks reviewed" } };
          }
          return { finding: { kind: "clean", severity: "low", summary: "Audit clean" } };
        },
        runJob: async (_job, ctx) => {
          if (ctx.cleanRoom) cleanRoomCalled += 1;
          const steps = ctx.steps ?? [];
          return {
            outcome: "ok",
            stepResults: steps.map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome: "ok" as const,
              exitCode: 0,
            })),
          };
        },
      });

      // Attempt 1: target core-build + short-run + ram-offload (leaving receipts untargeted)
      targetGoal = "ram-offload";
      const r1 = await engine.runGoalAttempt({
        runId,
        attemptId: "att-dag-1",
        laneId: "lane-1",
        repoId,
        editablePaths: ["src/**"],
        machineId: "m-gh",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        build: "echo build-ok",
        check: "echo check-ok",
        goals,
        goalValidation: "affected",
        targetGoalIds: ["core-build", "short-run", "ram-offload"],
        instructions: "Work",
        prompt: "Work",
      });

      assert.equal(r1.promoted, false, "cannot promote while receipts is untargeted & unreviewed");
      assert.equal(reviewerCalled, 0, "reviewer must wait until all deterministic checks pass");
      assert.equal(cleanRoomCalled, 0, "clean-room must wait until all public goals pass");
      assert.match(
        r1.verdict?.summary ?? "",
        /^Targeted goals passed \(3\/4 met; 1 not yet targeted\)$/,
      );

      const state1 = env.srv.record.getState();
      const run1 = state1.runs[runId];
      assert.ok(run1);
      assert.equal(
        run1.frontierAttemptId,
        "att-dag-1",
        "attempt passing ram-offload deterministically must advance the frontier",
      );
      assert.deepEqual(run1.frontierMetMask, ["core-build", "ram-offload", "short-run"]);

      // Goal progress projection: ram-offload is met (with reviewStatus='skipped'),
      // receipts is unmeasured (NOT failing!), and goalSummary.failing === 0!
      const det1 = await buildRunDetailProgress({ run: run1, state: state1, manifest });
      const byId1 = new Map((det1.goals ?? []).map((g) => [g.id, g]));
      assert.equal(byId1.get("ram-offload")?.status, "met");
      assert.equal(byId1.get("ram-offload")?.reviewRequired, true);
      assert.equal(byId1.get("ram-offload")?.reviewStatus, "skipped");
      assert.equal(byId1.get("receipts")?.status, "unmeasured");
      assert.equal(byId1.get("receipts")?.lastAttemptId, undefined);
      assert.equal(byId1.get("receipts")?.detail, undefined);
      assert.equal(
        byId1.get("receipts")?.waitingOnGoalIds,
        undefined,
        "receipts dependencies (short-run, ram-offload) are now met so receipts is unlocked",
      );

      const sum1 = summarizeRunForList({ run: run1, state: state1, manifest });
      assert.equal(sum1.goalSummary?.met, 3);
      assert.equal(sum1.goalSummary?.failing, 0);
      assert.equal(sum1.goalSummary?.reviewPending, false);

      // selectNextGoalForLane now unlocks receipts immediately!
      const nextSel = selectNextGoalForLane({
        goals: manifest.goals ?? [],
        metGoalIds: run1.frontierMetMask ?? [],
        laneId: "lane-1",
        activeLaneGoals: {},
      });
      assert.equal(nextSel?.goalId, "receipts");

      // Attempt 2: target receipts -> all 4 public goals pass -> clean-room + reviewer run -> promoted!
      targetGoal = "receipts";
      const r2 = await engine.runGoalAttempt({
        runId,
        attemptId: "att-dag-2",
        laneId: "lane-1",
        repoId,
        parentId: "att-dag-1",
        baseRef: r1.commitRef,
        editablePaths: ["src/**"],
        machineId: "m-gh",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        build: "echo build-ok",
        check: "echo check-ok",
        goals,
        goalValidation: "affected",
        targetGoalIds: ["receipts"],
        instructions: "Work",
        prompt: "Work",
      });
      assert.equal(cleanRoomCalled, 1, "clean-room sweep must execute before promotion");
      assert.equal(reviewerCalled, 1, "reviewer panel must execute before promotion");
      assert.equal(r2.verdict?.outcome, "pass");
      assert.equal(r2.promoted, true);
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("2. WIP repair attempt automatically re-runs regressed frontier goals instead of marking them Not targeted", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-gh-wip-"));
    const env = await seedEnv(tmp);
    try {
      const bareDir = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-gh-wip");
      const repoId = "repo-gh-wip";
      await env.worktrees.ensureBareMirror(repoId, bareDir.bareRepoPath);
      const runId = "run-gh-wip";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-gh-wip",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      const goals = [
        { id: "g-build", run: "./build" },
        { id: "g-short", run: "./short" },
        { id: "g-long", run: "./long" },
        { id: "g-extra", run: "./extra" },
      ];
      let turnIdx = 0;
      let shortShouldFail = false;
      const goalStepsByAttempt = new Map<string, string[]>();

      const engine = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          turnIdx += 1;
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: `export const wip = ${turnIdx};\n` },
            { callId: `w-wip-${turnIdx}`, signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: turnIdx === 1 ? "g-short" : "g-long",
            summary: `wip turn ${turnIdx}`,
            callIdPrefix: `wip-${turnIdx}`,
          });
          return { text: "edited" };
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async (job, ctx) => {
          const ranGoals = (ctx.steps ?? []).filter((s) => s.kind === "goal").map((s) => s.id);
          if (!ctx.cleanRoom && job.attemptId) {
            goalStepsByAttempt.set(job.attemptId, ranGoals);
          }
          const anyFail = shortShouldFail && ranGoals.includes("g-short");
          return {
            outcome: anyFail ? "invalid" : "ok",
            stepResults: (ctx.steps ?? []).map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome:
                s.kind === "goal" && s.id === "g-short" && shortShouldFail
                  ? ("invalid" as const)
                  : ("ok" as const),
              exitCode: s.kind === "goal" && s.id === "g-short" && shortShouldFail ? 1 : 0,
            })),
          };
        },
      });

      // Attempt 1: establishes frontier with [g-build, g-short]
      const r1 = await engine.runGoalAttempt({
        runId,
        attemptId: "att-wip-1",
        laneId: "lane-1",
        repoId,
        editablePaths: ["src/**"],
        machineId: "m-gh",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        goals,
        goalValidation: "affected",
        targetGoalIds: ["g-build", "g-short"],
        instructions: "Work",
        prompt: "Work",
      });
      assert.equal(env.srv.record.getState().runs[runId]?.frontierAttemptId, "att-wip-1");
      assert.deepEqual(env.srv.record.getState().runs[runId]?.frontierMetMask, [
        "g-build",
        "g-short",
      ]);

      // Attempt 2: targets g-long, passes g-long, but REGRESSES g-short -> becomes WIP head
      shortShouldFail = true;
      const r2 = await engine.runGoalAttempt({
        runId,
        attemptId: "att-wip-2",
        laneId: "lane-1",
        repoId,
        parentId: "att-wip-1",
        baseRef: r1.commitRef,
        editablePaths: ["src/**"],
        machineId: "m-gh",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        goals,
        goalValidation: "affected",
        targetGoalIds: ["g-long"],
        instructions: "Work",
        prompt: "Work",
      });
      assert.equal(env.srv.record.getState().runs[runId]?.frontierAttemptId, "att-wip-1");
      assert.equal(env.srv.record.getState().runs[runId]?.wipHeadAttemptId, "att-wip-2");

      // Attempt 3: WIP repair from att-wip-2 targeting g-long -> MUST also re-run regressed g-short!
      shortShouldFail = false;
      await engine.runGoalAttempt({
        runId,
        attemptId: "att-wip-3",
        laneId: "lane-1",
        repoId,
        parentId: "att-wip-2",
        baseRef: r2.commitRef,
        editablePaths: ["src/**"],
        machineId: "m-gh",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        goals,
        goalValidation: "affected",
        targetGoalIds: ["g-long"],
        instructions: "Work",
        prompt: "Work",
      });

      const ranOn3 = goalStepsByAttempt.get("att-wip-3") ?? [];
      assert.ok(
        ranOn3.includes("g-short"),
        `WIP repair att-wip-3 must re-run regressed frontier goal g-short, got: ${ranOn3.join(", ")}`,
      );
      assert.ok(ranOn3.includes("g-long"));
      assert.equal(
        env.srv.record.getState().runs[runId]?.frontierAttemptId,
        "att-wip-3",
        "fixing g-short alongside g-long must advance frontier to att-wip-3",
      );
      assert.deepEqual(env.srv.record.getState().runs[runId]?.frontierMetMask, [
        "g-build",
        "g-long",
        "g-short",
      ]);
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("3. Legacy persisted Not targeted goalChecks and targeted active jobs project honest unmeasured/waiting statuses with 0 false failures", async () => {
    const yaml = [
      "name: legacy-honest-progress",
      "mode: goal",
      "device: cpu",
      "build: echo build",
      "goals:",
      '  - { id: g-build, run: "./build" }',
      '  - { id: g-short, run: "./short", depends_on: [g-build] }',
      '  - { id: g-long, run: "./long", depends_on: [g-short] }',
      '  - { id: g-2x-short, run: "./2x-short", depends_on: [g-build] }',
      '  - { id: g-2x-med, run: "./2x-med", depends_on: [g-2x-short] }',
      "git: { onChampion: none }",
    ].join("\n");
    const parsed = parseCampaignYaml(yaml);
    assert.ok(parsed.valid && parsed.manifest);
    const manifest = parsed.manifest;

    let state = M.createInitialState();
    const apply = (ev: M.DomainEvent) => {
      state = M.reduce(state, ev, 1_760_000_000_000).state;
    };
    const runId = "run-legacy-proj";
    apply({
      type: "machine.enrolled",
      machineId: "m-1",
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "CPU",
          cpuCores: 4,
          memoryBytes: 8e9,
          capabilities: ["cpu"],
        },
      ],
    });
    apply({
      type: "machine.wall_checked",
      machineId: "m-1",
      passed: true,
      proofDigest: "e".repeat(64),
    });
    apply({
      type: "machine.heartbeat",
      machineId: "m-1",
      devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
      activeJobs: [],
    });
    apply({
      type: "run.created",
      runId,
      campaignId: "cmp-legacy",
      mode: "goal",
      campaignYaml: yaml,
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
    });
    apply({
      type: "attempt.submitted",
      runId,
      laneId: "lane-1",
      attemptId: "att-1",
      commitRef: "a".repeat(40),
      summary: "pass short",
      targetGoalIds: ["g-short"],
    });
    // Legacy verdict WITHOUT explicit notTargeted:true flag (only detail: "Not targeted in this attempt")
    apply({
      type: "attempt.judged",
      runId,
      attemptId: "att-1",
      verdict: {
        outcome: "fail",
        summary: "Goal checks failed: verifiers, review",
        details: {
          buildPassed: true,
          checkPassed: true,
          goalStage: "check_ok_partial_goals",
          passedGoalIds: ["g-build", "g-short"],
          goalChecks: [
            { goalId: "g-build", command: "./build", passed: true },
            { goalId: "g-short", command: "./short", passed: true },
            {
              goalId: "g-long",
              command: "./long",
              passed: false,
              detail: "Not targeted in this attempt",
            },
            {
              goalId: "g-2x-short",
              command: "./2x-short",
              passed: false,
              detail: "Not targeted in this attempt",
            },
            {
              goalId: "g-2x-med",
              command: "./2x-med",
              passed: false,
              detail: "Not targeted in this attempt",
            },
          ],
        },
      },
      judgePlugin: "thermite-stat-judge",
      judgeVersion: "1.0.0",
    });

    const runIdle = state.runs[runId];
    assert.ok(runIdle);
    const detIdle = await buildRunDetailProgress({ run: runIdle, state, manifest });
    const idleById = new Map((detIdle.goals ?? []).map((g) => [g.id, g]));
    assert.equal(idleById.get("g-build")?.status, "met");
    assert.equal(idleById.get("g-short")?.status, "met");
    assert.equal(idleById.get("g-long")?.status, "unmeasured");
    assert.equal(idleById.get("g-long")?.lastAttemptId, undefined);
    assert.equal(idleById.get("g-long")?.detail, undefined);
    assert.equal(idleById.get("g-2x-short")?.status, "unmeasured");
    assert.equal(idleById.get("g-2x-med")?.status, "unmeasured");
    assert.deepEqual(idleById.get("g-2x-med")?.waitingOnGoalIds, ["g-2x-short"]);

    const sumIdle = summarizeRunForList({ run: runIdle, state, manifest });
    assert.equal(sumIdle.goalSummary?.met, 2);
    assert.equal(sumIdle.goalSummary?.failing, 0);

    // While an active job targets ONLY g-long, ONLY g-long should show "building";
    // untargeted g-2x-short and g-2x-med must remain "unmeasured" with no stale detail!
    apply({
      type: "attempt.submitted",
      runId,
      laneId: "lane-1",
      attemptId: "att-2",
      parentId: "att-1",
      commitRef: "b".repeat(40),
      summary: "try long",
      targetGoalIds: ["g-long"],
    });
    apply({
      type: "job.dispatched",
      jobId: "job-att-2",
      runId,
      laneId: "lane-1",
      attemptId: "att-2",
      machineId: "m-1",
      deviceIds: ["cpu-0"],
      kind: "experiment",
      deadlineAt: 1_760_000_060_000,
    });
    const runActive = state.runs[runId];
    assert.ok(runActive);
    const detActive = await buildRunDetailProgress({ run: runActive, state, manifest });
    const actById = new Map((detActive.goals ?? []).map((g) => [g.id, g]));
    assert.equal(actById.get("g-build")?.status, "met");
    assert.equal(actById.get("g-short")?.status, "met");
    assert.equal(actById.get("g-long")?.status, "building");
    assert.equal(actById.get("g-long")?.detail, undefined);
    assert.equal(actById.get("g-2x-short")?.status, "unmeasured");
    assert.equal(actById.get("g-2x-med")?.status, "unmeasured");
    assert.equal(actById.get("g-2x-med")?.detail, undefined);
  });
});
