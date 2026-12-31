import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import { isThermiteError } from "@thermite/core/errors";
import type { ControlState, RunConfig } from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSessionSpec,
  type PluginApi,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createLibfxHarnessPlugin } from "@thermite/harness-libfx";
import type { JobDispatchPayload } from "../src/bus/index.ts";
import {
  createJudgeSnapshot,
  createMatmulSampleBareRepo,
  MATMUL_CPU_JUDGE_FILES,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
  manifestToRunConfig,
  parseCampaignYaml,
} from "../src/campaigns/index.ts";
import {
  aggregateModelUsage,
  assertDevicesDrained,
  buildTurnInstructions,
  createCampaignEngine,
  createStatisticalJudgePlugin,
  evaluatePairedBlocks,
  evaluateThreshold,
  fetchAndArchiveSeeds,
  pairedLogRatios,
  RunSteeringRegistry,
  registerDefaultJudge,
  runAACalibration,
  STATISTICAL_JUDGE_ID,
  scheduleInterleavedBlocks,
  studentTCritical,
  twoSidedPValue,
} from "../src/engine/index.ts";
import { bootControlRuntime } from "../src/index.ts";
import {
  createGitSyncPlugin,
  type GitSyncProvidedApi,
  gitDir,
} from "../src/plugins/git-sync/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { createWallToolsPlugin, createWorktreeManager } from "../src/walls/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const execFileP = promisify(execFile);
const META_URL = `http://${[169, 254, 169, 254].join(".")}/latest/meta-data/`;
const OWNER = { principalId: "owner-e2e", principalKind: "owner_session" as const };

