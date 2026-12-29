import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { parseCampaignYaml } from "@thermite/core/campaign";
import {
  createInitialState,
  type DomainEvent,
  reduce,
  selectActiveDirectives,
} from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import { buildRunSummaryContext } from "../src/engine/advisors.ts";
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

function createW4WorkerHarness(tag: string): HarnessPlugin {
  let n = 0;
  return {
    id: `w4-worker-${tag}`,
    name: "W4 Worker",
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
        async *runTurn(prompt): AsyncIterable<HarnessEvent> {
          n += 1;
          const write = spec.tools.find((t) => t.name === "write_file");
          await write?.execute(
            { path: `src/w4_${tag}_${n}.txt`, content: `v=${n}\n` },
            { callId: `w4-${n}`, signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            summary: `W4 candidate ${n}`,
            prompt,
            instructions: spec.instructions,
            callIdPrefix: `w4-sub-${n}`,
          });
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "st", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe("W4 (REQ-171): Scoped Reviewer-First Pipeline, Decision 2A Severity, Lane-Scoped Directives & Soft Sibling Awareness", () => {
  test("allPublicMet + blocking Reviewer defect runs 0 Clean-Room jobs, persists reviewFindingSummary, and surfaces it in worker feedback", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w4-revfirst-"));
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
      const bare = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-w4");
      await worktrees.ensureBareMirror("repo-w4", bare.bareRepoPath);
      const headSha = await worktrees.resolveCommitSha("repo-w4", "HEAD");
      assert.ok(headSha);

      await record.dispatch({
        type: "machine.enrolled",
        machineId: "m-w4",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4, memoryBytes: 8e9 }],
      });
      await record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-w4",
        passed: true,
        proofDigest: "e".repeat(64),
      });
      await record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-w4",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });

      const yaml = [
        "name: w4-goal",
        "mode: goal",
        "objective: Implement real kernel with zero stubbing on target device",
        "device: cpu",
        "editable_paths: ['src/**']",
        "goals:",
        '  - { id: g1, run: "./g1", review: true }',
        '  - { id: r-only, run: "true", review: true }',
        '  - { id: h1, run: "./h1", hidden: true }',
        "git: { onChampion: none }",
      ].join("\n");
      const parsed = parseCampaignYaml(yaml);
      assert.ok(
        parsed.valid && parsed.manifest,
        `expected valid yaml: ${JSON.stringify(parsed.errors)}`,
      );

      const runId = "run-w4-1";
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-w4-1",
        mode: "goal",
        campaignYaml: yaml,
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      const callOrder: string[] = [];
      let cleanRoomCalls = 0;
      let reviewerCalls = 0;
      let reviewerMode: "medium_defect" | "low_defect" = "medium_defect";
      let cleanRoomHiddenOk = false;

      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness: createW4WorkerHarness("rev"),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        onAdvisor: async (ef) => {
          if (ef.role === "reviewer") {
            reviewerCalls += 1;
            callOrder.push("reviewer");
            if (reviewerMode === "medium_defect") {
              return {
                finding: {
                  kind: "defect",
                  severity: "medium",
                  summary: "Real functional bug: missing bounds check in kernel path",
                },
                directives: [
                  {
                    id: "rev-dir-1",
                    kind: "constraint",
                    instruction: "Add bounds check before pointer dereference",
                    sourceRole: "reviewer",
                    createdAt: Date.now(),
                  },
                ],
              };
            }
            return {
              finding: {
                kind: "defect",
                severity: "low",
                summary: "Minor style nit: consider renaming temporary variable",
              },
              directives: [],
            };
          }
          return { finding: { kind: "clean", summary: "Clean audit." } };
        },
        runJob: async (_job, ctx) => {
          if (ctx.executionRole === "worker_preview") {
            return {
              outcome: "ok",
              passed: true,
              stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
            };
          }
          if (ctx.cleanRoom === true || ctx.executionRole === "clean_room") {
            cleanRoomCalls += 1;
            callOrder.push("clean_room");
            return {
              outcome: "ok",
              passed: cleanRoomHiddenOk,
              stepResults: [
                { id: "g1", kind: "goal", outcome: "ok", exitCode: 0 },
                {
                  id: "h1",
                  kind: "goal",
                  outcome: cleanRoomHiddenOk ? "ok" : "invalid",
                  exitCode: cleanRoomHiddenOk ? 0 : 1,
                },
              ],
            };
          }
          callOrder.push("incremental_judge");
          return {
            outcome: "ok",
            passed: true,
            stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
          };
        },
        modelConfig: () => ({
          config: {
            model: { id: "m", contextWindow: 16_384, maxOutputTokens: 512 },
            provider: {
              id: "p",
              authKind: "api_key" as const,
              apiShape: "openai_chat" as const,
              baseUrl: "http://127.0.0.1:9",
            },
            credentials: async () => ({ apiKey: ["mock", "key", "w4"].join("-") }),
          },
          provenance: { providerId: "p", modelId: "m" },
        }),
      });

      // Part A: Medium-severity Reviewer defect -> 0 Clean-Room jobs, reviewFindingSummary persisted & surfaced!
      const resA = await engine.runGoalAttempt({
        runId,
        attemptId: "att-w4-a",
        laneId: "lane-1",
        repoId: "repo-w4",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-w4",
        deviceIds: ["cpu-0"],
        snapshotDir,
        goals: [
          { id: "g1", run: "./g1", review: true },
          { id: "r-only", run: "", review: true },
          { id: "h1", run: "./h1", hidden: true },
        ],
        targetGoalIds: ["g1"],
        instructions: "work",
        prompt: "work",
      });
      assert.equal(reviewerCalls, 1, "Reviewer must run on allPublicMet");
      assert.equal(
        cleanRoomCalls,
        0,
        "Blocking Reviewer defect MUST skip Clean-Room (0 Clean-Room GPU burn!)",
      );
      assert.deepEqual(callOrder, ["incremental_judge", "reviewer"]);
      assert.equal(resA.verdict?.outcome, "fail");
      const detA = resA.verdict?.details as Record<string, unknown>;
      assert.equal(detA.reviewStatus, "failed");
      assert.equal(detA.goalStage, "all_det_pass");
      assert.equal(
        detA.reviewFindingSummary,
        "Real functional bug: missing bounds check in kernel path",
      );
      assert.ok(
        Array.isArray(detA.passedGoalIds) &&
          detA.passedGoalIds.includes("g1") &&
          !detA.passedGoalIds.includes("r-only"),
        "g1 det+review retained at all_det_pass, empty-run r-only excluded",
      );

      // Worker prompt surfaces reviewFindingSummary cleanly!
      const promptAfterA = buildWorkerPrompts(
        parsed.manifest,
        record.getState().runs[runId]!,
        2,
        record.getState(),
        { laneId: "lane-1" },
      );
      assert.match(
        promptAfterA.prompt,
        /Reviewer finding: Real functional bug: missing bounds check in kernel path/,
      );

      // Part B (Decision 2A): low-severity Reviewer defect PASSES Reviewer and proceeds to Clean-Room;
      // when Clean-Room hidden check fails -> verdict.outcome === "fail", cleanRoomVerified === false,
      // reviewStatus === "passed", NEVER promotes, and NEVER credits empty-run r-only!
      callOrder.length = 0;
      reviewerMode = "low_defect";
      cleanRoomHiddenOk = false;
      const resB = await engine.runGoalAttempt({
        runId,
        attemptId: "att-w4-b",
        laneId: "lane-1",
        repoId: "repo-w4",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-w4",
        deviceIds: ["cpu-0"],
        snapshotDir,
        goals: [
          { id: "g1", run: "./g1", review: true },
          { id: "r-only", run: "", review: true },
          { id: "h1", run: "./h1", hidden: true },
        ],
        targetGoalIds: ["g1"],
        instructions: "work",
        prompt: "work",
      });
      assert.deepEqual(
        callOrder,
        ["incremental_judge", "reviewer", "clean_room"],
        "Reviewer MUST run before Clean-Room; low-severity defect passes Reviewer (2A) into Clean-Room",
      );
      assert.equal(cleanRoomCalls, 1);
      assert.equal(resB.promoted, false);
      assert.equal(resB.verdict?.outcome, "fail");
      const detB = resB.verdict?.details as Record<string, unknown>;
      assert.equal(
        detB.reviewStatus,
        "passed",
        "low-severity defect is non-blocking (Decision 2A)",
      );
      assert.equal(detB.cleanRoomVerified, false);
      assert.equal(detB.hiddenPassed, false);
      assert.ok(
        Array.isArray(detB.passedGoalIds) && !detB.passedGoalIds.includes("r-only"),
        "empty-run review-only goal MUST NOT be credited when Clean-Room fails",
      );
    } finally {
      await srv.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("buildRunSummaryContext injects campaign scope, public goals, full changedFiles, diffStat, and recent epoch Reviewer findings with 0 hidden leaks", () => {
    const yaml = [
      "name: scope-check",
      "mode: goal",
      "objective: Optimize target compute backend without touching unrelated archs",
      "device: cuda",
      "editable_paths: ['src/cuda/**', 'include/**']",
      "goals:",
      '  - { id: g-pub, run: "./test-pub", review: true }',
      '  - { id: g-secret, run: "./secret-eval --token=xyz", hidden: true }',
      "git: { onChampion: none }",
    ].join("\n");
    let s = createInitialState();
    const step = (ev: DomainEvent, now: number) => {
      s = reduce(s, ev, now).state;
    };
    step(
      {
        type: "run.created",
        runId: "r-ctx",
        campaignId: "cmp-ctx",
        mode: "goal",
        campaignYaml: yaml,
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      },
      1_000,
    );
    // Prior attempt with Reviewer finding in epoch 1
    step(
      {
        type: "attempt.submitted",
        runId: "r-ctx",
        laneId: "lane-1",
        attemptId: "att-prev",
        commitRef: "sha-prev",
        summary: "prev",
        changedFiles: ["src/cuda/a.cu"],
        judgeEpoch: 1,
      },
      1_100,
    );
    step(
      {
        type: "attempt.judged",
        runId: "r-ctx",
        attemptId: "att-prev",
        judgePlugin: "goal",
        judgeVersion: "1.0.0",
        judgeEpoch: 1,
        verdict: {
          outcome: "fail",
          metrics: {},
          details: {
            reviewStatus: "failed",
            reviewFindingSummary: "Prior finding: missing synchronization barrier in kernel A",
            passedGoalIds: ["g-pub"],
          },
        },
      },
      1_200,
    );
    // Current target attempt with changedFiles
    step(
      {
        type: "attempt.submitted",
        runId: "r-ctx",
        laneId: "lane-1",
        attemptId: "att-cur",
        commitRef: "sha-cur",
        summary: "cur fix",
        changedFiles: ["src/cuda/a.cu", "include/b.h", "src/cuda/c.cu"],
        judgeEpoch: 1,
      },
      1_300,
    );

    const ctx = buildRunSummaryContext(
      {
        kind: "trigger_advisor",
        runId: "r-ctx",
        role: "reviewer",
        targetId: "att-cur",
        reason: "goal_review_panel",
        deadlineAt: 20_000,
      },
      s.runs["r-ctx"]!,
      s,
      1_400,
      {
        cumulativeDiff: "diff --git a/src/cuda/a.cu b/src/cuda/a.cu\n+__syncthreads();\n",
        diffStat: " src/cuda/a.cu | 2 ++\n include/b.h | 4 ++++\n",
        hiddenEvidence: "SECRET_HIDDEN_ORACLE_TOKEN_999",
      },
    );
    assert.match(ctx, /Optimize target compute backend without touching unrelated archs/);
    assert.match(ctx, /Target device: cuda/);
    assert.match(ctx, /Editable paths: src\/cuda\/\*\*, include\/\*\*/);
    assert.match(ctx, /g-pub/);
    assert.match(ctx, /src\/cuda\/a\.cu, include\/b\.h, src\/cuda\/c\.cu/);
    assert.match(ctx, /src\/cuda\/a\.cu \| 2 \+\+/);
    assert.match(ctx, /Prior finding: missing synchronization barrier in kernel A/);
    // Zero hidden leaks!
    assert.doesNotMatch(ctx, /g-secret/);
    assert.doesNotMatch(ctx, /secret-eval/);
    assert.doesNotMatch(ctx, /SECRET_HIDDEN_ORACLE_TOKEN_999/);
  });

  test("Reviewer directives scope to targetAttempt.laneId (sibling clean pass does not wipe lane-1 directives) AND buildWorkerPrompts renders soft sibling awareness", () => {
    const yaml = [
      "name: sibling-aware",
      "mode: goal",
      "device: cpu",
      "editable_paths: ['src/**']",
      "goals:",
      '  - { id: g1, run: "./g1", review: true }',
      '  - { id: g2, run: "./g2" }',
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
        runId: "r-sib",
        campaignId: "cmp-sib",
        mode: "goal",
        campaignYaml: yaml,
        config: {
          mode: "goal",
          live: false,
          parallelism: { workerLanes: 2, judgeConcurrency: 2 },
          gitPolicy: { onChampion: "none" },
        },
      },
      1_000,
    );
    // lane-1 submits att-l1, Reviewer flags defect with unscoped directive -> must default-scope to lane-1!
    step(
      {
        type: "attempt.submitted",
        runId: "r-sib",
        laneId: "lane-1",
        attemptId: "att-l1",
        commitRef: "sha-l1",
        summary: "lane-1 fix for g1",
        targetGoalIds: ["g1"],
      },
      1_100,
    );
    step(
      {
        type: "advisor.completed",
        runId: "r-sib",
        role: "reviewer",
        targetId: "att-l1",
        finding: { kind: "defect", severity: "medium", summary: "Fix edge case in lane-1" },
        directives: [
          {
            id: "d-rev-l1",
            kind: "constraint",
            instruction: "Handle empty tensor input in kernel",
            sourceRole: "reviewer",
            createdAt: 1_150,
          },
        ],
      },
      1_150,
    );
    // lane-2 submits att-l2 (in-flight) and gets a clean Reviewer pass -> MUST NOT wipe lane-1's directive!
    step(
      {
        type: "attempt.submitted",
        runId: "r-sib",
        laneId: "lane-2",
        attemptId: "att-l2",
        commitRef: "sha-l2",
        summary: "lane-2 parallel candidate for g2",
        targetGoalIds: ["g2"],
      },
      1_200,
    );
    step(
      {
        type: "advisor.completed",
        runId: "r-sib",
        role: "reviewer",
        targetId: "att-l2",
        finding: { kind: "clean", summary: "lane-2 looks clean" },
        directives: [],
      },
      1_250,
    );
    const lane1Dirs = selectActiveDirectives(s.runs["r-sib"]!, "lane-1", 1_300);
    assert.ok(
      lane1Dirs.some((d) => d.id === "d-rev-l1"),
      "clean Reviewer pass on lane-2 MUST NOT wipe lane-1's active Reviewer directive",
    );

    // lane-1 sees soft sibling in-flight awareness of att-l2 in buildWorkerPrompts!
    const promptL1 = buildWorkerPrompts(parsed.manifest, s.runs["r-sib"]!, 2, s, {
      laneId: "lane-1",
    });
    assert.match(promptL1.prompt, /Sibling lane activity/);
    assert.match(promptL1.prompt, /att-l2/);
    assert.match(promptL1.prompt, /lane-2/);
  });
});
