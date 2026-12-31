import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import type * as M from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import type { JobDispatchPayload } from "../src/bus/control-bus.ts";
import {
  bootControlRuntime,
  createCampaignEngine,
  createControlServer,
  createStatisticalJudgePlugin,
  createWallToolsPlugin,
  createWorktreeManager,
  evaluateBlock2OffRamp,
  evaluateDeterministicPair,
  evaluatePairedBlocks,
  hiddenMirrorRepoId,
  type JobRunContext,
  pairedEffects,
  pairedLogRatios,
  registerDefaultJudge,
  runAACalibration,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const execFileAsync = promisify(execFile);

const OWNER_ACTOR = { principalId: "owner-score", principalKind: "owner_session" as const };

function ownerAuth() {
  return {
    principalId: "owner-score",
    grant: createGrantFromProfile({
      id: "gr-owner-score",
      label: "test-owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

const AA_BLOCKS = [
  { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
  { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
  { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
];

const MODEL_CFG = {
  model: { id: "test-score-model", contextWindow: 16_384, maxOutputTokens: 1024 },
  provider: {
    id: "test-score-prov",
    authKind: "api_key" as const,
    apiShape: "openai_chat" as const,
    baseUrl: "http://127.0.0.1:9",
  },
  credentials: async () => ({ apiKey: "mock-score-key" }),
};

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function initTempBareRepo(
  root: string,
  name: string,
  files: Record<string, string>,
): Promise<{ bareDir: string; commitSha: string }> {
  const work = path.join(root, `seed-${name}`);
  const bareDir = path.join(root, "repos", `${name}.git`);
  await fs.mkdir(work, { recursive: true });
  await fs.mkdir(path.dirname(bareDir), { recursive: true });
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.test",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.test",
  };
  await execFileAsync("git", ["init", "-b", "main", work], { env });
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(work, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body, "utf8");
  }
  await execFileAsync("git", ["-C", work, "add", "-A"], { env });
  await execFileAsync("git", ["-C", work, "commit", "-m", "initial"], { env });
  const commitSha = (
    await execFileAsync("git", ["-C", work, "rev-parse", "HEAD"], { env })
  ).stdout.trim();
  await execFileAsync("git", ["clone", "--bare", work, bareDir], { env });
  await fs.rm(work, { recursive: true, force: true });
  return { bareDir, commitSha };
}

function makeHarness(
  onTurn: (
    spec: Parameters<HarnessPlugin["openSession"]>[0],
    prompt: string,
  ) => Promise<string | undefined> | string | undefined,
): HarnessPlugin {
  return {
    id: "mock-score-harness",
    name: "mock-score-harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "live",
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
          if (spec.role !== "worker") {
            yield {
              type: "text_delta",
              delta: JSON.stringify({ finding: { kind: "clean", summary: "ok" } }),
            };
            yield { type: "turn_end", stopReason: "end_turn" };
            return;
          }
          const text = (await onTurn(spec, prompt)) ?? "done";
          yield { type: "text_delta", delta: text };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer(_t, id) {
          return { id: id ?? "s", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe("Additive diff scoring, deterministic hill-climb, and hill-climb hidden judge repo", () => {
  test("1. stats: pairedEffects, evaluatePairedBlocks, evaluateBlock2OffRamp, runAACalibration, and evaluateDeterministicPair handle diff (negative/zero) and ratio (> 0) cleanly", () => {
    // Diff scale allows negative, zero, and positive finite samples in both directions
    assert.deepEqual(pairedEffects([-10, 0, 5], [-8, 1.5, 6], "max", "diff"), [2, 1.5, 1]);
    assert.deepEqual(pairedEffects([0, -2, 5], [-0.5, -3, 4], "min", "diff"), [0.5, 1, 1]);

    // Ratio scale rejects <= 0 and non-finite values
    assert.throws(() => pairedEffects([0, 1], [1, 1], "max", "ratio"), RangeError);
    assert.throws(() => pairedEffects([-1, 2], [1, 2], "min", "ratio"), RangeError);
    assert.throws(() => pairedLogRatios([1, 0], [1, 1], "min"), RangeError);
    assert.throws(() => pairedEffects([Number.NaN], [1], "max", "diff"), RangeError);
    assert.throws(() => pairedEffects([1], [Number.POSITIVE_INFINITY], "min", "diff"), RangeError);

    // evaluatePairedBlocks with diff scale & negative values (direction: max)
    const diffMaxImp = evaluatePairedBlocks({
      baseline: [-10.0, -10.1, -9.9, -10.0],
      candidate: [-8.0, -8.1, -7.9, -8.0],
      direction: "max",
      scale: "diff",
      minEffect: 0.5,
    });
    assert.equal(diffMaxImp.outcome, "improve");
    assert.ok(Math.abs(diffMaxImp.mean - 2.0) < 1e-9);
    assert.equal(diffMaxImp.meanDiff, diffMaxImp.mean);
    assert.ok(Math.abs(diffMaxImp.pctDelta - 20.0) < 1e-6);

    // evaluatePairedBlocks with diff scale & zero baseline (safe pctDelta = 0, exact meanDiff)
    const diffZeroBase = evaluatePairedBlocks({
      baseline: [0, 0, 0, 0],
      candidate: [-1.5, -1.6, -1.4, -1.5],
      direction: "min",
      scale: "diff",
      minEffect: 0.5,
    });
    assert.equal(diffZeroBase.outcome, "improve");
    assert.ok(Math.abs(diffZeroBase.mean - 1.5) < 1e-9);
    assert.equal(diffZeroBase.meanDiff, diffZeroBase.mean);
    assert.equal(diffZeroBase.pctDelta, 0);

    // Ratio scale still throws on <= 0 in evaluatePairedBlocks and evaluateBlock2OffRamp
    assert.throws(
      () =>
        evaluatePairedBlocks({
          baseline: [0, 0],
          candidate: [1, 1],
          direction: "max",
          scale: "ratio",
        }),
      RangeError,
    );
    assert.throws(
      () =>
        evaluateBlock2OffRamp({
          baseline: [-2, -2],
          candidate: [-1, -1],
          direction: "max",
          scale: "ratio",
        }),
      RangeError,
    );

    // evaluateBlock2OffRamp and runAACalibration support diff scale with negative/zero metrics
    const offReg = evaluateBlock2OffRamp({
      baseline: [-5, -5],
      candidate: [-7, -7.2],
      direction: "max",
      scale: "diff",
      minEffect: 0.25,
    });
    assert.equal(offReg.stop, true);
    assert.equal(offReg.outcome, "regress");

    const aaDiff = runAACalibration(
      [
        { a1: [-5.0, -5.01, -4.99, -5.0], a2: [-5.0, -5.0, -5.0, -5.0] },
        { a1: [0.0, 0.01, -0.01, 0.0], a2: [0.0, -0.01, 0.01, 0.0] },
        { a1: [-2.0, -1.99, -2.01, -2.0], a2: [-2.0, -2.0, -2.0, -2.0] },
      ],
      { scale: "diff", maxNoiseFloor: 0.25 },
    );
    assert.equal(aaDiff.ok, true);
    assert.equal(aaDiff.falsePositiveRate, 0);

    // evaluateDeterministicPair: 1-pass diff & ratio across max/min, ties, equivalenceBand, and invalid samples
    assert.equal(
      evaluateDeterministicPair({
        baseline: -10,
        candidate: -9.5,
        direction: "max",
        scale: "diff",
        minEffect: 0.25,
      }),
      "improve",
    );
    assert.equal(
      evaluateDeterministicPair({
        baseline: 0,
        candidate: 0.5,
        direction: "max",
        scale: "diff",
        minEffect: 0.25,
      }),
      "improve",
    );
    assert.equal(
      evaluateDeterministicPair({
        baseline: 0,
        candidate: -0.5,
        direction: "min",
        scale: "diff",
        minEffect: 0.25,
      }),
      "improve",
    );
    assert.equal(
      evaluateDeterministicPair({
        baseline: -10,
        candidate: -9.9,
        direction: "max",
        scale: "diff",
        minEffect: 0.25,
      }),
      "neutral",
    );
    assert.equal(
      evaluateDeterministicPair({
        baseline: -10,
        candidate: -10,
        direction: "max",
        scale: "diff",
        minEffect: 0,
      }),
      "neutral",
    );
    assert.equal(
      evaluateDeterministicPair({
        baseline: -10,
        candidate: -10.04,
        direction: "max",
        scale: "diff",
        minEffect: 0.25,
        equivalenceBand: 0.05,
      }),
      "neutral",
    );
    assert.equal(
      evaluateDeterministicPair({
        baseline: -10,
        candidate: -10.06,
        direction: "max",
        scale: "diff",
        minEffect: 0.25,
        equivalenceBand: 0.05,
      }),
      "regress",
    );
    assert.equal(
      evaluateDeterministicPair({
        baseline: 10,
        candidate: 9,
        direction: "min",
        scale: "ratio",
        minEffect: 0.03,
      }),
      "improve",
    );
    assert.equal(
      evaluateDeterministicPair({
        baseline: 10,
        candidate: 11,
        direction: "min",
        scale: "ratio",
        minEffect: 0.03,
      }),
      "regress",
    );
    assert.throws(
      () =>
        evaluateDeterministicPair({
          baseline: 0,
          candidate: 1,
          direction: "max",
          scale: "ratio",
        }),
      RangeError,
    );
    assert.throws(
      () =>
        evaluateDeterministicPair({
          baseline: -1,
          candidate: Number.NaN,
          direction: "max",
          scale: "diff",
        }),
      RangeError,
    );
  });

  test("2. judge: evalHillClimb handles deterministic mode, diff scale extra.meanDiff, fail-closed guards/heldOut, and secondaryMetrics tiebreak", async () => {
    const judge = createStatisticalJudgePlugin();

    // Deterministic 1-pass diff improvement with negative baseline
    const imp = await judge.evaluate({
      runId: "r-det",
      attemptId: "a-imp",
      mode: "hill_climb",
      baselineMetrics: { primary: -10, cost: 50 },
      candidateMetrics: {
        primary: -8,
        cost: 50,
        direction_max: 1,
        scale_diff: 1,
        deterministic: 1,
        min_effect: 0.5,
        heldOutOk: 1,
      },
    });
    assert.equal(imp.verdict.outcome, "improve");
    assert.equal(imp.verdict.metrics?.extra?.meanDiff, 2);
    assert.equal(imp.verdict.metrics?.extra?.meanLogRatio, undefined);
    assert.equal(imp.verdict.metrics?.extra?.deterministic, 1);
    assert.equal(imp.verdict.metrics?.extra?.baselinePrimary, -10);
    assert.equal(imp.verdict.metricDelta, 20);

    // Guard failure fails closed even when candidate primary improved massively
    const guardFail = await judge.evaluate({
      runId: "r-det",
      attemptId: "a-guard",
      mode: "hill_climb",
      baselineMetrics: { primary: -10 },
      candidateMetrics: {
        primary: 5,
        valid_flag: 0,
        direction_max: 1,
        scale_diff: 1,
        deterministic: 1,
        min_effect: 0.5,
        heldOutOk: 1,
      },
      guards: [{ metric: "valid_flag", op: "==", value: 1 }],
    } as Parameters<typeof judge.evaluate>[0]);
    assert.equal(guardFail.verdict.outcome, "regress");
    assert.match(guardFail.verdict.summary ?? "", /Guard/);

    // Held-out failure fails closed even when candidate primary improved massively
    const heldFail = await judge.evaluate({
      runId: "r-det",
      attemptId: "a-held",
      mode: "hill_climb",
      baselineMetrics: { primary: -10 },
      candidateMetrics: {
        primary: 5,
        direction_max: 1,
        scale_diff: 1,
        deterministic: 1,
        min_effect: 0.5,
        heldOutOk: 0,
      },
    });
    assert.equal(heldFail.verdict.outcome, "regress");
    assert.match(heldFail.verdict.summary ?? "", /Held-out/);

    // Secondary metric tiebreak inside equivalenceBand promotes
    const tieWin = await judge.evaluate({
      runId: "r-det",
      attemptId: "a-tie-win",
      mode: "hill_climb",
      baselineMetrics: { primary: -10, cost: 50 },
      candidateMetrics: {
        primary: -10.03,
        cost: 35,
        direction_max: 1,
        scale_diff: 1,
        deterministic: 1,
        min_effect: 0.5,
        equivalence_band: 0.05,
        heldOutOk: 1,
      },
      secondaryMetrics: [{ metric: "cost", direction: "min" }],
    } as Parameters<typeof judge.evaluate>[0]);
    assert.equal(tieWin.verdict.outcome, "improve");
    assert.equal(
      (tieWin.verdict.details as { secondaryTiebreakMetric?: string })?.secondaryTiebreakMetric,
      "cost",
    );

    // Primary regressed outside equivalenceBand cannot be rescued by secondary metric
    const tieBlocked = await judge.evaluate({
      runId: "r-det",
      attemptId: "a-tie-block",
      mode: "hill_climb",
      baselineMetrics: { primary: -10, cost: 50 },
      candidateMetrics: {
        primary: -10.2,
        cost: 10,
        direction_max: 1,
        scale_diff: 1,
        deterministic: 1,
        min_effect: 0.5,
        equivalence_band: 0.05,
        heldOutOk: 1,
      },
      secondaryMetrics: [{ metric: "cost", direction: "min" }],
    } as Parameters<typeof judge.evaluate>[0]);
    assert.equal(tieBlocked.verdict.outcome, "regress");

    // Ratio scale rejects <= 0 with invalid verdict
    const badRatio = await judge.evaluate({
      runId: "r-det",
      attemptId: "a-bad-ratio",
      mode: "hill_climb",
      baselineMetrics: { primary: 0 },
      candidateMetrics: { primary: 2, direction_max: 1, deterministic: 1 },
    });
    assert.equal(badRatio.verdict.outcome, "invalid");
  });

  test("3. engine scheduler: deterministic 1-pass reuses cached epoch/champion baseline, skips held-out on guard failure, enforces includeHidden=true on hill_climb judge legs & false on worker_preview", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-det-sched-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const srv = await createControlServer({
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      gitPreflightCache: createMockGitPreflightCache(),
    });
    try {
      const pluginHost = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
      });
      await registerDefaultJudge(pluginHost, { aaBlocks: AA_BLOCKS });

      const mirrorsDir = path.join(tmp, "mirrors");
      const worktreesDir = path.join(tmp, "worktrees");
      const snapshotDir = path.join(tmp, "snapshot");
      const scratchRoot = path.join(tmp, "scratch");
      await fs.mkdir(snapshotDir, { recursive: true });
      await fs.mkdir(scratchRoot, { recursive: true });

      const seed = await initTempBareRepo(tmp, "det-bench", {
        "src/solver.txt": "v0\n",
      });
      await fs.mkdir(mirrorsDir, { recursive: true });
      await fs.cp(seed.bareDir, path.join(mirrorsDir, "det-bench.git"), { recursive: true });
      const worktrees = createWorktreeManager({ mirrorsDir, worktreesDir });

      await srv.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-det",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
      });
      await srv.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-det",
        passed: true,
        proofDigest: "sha256:det",
      });
      await srv.record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-det",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });

      const runId = "run-det-sched";
      await srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-det",
        mode: "hill_climb",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: { machines: [{ machineId: "m-det", deviceIds: ["cpu-0"] }] },
        },
        actor: OWNER_ACTOR,
      });
      await srv.record.dispatch({
        type: "run.epoch_baseline_recorded",
        runId,
        judgeEpoch: 1,
        campaignRevision: 0,
        baseCommitRef: seed.commitSha,
        status: "measured",
        primary: -10.0,
        noiseFloor: 0,
        metrics: { cost: 50, guardsOk: 1, heldOutOk: 1 },
        detail: "1-pass deterministic baseline: primary=-10.0000",
      });

      const jobCalls: Array<{
        jobId: string;
        kind: string;
        role?: JobRunContext["role"];
        executionRole?: M.ExecutionRole;
        includeHidden?: boolean;
        attemptId?: string;
      }> = [];
      let nextScenario: "promote1" | "promote2" | "guard_fail" | "heldout_fail" | "tiebreak" =
        "promote1";
      let editCounter = 0;

      const engine = createCampaignEngine({
        record: srv.record,
        pluginHost,
        harness: makeHarness(async (spec) => {
          editCounter += 1;
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/solver.txt", content: `v${editCounter}\n` },
            { callId: `wr-${editCounter}`, signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            summary: `Candidate ${editCounter}`,
            callIdPrefix: `det-${editCounter}`,
            runPreview: true,
          });
          return `submitted ${editCounter}`;
        }),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        onAdvisor: async () => ({
          finding: { kind: "clean", severity: "low", summary: "Audit clean" },
          directives: [],
        }),
        runJob: async (job, ctx) => {
          jobCalls.push({
            jobId: job.jobId,
            kind: job.kind,
            role: ctx.role,
            executionRole: ctx.executionRole ?? job.executionRole,
            includeHidden: ctx.includeHidden,
            attemptId: job.attemptId,
          });
          if (job.kind === "worker_preview") {
            return {
              outcome: "ok",
              passed: true,
              metrics: { primary: -5.0, extra: { quality: -5.0, valid_flag: 1, cost: 40 } },
            };
          }
          if (ctx.role === "held_out") {
            return {
              outcome: nextScenario === "heldout_fail" ? "invalid" : "ok",
              passed: nextScenario !== "heldout_fail",
            };
          }
          if (nextScenario === "promote1") {
            return {
              outcome: "ok",
              metrics: { primary: -8.0, extra: { quality: -8.0, valid_flag: 1, cost: 40 } },
            };
          }
          if (nextScenario === "promote2") {
            return {
              outcome: "ok",
              metrics: { primary: -6.5, extra: { quality: -6.5, valid_flag: 1, cost: 40 } },
            };
          }
          if (nextScenario === "guard_fail") {
            return {
              outcome: "ok",
              metrics: { primary: -1.0, extra: { quality: -1.0, valid_flag: 0, cost: 20 } },
            };
          }
          if (nextScenario === "heldout_fail") {
            return {
              outcome: "ok",
              metrics: { primary: -1.0, extra: { quality: -1.0, valid_flag: 1, cost: 20 } },
            };
          }
          // tiebreak: within equivalenceBand (0.1) of champion -6.5, but secondary cost drops 40 -> 25
          return {
            outcome: "ok",
            metrics: { primary: -6.54, extra: { quality: -6.54, valid_flag: 1, cost: 25 } },
          };
        },
      });

      const runOne = async (attemptId: string, baseRef: string, parentId?: string) =>
        engine.runHillClimbAttempt({
          runId,
          attemptId,
          laneId: "lane-1",
          repoId: "det-bench",
          baseRef,
          ...(parentId ? { parentId } : {}),
          machineId: "m-det",
          deviceIds: ["cpu-0"],
          editablePaths: ["src/**"],
          snapshotDir,
          direction: "max",
          scale: "diff",
          deterministic: true,
          minEffect: 0.5,
          equivalenceBand: 0.1,
          scoreMetric: "quality",
          heldOutCases: ["hidden_eval"],
          guards: [{ metric: "valid_flag", op: "==", value: 1 }],
          secondaryMetrics: [{ metric: "cost", direction: "min" }],
          enableWorkerPreview: true,
          hasWorkerPreviewDevice: true,
          instructions: "Improve solver",
          prompt: "Improve solver",
        });

      // Attempt 1: improves -10 -> -8, runs 0 baseline legs, 1 candidate leg, 1 held-out leg, promotes
      nextScenario = "promote1";
      const r1 = await runOne("att-det-1", seed.commitSha);
      assert.equal(r1.promoted, true);
      assert.equal(r1.verdict?.outcome, "improve");
      assert.equal(r1.verdict?.metrics?.extra?.meanDiff, 2);
      const a1Judge = jobCalls.filter((c) => c.attemptId === "att-det-1");
      assert.deepEqual(
        a1Judge.map((c) => c.role),
        ["candidate", "held_out"],
      );
      assert.ok(a1Judge.every((c) => c.includeHidden === true && c.executionRole === "judge"));
      assert.ok(
        a1Judge.find((c) => c.role === "held_out")?.jobId.includes(":held_out_"),
        "held_out case job must carry :held_out_ jobId tag for Hidden-Evidence Wall filtering",
      );
      const previewCalls = jobCalls.filter((c) => c.kind === "worker_preview");
      assert.ok(previewCalls.length >= 1);
      assert.ok(
        previewCalls.every(
          (c) => c.includeHidden === false && c.executionRole === "worker_preview",
        ),
      );

      // Attempt 2: builds on Champion (-8 -> -6.5), reuses Champion cached baseline (-8), promotes
      nextScenario = "promote2";
      assert.ok(r1.commitRef, "r1 must have commitRef");
      const r2 = await runOne("att-det-2", r1.commitRef, "att-det-1");
      assert.equal(r2.promoted, true);
      assert.equal(r2.verdict?.metrics?.extra?.baselinePrimary, -8);
      assert.equal(r2.verdict?.metrics?.extra?.meanDiff, 1.5);
      const a2Judge = jobCalls.filter((c) => c.attemptId === "att-det-2");
      assert.deepEqual(
        a2Judge.map((c) => c.role),
        ["candidate", "held_out"],
      );

      // Attempt 3: guard fails -> skips held-out leg, rejects as regress
      nextScenario = "guard_fail";
      assert.ok(r2.commitRef, "r2 must have commitRef");
      const r3 = await runOne("att-det-3", r2.commitRef, "att-det-2");
      assert.equal(r3.promoted, false);
      assert.equal(r3.verdict?.outcome, "regress");
      const a3Judge = jobCalls.filter((c) => c.attemptId === "att-det-3");
      assert.deepEqual(
        a3Judge.map((c) => c.role),
        ["candidate"],
        "held-out leg should be skipped when guard fails on deterministic candidate leg",
      );

      // Attempt 4: guards & metric pass, held-out fails -> rejects as regress
      nextScenario = "heldout_fail";
      const r4 = await runOne("att-det-4", r2.commitRef, "att-det-2");
      assert.equal(r4.promoted, false);
      assert.equal(r4.verdict?.outcome, "regress");
      const a4Judge = jobCalls.filter((c) => c.attemptId === "att-det-4");
      assert.deepEqual(
        a4Judge.map((c) => c.role),
        ["candidate", "held_out"],
      );

      // Attempt 5: primary within equivalenceBand of Champion (-6.54 vs -6.5) + secondary cost improves -> promotes!
      nextScenario = "tiebreak";
      const r5 = await runOne("att-det-5", r2.commitRef, "att-det-2");
      assert.equal(r5.promoted, true);
      assert.equal(r5.verdict?.outcome, "improve");
      assert.equal(
        (r5.verdict?.details as { secondaryTiebreakMetric?: string })?.secondaryTiebreakMetric,
        "cost",
      );
      const a5Judge = jobCalls.filter((c) => c.attemptId === "att-det-5");
      assert.deepEqual(
        a5Judge.map((c) => c.role),
        ["candidate", "held_out"],
      );

      // Attempt 6: non-deterministic AB/BA hill_climb sets includeHidden=true on baseline, candidate, and held_out legs
      nextScenario = "promote1";
      const r6 = await engine.runHillClimbAttempt({
        runId,
        attemptId: "att-nondet-6",
        laneId: "lane-1",
        repoId: "det-bench",
        baseRef: r2.commitRef,
        parentId: "att-det-2",
        machineId: "m-det",
        deviceIds: ["cpu-0"],
        editablePaths: ["src/**"],
        snapshotDir,
        direction: "max",
        scale: "diff",
        deterministic: false,
        blocks: 2,
        minEffect: 0.5,
        scoreMetric: "quality",
        heldOutCases: ["hidden_eval"],
        enableWorkerPreview: true,
        hasWorkerPreviewDevice: true,
        instructions: "Improve solver",
        prompt: "Improve solver",
      });
      assert.ok(r6.verdict);
      const a6Judge = jobCalls.filter((c) => c.attemptId === "att-nondet-6");
      assert.ok(a6Judge.some((c) => c.role === "baseline"));
      assert.ok(a6Judge.some((c) => c.role === "candidate"));
      assert.ok(a6Judge.some((c) => c.role === "held_out"));
      assert.ok(a6Judge.every((c) => c.includeHidden === true && c.executionRole === "judge"));
    } finally {
      await srv.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("4. runtime E2E: deterministic diff hill_climb runs 1-pass epoch-baseline & 1-pass candidate with hiddenRepo attached on judge legs and omitted on worker_preview, while ratio rejects <= 0 baseline", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-rt-det-hid-"));
    const dataDir = path.join(tmp, "data");
    const sql = await createTestPgSql();
    const bus = createTestBus();

    const mainRepo = await initTempBareRepo(tmp, "main-proj", {
      "src/algo.txt": "baseline\n",
    });
    const hiddenRepo = await initTempBareRepo(tmp, "hidden-judge", {
      "suite.json": '{"version": 1}\n',
    });

    let turnCount = 0;
    const harness = makeHarness(async (spec, prompt) => {
      turnCount += 1;
      const wr = spec.tools.find((t) => t.name === "write_file");
      await wr?.execute(
        { path: "src/algo.txt", content: `candidate-${turnCount}\n` },
        { callId: `rt-wr-${turnCount}`, signal: new AbortController().signal },
      );
      await submitWorkerTools(spec.tools, {
        summary: `Candidate change ${turnCount}`,
        prompt,
        instructions: spec.instructions,
        callIdPrefix: `rt-${turnCount}`,
        runPreview: true,
      });
      return `Submitted candidate ${turnCount}`;
    });

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      port: 0,
      noAuthLoopback: true,
      allowLoopbackGit: true,
      gitPreflightCache: createMockGitPreflightCache(),
      connectRetries: 1,
      retryDelayMs: 10,
      trialPollMs: 20,
    });

    try {
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_det_test",
        kind: "ollama",
        name: "Test Provider",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const tok = await rt.server.door.execute(
        "machines.token_create",
        { label: "runner-det", ttlSeconds: 300 },
        ownerAuth(),
      );
      const kp = createUser();
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          publicKey: kp.getPublicKey(),
          name: "runner-det",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [
            {
              id: "cpu-0",
              kind: "cpu",
              name: "Test CPU",
              cpuCores: 4,
              memoryBytes: 8 * 1024 ** 3,
              capabilities: ["cpu"],
            },
          ],
        },
        ownerAuth(),
      );
      const runnerPort = bus.createRunnerPort(enrolled.machineId);
      const dispatched: JobDispatchPayload[] = [];
      let baselineMetricToReturn = -4.0;

      const origDispatch = bus.dispatchJob.bind(bus);
      bus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        if (payload.kind === "self_test") {
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void runnerPort.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        dispatched.push(payload);
        setTimeout(() => {
          const isBaseline = payload.laneId === "epoch-baseline";
          const isPreview = payload.kind === "worker_preview";
          const score = isBaseline ? baselineMetricToReturn : isPreview ? -2.0 : -2.0;
          void runnerPort.publishJobResult({
            jobId: payload.jobId,
            machineId: mid,
            outcome: "ok",
            metrics: { primary: score, extra: { quality: score } },
          });
        }, 5);
        return res;
      };

      await runnerPort.publishHeartbeat({
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await waitFor(
        () => rt.server.record.getState().machines[enrolled.machineId]?.wallPassed === true,
      );

      // Part A: deterministic + diff scale + judge.hidden.repo on hill_climb
      const diffYaml = [
        "name: det-diff-hidden",
        "mode: hill_climb",
        `repo: ${mainRepo.bareDir}`,
        "device: cpu",
        "editable_paths: [src/**]",
        "run: ./eval.sh",
        "score: { metric: quality, direction: max, scale: diff, deterministic: true, minEffect: 0.5 }",
        "judge:",
        "  hidden:",
        "    repo:",
        `      url: ${hiddenRepo.bareDir}`,
        "      mountAt: /judge-hidden",
        "git: { onChampion: none }",
      ].join("\n");
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "det-diff-hidden", yaml: diffYaml },
        ownerAuth(),
      );
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, configOverrides: { caps: { maxAttempts: 1 } } },
        ownerAuth(),
      );
      await waitFor(
        () => rt.server.record.getState().runs[started.runId]?.status === "completed",
        10_000,
      );

      const finalRun = rt.server.record.getState().runs[started.runId];
      assert.ok(finalRun);
      assert.equal(finalRun.epochBaseline?.status, "measured");
      assert.equal(finalRun.epochBaseline?.primary, -4.0);
      assert.ok(finalRun.championAttemptId, "deterministic diff candidate must be promoted");
      const champAtt = rt.server.record.getState().attempts[finalRun.championAttemptId];
      assert.equal(champAtt?.verdict?.outcome, "improve");
      assert.equal(champAtt?.verdict?.metrics?.extra?.meanDiff, 2);

      const runJobs = dispatched.filter((p) => p.runId === started.runId);
      const baselineJobs = runJobs.filter((p) => p.laneId === "epoch-baseline");
      const previewJobs = runJobs.filter((p) => p.kind === "worker_preview");
      const judgeMeasureJobs = runJobs.filter(
        (p) => p.kind === "measure" && p.laneId !== "epoch-baseline",
      );

      // Strictly 1 baseline leg + strictly 1 candidate leg (no A/A or AB/BA re-baseline)
      assert.equal(baselineJobs.length, 1, "deterministic baseline must execute exactly 1 leg");
      assert.equal(
        judgeMeasureJobs.length,
        1,
        "deterministic attempt must execute 1 candidate leg",
      );
      assert.ok(previewJobs.length >= 1, "worker_preview must have executed");

      // Hidden repo mounted on BOTH epoch-baseline and hill_climb judge legs, NEVER on worker_preview!
      const expectedHiddenPath = `/git/${encodeURIComponent(hiddenMirrorRepoId(started.runId))}.git`;
      for (const j of [...baselineJobs, ...judgeMeasureJobs]) {
        assert.equal(j.executionRole, "judge");
        assert.ok(j.hiddenRepo, `judge job ${j.jobId} must attach hiddenRepo`);
        assert.equal(j.hiddenRepo.mountAt, "/judge-hidden");
        assert.equal(j.hiddenRepo.commitRef, hiddenRepo.commitSha);
        assert.ok(j.hiddenRepo.repoUrl.endsWith(expectedHiddenPath));
        assert.ok(j.hiddenRepo.jobToken.length > 0);
      }
      for (const p of previewJobs) {
        assert.equal(p.executionRole, "worker_preview");
        assert.equal(p.hiddenRepo, undefined, "worker_preview must NEVER attach hiddenRepo");
        assert.equal(p.hiddenMounts, undefined, "worker_preview must NEVER attach hiddenMounts");
      }

      // Part B: ratio scale still rejects <= 0 baseline primaries
      baselineMetricToReturn = 0;
      const ratioYaml = [
        "name: det-ratio-neg",
        "mode: hill_climb",
        `repo: ${mainRepo.bareDir}`,
        "device: cpu",
        "editable_paths: [src/**]",
        "run: ./eval.sh",
        "score: { metric: quality, direction: max, scale: ratio, deterministic: true, minEffect: 0.03 }",
        "git: { onChampion: none }",
      ].join("\n");
      const cmpRatio = await rt.server.door.execute(
        "campaigns.create",
        { name: "det-ratio-neg", yaml: ratioYaml },
        ownerAuth(),
      );
      const startedRatio = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmpRatio.campaignId, configOverrides: { caps: { maxAttempts: 1 } } },
        ownerAuth(),
      );
      await waitFor(
        () =>
          rt.server.record.getState().runs[startedRatio.runId]?.epochBaseline?.status === "failed",
        10_000,
      );
      const ratioRun = rt.server.record.getState().runs[startedRatio.runId];
      assert.equal(ratioRun?.epochBaseline?.status, "failed");
      assert.equal(ratioRun?.status, "paused");
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