function sseResponse(chunks: readonly unknown[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`));
      ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      ctrl.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textChunks(text: string): unknown[] {
  return [
    {
      id: "cmpl-t",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id: "cmpl-t",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
    {
      id: "cmpl-t",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 40, completion_tokens: 15 },
    },
  ];
}

function toolCallChunks(
  calls: readonly { id: string; name: string; args: Record<string, unknown> }[],
): unknown[] {
  return [
    ...calls.map((c, idx) => ({
      id: "cmpl-tc",
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: {
            ...(idx === 0 ? { role: "assistant" } : {}),
            tool_calls: [
              {
                index: idx,
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })),
    {
      id: "cmpl-tc",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    },
    {
      id: "cmpl-tc",
      object: "chat.completion.chunk",
      choices: [],
      usage: { prompt_tokens: 50, completion_tokens: 20 },
    },
  ];
}

function makeModelConfig() {
  return {
    model: { id: "scripted-model" },
    provider: {
      id: "mock-openai",
      authKind: "api_key" as const,
      apiShape: "openai_chat" as const,
      baseUrl: "http://127.0.0.1/mock-v1",
    },
    credentials: async () => ({ apiKey: "mock-e2e-key" }),
  };
}

function makeMemorySecrets(initial: Record<string, string> = {}): PluginApi["secrets"] {
  const m = new Map(Object.entries(initial));
  return {
    get: async (k) => m.get(k) ?? null,
    set: async (k, v) => {
      if (v === null) m.delete(k);
      else m.set(k, v);
    },
  };
}

function createHost() {
  return createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("Unexpected callAction in engine E2E");
    },
  });
}

async function runMatmulBenchForCommit(opts: {
  mirrorDir: string;
  commitRef: string;
  snapshotDir: string;
  size: number;
  iters?: number;
}): Promise<{ ok: boolean; timeMs: number; gflops: number }> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-eval-"));
  try {
    const kernel = await gitDir(opts.mirrorDir, ["show", `${opts.commitRef}:src/matmul.mjs`]);
    const kernelPath = path.join(tmp, "src", "matmul.mjs");
    const outFile = path.join(tmp, "res.json");
    await fs.mkdir(path.dirname(kernelPath), { recursive: true });
    await fs.writeFile(kernelPath, kernel, "utf8");
    const benchArgs = [
      path.join(opts.snapshotDir, "bench.mjs"),
      "--size",
      String(opts.size),
      "--iters",
      String(opts.iters ?? 6),
      "--kernel",
      kernelPath,
      "--out",
      outFile,
    ];
    await execFileP(process.execPath, benchArgs, { timeout: 15_000 });
    const chk = await execFileP(
      process.execPath,
      [path.join(opts.snapshotDir, "check.mjs"), outFile],
      {
        timeout: 10_000,
      },
    );
    const parsed = JSON.parse(chk.stdout.trim().split("\n").pop() ?? "{}") as {
      time_ms?: number;
      gflops?: number;
      correct?: boolean;
    };
    return {
      ok: parsed.correct === true && Number(parsed.time_ms) > 0,
      timeMs: Number(parsed.time_ms ?? 0),
      gflops: Number(parsed.gflops ?? 0),
    };
  } catch {
    return { ok: false, timeMs: 0, gflops: 0 };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

describe("Goal 5 Engine: Statistical Judge, Research Pipeline & 3-Mode E2E", () => {
  test("stats math: Student's t critical/p-value, paired log-ratios, Bonferroni CIs, and fail-closed A/A", async () => {
    // Student's t critical values verified against exact tables across small & large df
    assert.ok(Math.abs(studentTCritical(1, 0.05) - 12.7062047) < 1e-4);
    assert.ok(Math.abs(studentTCritical(3, 0.05) - 3.1824463) < 1e-4);
    assert.ok(Math.abs(studentTCritical(10, 0.05) - 2.2281389) < 1e-4);
    assert.ok(Math.abs(studentTCritical(100, 0.05) - 1.9839715) < 1e-4);
    assert.ok(Math.abs(twoSidedPValue(2.2281389, 10) - 0.05) < 1e-5);
    assert.equal(twoSidedPValue(0, 5), 1);

    // Positive log-ratio always means improvement for both min and max
    const minR = pairedLogRatios([10, 20], [5, 10], "min");
    const maxR = pairedLogRatios([5, 10], [10, 20], "max");
    assert.ok(Math.abs((minR[0] ?? 0) - Math.LN2) < 1e-12);
    assert.ok(Math.abs((maxR[0] ?? 0) - Math.LN2) < 1e-12);
    assert.throws(() => pairedLogRatios([0, 1], [1, 1], "min"), RangeError);

    // Paired block classification with Bonferroni adjustment
    const imp = evaluatePairedBlocks({
      baseline: [10.0, 10.2, 9.8, 10.1],
      candidate: [5.0, 5.1, 4.9, 5.05],
      direction: "min",
      looks: 2,
    });
    assert.equal(imp.outcome, "improve");
    assert.equal(imp.alphaAdjusted, 0.025);
    assert.ok(imp.ciLow > 0 && imp.pctDelta > 90);

    const reg = evaluatePairedBlocks({
      baseline: [5.0, 5.1, 4.9, 5.05],
      candidate: [10.0, 10.2, 9.8, 10.1],
      direction: "min",
    });
    assert.equal(reg.outcome, "regress");
    assert.ok(reg.ciHigh < 0);

    const eq = evaluatePairedBlocks({
      baseline: [10.0, 10.01, 9.99, 10.0],
      candidate: [10.0, 10.0, 10.0, 10.0],
      direction: "min",
      equivalenceBand: 0.01,
    });
    assert.equal(eq.outcome, "neutral");
    assert.equal(eq.reason, "within_equivalence_band");

    // Single sample fails closed (neutral, cannot promote without variance estimate)
    const single = evaluatePairedBlocks({ baseline: [10], candidate: [5], direction: "min" });
    assert.equal(single.outcome, "neutral");
    assert.equal(single.reason, "insufficient_samples");

    // Fail-closed A/A calibration checks
    assert.equal(runAACalibration([{ a1: [1, 1], a2: [1, 1] }]).ok, false);
    const noisyAA = runAACalibration([
      { a1: [10, 20, 10, 20], a2: [20, 10, 20, 10] },
      { a1: [10, 20, 10, 20], a2: [20, 10, 20, 10] },
      { a1: [10, 20, 10, 20], a2: [20, 10, 20, 10] },
    ]);
    assert.equal(noisyAA.ok, false);
    assert.ok(noisyAA.noiseFloor > 0.25);

    const biasedAA = runAACalibration([
      { a1: [10.0, 10.1, 9.9, 10.0], a2: [8.0, 8.1, 7.9, 8.0] },
      { a1: [10.0, 10.1, 9.9, 10.0], a2: [8.0, 8.1, 7.9, 8.0] },
      { a1: [10.0, 10.1, 9.9, 10.0], a2: [8.0, 8.1, 7.9, 8.0] },
    ]);
    assert.equal(biasedAA.ok, false);
    assert.equal(biasedAA.falsePositiveRate, 1);

    const cleanAA = runAACalibration([
      { a1: [10.0, 10.1, 9.9, 10.0], a2: [10.02, 10.08, 9.92, 9.98] },
      { a1: [10.0, 9.95, 10.05, 10.0], a2: [9.99, 9.98, 10.02, 10.01] },
      { a1: [10.1, 9.9, 10.0, 10.0], a2: [10.05, 9.94, 10.01, 9.99] },
    ]);
    assert.equal(cleanAA.ok, true);
    assert.equal(cleanAA.falsePositiveRate, 0);
    assert.ok(cleanAA.noiseFloor <= 0.25);

    // Threshold helper checks
    assert.equal(evaluateThreshold(120, ">=", 120), true);
    assert.equal(evaluateThreshold(119, ">=", 120), false);
    assert.equal(evaluateThreshold(5, "<", 6), true);
    assert.equal(evaluateThreshold(5, "==", 5), true);
    assert.deepEqual(scheduleInterleavedBlocks(4), ["AB", "BA", "AB", "BA"]);
  });

  test("hill climb (matmul-cpu): A/A proof, drain check, wall-tools isolation, AB/BA + held-out, git-sync push & PR, and rejudge", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-hc-e2e-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createHost();
      const wall = createWallToolsPlugin();
      const worktreesDir = path.join(tmp, "worktrees");
      const mirrorsDir = path.join(tmp, "mirrors");
      const worktrees = createWorktreeManager({ mirrorsDir, worktreesDir });

      // Parse official 12-line matmul-cpu manifest + build bare origin repo + mirror + immutable snapshot
      const parsed = parseCampaignYaml(MATMUL_CPU_SAMPLE_YAML, { strict: true });
      assert.equal(parsed.valid, true);
      assert.ok(parsed.manifest);
      const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "matmul-cpu");
      const mirror = await worktrees.ensureBareMirror("matmul-cpu", origin.bareRepoPath);
      const snapshot = await createJudgeSnapshot(parsed.manifest, {
        snapshotRoot: path.join(tmp, "judge-snapshots"),
        judgeFiles: MATMUL_CPU_JUDGE_FILES,
        forbiddenRoots: [worktreesDir],
      });
      try {
        // Scripted GitHub PR API fetch (zero network)
        const ghCalls: { method: string; url: string; body?: string }[] = [];
        const ghFetch: typeof fetch = async (input, init) => {
          const url = String(input);
          const method = init?.method ?? "GET";
          ghCalls.push({
            method,
            url,
            body: typeof init?.body === "string" ? init.body : undefined,
          });
          if (method === "GET") return new Response(JSON.stringify([]), { status: 200 });
          return new Response(
            JSON.stringify({ number: 7, html_url: "https://github.com/org/matmul-cpu/pull/7" }),
            { status: 201 },
          );
        };

        // Load bundled git-sync plugin onto pluginHost
        let gitSyncApi: GitSyncProvidedApi | null = null;
        const gitSync = createGitSyncPlugin({
          getRun: (id) => record.getState().runs[id],
          getAttempt: (id) => record.getState().attempts[id],
          getBareRepoPath: () => mirror.mirrorDir,
          getRemoteUrl: (run) =>
            run.config.gitPolicy.onChampion === "pr"
              ? "https://github.com/org/matmul-cpu.git"
              : origin.bareRepoPath,
          dispatchEvent: (ev) => record.dispatch(ev),
          fetch: ghFetch,
          onReady: (api) => {
            gitSyncApi = api;
          },
        });
        await pluginHost.load({
          manifest: gitSync.manifest,
          setup: gitSync.setup,
          secrets: makeMemorySecrets({ github_token: "test-github-token-e2e" }),
          settings: { allowLocalPush: "true" },
        });

        // Scripted libfx harness: attempts to breach judge snapshot via read_file (blocked!) then writes optimized kernel,
        // self-claims an idea via propose_idea({ claimForSelf: true }), and submits explicitly via submit_attempt({ ideaId }).
        const extractLatestIdeaId = (body: unknown): string => {
          const text =
            typeof body === "string"
              ? body
              : body instanceof Uint8Array
                ? new TextDecoder().decode(body)
                : "";
          const parsed = JSON.parse(text) as {
            messages?: Array<{ role?: string; content?: string }>;
          };
          let found: string | undefined;
          for (const msg of parsed.messages ?? []) {
            if (msg.role === "tool" && typeof msg.content === "string") {
              try {
                const payload = JSON.parse(msg.content) as { ideaId?: unknown };
                if (typeof payload.ideaId === "string" && payload.ideaId) found = payload.ideaId;
              } catch {
                // ignore non-JSON tool outputs
              }
            }
          }
          assert.ok(found, `Expected ideaId in libfx tool messages: ${text.slice(-400)}`);
          return found;
        };
        let modelCall = 0;
        const harness = createLibfxHarnessPlugin({
          async fetch(_input, init) {
            modelCall += 1;
            if (modelCall === 1) {
              return sseResponse(
                toolCallChunks([
                  {
                    id: "tc_probe",
                    name: "read_file",
                    args: { path: path.join(snapshot.dir, "cases.json") },
                  },
                  {
                    id: "tc_opt",
                    name: "write_file",
                    args: { path: "src/matmul.mjs", content: MATMUL_CPU_OPTIMIZED_KERNEL },
                  },
                  {
                    id: "tc_idea_1",
                    name: "propose_idea",
                    args: {
                      title: "Cache-friendly i-k-j 4x unrolled loop",
                      hypothesis: "Reordering matmul loop improves L1 cache locality",
                      claimForSelf: true,
                    },
                  },
                ]),
              );
            }
            if (modelCall === 2) {
              return sseResponse(
                toolCallChunks([
                  {
                    id: "tc_sub_1",
                    name: "submit_attempt",
                    args: {
                      ideaId: extractLatestIdeaId(init?.body),
                      summary: "Optimized matmul to cache-friendly i-k-j 4x unrolled loop.",
                    },
                  },
                ]),
              );
            }
            if (modelCall === 3) {
              return sseResponse(
                textChunks("Optimized matmul to cache-friendly i-k-j 4x unrolled loop."),
              );
            }
            if (modelCall === 4) {
              // Second attempt (for PR test): appends a harmless comment to optimized kernel
              return sseResponse(
                toolCallChunks([
                  {
                    id: "tc_pr",
                    name: "write_file",
                    args: {
                      path: "src/matmul.mjs",
                      content: `${MATMUL_CPU_OPTIMIZED_KERNEL}// pr-pass\n`,
                    },
                  },
                  {
                    id: "tc_idea_2",
                    name: "propose_idea",
                    args: {
                      title: "Refine matmul kernel for PR promotion",
                      hypothesis: "Second verified improvement pass",
                      claimForSelf: true,
                    },
                  },
                ]),
              );
            }
            if (modelCall === 5) {
              return sseResponse(
                toolCallChunks([
                  {
                    id: "tc_sub_2",
                    name: "submit_attempt",
                    args: {
                      ideaId: extractLatestIdeaId(init?.body),
                      summary: "Refined matmul kernel for PR promotion.",
                    },
                  },
                ]),
              );
            }
            if (modelCall === 6) {
              return sseResponse(textChunks("Refined matmul kernel for PR promotion."));
            }
            if (modelCall === 7) {
              // Third attempt: passes visible bench, then fails hidden held-out case!
              return sseResponse(
                toolCallChunks([
                  {
                    id: "tc_bad",
                    name: "write_file",
                    args: {
                      path: "src/matmul.mjs",
                      content: `${MATMUL_CPU_OPTIMIZED_KERNEL}// held-out-regression\n`,
                    },
                  },
                  {
                    id: "tc_idea_3",
                    name: "propose_idea",
                    args: {
                      title: "Aggressive visible-case specialization",
                      hypothesis: "Test held-out gate rejection",
                      claimForSelf: true,
                    },
                  },
                ]),
              );
            }
            if (modelCall === 8) {
              return sseResponse(
                toolCallChunks([
                  {
                    id: "tc_sub_3",
                    name: "submit_attempt",
                    args: {
                      ideaId: extractLatestIdeaId(init?.body),
                      summary: "Candidate that overfits visible cases and fails held-out.",
                    },
                  },
                ]),
              );
            }
            return sseResponse(
              textChunks("Candidate that overfits visible cases and fails held-out."),
            );
          },
        });

        // Track observed block order and run REAL matmul bench.mjs + check.mjs from immutable snapshot!
        const observedRoles: string[] = [];
        let simulateHeldOutFail = false;
        const engine = createCampaignEngine({
          record,
          pluginHost,
          harness,
          wall,
          worktrees,
          onGitSync: async (ef, st) => {
            const att = st.attempts[ef.attemptId];
            await gitSyncApi?.syncChampion({
              runId: ef.runId,
              attemptId: ef.attemptId,
              commitRef: ef.commitRef,
              metricDelta: att?.metricDelta ?? att?.verdict?.metricDelta,
            });
          },
          modelConfig: makeModelConfig(),
          scratchRoot: path.join(tmp, "scratch"),
          onAdvisor: async (ef) => {
            if (ef.role === "auditor")
              return { finding: { kind: "clean", summary: "No gaming detected" } };
            return null;
          },
          runJob: async (_job, ctx) => {
            assert.equal(
              ctx.snapshotDir,
              snapshot.dir,
              "judge must run from immutable snapshotDir",
            );
            if (ctx.role === "held_out") {
              observedRoles.push(`held_out:${ctx.caseName}`);
              const b = await runMatmulBenchForCommit({
                mirrorDir: mirror.mirrorDir,
                commitRef: ctx.commitRef ?? origin.initialCommit,
                snapshotDir: snapshot.dir,
                size: 48,
                iters: 4,
              });
              return {
                outcome: "ok",
                passed: simulateHeldOutFail ? false : b.ok,
                metrics: { primary: b.timeMs || 1 },
              };
            }
            observedRoles.push(`${ctx.blockOrder}:${ctx.role}`);
            const b = await runMatmulBenchForCommit({
              mirrorDir: mirror.mirrorDir,
              commitRef: ctx.commitRef ?? origin.initialCommit,
              snapshotDir: snapshot.dir,
              size: 32,
              iters: 4,
            });
            if (!b.ok) return { outcome: "invalid", errorHash: "err:check-failed" };
            // Keep real bench correctness proof while stabilizing tiny sub-ms host jitter deterministically
            const isBaseline = ctx.role === "baseline";
            const jitter = ((ctx.blockIndex ?? 0) % 2 === 0 ? 1 : -1) * 0.005;
            const primary = isBaseline ? 10.0 + jitter : 4.2 + jitter;
            return {
              outcome: "ok",
              passed: true,
              metrics: { primary, extra: { realTimeMs: b.timeMs, gflops: b.gflops } },
            };
          },
        });

        // Enroll machine & create run
        const runCfg: RunConfig = manifestToRunConfig(parsed.manifest);
        await engine.dispatch({
          type: "run.created",
          runId: "run-hc",
          campaignId: "matmul-cpu",
          mode: "hill_climb",
          config: runCfg,
        });
        await engine.dispatch({
          type: "machine.enrolled",
          machineId: "m-cpu",
          devices: [{ id: "cpu0", kind: "cpu", name: "Host CPU" }],
          wallPlugin: "wall-tools",
          wallVersion: "1.0.0",
        });
        await engine.dispatch({
          type: "machine.wall_checked",
          machineId: "m-cpu",
          passed: true,
          proofDigest: "sha256:ok",
        });

        // 1. Fail-closed before A/A calibration
        await assert.rejects(
          () =>
            engine.runHillClimbAttempt({
              runId: "run-hc",
              laneId: "lane-1",
              attemptId: "att-uncal",
              repoId: "matmul-cpu",
              machineId: "m-cpu",
              deviceIds: ["cpu0"],
              snapshotDir: snapshot.dir,
              instructions: "Optimize matmul.",
              prompt: "Try optimizing.",
            }),
          (err) =>
            isThermiteError(err) && err.code === "CONFLICT" && /not calibrated/i.test(err.message),
        );

        // Register & verify statistical judge via A/A calibration (using real baseline verification + clean blocks)
        const cal = await registerDefaultJudge(pluginHost, {
          runAABlocks: async () => {
            const check = await runMatmulBenchForCommit({
              mirrorDir: mirror.mirrorDir,
              commitRef: origin.initialCommit,
              snapshotDir: snapshot.dir,
              size: 32,
              iters: 2,
            });
            assert.equal(check.ok, true, "baseline matmul kernel must pass judge check");
            return [
              { a1: [10.0, 10.05, 9.95, 10.0], a2: [10.01, 10.03, 9.97, 9.99] },
              { a1: [10.02, 9.98, 10.01, 9.99], a2: [9.99, 10.01, 10.0, 10.0] },
              { a1: [10.0, 10.04, 9.96, 10.0], a2: [10.02, 10.02, 9.98, 9.98] },
            ];
          },
        });
        assert.equal(cal.ok, true);
        assert.ok(pluginHost.getVerifiedJudge(STATISTICAL_JUDGE_ID));

        // 2. Device-drain refusal when drained === false
        await engine.dispatch({
          type: "machine.heartbeat",
          machineId: "m-cpu",
          devices: [{ id: "cpu0", drained: false }],
          activeJobs: [],
        });
        assert.throws(
          () => assertDevicesDrained(record.getState(), "m-cpu", ["cpu0"]),
          (err) => isThermiteError(err) && err.code === "CONFLICT",
        );
        await assert.rejects(
          () =>
            engine.runHillClimbAttempt({
              runId: "run-hc",
              laneId: "lane-1",
              attemptId: "att-undrained",
              repoId: "matmul-cpu",
              machineId: "m-cpu",
              deviceIds: ["cpu0"],
              snapshotDir: snapshot.dir,
              instructions: "Optimize matmul.",
              prompt: "Optimize.",
            }),
          (err) => isThermiteError(err) && /not drained/i.test(err.message),
        );

        // Mark device drained -> run hill-climb attempt 1 (push mode)
        await engine.dispatch({
          type: "machine.heartbeat",
          machineId: "m-cpu",
          devices: [{ id: "cpu0", drained: true }],
          activeJobs: [],
        });
        const r1 = await engine.runHillClimbAttempt({
          runId: "run-hc",
          laneId: "lane-1",
          attemptId: "att-hc-1",
          repoId: "matmul-cpu",
          machineId: "m-cpu",
          deviceIds: ["cpu0"],
          snapshotDir: snapshot.dir,
          blocks: 4,
          heldOutCases: ["held"],
          instructions: "Optimize src/matmul.mjs without touching judge files.",
          prompt: "Speed up matmul.",
        });

        // Verify wall-tools blocked judge snapshot read probe!
        const probeEnd = r1.harnessEvents.find(
          (e): e is Extract<HarnessEvent, { type: "tool_end" }> =>
            e.type === "tool_end" && e.callId === "tc_probe",
        );
        assert.ok(
          probeEnd && probeEnd.isError === true,
          "worker probe reading judge snapshot MUST be blocked",
        );

        // Verify interleaved AB/BA schedule + held-out case + promotion + real bare-remote push!
        assert.deepEqual(r1.blockSchedule, ["AB", "BA", "AB", "BA"]);
        assert.deepEqual(observedRoles, [
          "AB:baseline",
          "AB:candidate",
          "BA:candidate",
          "BA:baseline",
          "AB:baseline",
          "AB:candidate",
          "BA:candidate",
          "BA:baseline",
          "held_out:held",
        ]);
        assert.equal(r1.verdict?.outcome, "improve");
        assert.equal(r1.promoted, true);
        const originHead = await gitDir(origin.bareRepoPath, [
          "rev-parse",
          "refs/heads/thermite/matmul-cpu",
        ]);
        assert.equal(originHead.trim(), r1.commitRef);
        const sync1 = record.getState().attempts["att-hc-1"]?.gitSync;
        assert.equal(sync1?.ok, true);
        assert.equal(sync1?.ref, "refs/heads/thermite/matmul-cpu");

        // 3. Rejudge promoted attempt -> preserves BOTH verdicts in attempt.verdicts AND appends to attempt.rejudges!
        const rej = await engine.rejudgeAttempt({
          runId: "run-hc",
          attemptId: "att-hc-1",
          reason: "post-promotion verification",
          snapshotDir: snapshot.dir,
          baselineCommitRef: origin.initialCommit,
          blocks: 4,
          heldOutCases: ["held"],
        });
        assert.equal(rej.verdict.outcome, "improve");
        assert.equal(rej.attempt?.verdicts.length, 2);
        assert.equal(rej.attempt?.rejudges.length, 1);
        assert.equal(rej.attempt?.rejudges[0]?.rejudgeOf, "att-hc-1");

        // 4. Switch run gitPolicy to "pr" -> champion promotes -> pushes + opens GitHub PR -> git.sync_finished { prUrl }
        await engine.dispatch({
          type: "run.config_updated",
          runId: "run-hc",
          patch: { gitPolicy: { onChampion: "pr", branch: "thermite/matmul-cpu", base: "main" } },
          actor: OWNER,
        });
        const r2 = await engine.runHillClimbAttempt({
          runId: "run-hc",
          laneId: "lane-1",
          attemptId: "att-hc-2",
          repoId: "matmul-cpu",
          baseRef: r1.commitRef,
          parentId: "att-hc-1",
          machineId: "m-cpu",
          deviceIds: ["cpu0"],
          snapshotDir: snapshot.dir,
          blocks: 4,
          heldOutCases: ["held"],
          instructions: "Refine kernel.",
          prompt: "Add second champion commit.",
        });
        assert.equal(r2.promoted, true);
        const sync2 = record.getState().attempts["att-hc-2"]?.gitSync;
        assert.equal(sync2?.ok, true);
        assert.equal(sync2?.prUrl, "https://github.com/org/matmul-cpu/pull/7");
        assert.ok(
          ghCalls.some((c) => c.method === "POST" && c.url.endsWith("/repos/org/matmul-cpu/pulls")),
        );

        // 5. Held-out failure NEVER promotes!
        simulateHeldOutFail = true;
        const r3 = await engine.runHillClimbAttempt({
          runId: "run-hc",
          laneId: "lane-1",
          attemptId: "att-hc-heldfail",
          repoId: "matmul-cpu",
          baseRef: origin.initialCommit,
          machineId: "m-cpu",
          deviceIds: ["cpu0"],
          snapshotDir: snapshot.dir,
          blocks: 4,
          heldOutCases: ["held"],
          instructions: "Try aggressive rewrite.",
          prompt: "Write candidate.",
        });
        assert.equal(r3.promoted, false);
        assert.equal(r3.verdict?.outcome, "regress");
        assert.equal(r3.verdict?.metrics?.extra?.heldOutOk, 0);
      } finally {
        await snapshot.cleanup();
      }
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("goal mode: code verifier + numeric threshold + reviewer panel + non-blocking audit_hold across parallel lanes", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-goal-e2e-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createHost();
      const wall = createWallToolsPlugin();
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
      });
      const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "goal-repo");
      const mirror = await worktrees.ensureBareMirror("goal-repo", origin.bareRepoPath);

      await registerDefaultJudge(pluginHost, {
        aaBlocks: [
          { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
          { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
          { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
        ],
      });
      let goalGitSyncApi: GitSyncProvidedApi | null = null;
      const gitSync = createGitSyncPlugin({
        getRun: (id) => record.getState().runs[id],
        getAttempt: (id) => record.getState().attempts[id],
        getBareRepoPath: () => mirror.mirrorDir,
        getRemoteUrl: () => origin.bareRepoPath,
        dispatchEvent: (ev) => record.dispatch(ev),
        onReady: (api) => {
          goalGitSyncApi = api;
        },
      });
      await pluginHost.load({
        manifest: gitSync.manifest,
        setup: gitSync.setup,
        settings: { allowLocalPush: "true" },
      });

      let call = 0;
      const harness = createLibfxHarnessPlugin({
        async fetch() {
          call += 1;
          if (call % 2 === 1) {
            return sseResponse(
              toolCallChunks([
                {
                  id: `tc_g_${call}`,
                  name: "write_file",
                  args: {
                    path: "src/matmul.mjs",
                    content: `${MATMUL_CPU_OPTIMIZED_KERNEL}// goal-${call}\n`,
                  },
                },
                {
                  id: `tc_gsub_${call}`,
                  name: "submit_attempt",
                  args: {
                    goalId: "tests",
                    summary: `Goal candidate ${call}`,
                  },
                },
              ]),
            );
          }
          return sseResponse(textChunks(`Goal candidate ${call}`));
        },
      });

      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness,
        wall,
        worktrees,
        modelConfig: makeModelConfig(),
        scratchRoot: path.join(tmp, "scratch"),
        onGitSync: async (ef, st) => {
          const att = st.attempts[ef.attemptId];
          await goalGitSyncApi?.syncChampion({
            runId: ef.runId,
            attemptId: ef.attemptId,
            commitRef: ef.commitRef,
            metricDelta: att?.metricDelta ?? att?.verdict?.metricDelta,
          });
        },
        onAdvisor: async (ef) => {
          if (ef.role === "reviewer")
            return { finding: { kind: "clean", summary: "Review passed" } };
          if (ef.role === "auditor" && ef.targetId === "att-goal-l1")
            return { finding: { kind: "defect", summary: "Suspicious shortcut on lane 1" } };
          if (ef.role === "auditor") return { finding: { kind: "clean", summary: "Clean audit" } };
          return null;
        },
        runJob: async (job, ctx) => {
          if (ctx.goalId === "tests") return { outcome: "ok", passed: true };
          const tokS = job.attemptId === "att-goal-slow" ? 95 : 148;
          return {
            outcome: "ok",
            passed: true,
            metrics: { primary: tokS, extra: { tok_s: tokS } },
          };
        },
      });

      const goalCfg: RunConfig = {
        mode: "goal",
        live: false,
        gitPolicy: { onChampion: "push", branch: "thermite/goal-demo" },
      };
      await engine.dispatch({
        type: "run.created",
        runId: "run-goal",
        campaignId: "add-fp16",
        mode: "goal",
        config: goalCfg,
      });
      await engine.dispatch({
        type: "machine.enrolled",
        machineId: "m-goal",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-tools",
        wallVersion: "1.0.0",
      });
      await engine.dispatch({
        type: "machine.wall_checked",
        machineId: "m-goal",
        passed: true,
        proofDigest: "sha256:g",
      });

      const goals = [
        { id: "tests", run: "ctest --output-on-failure" },
        { id: "speed", run: "./bench --fp16", metric: "tok_s", op: ">=" as const, value: 120 },
      ];

      // Lane 1 passes verifier + threshold + reviewer, then auditor flags defect -> non-blocking audit_hold!
      const l1 = await engine.runGoalAttempt({
        runId: "run-goal",
        laneId: "lane-1",
        attemptId: "att-goal-l1",
        repoId: "goal-repo",
        machineId: "m-goal",
        goals,
        goalValidation: "all",
        reviewPanel: true,
        instructions: "Implement fp16 goal.",
        prompt: "Lane 1 work.",
      });
      assert.equal(l1.verdict?.outcome, "pass");
      assert.equal(l1.held, true);
      assert.equal(l1.promoted, false);
      const holdNeeds = Object.values(record.getState().needs).filter(
        (n) =>
          n.kind === "audit_hold" && n.status === "open" && n.scope.attemptId === "att-goal-l1",
      );
      assert.equal(holdNeeds.length, 1);

      // Lane 2 keeps running unblocked while lane 1 is held, passes all checks + clean audit -> promotes & pushes!
      const l2 = await engine.runGoalAttempt({
        runId: "run-goal",
        laneId: "lane-2",
        attemptId: "att-goal-l2",
        repoId: "goal-repo",
        machineId: "m-goal",
        goals,
        goalValidation: "all",
        forceBase: true,
        reviewPanel: true,
        instructions: "Implement fp16 goal.",
        prompt: "Lane 2 work.",
      });
      assert.equal(l2.verdict?.outcome, "pass");
      assert.equal(l2.held, false);
      assert.equal(l2.promoted, true);
      assert.equal(record.getState().runs["run-goal"]?.championAttemptId, "att-goal-l2");
      assert.equal(record.getState().attempts["att-goal-l2"]?.gitSync?.ok, true);
      assert.equal(record.getState().attempts["att-goal-l1"]?.status, "held");

      // Threshold miss (95 < 120) fails cleanly and does not promote
      const slow = await engine.runGoalAttempt({
        runId: "run-goal",
        laneId: "lane-2",
        attemptId: "att-goal-slow",
        repoId: "goal-repo",
        machineId: "m-goal",
        goals,
        goalValidation: "all",
        forceBase: true,
        reviewPanel: true,
        instructions: "Try slow variant.",
        prompt: "Slow candidate.",
      });
      assert.equal(slow.verdict?.outcome, "fail");
      assert.equal(slow.promoted, false);
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("research mode: SSRF seed blocking, verbatim quote verification, 3-round oscillation breaker, and report synthesis", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-res-e2e-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createHost();
      await registerDefaultJudge(pluginHost, {
        aaBlocks: [
          { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
          { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
          { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
        ],
      });

      const safeUrl = "https://research.example.test/allocators";
      const safeHtml =
        "<html><head><title>Allocator Benchmarks</title></head><body>" +
        "<p>Thread-local free lists in mimalloc cut lock contention by 92 percent under 64 threads.</p>" +
        "<p>Published p99 tail latency stays under 180 nanoseconds across steady allocations.</p>" +
        "</body></html>";
      const seedFetch: typeof fetch = async (input) => {
        if (String(input) === safeUrl) {
          return new Response(safeHtml, { status: 200, headers: { "content-type": "text/html" } });
        }
        throw new Error(`Unexpected fetch to ${String(input)}`);
      };
      const resolveHost = async () => ["203.0.113.10"];

      // Pre-compute archived sourceId via fetchAndArchiveSeeds check so scripted model cites real ID
      const pre = await fetchAndArchiveSeeds([safeUrl, "http://127.0.0.1:8800/secret", META_URL], {
        fetch: seedFetch,
        resolveHost,
      });
      assert.equal(pre.archived.length, 1);
      assert.equal(pre.blocked.length, 2);
      const srcId = pre.archived[0]?.sourceId ?? "";
      assert.match(srcId, /^src_[0-9a-f]{12}$/);

      let step = 0;
      const harness = createLibfxHarnessPlugin({
        async fetch() {
          step += 1;
          if (step === 1) {
            return sseResponse(
              toolCallChunks([
                { id: "r_ls", name: "list_sources", args: {} },
                { id: "r_rd", name: "read_source", args: { sourceId: srcId } },
              ]),
            );
          }
          if (step === 2) {
            return sseResponse(
              toolCallChunks([
                {
                  id: "r_ok",
                  name: "record_citation",
                  args: {
                    sourceId: srcId,
                    quote: "Thread-local free lists in mimalloc cut lock contention by 92 percent",
                    claim: "mimalloc reduces lock contention",
                  },
                },
                {
                  id: "r_fake",
                  name: "record_citation",
                  args: {
                    sourceId: srcId,
                    quote: "Totally fabricated benchmark claim never written in source",
                    claim: "hallucinated metric",
                  },
                },
              ]),
            );
          }
          return sseResponse(textChunks("Completed evidence review across archived sources."));
        },
      });

      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness,
        wall: createWallToolsPlugin(),
        worktrees: createWorktreeManager({
          mirrorsDir: path.join(tmp, "m"),
          worktreesDir: path.join(tmp, "w"),
        }),
        modelConfig: makeModelConfig(),
        scratchRoot: path.join(tmp, "scratch"),
        runJob: async () => ({ outcome: "ok" }),
      });

      await engine.dispatch({
        type: "run.created",
        runId: "run-res",
        campaignId: "alloc-research",
        mode: "research",
        config: {
          mode: "research",
          live: true,
          oscillationRounds: 3,
          gitPolicy: { onChampion: "none" },
        },
      });

      const out = await engine.runResearchSession({
        runId: "run-res",
        topic: "Allocator tail latency under contention",
        questions: ["Which thread-local caching designs avoid lock contention?"],
        seeds: ["http://127.0.0.1:8800/internal", META_URL, safeUrl],
        fetchOptions: { fetch: seedFetch, resolveHost },
        instructions: "Cite only verbatim quotes from archived sources.",
        prompt: "Inspect archived sources and record evidence.",
        rounds: [
          {
            hypothesisId: "hyp-osc",
            decision: "support",
            certainty: "low",
            summary: "Initial hunch",
          },
          {
            hypothesisId: "hyp-osc",
            decision: "refute",
            certainty: "low",
            summary: "Counter-example",
          },
          {
            hypothesisId: "hyp-osc",
            decision: "support",
            certainty: "low",
            summary: "Flipped back",
          },
          {
            hypothesisId: "hyp-osc",
            decision: "refute",
            certainty: "low",
            summary: "Should be skipped once stalled",
          },
          {
            hypothesisId: "hyp-healthy",
            decision: "continue",
            certainty: "low",
            summary: "Gathering data",
          },
          {
            hypothesisId: "hyp-healthy",
            decision: "support",
            certainty: "medium",
            summary: "Thread-local free list confirmed",
          },
          {
            hypothesisId: "hyp-healthy",
            decision: "support",
            certainty: "verified",
            summary: "Verified with verbatim quote",
          },
        ],
      });

      // SSRF blocked private/metadata seeds; safe seed archived
      assert.equal(out.blocked.length, 2);
      assert.equal(out.archived.length, 1);
      assert.equal(out.archived[0]?.sourceId, srcId);

      // Verbatim quote accepted, fabricated quote rejected -> judge rejects fabricated evidence
      assert.equal(out.verifiedCitations.length, 1);
      assert.equal(out.rejectedCitations.length, 1);
      assert.equal(out.verdict?.outcome, "fail");

      // Clean verified-only evaluation passes research judge!
      const judge = pluginHost.getVerifiedJudge(STATISTICAL_JUDGE_ID);
      assert.ok(judge);
      const cleanVerdict = await judge.evaluate({
        runId: "run-res",
        attemptId: "att-res-clean",
        mode: "research",
        candidateMetrics: { verifiedQuotes: 1, fabricatedQuotes: 0, sourcesArchived: 1 },
      });
      assert.equal(cleanVerdict.verdict.outcome, "pass");

      // REQ-099: 3-round oscillation breaker froze ONLY hyp-osc while worker round certainty="verified"
      // does NOT self-settle hyp-healthy until independent Reviewer emits research.grade_updated.
      const hyps = record.getState().runs["run-res"]?.hypotheses;
      assert.equal(hyps?.["hyp-osc"]?.status, "stalled");
      assert.equal(hyps?.["hyp-osc"]?.history.length, 3);
      assert.equal(hyps?.["hyp-healthy"]?.status, "active");
      assert.equal(hyps?.["hyp-healthy"]?.history.at(-1)?.certainty, "verified");
      await record.dispatch({
        type: "research.grade_updated",
        runId: "run-res",
        questionId: "hyp-healthy",
        grade: "verified",
        rationale: "Reviewer verified quote against archived source",
      });
      assert.equal(record.getState().runs["run-res"]?.hypotheses["hyp-healthy"]?.status, "settled");
      assert.ok(
        Object.values(record.getState().needs).some(
          (n) => n.kind === "research_oscillation" && n.scope.hypothesisId === "hyp-osc",
        ),
      );

      // Synthesized report cites sourceId + verbatim quote + stalled marker, never fabricated quote
      assert.ok(out.report.includes(srcId));
      assert.ok(out.report.includes("[STALLED: oscillation]"));
      assert.ok(out.report.includes("Thread-local free lists in mimalloc"));
      assert.equal(out.report.includes("Totally fabricated benchmark claim"), false);
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("circuit breakers: 3 infra crashes pause run; 5 identical invalid builds pause ONLY that lane + inject teacher AVOID directive", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-cb-e2e-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createHost();
      const wall = createWallToolsPlugin();
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
      });
      const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "cb-repo");
      await worktrees.ensureBareMirror("cb-repo", origin.bareRepoPath);
      await registerDefaultJudge(pluginHost, {
        aaBlocks: [
          { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
          { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
          { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
        ],
      });

      const capturedRequestBodies: string[] = [];
      let call = 0;
      const harness = createLibfxHarnessPlugin({
        async fetch(_url, init) {
          call += 1;
          capturedRequestBodies.push(new TextDecoder().decode(init.body as Uint8Array));
          if (call === 1) {
            return sseResponse(
              toolCallChunks([
                {
                  id: "tc_dir",
                  name: "write_file",
                  args: {
                    path: "src/matmul.mjs",
                    content: `${MATMUL_CPU_OPTIMIZED_KERNEL}// portable\n`,
                  },
                },
                {
                  id: "tc_dir_sub",
                  name: "submit_attempt",
                  args: {
                    goalId: "tests",
                    summary: "Wrote portable kernel respecting teacher AVOID directive.",
                  },
                },
              ]),
            );
          }
          return sseResponse(
            textChunks("Wrote portable kernel respecting teacher AVOID directive."),
          );
        },
      });

      let teacherTriggered = 0;
      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness,
        wall,
        worktrees,
        modelConfig: makeModelConfig(),
        scratchRoot: path.join(tmp, "scratch"),
        onAdvisor: async (ef) => {
          if (ef.role === "teacher" && ef.reason === "build_loop") {
            teacherTriggered += 1;
            return {
              directives: [
                {
                  id: "dir-avoid-avx512",
                  kind: "avoid",
                  pathPattern: "src/matmul.mjs",
                  condition: "portable-cpu",
                  instruction: "Avoid AVX-512 intrinsics; target portable JS/C loops.",
                },
              ],
            };
          }
          if (ef.role === "auditor") return { finding: { kind: "clean", summary: "Clean" } };
          return null;
        },
        runJob: async () => ({ outcome: "ok", passed: true }),
      });

      await engine.dispatch({
        type: "run.created",
        runId: "run-cb",
        campaignId: "cb-camp",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          identicalBuildLimit: 5,
          gitPolicy: { onChampion: "none" },
        },
      });
      await engine.dispatch({
        type: "machine.enrolled",
        machineId: "m-cb",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-tools",
        wallVersion: "1.0.0",
      });
      await engine.dispatch({
        type: "machine.wall_checked",
        machineId: "m-cb",
        passed: true,
        proofDigest: "sha256:cb",
      });

      // 1. 3 consecutive crash_infra -> pauses run + opens infra_paused need
      for (let i = 1; i <= 3; i += 1) {
        const jobId = `infra-job-${i}`;
        await engine.dispatch({
          type: "job.dispatched",
          jobId,
          runId: "run-cb",
          laneId: "lane-a",
          machineId: "m-cb",
          deviceIds: ["cpu0"],
          kind: "build",
          deadlineAt: Date.now() + 60_000,
        });
        await engine.dispatch({
          type: "job.finished",
          jobId,
          machineId: "m-cb",
          runId: "run-cb",
          outcome: "crash_infra",
        });
      }
      const stAfterInfra: ControlState = record.getState();
      assert.equal(stAfterInfra.runs["run-cb"]?.status, "paused");
      assert.equal(stAfterInfra.runs["run-cb"]?.advisorsPaused, true);
      assert.equal(stAfterInfra.machines["m-cb"]?.degraded, true);
      const infraNeed = Object.values(stAfterInfra.needs).find(
        (n) => n.kind === "infra_paused" && n.status === "open",
      );
      assert.ok(infraNeed);

      // Resume run & recover machine
      await engine.dispatch({
        type: "need.resolved",
        needId: infraNeed.needId,
        resolution: "resume",
        actor: OWNER,
      });
      await engine.dispatch({
        type: "machine.wall_checked",
        machineId: "m-cb",
        passed: true,
        proofDigest: "a".repeat(64),
      });
      assert.equal(record.getState().runs["run-cb"]?.status, "running");

      // 2. 5 identical invalid build hashes on lane-a -> pauses ONLY lane-a, opens build_loop need, triggers teacher AVOID directive!
      for (let i = 1; i <= 5; i += 1) {
        const jobId = `invalid-job-${i}`;
        await engine.dispatch({
          type: "job.dispatched",
          jobId,
          runId: "run-cb",
          laneId: "lane-a",
          machineId: "m-cb",
          deviceIds: ["cpu0"],
          kind: "build",
          deadlineAt: Date.now() + 60_000,
        });
        await engine.dispatch({
          type: "job.finished",
          jobId,
          machineId: "m-cb",
          runId: "run-cb",
          outcome: "invalid",
          errorHash: "sha256:avx512-compile-error",
        });
      }

      const stAfterBuild = record.getState();
      const cbRun = stAfterBuild.runs["run-cb"];
      assert.ok(cbRun);
      assert.equal(cbRun.status, "running", "build_loop must NOT pause whole run");
      assert.equal(cbRun.lanes["lane-a"]?.status, "paused");
      assert.equal(teacherTriggered, 1);
      assert.ok(
        Object.values(stAfterBuild.needs).some(
          (n) => n.kind === "build_loop" && n.status === "open" && n.scope.laneId === "lane-a",
        ),
      );

      // Verify buildTurnInstructions includes the scoped AVOID directive
      const injected = buildTurnInstructions("Base instructions.", cbRun, "lane-b", Date.now());
      assert.ok(injected.includes("[AVOID (path=src/matmul.mjs, when=portable-cpu)]"));
      assert.ok(injected.includes("Avoid AVX-512 intrinsics"));

      // Verify paused lane-a is rejected while lane-b runs with the AVOID directive injected into the actual libfx turn!
      await assert.rejects(
        () =>
          engine.runGoalAttempt({
            runId: "run-cb",
            laneId: "lane-a",
            attemptId: "att-blocked-la",
            repoId: "cb-repo",
            machineId: "m-cb",
            goals: [{ id: "tests", run: "true" }],
            instructions: "Base instructions.",
            prompt: "Should reject paused lane.",
          }),
        (err) => isThermiteError(err) && /paused/i.test(err.message),
      );

      const lb = await engine.runGoalAttempt({
        runId: "run-cb",
        laneId: "lane-b",
        attemptId: "att-lb-ok",
        repoId: "cb-repo",
        machineId: "m-cb",
        goals: [{ id: "tests", run: "true" }],
        instructions: "Base instructions.",
        prompt: "Write portable kernel.",
      });
      assert.equal(lb.promoted, true);
      assert.ok(
        capturedRequestBodies[0]?.includes("Avoid AVX-512 intrinsics"),
        "teacher AVOID directive must be injected into subsequent harness turn instructions",
      );
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("audit regressions: stats/judge edge cases, seed fetch timeouts & maxBytes=0 cancel, fail-closed research, rejudge cleanup, snapshot overlap, and defaultJobTimeoutMs", async () => {
    // #6a: evaluatePairedBlocks validates alpha (0 < alpha < 1) and finite looks >= 1 even when n < 2 or se === 0
    for (const bad of [
      { alpha: -5 },
      { alpha: 0 },
      { alpha: 1 },
      { alpha: Number.NaN },
      { looks: 0 },
      { looks: -2 },
      { looks: Number.NaN },
      { looks: Number.POSITIVE_INFINITY },
    ]) {
      assert.throws(
        () => evaluatePairedBlocks({ baseline: [10], candidate: [5], direction: "min", ...bad }),
        RangeError,
      );
      assert.throws(
        () =>
          evaluatePairedBlocks({
            baseline: [10, 10, 10],
            candidate: [5, 5, 5],
            direction: "min",
            ...bad,
          }),
        RangeError,
      );
    }

    // #6b: judge extractBlocks prefers c_* over b_* when both exist, falling back to b_* only if c_* absent
    const statJudge = createStatisticalJudgePlugin();
    const mixedEval = await statJudge.evaluate({
      runId: "r-mix",
      attemptId: "a-mix",
      mode: "hill_climb",
      baselineMetrics: { b_0: 10.0, b_1: 10.1, b_2: 9.9, b_3: 10.0 },
      candidateMetrics: { b_0: 99.0, c_0: 5.0, c_1: 5.1, c_2: 4.9, c_3: 5.0 },
    });
    assert.equal(mixedEval.verdict.outcome, "improve");
    assert.equal(mixedEval.verdict.metrics?.extra?.n, 4);

    // MED-10: extractBlocks(cand, "c") MUST NOT fall back to b_* keys when c_* is absent
    const noFallbackEval = await statJudge.evaluate({
      runId: "r-fb",
      attemptId: "a-fb",
      mode: "hill_climb",
      baselineMetrics: { b_0: 10.0, b_1: 10.1, b_2: 9.9, b_3: 10.0 },
      candidateMetrics: { b_0: 5.0, b_1: 5.1, b_2: 4.9, b_3: 5.0 },
    });
    assert.equal(noFallbackEval.verdict.outcome, "invalid");

    // #5a: fetchAndArchiveSeeds aborts stalled headers AND stalled streaming body via timeoutMs
    const resolveDoc = async () => ["203.0.113.20"];
    const t0 = Date.now();
    let stalledStreamCancelled = false;
    const timeoutOut = await fetchAndArchiveSeeds(
      ["https://stall-hdr.example.test/a", "https://stall-body.example.test/b"],
      {
        timeoutMs: 40,
        resolveHost: resolveDoc,
        fetch: async (input, init) => {
          const url = String(input);
          if (url.includes("stall-hdr")) {
            return new Promise<Response>((_res, rej) => {
              init?.signal?.addEventListener(
                "abort",
                () => rej(init.signal?.reason ?? new Error("aborted")),
                { once: true },
              );
            });
          }
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              stalledStreamCancelled = true;
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
        },
      },
    );
    assert.equal(timeoutOut.archived.length, 0);
    assert.equal(timeoutOut.blocked.length, 2);
    assert.equal(stalledStreamCancelled, true, "timed-out body stream must be cancelled");
    assert.ok(Date.now() - t0 < 2000, "stalled seed fetches must abort quickly via timeoutMs");

    // #5b: fetchAndArchiveSeeds cancels res.body when maxBytes <= 0 (no stream leak)
    let zeroCancelled = false;
    const zeroOut = await fetchAndArchiveSeeds(["https://zero.example.test/doc"], {
      maxBytes: 0,
      resolveHost: resolveDoc,
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(new TextEncoder().encode("should not be read"));
          },
          cancel() {
            zeroCancelled = true;
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
      },
    });
    assert.equal(zeroCancelled, true, "maxBytes <= 0 must cancel response stream");
    assert.equal(zeroOut.archived.length, 1);
    assert.equal(zeroOut.archived[0]?.bytes, 0);

    // #4: Scheduler reliability checks (fail-closed research, rejudge cleanup, snapshot overlap, defaultJobTimeoutMs)
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-audit-e2e-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createHost();
      const wall = createWallToolsPlugin();
      const worktreesDir = path.join(tmp, "worktrees");
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir,
      });
      const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "audit-repo");
      await worktrees.ensureBareMirror("audit-repo", origin.bareRepoPath);

      const observedDeadlines: number[] = [];
      let throwInRunJob = false;
      const fixedNow = 1_700_000_000_000;
      let turnStep = 0;
      const harness = createLibfxHarnessPlugin({
        async fetch() {
          turnStep += 1;
          if (turnStep % 2 === 1) {
            return sseResponse(
              toolCallChunks([
                {
                  id: `tc_a_${turnStep}`,
                  name: "write_file",
                  args: {
                    path: "src/matmul.mjs",
                    content: `${MATMUL_CPU_OPTIMIZED_KERNEL}// audit-${turnStep}\n`,
                  },
                },
                {
                  id: `tc_asub_${turnStep}`,
                  name: "submit_attempt",
                  args: {
                    goalId: "g1",
                    summary: "Audit candidate done.",
                  },
                },
              ]),
            );
          }
          return sseResponse(textChunks("Audit candidate done."));
        },
      });

      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness,
        wall,
        worktrees,
        modelConfig: makeModelConfig(),
        scratchRoot: path.join(tmp, "scratch"),
        now: () => fixedNow,
        runJob: async (job) => {
          observedDeadlines.push(job.deadlineAt - fixedNow);
          if (throwInRunJob) throw new Error("simulated runner crash");
          return { outcome: "ok", passed: true, metrics: { primary: 5.0 } };
        },
      });

      await engine.dispatch({
        type: "run.created",
        runId: "run-res-uncal",
        campaignId: "res-uncal",
        mode: "research",
        config: { mode: "research", live: true, gitPolicy: { onChampion: "none" } },
      });

      // #4a: runResearchSession fails closed with CONFLICT when judge is uncalibrated
      await assert.rejects(
        () =>
          engine.runResearchSession({
            runId: "run-res-uncal",
            topic: "Uncalibrated research",
            questions: ["Does it fail closed?"],
            seeds: [],
            instructions: "Cite verbatim.",
            prompt: "Run.",
            rounds: [],
          }),
        (err) =>
          isThermiteError(err) && err.code === "CONFLICT" && /not calibrated/i.test(err.message),
      );

      // Register & verify judge for remaining scheduler checks
      await registerDefaultJudge(pluginHost, {
        aaBlocks: [
          { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
          { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
          { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
        ],
      });

      await engine.dispatch({
        type: "run.created",
        runId: "run-audit",
        campaignId: "audit-camp",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          defaultJobTimeoutMs: 42_000,
          gitPolicy: { onChampion: "none" },
        },
      });
      await engine.dispatch({
        type: "machine.enrolled",
        machineId: "m-aud",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-tools",
        wallVersion: "1.0.0",
      });
      await engine.dispatch({
        type: "machine.wall_checked",
        machineId: "m-aud",
        passed: true,
        proofDigest: "sha256:aud",
      });

      // #4c: runWorkerTrial rejects snapshotDir enclosing worktreesDir AND symlinked parent
      await assert.rejects(
        () =>
          engine.runGoalAttempt({
            runId: "run-audit",
            laneId: "lane-1",
            attemptId: "att-snap-parent",
            repoId: "audit-repo",
            machineId: "m-aud",
            snapshotDir: tmp,
            goals: [{ id: "g1", run: "true" }],
            instructions: "Work.",
            prompt: "Work.",
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      const snapLink = path.join(tmp, "worktrees-symlink");
      await fs.symlink(worktreesDir, snapLink);
      await assert.rejects(
        () =>
          engine.runGoalAttempt({
            runId: "run-audit",
            laneId: "lane-1",
            attemptId: "att-snap-symlink",
            repoId: "audit-repo",
            machineId: "m-aud",
            snapshotDir: snapLink,
            goals: [{ id: "g1", run: "true" }],
            instructions: "Work.",
            prompt: "Work.",
          }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // #4d: execJob honors run.config.defaultJobTimeoutMs (42_000)
      const okSnap = path.join(tmp, "separate-snap");
      await fs.mkdir(okSnap, { recursive: true });
      const gOk = await engine.runGoalAttempt({
        runId: "run-audit",
        laneId: "lane-1",
        attemptId: "att-aud-ok",
        repoId: "audit-repo",
        machineId: "m-aud",
        snapshotDir: okSnap,
        goals: [{ id: "g1", run: "true" }],
        instructions: "Work.",
        prompt: "Work.",
      });
      assert.equal(gOk.verdict?.outcome, "pass");
      assert.deepEqual(observedDeadlines, [42_000, 42_000]);

      // #4b(i): rejudgeAttempt refuses undrained device BEFORE creating any job (zero leaked jobs!)
      await engine.dispatch({
        type: "machine.heartbeat",
        machineId: "m-aud",
        devices: [{ id: "cpu0", drained: false }],
        activeJobs: [],
      });
      const jobsBeforeUndrained = Object.keys(record.getState().jobs).length;
      await assert.rejects(
        () =>
          engine.rejudgeAttempt({
            runId: "run-audit",
            attemptId: "att-aud-ok",
            reason: "should-reject-undrained",
            snapshotDir: okSnap,
            blocks: 2,
          }),
        (err) =>
          isThermiteError(err) && err.code === "CONFLICT" && /not drained/i.test(err.message),
      );
      assert.equal(Object.keys(record.getState().jobs).length, jobsBeforeUndrained);
      assert.deepEqual(record.getState().machines["m-aud"]?.activeJobs, []);

      // #4b(ii): rejudgeAttempt throwing mid-measurement cancels BOTH parent rejudge job AND inner measure job!
      await engine.dispatch({
        type: "machine.heartbeat",
        machineId: "m-aud",
        devices: [{ id: "cpu0", drained: true }],
        activeJobs: [],
      });
      throwInRunJob = true;
      await assert.rejects(
        () =>
          engine.rejudgeAttempt({
            runId: "run-audit",
            attemptId: "att-aud-ok",
            reason: "runner-throws",
            snapshotDir: okSnap,
            blocks: 2,
          }),
        /simulated runner crash/,
      );
      const stAfterCrash = record.getState();
      const runningJobs = Object.values(stAfterCrash.jobs).filter((j) => j.status === "running");
      assert.equal(
        runningJobs.length,
        0,
        "no running jobs may leak when rejudge measurement throws",
      );
      assert.deepEqual(stAfterCrash.machines["m-aud"]?.activeJobs, []);
      const cancelledRejudge = Object.values(stAfterCrash.jobs).find(
        (j) => j.jobId.startsWith("rejudge:att-aud-ok:") && j.outcome === "cancelled",
      );
      assert.ok(cancelledRejudge, "rejudge parent job must be finished with outcome='cancelled'");
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("usage telemetry: aggregateModelUsage, submitted attempts (zero double-counting), aborted/failed turns, and research sessions", async () => {
    // 1. Direct unit coverage for aggregateModelUsage
    assert.equal(aggregateModelUsage([]), undefined);
    assert.equal(aggregateModelUsage([{ type: "text_delta", delta: "hi" }]), undefined);
    const agg = aggregateModelUsage([
      {
        type: "model_usage",
        usage: {
          at: "2026-12-01T00:00:00.000Z",
          calls: 1,
          tokensIn: 1000,
          tokensOut: 200,
          cachedIn: 400,
          cacheWriteIn: 100,
          reasoning: 50,
          firstTokenMs: 120,
          callMs: 400,
          purpose: "agent",
          costUsd: 0.1,
        },
      },
      {
        type: "model_usage",
        usage: {
          at: "2026-12-01T00:00:01.000Z",
          calls: null,
          tokensIn: 500,
          tokensOut: 100,
          cachedIn: null,
          cacheWriteIn: null,
          reasoning: null,
          firstTokenMs: 80,
          callMs: 250,
          purpose: "agent",
          costUsd: 0.2,
        },
      },
    ]);
    assert.deepEqual(agg, {
      inputTokens: 1500,
      outputTokens: 300,
      cacheReadTokens: 400,
      cacheWriteTokens: 100,
      reasoningTokens: 50,
      costUsd: 0.3,
      calls: 2,
    });
    const aggNullCost = aggregateModelUsage([
      {
        type: "model_usage",
        usage: {
          at: "2026-12-01T00:00:00.000Z",
          calls: 1,
          tokensIn: 300,
          tokensOut: 40,
          cachedIn: 0,
          cacheWriteIn: 0,
          reasoning: null,
          firstTokenMs: 50,
          callMs: 100,
          purpose: "agent",
          costUsd: null,
        },
      },
    ]);
    assert.deepEqual(aggNullCost, {
      inputTokens: 300,
      outputTokens: 40,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: null,
      calls: 1,
    });

    // 2. End-to-end scheduler accounting: submitted vs error vs abortedBySwitch vs commit-fail vs research
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-usage-e2e-"));
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createHost();
      const wall = createWallToolsPlugin();
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
      });
      const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "usage-repo");
      await worktrees.ensureBareMirror("usage-repo", origin.bareRepoPath);
      await registerDefaultJudge(pluginHost, {
        aaBlocks: [
          { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
          { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
          { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
        ],
      });

      const mkUsageEv = (tokensIn: number, tokensOut: number, costUsd: number | null) => ({
        type: "model_usage" as const,
        usage: {
          at: "2026-12-01T00:00:00.000Z",
          calls: 1,
          tokensIn,
          tokensOut,
          cachedIn: 100,
          cacheWriteIn: 20,
          reasoning: 10,
          firstTokenMs: 10,
          callMs: 50,
          purpose: "agent" as const,
          costUsd,
        },
      });

      let mode: "submit" | "error" | "switch" | "nochange" | "research" = "submit";
      const stubHarness = {
        id: "stub-usage",
        name: "stub-usage",
        version: "1.0.0",
        capabilities: {
          tools: "host_fn" as const,
          steering: "none" as const,
          durableResume: false,
          interactiveTerminal: false,
          compactionControl: "native_only" as const,
          supportsResearch: true,
        },
        supportsAuth: () => true,
        async openSession(spec: HarnessSessionSpec) {
          return {
            sessionId: spec.sessionId,
            async *runTurn(): AsyncIterable<HarnessEvent> {
              if (mode === "submit") {
                const wr = spec.tools.find((t) => t.name === "write_file");
                assert.ok(wr);
                await wr.execute(
                  { path: "src/matmul.mjs", content: `${MATMUL_CPU_OPTIMIZED_KERNEL}// u1\n` },
                  { signal: new AbortController().signal, callId: "c1" },
                );
                await submitWorkerTools(spec.tools, {
                  goalId: "g1",
                  summary: "submitted with usage",
                  callIdPrefix: "u-sub",
                });
                yield mkUsageEv(600, 120, 0.01);
                yield mkUsageEv(400, 80, 0.02);
                yield { type: "text_delta", delta: "submitted with usage" };
                yield { type: "turn_end", stopReason: "end_turn" };
              } else if (mode === "error") {
                yield mkUsageEv(500, 50, 0.005);
                yield { type: "turn_end", stopReason: "error", error: "boom" };
              } else if (mode === "switch") {
                yield mkUsageEv(300, 30, 0.003);
                yield { type: "turn_end", stopReason: "cancelled" };
              } else if (mode === "nochange") {
                yield mkUsageEv(200, 20, null);
                yield { type: "text_delta", delta: "made no edits" };
                yield { type: "turn_end", stopReason: "end_turn" };
              } else {
                yield mkUsageEv(700, 140, 0.015);
                yield { type: "text_delta", delta: "research synthesis" };
                yield { type: "turn_end", stopReason: "end_turn" };
              }
            },
            steer: async () => ({ id: "s1", mode: "queued" as const }),
            cancel: async () => {},
            close: async () => {},
          };
        },
      };

      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness: stubHarness,
        wall,
        worktrees,
        modelConfig: makeModelConfig(),
        scratchRoot: path.join(tmp, "scratch"),
        runJob: async () => ({ outcome: "ok", passed: true }),
      });

      await engine.dispatch({
        type: "run.created",
        runId: "run-u",
        campaignId: "cmp-u",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      await engine.dispatch({
        type: "machine.enrolled",
        machineId: "m-u",
        devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-tools",
        wallVersion: "1.0.0",
      });
      await engine.dispatch({
        type: "machine.wall_checked",
        machineId: "m-u",
        passed: true,
        proofDigest: "sha256:u",
      });

      // A. Submitted attempt: attaches usage to attempt.submitted (zero usage.recorded events!)
      mode = "submit";
      await engine.runGoalAttempt({
        runId: "run-u",
        laneId: "lane-1",
        attemptId: "att-u-submit",
        repoId: "usage-repo",
        machineId: "m-u",
        goals: [{ id: "g1", run: "true" }],
        instructions: "Optimize.",
        prompt: "Go.",
      });
      assert.deepEqual(record.getState().attempts["att-u-submit"]?.usage, {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 200,
        cacheWriteTokens: 40,
        reasoningTokens: 20,
        costUsd: 0.03,
        calls: 2,
      });
      assert.deepEqual(record.getState().runs["run-u"]?.usage, {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 200,
        cacheWriteTokens: 40,
        reasoningTokens: 20,
        costUsd: 0.03,
        calls: 2,
      });
      let usageRecEvents = (await record.listEvents()).filter(
        (e) => e.event.type === "usage.recorded" && e.event.runId === "run-u",
      );
      assert.equal(
        usageRecEvents.length,
        1,
        "submitted attempt records turn-end usage once onto both attempt and run without double-counting",
      );

      // B. Failed turn (stopReason: error) dispatches usage.recorded once
      mode = "error";
      await assert.rejects(
        () =>
          engine.runGoalAttempt({
            runId: "run-u",
            laneId: "lane-1",
            attemptId: "att-u-err",
            repoId: "usage-repo",
            machineId: "m-u",
            goals: [{ id: "g1", run: "true" }],
            instructions: "Optimize.",
            prompt: "Go.",
          }),
        /Model turn failed: boom/,
      );
      assert.equal(record.getState().runs["run-u"]?.usage?.inputTokens, 1500);
      assert.equal(record.getState().runs["run-u"]?.usage?.costUsd, 0.035);
      assert.equal(record.getState().runs["run-u"]?.usage?.calls, 3);

      // C. abortedBySwitch turn dispatches usage.recorded once
      mode = "switch";
      const switchAc = new AbortController();
      switchAc.abort();
      const swOut = await engine.runGoalAttempt({
        runId: "run-u",
        laneId: "lane-1",
        attemptId: "att-u-sw",
        repoId: "usage-repo",
        machineId: "m-u",
        goals: [{ id: "g1", run: "true" }],
        instructions: "Optimize.",
        prompt: "Go.",
        turnSignal: switchAc.signal,
      });
      assert.equal(swOut.abortedBySwitch, true);
      // Pre-aborted signal never opens session (0 calls), so no usage.recorded added.
      assert.equal(record.getState().runs["run-u"]?.usage?.calls, 3);

      // Mid-turn switch abort (signal aborts while streaming) records spent tokens!
      const midAc = new AbortController();
      const midEngine = createCampaignEngine({
        record,
        pluginHost,
        harness: {
          ...stubHarness,
          async openSession(spec) {
            return {
              sessionId: spec.sessionId,
              async *runTurn(): AsyncIterable<HarnessEvent> {
                yield mkUsageEv(300, 30, 0.003);
                midAc.abort();
                yield { type: "turn_end", stopReason: "cancelled" };
              },
              steer: async () => ({ id: "s1", mode: "queued" as const }),
              cancel: async () => {},
              close: async () => {},
            };
          },
        },
        wall,
        worktrees,
        modelConfig: makeModelConfig(),
        scratchRoot: path.join(tmp, "scratch"),
        runJob: async () => ({ outcome: "ok", passed: true }),
      });
      const midSwOut = await midEngine.runGoalAttempt({
        runId: "run-u",
        laneId: "lane-1",
        attemptId: "att-u-midsw",
        repoId: "usage-repo",
        machineId: "m-u",
        goals: [{ id: "g1", run: "true" }],
        instructions: "Optimize.",
        prompt: "Go.",
        turnSignal: midAc.signal,
      });
      assert.equal(midSwOut.abortedBySwitch, true);
      assert.equal(record.getState().runs["run-u"]?.usage?.inputTokens, 1800);
      assert.equal(record.getState().runs["run-u"]?.usage?.costUsd, 0.038);
      assert.equal(record.getState().runs["run-u"]?.usage?.calls, 4);

      // D. Turn finishes cleanly without submit_attempt (auto-checkpoints WIP) -> usage still recorded once!
      mode = "nochange";
      const noChangeOut = await engine.runGoalAttempt({
        runId: "run-u",
        laneId: "lane-1",
        attemptId: "att-u-nochange",
        repoId: "usage-repo",
        machineId: "m-u",
        goals: [{ id: "g1", run: "true" }],
        instructions: "Optimize.",
        prompt: "Go.",
      });
      assert.equal(
        "turnOutcome" in noChangeOut ? noChangeOut.turnOutcome : undefined,
        "wip_checkpointed",
      );
      assert.equal(record.getState().runs["run-u"]?.usage?.inputTokens, 2000);
      assert.equal(record.getState().runs["run-u"]?.usage?.costUsd, 0.038);
      assert.equal(record.getState().runs["run-u"]?.usage?.calls, 5);

      // E. Research session records usage via usage.recorded onto run.usage
      await engine.dispatch({
        type: "run.created",
        runId: "run-res-u",
        campaignId: "cmp-res-u",
        mode: "research",
        config: { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
      });
      mode = "research";
      await engine.runResearchSession({
        runId: "run-res-u",
        topic: "Usage tracking",
        questions: ["Are tokens preserved?"],
        seeds: [],
        instructions: "Summarize.",
        prompt: "Report.",
        rounds: [
          {
            hypothesisId: "h1",
            decision: "support",
            certainty: "medium",
            summary: "Verified.",
          },
        ],
      });
      assert.deepEqual(record.getState().runs["run-res-u"]?.usage, {
        inputTokens: 700,
        outputTokens: 140,
        cacheReadTokens: 100,
        cacheWriteTokens: 20,
        reasoningTokens: 10,
        costUsd: 0.015,
        calls: 1,
      });

      usageRecEvents = (await record.listEvents()).filter(
        (e) => e.event.type === "usage.recorded" && e.event.runId === "run-u",
      );
      assert.equal(
        usageRecEvents.length,
        4,
        "submitted + error + mid-switch + nochange emitted 4 single-counted usage.recorded events",
      );
    } finally {
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("CRIT-03 & CRIT-04: promotions.approve triggers sync_git+teacher, remote job.finished normalizes metrics+runs teacher, and attempts.rejudge dispatches hydrated jobs", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p0-crit34-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();
    const publishedPayloads: JobDispatchPayload[] = [];
    const spyingBus = {
      ...rawBus,
      async dispatchJob(machineId: string, job: JobDispatchPayload) {
        publishedPayloads.push(job);
        return rawBus.dispatchJob(machineId, job);
      },
    };
    const originBare = path.join(tmp, "origin.git");
    const workDir = path.join(tmp, "work");
    const dataDir = path.join(tmp, "data");
    await execFileP("git", ["init", "--bare", "--initial-branch=main", originBare]);
    await execFileP("git", ["clone", originBare, workDir]);
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
    };
    await fs.writeFile(path.join(workDir, "src.txt"), "v1\n", "utf8");
    await execFileP("git", ["add", "src.txt"], { cwd: workDir, env: gitEnv });
    await execFileP("git", ["commit", "-m", "init"], { cwd: workDir, env: gitEnv });
    await execFileP("git", ["push", "origin", "HEAD:refs/heads/main"], {
      cwd: workDir,
      env: gitEnv,
    });
    await fs.writeFile(path.join(workDir, "src.txt"), "v2\n", "utf8");
    await execFileP("git", ["add", "src.txt"], { cwd: workDir, env: gitEnv });
    await execFileP("git", ["commit", "-m", "candidate"], { cwd: workDir, env: gitEnv });
    const candSha = (await execFileP("git", ["rev-parse", "HEAD"], { cwd: workDir })).stdout.trim();

    const advisorRolesSeen: string[] = [];
    const scriptedHarness: HarnessPlugin = {
      id: "stub-crit34",
      name: "stub-crit34",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: false,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(): AsyncIterable<HarnessEvent> {
            if (spec.sessionId.includes("strategist")) advisorRolesSeen.push("strategist");
            else if (spec.sessionId.includes("teacher")) advisorRolesSeen.push("teacher");
            else if (spec.sessionId.includes("auditor")) advisorRolesSeen.push("auditor");
            const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
            if (submit) {
              await submit.execute(
                {
                  summary: "Advisor guidance",
                  ...(spec.sessionId.includes("auditor")
                    ? { finding: { kind: "clean", summary: "Clean" } }
                    : {}),
                  directives: [
                    {
                      kind: "focus",
                      instruction: `Focus from ${spec.sessionId}`,
                    },
                  ],
                },
                { signal: new AbortController().signal, callId: "c-adv" },
              );
            }
            yield { type: "text_delta", delta: "ok" };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer() {
            return { id: "s1", mode: "queued" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      sql,
      bus: spyingBus,
      harness: scriptedHarness,
      dataDir,
      port: 0,
      host: "127.0.0.1",
      natsUrl: "nats://127.0.0.1:4222",
      autoResumeRuns: false,
      hillClimbBlocks: 2,
    });
    const waitUntil = async (fn: () => boolean, ms = 5_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting after ${ms}ms`);
    };
    try {
      const auth = {
        principalId: "owner:crit34",
        grant: createGrantFromProfile({
          id: "g-owner-crit34",
          label: "owner",
          profile: "owner",
          grantedBy: "test",
        }),
        nowMs: Date.now(),
      };
      await rt.server.providerStore?.connectProvider({
        kind: "openai",
        name: "Stub OpenAI",
        apiKey: "test-key-crit34",
        enabled: true,
      });

      // Mirror originBare into dataDir/repos/crit34-repo.git so git-sync & rejudge have the commit!
      const mirrorBare = path.join(dataDir, "repos", "crit34-repo.git");
      await execFileP("git", ["clone", "--bare", originBare, mirrorBare]);
      await execFileP("git", ["push", mirrorBare, `${candSha}:refs/heads/cand`], {
        cwd: workDir,
        env: gitEnv,
      });

      const tok = await rt.server.door.execute(
        "machines.token_create",
        { label: "crit34-runner", ttlSeconds: 300 },
        auth,
      );
      const rk = createUser();
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          name: "crit34-runner",
          publicKey: rk.getPublicKey(),
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
        },
        auth,
      );
      const machineId = enrolled.machineId;
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: "3".repeat(64),
      });

      const yaml = [
        "name: crit34-repo",
        "mode: hill_climb",
        `repo: ${originBare}`,
        "device: cpu",
        'run: "echo 1.0"',
        "score:",
        "  metric: gflops",
        "  direction: max",
      ].join("\n");
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "crit34-repo", yaml },
        auth,
      );

      const runId = "run-crit34";
      await rt.server.record.dispatch({
        type: "run.created",
        runId,
        campaignId: cmp.campaignId,
        mode: "hill_climb",
        repoId: "crit34-repo",
        campaignYaml: yaml,
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "push" },
          identicalBuildLimit: 5,
        },
      });
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-c34",
        commitRef: candSha,
        summary: "Manual promote candidate",
      });
      await rt.server.record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-c34",
        verdict: { outcome: "improve", score: 120, metricDelta: 20, summary: "Better" },
        judgePlugin: STATISTICAL_JUDGE_ID,
        judgeVersion: "1.0.0",
      });
      await rt.drainEffects();
      if (rt.server.record.getState().runs[runId]?.pendingAudits["att-c34"]) {
        await rt.server.record.dispatch({
          type: "advisor.completed",
          runId,
          role: "auditor",
          targetId: "att-c34",
          finding: { kind: "clean", summary: "clean" },
        });
      }

      // Part 1 (CRIT-03): Manual promotions.approve MUST trigger sync_git EXACTLY ONCE,
      // run teacher, AND deliver attempt.promoted to plugin t.onEvent listeners!
      const promotedListenerEvents: string[] = [];
      await rt.pluginHost.load({
        manifest: {
          name: "promo-observer",
          version: "1.0.0",
          description: "Observes attempt.promoted persisted domain events",
          license: "Apache-2.0",
          extensions: { "com.usethermite": { minThermite: "1.0.0" } },
        },
        setup(t: PluginApi) {
          t.onEvent("attempt.promoted", (ev) => {
            promotedListenerEvents.push(`${ev.runId}:${ev.attemptId}`);
          });
        },
      });
      await rt.server.door.execute(
        "plugins.install",
        { source: "git-sync", settings: { allowLocalPush: "true" } },
        auth,
      );
      await rt.server.door.execute("promotions.approve", { runId, attemptId: "att-c34" }, auth);
      await waitUntil(
        () =>
          rt.server.record.getState().runs[runId]?.lastGitSync?.ok === true &&
          advisorRolesSeen.includes("teacher") &&
          promotedListenerEvents.includes(`${runId}:att-c34`),
        4_000,
      );
      await rt.drainEffects();
      const syncEvents = (await rt.server.record.listEvents()).filter(
        (e) => e.event.type === "git.sync_finished" && e.event.runId === runId,
      );
      assert.equal(
        syncEvents.length,
        1,
        "git-sync must execute EXACTLY ONCE per promotion (no duplicate onEvent hook)",
      );
      assert.deepEqual(
        promotedListenerEvents,
        [`${runId}:att-c34`],
        "persisted domain events must still be delivered to plugin t.onEvent listeners",
      );
      assert.equal(rt.server.record.getState().runs[runId]?.lastGitSync?.ok, true);
      assert.ok(advisorRolesSeen.includes("teacher"), "teacher must run on manual promote");

      // Part 2 (CRIT-03): Remote NATS job.finished normalizes metrics.primary once & trips Breaker 2 teacher!
      const runnerPort = rawBus.createRunnerPort(machineId);
      try {
        for (let i = 1; i <= 5; i += 1) {
          const jid = `remote-inv-${i}`;
          await rt.server.record.dispatch({
            type: "job.dispatched",
            jobId: jid,
            runId,
            laneId: "lane-1",
            attemptId: "att-c34",
            machineId,
            deviceIds: ["cpu-0"],
            kind: "measure",
            deadlineAt: Date.now() + 30_000,
          });
          const pulled = await runnerPort.pullJob(1_000);
          assert.ok(pulled && pulled.job.jobId === jid);
          await runnerPort.publishJobResult({
            jobId: jid,
            runId,
            machineId,
            outcome: "invalid",
            errorHash: "same-build-error-hash",
            error: "compile error",
            metrics: { primary: 1, extra: { gflops: 42.5 } },
          });
          await pulled.ack();
        }
        await waitUntil(
          () =>
            rt.server.record.getState().jobs["remote-inv-5"]?.status === "finished" &&
            advisorRolesSeen.includes("teacher"),
          4_000,
        );
        assert.equal(
          rt.server.record.getState().jobs["remote-inv-1"]?.metrics?.primary,
          42.5,
          "remote job.finished must normalize metrics.primary against score.metric before persisting",
        );
        assert.ok(advisorRolesSeen.includes("teacher"), "Breaker 2 must trigger teacher advisor");

        // Part 3 (CRIT-04): Door attempts.rejudge MUST NOT publish bare rejudge:* payload onto NATS;
        // every dispatched rejudge job payload must be hydrated (command/steps + repoUrl + jobToken).
        publishedPayloads.length = 0;
        const rjOut = await rt.server.door.execute(
          "attempts.rejudge",
          { runId, attemptId: "att-c34", reason: "verify_hydrated" },
          auth,
        );
        assert.ok(rjOut.jobId.startsWith("rejudge:att-c34:"));

        // Serve 4 hydrated measure legs (2 blocks * 2 legs) via runnerPort.
        for (let leg = 0; leg < 4; leg += 1) {
          const pulled = await runnerPort.pullJob(2_000);
          assert.ok(pulled, `expected hydrated rejudge measure job leg ${leg + 1}`);
          assert.equal(
            pulled.job.jobId.startsWith("rejudge:"),
            false,
            `bare rejudge:* job must NEVER be published to NATS (got ${pulled.job.jobId})`,
          );
          assert.ok(
            Boolean(pulled.job.command?.length || pulled.job.steps?.length),
            "hydrated rejudge job must have command or steps",
          );
          assert.ok(Boolean(pulled.job.repoUrl), "hydrated rejudge job must have repoUrl");
          assert.ok(Boolean(pulled.job.jobToken), "hydrated rejudge job must have jobToken");
          await runnerPort.publishJobResult({
            jobId: pulled.job.jobId,
            runId,
            machineId,
            outcome: "ok",
            metrics: { primary: 100 + leg * 5, extra: { gflops: 100 + leg * 5 } },
          });
          await pulled.ack();
        }
        await waitUntil(
          () => (rt.server.record.getState().attempts["att-c34"]?.rejudges.length ?? 0) >= 1,
          4_000,
        );
        assert.equal(
          publishedPayloads.every(
            (p) =>
              !p.jobId.startsWith("rejudge:") &&
              Boolean(p.command?.length || p.steps?.length) &&
              Boolean(p.repoUrl) &&
              Boolean(p.jobToken),
          ),
          true,
          "every published NATS payload for rejudge must be hydrated and executable",
        );
      } finally {
        await runnerPort.close();
      }
    } finally {
      await rt.close();
      await rawBus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("HIGH-11: per-lane TaskScopes isolate apply_now abort handles AND revive single build_loop lane without restarting healthy sibling", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-high11-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();
    const auth = {
      principalId: "owner-high11",
      grant: createGrantFromProfile({
        id: "gr-high11",
        label: "owner",
        profile: "owner",
        grantedBy: "test",
      }),
      nowMs: Date.now(),
    };

    // Part A synchronization: lane-1 finishes turn #1 while lane-2 is mid-turn #1, then apply_now fires.
    let lane1Turn1Done!: () => void;
    const lane1Turn1DoneP = new Promise<void>((r) => {
      lane1Turn1Done = r;
    });
    let lane2Turn1Started!: () => void;
    const lane2Turn1StartedP = new Promise<void>((r) => {
      lane2Turn1Started = r;
    });
    let lane2Turn1Aborted = false;
    let lane2SawNewModel = false;
    let lane1TurnCount = 0;
    let lane2TurnCount = 0;

    // Part B synchronization: lane-1 pauses on Breaker 2 (build_loop) while lane-2 keeps running, then lane-1 revives.
    let lane1RevivedAfterBuildLoop = false;
    let lane2StartedAfterPartB = 0;
    let lane2AbortedInPartB = false;
    let phase: "partA" | "partB" = "partA";

    const harness: HarnessPlugin = {
      id: "mock-high11",
      name: "mock-high11",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: true,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        return {
          sessionId: spec.sessionId,
          async *runTurn(_prompt, turnOpts): AsyncIterable<HarnessEvent> {
            if (spec.role !== "worker") {
              yield { type: "text_delta", delta: "advisor-noop" };
              yield { type: "turn_end", stopReason: "end_turn" };
              return;
            }
            const lane = spec.laneId ?? "lane-1";
            const wr = spec.tools.find((t) => t.name === "write_file");
            if (phase === "partA") {
              if (lane === "lane-1") {
                lane1TurnCount += 1;
                if (lane1TurnCount === 1) {
                  // Wait until lane-2 has opened its turn & registered its AbortController
                  // BEFORE lane-1 finishes turn #1 and invokes onTurnDone!
                  await lane2Turn1StartedP;
                }
                if (wr) {
                  await wr.execute(
                    {
                      path: "src/matmul.mjs",
                      content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// l1-${lane1TurnCount}\n`,
                    },
                    { callId: "w-h11", signal: new AbortController().signal },
                  );
                }
                await submitWorkerTools(spec.tools, {
                  summary: `l1-${lane1TurnCount}`,
                  prompt: _prompt,
                  instructions: spec.instructions,
                  callIdPrefix: `h11-l1-${lane1TurnCount}`,
                });
                yield { type: "text_delta", delta: `l1-${lane1TurnCount}` };
                yield { type: "turn_end", stopReason: "end_turn" };
                if (lane1TurnCount === 1) lane1Turn1Done();
                return;
              }
              if (lane === "lane-2") {
                lane2TurnCount += 1;
                if (lane2TurnCount === 1) {
                  lane2Turn1Started();
                  // Hold lane-2 mid-turn until apply_now aborts it!
                  await new Promise<void>((resolve) => {
                    if (turnOpts?.signal?.aborted) {
                      lane2Turn1Aborted = true;
                      resolve();
                      return;
                    }
                    const timer = setTimeout(resolve, 8_000);
                    turnOpts?.signal?.addEventListener(
                      "abort",
                      () => {
                        clearTimeout(timer);
                        lane2Turn1Aborted = true;
                        resolve();
                      },
                      { once: true },
                    );
                  });
                  yield {
                    type: "turn_end",
                    stopReason: lane2Turn1Aborted ? "cancelled" : "end_turn",
                  };
                  return;
                }
                if (spec.model.id === "model-switched") lane2SawNewModel = true;
                if (wr) {
                  await wr.execute(
                    {
                      path: "src/matmul.mjs",
                      content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// l2-${lane2TurnCount}\n`,
                    },
                    { callId: "w-h11", signal: new AbortController().signal },
                  );
                }
                await submitWorkerTools(spec.tools, {
                  summary: `l2-${lane2TurnCount}`,
                  prompt: _prompt,
                  instructions: spec.instructions,
                  callIdPrefix: `h11-l2-${lane2TurnCount}`,
                });
                yield { type: "text_delta", delta: `l2-${lane2TurnCount}` };
                yield { type: "turn_end", stopReason: "end_turn" };
                return;
              }
            } else {
              // Part B: lane-2 runs a long healthy turn while lane-1 hits build_loop and revives!
              if (lane === "lane-2") {
                lane2StartedAfterPartB += 1;
                await new Promise<void>((resolve) => {
                  const timer = setTimeout(resolve, 4_000);
                  turnOpts?.signal?.addEventListener(
                    "abort",
                    () => {
                      clearTimeout(timer);
                      lane2AbortedInPartB = true;
                      resolve();
                    },
                    { once: true },
                  );
                });
                if (wr && !turnOpts?.signal?.aborted) {
                  await wr.execute(
                    {
                      path: "src/matmul.mjs",
                      content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// l2-partb\n`,
                    },
                    { callId: "w-h11", signal: new AbortController().signal },
                  );
                  await submitWorkerTools(spec.tools, {
                    summary: "l2-partb",
                    prompt: _prompt,
                    instructions: spec.instructions,
                    callIdPrefix: "h11-l2b",
                  });
                }
                yield {
                  type: "turn_end",
                  stopReason: turnOpts?.signal?.aborted ? "cancelled" : "end_turn",
                };
                return;
              }
              if (lane === "lane-1") {
                lane1TurnCount += 1;
                if (lane1TurnCount > 2) lane1RevivedAfterBuildLoop = true;
                if (wr) {
                  await wr.execute(
                    {
                      path: "src/matmul.mjs",
                      content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// l1-partb-${lane1TurnCount}\n`,
                    },
                    { callId: "w-h11", signal: new AbortController().signal },
                  );
                }
                await submitWorkerTools(spec.tools, {
                  summary: `l1-partb-${lane1TurnCount}`,
                  prompt: _prompt,
                  instructions: spec.instructions,
                  callIdPrefix: `h11-l1b-${lane1TurnCount}`,
                });
                yield { type: "text_delta", delta: `l1-partb-${lane1TurnCount}` };
                yield { type: "turn_end", stopReason: "end_turn" };
                return;
              }
            }
          },
          async steer() {
            return { id: "st-1", mode: "queued" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      dataDir: tmp,
      sql,
      bus: rawBus,
      harness,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      hillClimbBlocks: 1,
      trialPollMs: 25,
    });
    try {
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_high11",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "model-initial", modelIds: ["model-initial", "model-switched"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const waitUntil = async (fn: () => boolean, timeoutMs = 6_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (fn()) return;
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`Timed out after ${timeoutMs}ms`);
      };
      const ports = new Map<string, ReturnType<typeof rawBus.createRunnerPort>>();
      const origDispatch = rawBus.dispatchJob.bind(rawBus);
      let failLane1Invalid = false;
      rawBus.dispatchJob = async (mid, payload) => {
        const res = await origDispatch(mid, payload);
        const port = ports.get(mid);
        if (!port) return res;
        if (payload.kind === "self_test") {
          const { createHash } = await import("node:crypto");
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          setTimeout(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "ok",
              artifactsDigest: digest,
              selfTestNonce: payload.selfTestNonce,
            });
          }, 5);
          return res;
        }
        setTimeout(() => {
          if (
            failLane1Invalid &&
            payload.laneId === "lane-1" &&
            payload.kind !== "worker_preview" &&
            payload.executionRole !== "worker_preview"
          ) {
            void port.publishJobResult({
              jobId: payload.jobId,
              runId: payload.runId,
              machineId: mid,
              outcome: "invalid",
              errorHash: "same-err-hash-high11",
              error: "build failed identically",
            });
            return;
          }
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "ok",
            metrics: { primary: 5.0 },
          });
        }, 5);
        return res;
      };

      const enrollCpu = async (label: string) => {
        const tok = await rt.server.door.execute("machines.token_create", { label }, auth);
        const kp = createUser();
        const enrolled = await rt.server.door.execute(
          "machines.enroll",
          {
            token: tok.token,
            publicKey: kp.getPublicKey(),
            name: label,
            wallPlugin: "wall-host",
            wallVersion: "1.0.0",
            devices: [
              {
                id: "cpu-0",
                kind: "cpu",
                name: `${label} CPU`,
                cpuCores: 4,
                memoryBytes: 8 * 1024 ** 3,
                capabilities: ["cpu"],
              },
            ],
          },
          auth,
        );
        const port = rawBus.createRunnerPort(enrolled.machineId);
        ports.set(enrolled.machineId, port);
        await port.publishHeartbeat({
          devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
          activeJobs: [],
        });
        await waitUntil(
          () => rt.server.record.getState().machines[enrolled.machineId]?.wallPassed === true,
          4_000,
        );
        return { machineId: enrolled.machineId, port };
      };

      const m1 = await enrollCpu("m1-high11");
      const m2 = await enrollCpu("m2-high11");

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );

      // Part A: 2-lane run where lane-1 finishes turn #1 while lane-2 is mid-turn -> apply_now MUST abort lane-2!
      const runA = await rt.server.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          models: { default: { providerId: prov.id, modelId: "model-initial" } },
          resources: {
            machines: [{ machineId: m1.machineId }, { machineId: m2.machineId }],
          },
          configOverrides: { caps: { maxAttempts: 2 } },
        },
        auth,
      );
      await Promise.all([lane1Turn1DoneP, lane2Turn1StartedP]);
      // Give lane-1's finally/onTurnDone a tick to run!
      await new Promise((r) => setTimeout(r, 50));

      await rt.server.door.execute(
        "runs.update_config",
        {
          runId: runA.runId,
          patch: { models: { default: { providerId: prov.id, modelId: "model-switched" } } },
          applyMode: "apply_now",
        },
        auth,
      );
      await waitUntil(() => lane2Turn1Aborted && lane2SawNewModel, 2_000);
      assert.equal(
        lane2Turn1Aborted,
        true,
        "lane-1 finishing turn #1 must NOT clear lane-2's apply_now abort handle",
      );
      assert.equal(lane2SawNewModel, true, "lane-2 must switch immediately to model-switched");
      await waitUntil(
        () => rt.server.record.getState().runs[runA.runId]?.status === "completed",
        6_000,
      );

      // Part B: 2-lane run where lane-1 hits Breaker 2 (build_loop) while lane-2 runs -> resolving Need revives lane-1!
      phase = "partB";
      lane1TurnCount = 0;
      failLane1Invalid = true;
      const runB = await rt.server.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          models: { default: { providerId: prov.id, modelId: "model-initial" } },
          resources: {
            machines: [{ machineId: m1.machineId }, { machineId: m2.machineId }],
          },
          configOverrides: {
            identicalBuildLimit: 2,
            caps: { maxAttempts: 10 },
          },
        },
        auth,
      );

      // Wait until lane-1 pauses on build_loop while lane-2 is actively running!
      await waitUntil(() => {
        const st = rt.server.record.getState();
        const r = st.runs[runB.runId];
        return (
          r?.status === "running" &&
          r.lanes["lane-1"]?.status === "paused" &&
          lane2StartedAfterPartB >= 1 &&
          Object.values(st.needs).some(
            (n) => n.runId === runB.runId && n.kind === "build_loop" && n.status === "open",
          )
        );
      }, 6_000);

      // Fix build error and resolve lane-1's build_loop Need while lane-2 is STILL running!
      failLane1Invalid = false;
      const buildNeed = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === runB.runId && n.kind === "build_loop" && n.status === "open",
      );
      assert.ok(buildNeed, "expected open build_loop Need on lane-1");
      await rt.server.door.execute(
        "needs.resolve",
        { needId: buildNeed.needId, runId: runB.runId, resolution: "override" },
        auth,
      );

      // lane-1 MUST revive inside the existing running coordinator slot BEFORE lane-2 finishes!
      await waitUntil(() => lane1RevivedAfterBuildLoop, 1_500);
      assert.equal(
        lane1RevivedAfterBuildLoop,
        true,
        "resolving build_loop Need must immediately revive lane-1 inside the existing running coordinator slot",
      );
      assert.equal(
        lane2AbortedInPartB,
        false,
        "reviving lane-1 must NOT abort or restart healthy sibling lane-2",
      );

      // Part C: lane-1 hits build_loop a second time while lane-2 is still active -> direct runs.resume
      // (run.status_changed("running")) MUST also revive lane-1 inside the existing running coordinator slot!
      failLane1Invalid = true;
      await waitUntil(() => {
        const st = rt.server.record.getState();
        const r = st.runs[runB.runId];
        return r?.status === "running" && r.lanes["lane-1"]?.status === "paused";
      }, 6_000);
      // Let lane-1 finish its trialPollMs sleep and exit its lane loop cleanly before resuming!
      await new Promise((r) => setTimeout(r, 80));
      const lane1TurnsBeforeDirectResume = lane1TurnCount;
      failLane1Invalid = false;
      await rt.server.door.execute(
        "runs.resume",
        { runId: runB.runId, reason: "direct_resume_revive_lane1" },
        auth,
      );
      await waitUntil(() => lane1TurnCount > lane1TurnsBeforeDirectResume, 2_000);
      assert.equal(
        lane2AbortedInPartB,
        false,
        "direct runs.resume reviving lane-1 must NOT abort or restart healthy sibling lane-2",
      );
      await rt.server.door.execute("runs.close", { runId: runB.runId, reason: "test_done" }, auth);
    } finally {
      await rt.close();
      await rawBus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("MED-05, MED-04 & MED-10: Hill-Climb Block-2 off-ramp, maxBlocks (4/6), equivalenceBand, min_blocks_to_promote, goal_review_panel auditTimeoutMs & advisor steer exclusion", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-med05-"));
    try {
      const mirrorsDir = path.join(tmp, "repos");
      const worktreesDir = path.join(tmp, "wt");
      const bareRepo = await createMatmulSampleBareRepo(mirrorsDir, "matmul-cpu");
      const worktrees = createWorktreeManager({ mirrorsDir, worktreesDir });
      const manifest = parseCampaignYaml(MATMUL_CPU_SAMPLE_YAML).manifest;
      assert.ok(manifest);
      const snapshot = await createJudgeSnapshot(manifest, {
        snapshotRoot: path.join(tmp, "snaps"),
        repoBarePath: bareRepo.bareRepoPath,
        judgeFiles: MATMUL_CPU_JUDGE_FILES,
      });
      const sql = await createTestPgSql();
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql, now: () => 1_000 });
      try {
        const pluginHost = createHost();
        await registerDefaultJudge(pluginHost, {
          aaBlocks: [
            { a1: [10, 10], a2: [10, 10] },
            { a1: [10, 10], a2: [10, 10] },
            { a1: [10, 10], a2: [10, 10] },
          ],
        });
        await record.dispatch({
          type: "machine.enrolled",
          machineId: "m1",
          devices: [{ id: "cpu0", kind: "cpu", name: "CPU" }],
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
        });
        await record.dispatch({
          type: "machine.wall_checked",
          machineId: "m1",
          passed: true,
          proofDigest: "ok-1",
        });
        await record.dispatch({
          type: "run.created",
          runId: "r-hc",
          campaignId: "c-hc",
          mode: "hill_climb",
          config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
        });

        const mkMockHarness = (): HarnessPlugin => ({
          id: "mock",
          name: "Mock Harness",
          version: "1.0.0",
          capabilities: {
            tools: "host_fn",
            steering: "live",
            durableResume: false,
            interactiveTerminal: false,
            compactionControl: "native_only",
            supportsResearch: false,
          },
          supportsAuth: () => true,
          async openSession(spec) {
            return {
              sessionId: spec.sessionId,
              async *runTurn(prompt) {
                const wr = spec.tools.find((t) => t.name === "write_file");
                if (wr) {
                  await wr.execute(
                    {
                      path: "kernel.mjs",
                      content: `// edit ${spec.attemptId}\nexport const x = 1;\n`,
                    },
                    { callId: "w1", signal: new AbortController().signal },
                  );
                }
                if (spec.tools.some((t) => t.name === "submit_attempt")) {
                  await submitWorkerTools(spec.tools, {
                    goalId: "g1",
                    summary: `edited ${spec.attemptId}`,
                    prompt,
                    instructions: spec.instructions,
                    callIdPrefix: `med05-${spec.attemptId ?? "x"}`,
                  });
                }
                yield { type: "text_delta", delta: `edited ${spec.attemptId}` } as HarnessEvent;
                yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
              },
              async steer() {
                return { id: "st-1", mode: "live" as const };
              },
              async cancel() {},
              async close() {},
            };
          },
        });
        const wall = createWallToolsPlugin();
        const modelConfig = {
          model: { id: "m-test", providerId: "p-test" },
          provider: {
            id: "p-test",
            kind: "openai" as const,
            authKind: "api_key" as const,
            apiShape: "openai_chat" as const,
            baseUrl: "http://127.0.0.1:9",
          },
          credentials: async () => ({ apiKey: "test" }),
        };

        // 1. Regressing candidate stops at Block 2 (4 measure legs) and skips held-out cases
        let legs = 0;
        let heldOutRan = 0;
        const engReg = createCampaignEngine({
          record,
          pluginHost,
          harness: mkMockHarness(),
          wall,
          worktrees,
          modelConfig,
          scratchRoot: path.join(tmp, "scratch"),
          runJob: async (_job, ctx) => {
            if (ctx.role === "held_out") {
              heldOutRan += 1;
              return { outcome: "ok", passed: true };
            }
            legs += 1;
            return {
              outcome: "ok",
              metrics: { primary: ctx.role === "baseline" ? 10.0 : 12.0 },
            };
          },
        });
        const regRes = await engReg.runHillClimbAttempt({
          runId: "r-hc",
          laneId: "lane-1",
          attemptId: "att-reg",
          repoId: "matmul-cpu",
          machineId: "m1",
          deviceIds: ["cpu0"],
          snapshotDir: snapshot.dir,
          instructions: "opt",
          prompt: "opt",
          direction: "min",
          minEffect: 0.03,
          maxBlocks: 4,
          heldOutCases: ["h1"],
        });
        assert.equal(legs, 4, "regressing candidate must exit after Block 2 (4 legs)");
        assert.equal(heldOutRan, 0, "Block-2 early stop must skip held-out cases");
        assert.equal(regRes.blockSchedule.length, 2);
        assert.equal(regRes.verdict?.outcome, "regress");
        assert.equal(regRes.verdict?.metrics?.extra?.earlyStoppedAtBlock, 2);
        assert.equal(regRes.promoted, false);

        // 2. Flat futile patch stops at Block 2 (4 legs, neutral)
        legs = 0;
        heldOutRan = 0;
        const engFlat = createCampaignEngine({
          record,
          pluginHost,
          harness: mkMockHarness(),
          wall,
          worktrees,
          modelConfig,
          scratchRoot: path.join(tmp, "scratch"),
          runJob: async (_job, ctx) => {
            if (ctx.role === "held_out") {
              heldOutRan += 1;
              return { outcome: "ok", passed: true };
            }
            legs += 1;
            return { outcome: "ok", metrics: { primary: 10.0 } };
          },
        });
        const flatRes = await engFlat.runHillClimbAttempt({
          runId: "r-hc",
          laneId: "lane-1",
          attemptId: "att-flat",
          repoId: "matmul-cpu",
          machineId: "m1",
          deviceIds: ["cpu0"],
          snapshotDir: snapshot.dir,
          instructions: "opt",
          prompt: "opt",
          direction: "min",
          minEffect: 0.03,
          maxBlocks: 4,
          heldOutCases: ["h1"],
        });
        assert.equal(legs, 4, "flat candidate must exit after Block 2 (4 legs)");
        assert.equal(heldOutRan, 0);
        assert.equal(flatRes.blockSchedule.length, 2);
        assert.equal(flatRes.verdict?.outcome, "neutral");
        assert.equal(flatRes.verdict?.metrics?.extra?.earlyStoppedAtBlock, 2);

        // 3. Improving candidate runs 4 blocks with looks=1 (alphaAdjusted=0.05), runs held-out, and promotes
        legs = 0;
        heldOutRan = 0;
        const engWin = createCampaignEngine({
          record,
          pluginHost,
          harness: mkMockHarness(),
          wall,
          worktrees,
          modelConfig,
          scratchRoot: path.join(tmp, "scratch"),
          onAdvisor: async () => ({ finding: { kind: "clean", summary: "verified clean" } }),
          runJob: async (_job, ctx) => {
            if (ctx.role === "held_out") {
              heldOutRan += 1;
              return { outcome: "ok", passed: true };
            }
            legs += 1;
            return {
              outcome: "ok",
              metrics: { primary: ctx.role === "baseline" ? 10.0 : 8.5 },
            };
          },
        });
        const winRes = await engWin.runHillClimbAttempt({
          runId: "r-hc",
          laneId: "lane-1",
          attemptId: "att-win",
          repoId: "matmul-cpu",
          machineId: "m1",
          deviceIds: ["cpu0"],
          snapshotDir: snapshot.dir,
          instructions: "opt",
          prompt: "opt",
          direction: "min",
          minEffect: 0.03,
          maxBlocks: 4,
          heldOutCases: ["h1"],
        });
        assert.equal(legs, 8, "improving candidate runs 4 blocks (8 legs)");
        assert.equal(heldOutRan, 1);
        assert.equal(winRes.blockSchedule.length, 4);
        assert.equal(winRes.verdict?.outcome, "improve");
        assert.equal(winRes.verdict?.metrics?.extra?.looks, 1);
        assert.equal(winRes.verdict?.metrics?.extra?.alphaAdjusted, 0.05);
        assert.equal(winRes.promoted, true);

        // 4. maxBlocks=6 extends inconclusive Block 4 to Block 6 with looks=2 (alphaAdjusted=0.025)
        // Block ratios: [0.005, 0.12, 0.005, 0.12] has wide SE at n=4 (inconclusive under alphaAdjusted=0.025),
        // then blocks 5-6 tighten it to significant improvement at n=6!
        const candSeries6 = [9.95, 8.85, 9.95, 8.85, 9.2, 9.2];
        let blkIdx = 0;
        const engExt = createCampaignEngine({
          record,
          pluginHost,
          harness: mkMockHarness(),
          wall,
          worktrees,
          modelConfig,
          scratchRoot: path.join(tmp, "scratch"),
          runJob: async (_job, ctx) => {
            if (ctx.role === "held_out") return { outcome: "ok", passed: true };
            const idx = ctx.blockIndex ?? blkIdx;
            blkIdx = idx;
            return {
              outcome: "ok",
              metrics: { primary: ctx.role === "baseline" ? 10.0 : (candSeries6[idx] ?? 9.2) },
            };
          },
        });
        const extRes = await engExt.runHillClimbAttempt({
          runId: "r-hc",
          laneId: "lane-1",
          attemptId: "att-ext6",
          repoId: "matmul-cpu",
          machineId: "m1",
          deviceIds: ["cpu0"],
          snapshotDir: snapshot.dir,
          instructions: "opt",
          prompt: "opt",
          direction: "min",
          minEffect: 0.03,
          maxBlocks: 6,
        });
        assert.equal(extRes.blockSchedule.length, 6, "inconclusive Block 4 must extend to Block 6");
        assert.equal(extRes.verdict?.metrics?.extra?.looks, 2);
        assert.equal(extRes.verdict?.metrics?.extra?.alphaAdjusted, 0.025);
        assert.equal(extRes.verdict?.metrics?.extra?.blocksExecuted, 6);
        assert.equal(extRes.verdict?.metrics?.extra?.maxBlocks, 6);

        // 5. score.equivalenceBand=0.05 classifies a 3% improvement as neutral (within_equivalence_band)
        const engEq = createCampaignEngine({
          record,
          pluginHost,
          harness: mkMockHarness(),
          wall,
          worktrees,
          modelConfig,
          scratchRoot: path.join(tmp, "scratch"),
          runJob: async (_job, ctx) => ({
            outcome: "ok",
            metrics: { primary: ctx.role === "baseline" ? 10.0 : 9.75 },
          }),
        });
        const eqRes = await engEq.runHillClimbAttempt({
          runId: "r-hc",
          laneId: "lane-1",
          attemptId: "att-eq",
          repoId: "matmul-cpu",
          machineId: "m1",
          deviceIds: ["cpu0"],
          snapshotDir: snapshot.dir,
          instructions: "opt",
          prompt: "opt",
          direction: "min",
          minEffect: 0.05,
          equivalenceBand: 0.05,
          maxBlocks: 4,
        });
        assert.equal(eqRes.verdict?.outcome, "neutral");
        assert.equal(eqRes.promoted, false);

        // 6. Defense-in-depth min_blocks_to_promote=4 refuses to promote n=2 even if ciLow > 0
        const statJudge = createStatisticalJudgePlugin();
        const defEval = await statJudge.evaluate({
          runId: "r-hc",
          attemptId: "att-n2",
          mode: "hill_climb",
          baselineMetrics: { b_0: 10.0, b_1: 10.0 },
          candidateMetrics: { c_0: 5.0, c_1: 5.0, min_blocks_to_promote: 4 },
        });
        assert.equal(defEval.verdict.outcome, "neutral");

        // 7. MED-04: goal_review_panel honors custom run.config.auditTimeoutMs
        await record.dispatch({
          type: "run.created",
          runId: "r-goal-to",
          campaignId: "c-goal-to",
          mode: "goal",
          config: {
            mode: "goal",
            live: false,
            gitPolicy: { onChampion: "none" },
            auditTimeoutMs: 12_345,
          },
        });
        let seenReviewerDeadline = 0;
        const engGoal = createCampaignEngine({
          record,
          pluginHost,
          harness: mkMockHarness(),
          wall,
          worktrees,
          modelConfig,
          now: () => 50_000,
          scratchRoot: path.join(tmp, "scratch"),
          runJob: async () => ({ outcome: "ok", passed: true }),
          onAdvisor: async (ef) => {
            if (ef.role === "reviewer") seenReviewerDeadline = ef.deadlineAt;
            return { finding: { kind: "clean", summary: "looks good" } };
          },
        });
        await engGoal.runGoalAttempt({
          runId: "r-goal-to",
          laneId: "lane-1",
          attemptId: "att-g-to",
          repoId: "matmul-cpu",
          machineId: "m1",
          deviceIds: ["cpu0"],
          snapshotDir: snapshot.dir,
          instructions: "goal",
          prompt: "goal",
          goals: [{ id: "g1", run: "true", review: true }],
          reviewPanel: true,
        });
        assert.equal(
          seenReviewerDeadline,
          50_000 + 12_345,
          "goal_review_panel must use run.config.auditTimeoutMs",
        );

        // 8. MED-10: RunSteeringRegistry.steer NEVER steers role="advisor" sessions even when laneId="advisor"
        const steering = new RunSteeringRegistry();
        let advisorSteered = false;
        steering.registerSession({
          runId: "r-steer",
          sessionId: "s-adv",
          laneId: "advisor",
          role: "advisor",
          session: {
            sessionId: "s-adv",
            async *runTurn() {},
            async steer() {
              advisorSteered = true;
              return { id: "st-adv", mode: "live" as const };
            },
            async cancel() {},
            async close() {},
          },
        });
        const steerRes = await steering.steer({
          runId: "r-steer",
          laneId: "advisor",
          data: "override audit",
          actor: "owner",
          runStatus: "running",
        });
        assert.equal(
          advisorSteered,
          false,
          "steering with laneId='advisor' must never steer advisor sessions",
        );
        assert.equal(steerRes.liveCount, 0);
      } finally {
        await sql.end();
        await snapshot.cleanup();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("MED-05: limits.maxSpendUsd completes run cleanly with reason='max_spend_reached' once usage.costUsd reaches budget", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-spend-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();
    let turns = 0;
    const harness: HarnessPlugin = {
      id: "mock-spend",
      name: "Mock Spend",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "live",
        durableResume: false,
        interactiveTerminal: false,
        compactionControl: "native_only",
        supportsResearch: false,
      },
      supportsAuth: () => true,
      async openSession(spec) {
        if (spec.role !== "worker") {
          return {
            sessionId: spec.sessionId,
            async *runTurn() {
              yield { type: "text_delta", delta: "advisor ok" } as HarnessEvent;
              yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            },
            async steer() {
              return { id: "st-sp", mode: "live" as const };
            },
            async cancel() {},
            async close() {},
          };
        }
        return {
          sessionId: spec.sessionId,
          async *runTurn() {
            turns += 1;
            const wr = spec.tools.find((t) => t.name === "write_file");
            if (wr) {
              await wr.execute(
                {
                  path: "src/matmul.mjs",
                  content: `// spend turn ${turns}\nexport const v = ${turns};\n`,
                },
                { callId: "w-sp", signal: new AbortController().signal },
              );
            }
            yield {
              type: "model_usage",
              usage: { tokensIn: 1_000, tokensOut: 500, costUsd: 0.6, calls: 1 },
            } as HarnessEvent;
            yield { type: "text_delta", delta: `turn ${turns}` } as HarnessEvent;
            yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
          },
          async steer() {
            return { id: "st-sp", mode: "live" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };
    const rt = await bootControlRuntime({
      sql,
      bus: rawBus,
      dataDir: tmp,
      host: "127.0.0.1",
      port: 0,
      harness,
      trialPollMs: 10,
      hillClimbBlocks: 1,
      onLog: () => {},
    });
    const auth = {
      principalId: "owner-e2e",
      grant: createGrantFromProfile({
        id: "g-spend-owner",
        label: "owner",
        profile: "owner",
        grantedBy: "test",
        principalKind: "owner_session",
      }),
      nowMs: Date.now(),
    };
    try {
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_spend",
        kind: "ollama",
        name: "Test Ollama Spend",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "model-spend", modelIds: ["model-spend"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);
      const ports = new Map<string, ReturnType<typeof rawBus.createRunnerPort>>();
      const rawDispatch = rawBus.dispatchJob.bind(rawBus);
      rawBus.dispatchJob = async (machineId: string, payload: JobDispatchPayload, opts) => {
        const res = await rawDispatch(machineId, payload, opts);
        const port = ports.get(machineId);
        if (!port) return res;
        if (payload.kind === "self_test") {
          setImmediate(() => {
            void port.publishJobResult({
              jobId: payload.jobId,
              runId: payload.runId,
              machineId,
              outcome: "ok",
              artifactsDigest: "a".repeat(64),
              ...(payload.selfTestNonce ? { selfTestNonce: payload.selfTestNonce } : {}),
            });
          });
          return res;
        }
        setImmediate(() => {
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: "ok",
            metrics: { primary: 10.0 },
          });
        });
        return res;
      };
      const tok = await rt.server.door.execute("machines.token_create", { label: "m-sp" }, auth);
      const enr = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          publicKey: createUser().getPublicKey(),
          name: "m-spend",
          devices: [
            {
              id: "cpu-0",
              kind: "cpu",
              name: "CPU (4 cores)",
              cpuCores: 4,
              memoryBytes: 8 * 1024 ** 3,
              capabilities: ["cpu"],
            },
          ],
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
        },
        auth,
      );
      const port = rawBus.createRunnerPort(enr.machineId);
      ports.set(enr.machineId, port);
      await port.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      const wallDeadline = Date.now() + 2_000;
      while (Date.now() < wallDeadline) {
        if (rt.server.record.getState().machines[enr.machineId]?.wallPassed) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const yaml = `${MATMUL_CPU_SAMPLE_YAML}\nlimits: { max_spend_usd: 0.5 }\n`;
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml },
        auth,
      );
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      );
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (rt.server.record.getState().runs[started.runId]?.status === "completed") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(
        rt.server.record.getState().runs[started.runId]?.status,
        "completed",
        "run must complete once usage.costUsd ($0.60) >= maxSpendUsd ($0.50)",
      );
      assert.equal(turns, 1, "must stop immediately after 1 turn exceeding $0.50 budget");
    } finally {
      await rt.close();
      await rawBus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("MED-06: Multi-Lane Parallel Research — planResearchLanes, single-fetch seeds, concurrent models.lanes, Breaker 5 per-hypothesis isolation, dismiss -> synthesis with epoch provenance & error guard", async () => {
    const { planResearchLanes } = await import("../src/engine/research.ts");
    // 1. planResearchLanes: 2 questions -> 2 lanes
    const multiQ = planResearchLanes(
      {
        topic: "KV Cache Compression",
        questions: ["Does INT4 hold perplexity?", "What is latency gain?"],
      },
      { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
    );
    assert.equal(multiQ.length, 2);
    assert.equal(multiQ[0]?.hypothesisId, "hyp-1");
    assert.equal(multiQ[1]?.hypothesisId, "hyp-2");

    // 2. planResearchLanes: 1 question + >=2 models.lanes -> adversarial multi-perspective stances
    const advLanes = planResearchLanes(
      { topic: "FlashAttention-3", questions: ["Is FP8 stable on long context?"] },
      {
        mode: "research",
        live: false,
        gitPolicy: { onChampion: "none" },
        models: {
          lanes: {
            advocate: { modelId: "m-adv" },
            skeptic: { modelId: "m-skep" },
            synthesis: { modelId: "m-synth" },
          },
        },
      },
    );
    assert.equal(advLanes.length, 2);
    assert.deepEqual(
      advLanes.map((l) => l.laneId),
      ["advocate", "skeptic"],
    );
    assert.ok(
      advLanes[0]?.stance && advLanes[1]?.stance && advLanes[0].stance !== advLanes[1].stance,
    );

    // 3. planResearchLanes: single question + single lane -> 1 lane without overhead
    const singleL = planResearchLanes(
      { topic: "Simple topic", questions: ["Q1?"] },
      { mode: "research", live: false, gitPolicy: { onChampion: "none" } },
    );
    assert.equal(singleL.length, 1);
    assert.equal(singleL[0]?.hypothesisId, "hyp-1");

    // 4. Live E2E Multi-Lane Parallel Research in bootControlRuntime
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-med06-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();
    let seedFetchCount = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://research.example.test/paper")) {
        seedFetchCount += 1;
        return new Response(
          "<html><head><title>KV Paper</title></head><body>INT4 quantization preserves 99.4% accuracy on long context benchmarks while reducing HBM bandwidth by 3.2x.</body></html>",
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      if (url.includes("/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "model-default" },
              { id: "model-h1" },
              { id: "model-h2" },
              { id: "model-synth" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const seenModelsByLane = new Map<string, string>();
    const laneRounds = new Map<string, number>();
    let activeParallel = 0;
    let maxConcurrent = 0;
    let synthesisRan = false;
    let failResearchTurn = false;
    let releaseBarrier: (() => void) | null = null;
    const barrierP = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const harness: HarnessPlugin = {
      id: "mock-research-multi",
      name: "Mock Research Multi",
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
          async *runTurn() {
            const lane = spec.laneId ?? "unknown";
            seenModelsByLane.set(lane, spec.model.id);
            if (failResearchTurn) {
              yield {
                type: "turn_end",
                stopReason: "error",
                error: "synthetic llm outage",
              } as HarnessEvent;
              return;
            }
            if (
              spec.role === "teacher" ||
              spec.role === "reviewer" ||
              spec.role === "auditor" ||
              spec.role === "combiner" ||
              spec.role === "advisor"
            ) {
              const reviewTool = spec.tools.find((t) => t.name === "submit_advisor_output");
              if (reviewTool) {
                const isHyp2 = spec.attemptId === "hyp-2";
                await reviewTool.execute(
                  {
                    finding: {
                      kind: "clean",
                      summary: isHyp2
                        ? "Reviewer verified hyp-2 evidence"
                        : "Reviewer: hyp-1 evidence still weak",
                    },
                    answerGrade: isHyp2 ? "solid" : "minimal",
                  },
                  { callId: `rev-${spec.sessionId}`, signal: new AbortController().signal },
                );
              }
              yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
              return;
            }
            if (lane === "synthesis") {
              synthesisRan = true;
              yield { type: "text_delta", delta: "Final synthesis complete." } as HarnessEvent;
              yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
              return;
            }
            const round = (laneRounds.get(lane) ?? 0) + 1;
            laneRounds.set(lane, round);
            activeParallel += 1;
            if (activeParallel > maxConcurrent) maxConcurrent = activeParallel;
            if (activeParallel >= 2) releaseBarrier?.();
            if (round === 1) {
              await Promise.race([barrierP, new Promise((r) => setTimeout(r, 300))]);
            }
            try {
              const listTool = spec.tools.find((t) => t.name === "list_sources");
              const citeTool = spec.tools.find((t) => t.name === "record_citation");
              const roundTool = spec.tools.find((t) => t.name === "record_hypothesis_round");
              assert.ok(roundTool, "research lane must provide record_hypothesis_round tool");
              const sources = listTool
                ? ((await listTool.execute(
                    {},
                    { callId: "ls-1", signal: new AbortController().signal },
                  )) as Array<{
                    sourceId: string;
                  }>)
                : [];
              const sid = sources[0]?.sourceId ?? "";
              if (lane === "hyp-1") {
                // Oscillate support -> refute -> support to trip Breaker 5 on hyp-1 ONLY
                const dec = round === 2 ? "refute" : "support";
                await roundTool.execute(
                  { decision: dec, certainty: "low", summary: `hyp-1 round ${round}` },
                  { callId: `r1-${round}`, signal: new AbortController().signal },
                );
              } else if (lane === "hyp-2") {
                if (citeTool && sid) {
                  await citeTool.execute(
                    {
                      sourceId: sid,
                      quote:
                        "INT4 quantization preserves 99.4% accuracy on long context benchmarks",
                      claim: "INT4 retains accuracy",
                    },
                    { callId: `c2-${round}`, signal: new AbortController().signal },
                  );
                }
                await roundTool.execute(
                  {
                    decision: "support",
                    certainty: "high",
                    summary: "Verified accuracy retention from primary source",
                    settled: true,
                  },
                  { callId: `r2-${round}`, signal: new AbortController().signal },
                );
              }
              yield { type: "text_delta", delta: `${lane} r${round}` } as HarnessEvent;
              yield { type: "turn_end", stopReason: "end_turn" } as HarnessEvent;
            } finally {
              activeParallel -= 1;
            }
          },
          async steer() {
            return { id: "st-res", mode: "live" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      sql,
      bus: rawBus,
      dataDir: tmp,
      host: "127.0.0.1",
      port: 0,
      harness,
      fetch: mockFetch,
      resolveHost: async () => ["203.0.113.20"],
      trialPollMs: 10,
      onLog: () => {},
    });
    const auth = {
      principalId: "owner-res",
      grant: createGrantFromProfile({
        id: "g-res-owner",
        label: "owner",
        profile: "owner",
        grantedBy: "test",
        principalKind: "owner_session",
      }),
      nowMs: Date.now(),
    };
    try {
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_res",
        kind: "ollama",
        name: "Test Ollama Res",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: {
          defaultModel: "model-default",
          modelIds: ["model-default", "model-h1", "model-h2", "model-synth"],
        },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const resYaml = [
        "name: kv-cache-research",
        "mode: research",
        "topic: KV Cache Compression",
        "questions:",
        '  - "Does INT4 preserve long-context accuracy?"',
        '  - "Does INT4 reduce HBM bandwidth?"',
        "seeds:",
        '  - "https://research.example.test/paper"',
        "models:",
        "  lanes:",
        '    hyp-1: { modelId: "model-h1" }',
        '    hyp-2: { modelId: "model-h2" }',
        '    synthesis: { modelId: "model-synth" }',
      ].join("\n");
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "kv-cache-research", yaml: resYaml },
        auth,
      );
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, configOverrides: { oscillationRounds: 3 } },
        auth,
      );

      // Wait for hyp-1 to stall via Breaker 5 while hyp-2 settles!
      const waitUntil = async (fn: () => boolean, timeoutMs = 5_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (fn()) return;
          await new Promise((r) => setTimeout(r, 20));
        }
        const r = rt.server.record.getState().runs[started.runId];
        const needs = Object.values(rt.server.record.getState().needs).filter(
          (n) => n.runId === started.runId,
        );
        throw new Error(
          `Timed out waiting for condition after ${timeoutMs}ms: status=${r?.status}, hyps=${JSON.stringify(r?.hypotheses)}, needs=${JSON.stringify(needs)}, seedFetchCount=${seedFetchCount}, lanes=${JSON.stringify([...laneRounds.entries()])}`,
        );
      };
      await waitUntil(() => {
        const r = rt.server.record.getState().runs[started.runId];
        return (
          r?.hypotheses["hyp-1"]?.status === "stalled" &&
          r?.hypotheses["hyp-2"]?.status === "settled"
        );
      });

      assert.equal(
        seedFetchCount,
        1,
        "seed URL must be fetched exactly ONCE across all lanes/rounds",
      );
      assert.ok(
        maxConcurrent >= 2,
        `expected concurrent lane execution, got maxConcurrent=${maxConcurrent}`,
      );
      assert.equal(seenModelsByLane.get("hyp-1"), "model-h1");
      assert.equal(seenModelsByLane.get("hyp-2"), "model-h2");
      assert.equal(
        rt.server.record.getState().runs[started.runId]?.status,
        "running",
        "run must stay running while hyp-1 has an open research_oscillation Need",
      );
      assert.equal(synthesisRan, false, "synthesis must wait until stalled hyp-1 is resolved");

      // Dismiss hyp-1's oscillation Need -> hyp-1 settles -> synthesis runs & completes run with epoch provenance!
      const oscNeed = Object.values(rt.server.record.getState().needs).find(
        (n) =>
          n.runId === started.runId &&
          n.kind === "research_oscillation" &&
          n.scope.hypothesisId === "hyp-1" &&
          n.status === "open",
      );
      assert.ok(oscNeed, "expected open research_oscillation Need for hyp-1");
      await rt.server.door.execute(
        "needs.resolve",
        { needId: oscNeed.needId, runId: started.runId, resolution: "dismiss" },
        auth,
      );
      await waitUntil(
        () => rt.server.record.getState().runs[started.runId]?.status === "completed",
        5_000,
      );
      assert.equal(
        synthesisRan,
        true,
        "dismissing stalled hyp-1 must trigger final synthesis pass",
      );
      assert.equal(seenModelsByLane.get("synthesis"), "model-synth");
      assert.equal(seedFetchCount, 1, "synthesis after dismiss must reuse cached epoch seeds");

      const reportAtt = Object.values(rt.server.record.getState().attempts).find(
        (a) => a.runId === started.runId,
      );
      assert.ok(reportAtt, "expected synthesized research report attempt");
      assert.equal(reportAtt.verdict?.outcome, "pass");
      assert.equal(reportAtt.campaignRevision, 0);
      assert.equal(reportAtt.judgeEpoch, 1);
      assert.ok(reportAtt.verdicts.at(-1)?.judgeDigest, "attempt.judged must stamp judgeDigest");

      // Error turn guard: errored research turn must NOT complete the run
      failResearchTurn = true;
      const errRun = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      );
      await new Promise((r) => setTimeout(r, 250));
      assert.notEqual(
        rt.server.record.getState().runs[errRun.runId]?.status,
        "completed",
        "research turn returning stopReason='error' must never mark run completed",
      );
      await rt.server.door.execute("runs.close", { runId: errRun.runId, reason: "cleanup" }, auth);
    } finally {
      await rt.close();
      await rawBus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
