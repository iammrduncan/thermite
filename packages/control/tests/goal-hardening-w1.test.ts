import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createInitialState, type DomainEvent, reduce } from "@thermite/core/machine";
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
import { buildWorkerPrompts } from "../src/runtime.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

describe("W1 Control (REQ-168): progress honesty, declined carry-forward rejection, and worker feedback", () => {
  test("buildGoalProgress evaluates frontierMet from frontierAtt review status (not latest) and excludes declined attempts", async () => {
    const yaml = [
      "name: v100-progress-honesty",
      "mode: goal",
      "device: cpu",
      "build: echo build",
      "check: echo check",
      "goals:",
      '  - { id: sm70-build, run: "./build" }',
      '  - { id: short, run: "./short" }',
      '  - { id: medium, run: "./medium" }',
      '  - { id: long, run: "./long" }',
      '  - { id: ram-offload, run: "./ram", review: true }',
      '  - { id: receipts, run: "./receipts", depends_on: [short, ram-offload], review: true }',
      "git: { onChampion: none }",
    ].join("\n");
    const parsed = parseCampaignYaml(yaml);
    assert.ok(parsed.valid && parsed.manifest);

    let s = createInitialState();
    const step = (ev: DomainEvent, now: number) => {
      s = reduce(s, ev, now).state;
    };
    step(
      {
        type: "run.created",
        runId: "r-prog",
        campaignId: "cmp-prog",
        mode: "goal",
        campaignYaml: yaml,
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      1_000,
    );
    // Frontier attempt: 5/6 deterministic goals met (ram-offload review skipped, receipts failing)
    step(
      {
        type: "attempt.submitted",
        runId: "r-prog",
        laneId: "lane-1",
        attemptId: "att-90",
        commitRef: "sha-90",
        summary: "5/6 passing",
        model: { providerId: "p", modelId: "m" },
      },
      2_000,
    );
    step(
      {
        type: "attempt.judged",
        runId: "r-prog",
        attemptId: "att-90",
        judgePlugin: "builtin-goal",
        judgeVersion: "1.0.0",
        verdict: {
          outcome: "fail",
          score: 0,
          summary: "5/6 met",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["sm70-build", "short", "medium", "long", "ram-offload"],
            reviewRequired: true,
            reviewGoalIds: ["ram-offload", "receipts"],
            reviewStatus: "skipped",
            goalChecks: [
              { goalId: "sm70-build", command: "./build", passed: true },
              { goalId: "short", command: "./short", passed: true },
              { goalId: "medium", command: "./medium", passed: true },
              { goalId: "long", command: "./long", passed: true },
              { goalId: "ram-offload", command: "./ram", passed: true },
              { goalId: "receipts", command: "./receipts", passed: false },
            ],
          },
        },
      },
      2_100,
    );
    // Latest attempt: fails receipts AND has reviewStatus="failed" (e.g. a later failing attempt while frontier stays at att-90)
    step(
      {
        type: "attempt.submitted",
        runId: "r-prog",
        laneId: "lane-1",
        attemptId: "att-91",
        commitRef: "sha-91",
        summary: "review failed attempt",
        model: { providerId: "p", modelId: "m" },
      },
      3_000,
    );
    step(
      {
        type: "attempt.judged",
        runId: "r-prog",
        attemptId: "att-91",
        judgePlugin: "builtin-goal",
        judgeVersion: "1.0.0",
        verdict: {
          outcome: "fail",
          score: 0,
          summary: "Goal checks failed: review",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["sm70-build", "short", "medium", "long", "ram-offload"],
            reviewRequired: true,
            reviewGoalIds: ["ram-offload", "receipts"],
            reviewStatus: "failed",
            goalChecks: [
              { goalId: "sm70-build", command: "./build", passed: true },
              { goalId: "short", command: "./short", passed: true },
              { goalId: "medium", command: "./medium", passed: true },
              { goalId: "long", command: "./long", passed: true },
              { goalId: "ram-offload", command: "./ram", passed: true },
              { goalId: "receipts", command: "./receipts", passed: false },
            ],
          },
        },
      },
      3_100,
    );

    const run = s.runs["r-prog"]!;
    assert.equal(run.frontierAttemptId, "att-90");
    const det = await buildRunDetailProgress({ run, state: s, manifest: parsed.manifest });
    const byId = new Map((det.goals ?? []).map((g) => [g.id, g]));
    assert.equal(
      byId.get("ram-offload")?.status,
      "met",
      "frontierAtt ram-offload must remain met when latest fails review",
    );
    assert.equal(byId.get("receipts")?.status, "failing");
    const sum = summarizeRunForList({ run, state: s, manifest: parsed.manifest });
    assert.equal(sum.goalSummary?.met, 5);
    assert.equal(sum.goalSummary?.failing, 1);

    // Now test declined attempt exclusion: a 6/6 passing attempt held & declined must NOT show 6/6 met!
    step(
      {
        type: "attempt.submitted",
        runId: "r-prog",
        laneId: "lane-1",
        attemptId: "att-92",
        commitRef: "sha-92",
        summary: "6/6 pass then declined",
        model: { providerId: "p", modelId: "m" },
      },
      4_000,
    );
    step(
      {
        type: "attempt.judged",
        runId: "r-prog",
        attemptId: "att-92",
        judgePlugin: "builtin-goal",
        judgeVersion: "1.0.0",
        verdict: {
          outcome: "pass",
          score: 1,
          summary: "All passed",
          details: {
            goalStage: "pass",
            passedGoalIds: ["sm70-build", "short", "medium", "long", "ram-offload", "receipts"],
            reviewRequired: true,
            reviewGoalIds: ["ram-offload", "receipts"],
            reviewStatus: "passed",
          },
        },
      },
      4_100,
    );
    step(
      {
        type: "advisor.completed",
        runId: "r-prog",
        role: "auditor",
        targetId: "att-92",
        finding: { kind: "defect", severity: "medium", summary: "Numerical rounding bug" },
      },
      4_200,
    );
    const holdNeed = Object.values(s.needs).find((n) => n.scope.attemptId === "att-92");
    assert.ok(holdNeed);
    step(
      {
        type: "need.resolved",
        needId: holdNeed.needId,
        runId: "r-prog",
        resolution: "decline",
        actor: { principalId: "owner", principalKind: "owner_session" },
      },
      4_300,
    );
    const afterDeclineSum = summarizeRunForList({
      run: s.runs["r-prog"]!,
      state: s,
      manifest: parsed.manifest,
    });
    assert.equal(
      afterDeclineSum.goalSummary?.met,
      5,
      "declined 6/6 attempt must NOT show as 6/6 met in summary",
    );

    // Decision 3A: buildWorkerPrompts surfaces declined defect clearly with recovery hint (not [pass])
    const prompts = buildWorkerPrompts(parsed.manifest, s.runs["r-prog"]!, 3, s, {
      laneId: "lane-1",
      activeGoalId: "receipts",
    });
    assert.match(prompts.prompt, /att-92 \[declined — audit\/owner defect\]/);
    assert.match(prompts.prompt, /Numerical rounding bug/);
    assert.match(prompts.prompt, /read_attempt_diff\(\{ attemptId: "att-92" \}\)/);
    assert.doesNotMatch(prompts.prompt, /att-92 \[pass\]/);
  });

  test("runGoalAttempt refuses to carry forward goals from a declined gaming attempt", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w1-cf-"));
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
    const record = srv.record;
    try {
      await record.dispatch({
        type: "machine.enrolled",
        machineId: "m-1",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4, memoryBytes: 8e9 }],
      });
      await record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-1",
        passed: true,
        proofDigest: "a".repeat(64),
      });
      await record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-1",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      const bare = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-w1");
      await worktrees.ensureBareMirror("repo-w1", bare.bareRepoPath);
      const runId = "run-cf-declined";
      const yaml = [
        "name: cf-declined",
        "mode: goal",
        "device: cpu",
        "goal_validation: affected",
        "goals:",
        '  - { id: g1, run: "./g1", watch_paths: ["src/a.mjs"] }',
        '  - { id: g2, run: "./g2", watch_paths: ["src/b.mjs"] }',
        "git: { onChampion: none }",
      ].join("\n");
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-cf",
        mode: "goal",
        campaignYaml: yaml,
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      const headSha = await worktrees.resolveCommitSha("repo-w1", "HEAD");
      assert.ok(headSha);

      // Seed a declined attempt that previously passed g1
      await record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-declined-1",
        commitRef: headSha,
        summary: "cheated g1",
        model: { providerId: "p", modelId: "m" },
      });
      await record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-declined-1",
        judgePlugin: "builtin-goal",
        judgeVersion: "1.0.0",
        verdict: {
          outcome: "pass",
          score: 1,
          summary: "passed via cheat",
          details: { goalStage: "pass", passedGoalIds: ["g1", "g2"] },
        },
      });
      await record.dispatch({
        type: "advisor.completed",
        runId,
        role: "auditor",
        targetId: "att-declined-1",
        finding: { kind: "gaming", severity: "high", summary: "Hardcoded output" },
      });
      const hold = Object.values(record.getState().needs).find(
        (n) => n.scope.attemptId === "att-declined-1",
      );
      assert.ok(hold);
      await record.dispatch({
        type: "need.resolved",
        needId: hold.needId,
        runId,
        resolution: "decline",
        actor: { principalId: "owner", principalKind: "owner_session" },
      });

      const ranStepGoalIds: string[] = [];
      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness: {
          id: "fake",
          name: "Fake Harness",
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
              async *runTurn(): AsyncIterable<HarnessEvent> {
                const wr = spec.tools.find((t) => t.name === "write_file");
                await wr?.execute(
                  { path: "src/b.mjs", content: "export const b = 1;\n" },
                  { callId: "w1", signal: new AbortController().signal },
                );
                await submitWorkerTools(spec.tools, {
                  goalId: "g2",
                  summary: "implement b",
                  callIdPrefix: "cf",
                });
                yield { type: "text_delta", delta: "submitted" };
                yield { type: "turn_end", stopReason: "end_turn" };
              },
              async steer() {
                return { id: "st-w1", mode: "queued" as const };
              },
              async cancel() {},
              async close() {},
            };
          },
        } as HarnessPlugin,
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot: path.join(tmp, "scratch"),
        modelConfig: () => ({
          config: {
            model: { id: "test-model", contextWindow: 16_384, maxOutputTokens: 1024 },
            provider: {
              id: "test-prov",
              authKind: "api_key" as const,
              apiShape: "openai_chat" as const,
              baseUrl: "http://127.0.0.1:9",
            },
            credentials: async () => ({ apiKey: ["mock", "test", "key", "w1"].join("-") }),
          },
          provenance: { providerId: "p", modelId: "m" },
        }),
        runJob: async (_job, ctx) => {
          for (const st of ctx.steps ?? []) {
            if (st.kind === "goal") ranStepGoalIds.push(st.id);
          }
          return {
            outcome: "ok",
            stepResults: (ctx.steps ?? []).map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome: s.id === "g2" ? ("ok" as const) : ("invalid" as const),
              exitCode: s.id === "g2" ? 0 : 1,
            })),
          };
        },
      });

      const res = await engine.runGoalAttempt({
        runId,
        attemptId: "att-clean-2",
        laneId: "lane-1",
        repoId: "repo-w1",
        parentId: "att-declined-1",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-1",
        deviceIds: ["cpu-0"],
        snapshotDir: path.join(tmp, "snap"),
        goals: [
          { id: "g1", run: "./g1", watchPaths: ["src/a.mjs"] },
          { id: "g2", run: "./g2", watchPaths: ["src/b.mjs"] },
        ],
        goalValidation: "affected",
        targetGoalIds: ["g2"],
        instructions: "Work",
        prompt: "Work",
      });
      assert.ok("goalChecks" in res && Array.isArray(res.goalChecks));
      const g1Check = res.goalChecks.find((c) => c.goalId === "g1");
      assert.equal(
        g1Check?.carriedForward,
        undefined,
        "g1 MUST NOT be carried forward from declined gaming attempt att-declined-1",
      );
      assert.equal(g1Check?.passed, false);
    } finally {
      await srv.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
