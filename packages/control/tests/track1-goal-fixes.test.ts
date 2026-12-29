import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import type * as M from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  commitTrialChanges,
  createCampaignEngine,
  createControlServer,
  createMatmulSampleBareRepo,
  createWallToolsPlugin,
  createWorktreeManager,
  evaluateGoalSteps,
  registerDefaultJudge,
} from "../src/index.ts";
import type { Clock } from "../src/lib/task-scope.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const OWNER_ACTOR = { principalId: "owner-t1", principalKind: "owner_session" as const };
const OWNER_AUTH = (nowMs = Date.now()) => ({
  principalId: "owner-t1",
  grant: createGrantFromProfile({
    id: "gr-t1-owner",
    label: "owner",
    profile: "owner",
    grantedBy: "test",
  }),
  nowMs,
});

const MODEL_CFG = {
  model: { id: "test-model", contextWindow: 16_384, maxOutputTokens: 1024 },
  provider: {
    id: "test-prov",
    authKind: "api_key" as const,
    apiShape: "openai_chat" as const,
    baseUrl: "http://127.0.0.1:9",
  },
  credentials: async () => ({ apiKey: ["mock", "test", "key", "t1"].join("-") }),
};

function makePluginHost() {
  return createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
}

async function waitFor(fn: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

function createFakeClock(startMs = 1_760_000_000_000): Clock & { advance(ms: number): void } {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    advance(ms: number) {
      nowMs += ms;
    },
    sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve(false);
        };
        const timer = setTimeout(
          () => {
            signal?.removeEventListener("abort", onAbort);
            resolve(true);
          },
          Math.min(ms, 20),
        );
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

function makeHarness(
  onTurn: (
    spec: Parameters<HarnessPlugin["openSession"]>[0],
    prompt: string,
    turnOpts?: { signal?: AbortSignal },
  ) =>
    | Promise<
        | {
            text?: string;
            stopReason?: Extract<HarnessEvent, { type: "turn_end" }>["stopReason"];
            usage?: { tokensIn: number; tokensOut: number };
          }
        | undefined
      >
    | {
        text?: string;
        stopReason?: Extract<HarnessEvent, { type: "turn_end" }>["stopReason"];
        usage?: { tokensIn: number; tokensOut: number };
      }
    | undefined,
): HarnessPlugin {
  return {
    id: "mock-t1-harness",
    name: "mock-t1-harness",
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
        async *runTurn(prompt, turnOpts): AsyncIterable<HarnessEvent> {
          if (turnOpts?.signal?.aborted) {
            yield { type: "turn_end", stopReason: "cancelled" };
            return;
          }
          const out = await onTurn(spec, prompt, turnOpts);
          if (out?.usage) {
            yield {
              type: "model_usage",
              usage: {
                at: new Date().toISOString(),
                calls: 1,
                tokensIn: out.usage.tokensIn,
                tokensOut: out.usage.tokensOut,
                cachedIn: 0,
                cacheWriteIn: 0,
                reasoning: 0,
                costUsd: 0.001,
                purpose: "agent",
                firstTokenMs: 10,
                callMs: 25,
                providerId: "test-prov",
                modelId: "test-model",
              },
            };
          }
          if (out?.text) yield { type: "text_delta", delta: out.text };
          yield { type: "turn_end", stopReason: out?.stopReason ?? "end_turn" };
        },
        async steer() {
          return { id: "st-t1", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

async function seedControlEnv(tmp: string) {
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const pluginHost = makePluginHost();
  await registerDefaultJudge(pluginHost, {
    aaBlocks: [
      { a1: [10, 10.1], a2: [10.05, 9.95] },
      { a1: [10.02, 9.98], a2: [10.01, 9.99] },
      { a1: [9.97, 10.03], a2: [10.0, 10.02] },
    ],
  });
  const srv = await createControlServer({ sql, bus, pluginHost });
  await srv.record.dispatch({
    type: "machine.enrolled",
    machineId: "m-t1",
    devices: [
      { id: "cpu-0", kind: "cpu", name: "CPU-0", cpuCores: 4, memoryBytes: 8 * 1024 ** 3 },
      { id: "cuda-0", kind: "cuda", name: "GPU-0" },
    ],
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
  });
  await srv.record.dispatch({
    type: "machine.wall_checked",
    machineId: "m-t1",
    passed: true,
    proofDigest: "sha256:t1-wall",
  });
  const worktrees = createWorktreeManager({
    mirrorsDir: path.join(tmp, "mirrors"),
    worktreesDir: path.join(tmp, "worktrees"),
  });
  const snapshotDir = path.join(tmp, "snapshot");
  await fs.mkdir(snapshotDir, { recursive: true });
  return {
    sql,
    bus,
    pluginHost,
    srv,
    worktrees,
    snapshotDir,
    scratchRoot: path.join(tmp, "scratch"),
  };
}

async function createSampleRepo(
  tmp: string,
  repoId: string,
  wtMgr: ReturnType<typeof createWorktreeManager>,
) {
  const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), repoId);
  await wtMgr.ensureBareMirror(repoId, origin.bareRepoPath);
  return { repoId, origin };
}

async function enrollMockRunner(
  rt: Awaited<ReturnType<typeof bootControlRuntime>>,
  bus: ReturnType<typeof createTestBus>,
  auth: ReturnType<typeof OWNER_AUTH>,
  name: string,
  onJob: (
    machineId: string,
    payload: Parameters<ReturnType<typeof createTestBus>["dispatchJob"]>[1],
    port: ReturnType<ReturnType<typeof createTestBus>["createRunnerPort"]>,
  ) => void | Promise<void>,
) {
  const tok = await rt.server.door.execute("machines.token_create", { label: name }, auth);
  const kp = createUser();
  const enrolled = await rt.server.door.execute(
    "machines.enroll",
    {
      token: tok.token,
      publicKey: kp.getPublicKey(),
      name,
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "CPU",
          cpuCores: 4,
          memoryBytes: 8 * 1024 ** 3,
          capabilities: ["cpu"],
        },
      ],
    },
    auth,
  );
  const machineId = enrolled.machineId;
  const port = bus.createRunnerPort(machineId);
  const origDispatch = bus.dispatchJob.bind(bus);
  bus.dispatchJob = async (mid, payload) => {
    const res = await origDispatch(mid, payload);
    if (mid === machineId) {
      if (payload.kind === "self_test") {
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
        void Promise.resolve(onJob(mid, payload, port));
      }, 5);
    }
    return res;
  };
  await port.publishHeartbeat({
    devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
    activeJobs: [],
  });
  await waitFor(
    () => rt.server.record.getState().machines[machineId]?.wallPassed === true,
    8_000,
    `machine ${machineId} wallPassed`,
  );
  return { machineId, port };
}

describe("Track 1 Goal & Telemetry Prerequisite Fixes (F1-F6)", () => {
  test("F1: empty-run review:true stays out on skipped, deterministic review:true advances incremental frontier on skipped without promoting, and review failure blocks both", async () => {
    // Direct evaluateGoalSteps check for empty-run review-only goal
    const stepEval = evaluateGoalSteps(
      {
        build: "make",
        goals: [
          { id: "det-ok", run: "./test-ok" },
          { id: "det-fail", run: "./test-fail" },
          { id: "rev-only", run: "", review: true },
        ],
      },
      {
        outcome: "invalid",
        stepResults: [
          { id: "build", kind: "build", outcome: "ok", exitCode: 0 },
          { id: "det-ok", kind: "goal", outcome: "ok", exitCode: 0 },
          { id: "det-fail", kind: "goal", outcome: "invalid", exitCode: 1 },
        ],
      },
    );
    assert.deepEqual(
      stepEval.passedGoalIds,
      ["det-ok"],
      "evaluateGoalSteps must NOT mark empty-run review-only goal as passed before reviewer runs",
    );

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-f1-"));
    const env = await seedControlEnv(tmp);
    try {
      const { repoId } = await createSampleRepo(tmp, "repo-f1", env.worktrees);
      const runId = "run-f1";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-f1",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      let passDet = false;
      let passReview = true;
      let attemptIdx = 0;
      const engine = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          attemptIdx += 1;
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            {
              path: "src/matmul.mjs",
              content: `// f1 idx=${attemptIdx} passDet=${passDet}\nexport const v = ${attemptIdx};\n`,
            },
            { callId: `w-f1-${attemptIdx}`, signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: passDet ? "det-fail" : "det-ok",
            summary: `f1 idx=${attemptIdx} passDet=${passDet}`,
            callIdPrefix: `f1-${attemptIdx}`,
          });
          return { text: "edited" };
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        onAdvisor: async (ef) => {
          if (ef.role === "reviewer") {
            return {
              finding: {
                kind: passReview ? "clean" : "defect",
                severity: passReview ? "low" : "high",
                summary: passReview ? "Review passed" : "Review found defect",
              },
            };
          }
          return { finding: { kind: "clean", severity: "low", summary: "Audit clean" } };
        },
        runJob: async () => ({
          outcome: passDet ? "ok" : "invalid",
          stepResults: [
            { id: "build", kind: "build", outcome: "ok", exitCode: 0 },
            { id: "det-ok", kind: "goal", outcome: "ok", exitCode: 0 },
            {
              id: "det-fail",
              kind: "goal",
              outcome: passDet ? "ok" : "invalid",
              exitCode: passDet ? 0 : 1,
            },
            { id: "rev-cmd", kind: "goal", outcome: "ok", exitCode: 0 },
          ],
        }),
      });

      const goals = [
        { id: "det-ok", run: "./test-ok" },
        { id: "det-fail", run: "./test-fail" },
        { id: "rev-cmd", run: "./check-doc", review: true },
        { id: "rev-only", run: "", review: true },
      ];

      // Attempt 1: det-fail fails -> reviewStatus="skipped" -> rev-only stays OUT, while
      // deterministic rev-cmd (which passed ./check-doc) advances frontier without promoting!
      const r1 = await engine.runGoalAttempt({
        runId,
        attemptId: "att-f1-1",
        laneId: "lane-1",
        repoId,
        editablePaths: ["src/**"],
        machineId: "m-t1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        build: "make",
        goals,
        goalValidation: "all",
        instructions: "Work",
        prompt: "Work",
      });
      assert.equal(r1.verdict?.outcome, "fail");
      assert.equal(r1.promoted, false);
      const det1 = ((r1.verdict as M.Verdict | undefined)?.details ?? {}) as Record<
        string,
        unknown
      >;
      assert.equal(det1.reviewStatus, "skipped");
      assert.deepEqual(
        det1.passedGoalIds,
        ["det-ok", "rev-cmd"],
        "empty-run rev-only must stay out while deterministic rev-cmd advances incremental frontier",
      );
      assert.deepEqual(
        env.srv.record.getState().runs[runId]?.frontierMetMask,
        ["det-ok", "rev-cmd"],
        "frontierMetMask must admit passing deterministic rev-cmd without empty-run rev-only",
      );

      // Attempt 2: all deterministic goals pass, but reviewer REJECTS -> reviewStatus="failed" ->
      // REQ-168: passing deterministic+review goal (rev-cmd) stays in passedGoalIds at all_det_pass
      // so review refinements do not trigger goal_regressed/K=3 rollback, while empty-run rev-only
      // stays excluded and attempt MUST NOT promote!
      passDet = true;
      passReview = false;
      const rFailRev = await engine.runGoalAttempt({
        runId,
        attemptId: "att-f1-revfail",
        laneId: "lane-1",
        repoId,
        parentId: "att-f1-1",
        baseRef: r1.commitRef,
        editablePaths: ["src/**"],
        machineId: "m-t1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        build: "make",
        goals,
        goalValidation: "all",
        instructions: "Work",
        prompt: "Work",
      });
      assert.equal(rFailRev.verdict?.outcome, "fail");
      assert.equal(rFailRev.promoted, false);
      const detRevFail = ((rFailRev.verdict as M.Verdict | undefined)?.details ?? {}) as Record<
        string,
        unknown
      >;
      assert.equal(detRevFail.reviewStatus, "failed");
      assert.equal(detRevFail.goalStage, "all_det_pass");
      assert.deepEqual(
        detRevFail.passedGoalIds,
        ["det-fail", "det-ok", "rev-cmd"],
        "REQ-168: reviewStatus='failed' retains passing deterministic+review goal (rev-cmd) at all_det_pass while excluding empty-run rev-only",
      );

      // Attempt 3: builds on the all_det_pass frontier (att-f1-revfail), passes review -> promotes!
      passReview = true;
      const r2 = await engine.runGoalAttempt({
        runId,
        attemptId: "att-f1-2",
        laneId: "lane-1",
        repoId,
        parentId: "att-f1-revfail",
        baseRef: rFailRev.commitRef,
        editablePaths: ["src/**"],
        machineId: "m-t1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        build: "make",
        goals,
        goalValidation: "all",
        instructions: "Work",
        prompt: "Work",
      });
      assert.equal(r2.verdict?.outcome, "pass");
      const det2 = ((r2.verdict as M.Verdict | undefined)?.details ?? {}) as Record<
        string,
        unknown
      >;
      assert.equal(det2.reviewStatus, "passed");
      assert.deepEqual(det2.passedGoalIds, ["det-fail", "det-ok", "rev-cmd", "rev-only"]);
      assert.deepEqual(env.srv.record.getState().runs[runId]?.frontierMetMask, [
        "det-fail",
        "det-ok",
        "rev-cmd",
        "rev-only",
      ]);
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("F2: advancing Goal lane keeps its persistent libfx sessionId intact across normal frontier advances and bumps only on pin/rollback", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-f2-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const clock = createFakeClock();
    const auth = OWNER_AUTH(clock.now());
    const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-f2");

    const seenSessionIds: string[] = [];
    let turnNum = 0;

    const rt = await bootControlRuntime({
      dataDir: path.join(tmp, "data"),
      sql,
      bus,
      clock,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      trialPollMs: 15,
      harness: makeHarness(async (spec, prompt) => {
        if (spec.role !== "worker") {
          return {
            text: JSON.stringify({
              finding: { kind: "clean", severity: "low", summary: "ok" },
              directives: [],
            }),
          };
        }
        turnNum += 1;
        seenSessionIds.push(spec.sessionId);
        const wr = spec.tools.find((t) => t.name === "write_file");
        await wr?.execute(
          {
            path: "src/matmul.mjs",
            content: `// turn ${turnNum}\nexport const step = ${turnNum};\n`,
          },
          { callId: `w-${turnNum}`, signal: new AbortController().signal },
        );
        await submitWorkerTools(spec.tools, {
          summary: `turn ${turnNum}`,
          prompt,
          instructions: spec.instructions,
          callIdPrefix: `f2-${turnNum}`,
        });
        return { text: `turn ${turnNum}` };
      }),
    });

    try {
      let judgeJobs = 0;
      const { machineId } = await enrollMockRunner(
        rt,
        bus,
        auth,
        "runner-f2",
        (_mid, payload, port) => {
          if (payload.executionRole === "worker_preview" || payload.kind === "worker_preview") {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: _mid,
              outcome: "ok",
              stepResults: (payload.steps ?? []).map((s) => ({
                id: s.id,
                kind: s.kind,
                outcome: "ok" as const,
                exitCode: 0,
              })),
            });
            return;
          }
          if (payload.laneId === "epoch-baseline") {
            void port.publishJobResult({
              jobId: payload.jobId,
              machineId: _mid,
              outcome: "invalid",
              stepResults: [
                { id: "g1", kind: "goal", outcome: "invalid", exitCode: 1 },
                { id: "g2", kind: "goal", outcome: "invalid", exitCode: 1 },
                { id: "g3", kind: "goal", outcome: "invalid", exitCode: 1 },
              ],
            });
            return;
          }
          judgeJobs += 1;
          // Turn 1 passes g1 (advance #1); Turn 2 passes g1+g2 (advance #2); Turn 3 passes all 3 (complete)
          const steps: M.JobStepResult[] = [
            { id: "g1", kind: "goal", outcome: "ok", exitCode: 0 },
            {
              id: "g2",
              kind: "goal",
              outcome: judgeJobs >= 2 ? "ok" : "invalid",
              exitCode: judgeJobs >= 2 ? 0 : 1,
            },
            {
              id: "g3",
              kind: "goal",
              outcome: judgeJobs >= 3 ? "ok" : "invalid",
              exitCode: judgeJobs >= 3 ? 0 : 1,
            },
          ];
          void port.publishJobResult({
            jobId: payload.jobId,
            machineId: _mid,
            outcome: judgeJobs >= 3 ? "ok" : "invalid",
            stepResults: steps,
          });
        },
      );

      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prov-f2",
        kind: "ollama",
        name: "Mock F2",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        {
          name: "f2-session-continuity",
          repoUrl: origin.bareRepoPath,
          yaml: [
            "name: f2-session-continuity",
            "mode: goal",
            "device: cpu",
            "editable_paths:",
            "  - src/**",
            "goals:",
            '  - { id: g1, run: "true" }',
            '  - { id: g2, run: "true" }',
            '  - { id: g3, run: "true" }',
          ].join("\n"),
        },
        auth,
      );

      const started = await rt.server.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          models: { default: { providerId: prov.id, modelId: "test-model" } },
          resources: { machines: [{ machineId, deviceIds: ["cpu-0"] }] },
        },
        auth,
      );

      await waitFor(
        () => rt.server.record.getState().runs[started.runId]?.status === "completed",
        10_000,
        "f2 run completion",
      );

      assert.ok(
        seenSessionIds.length >= 3,
        `expected >= 3 worker turns, got ${seenSessionIds.length}`,
      );
      assert.equal(
        seenSessionIds[1],
        seenSessionIds[0],
        `normal frontier advance #1 must NOT bump lane sessionId (${seenSessionIds[0]} vs ${seenSessionIds[1]})`,
      );
      assert.equal(
        seenSessionIds[2],
        seenSessionIds[0],
        `normal frontier advance #2 must NOT bump lane sessionId (${seenSessionIds[0]} vs ${seenSessionIds[2]})`,
      );
      const finalRun = rt.server.record.getState().runs[started.runId];
      assert.ok((finalRun?.frontierAdvanceSeq ?? 0) >= 2);
      assert.equal(finalRun?.frontierPinGeneration ?? 0, 0);
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("F3: carried_forward uses actual base-attempt metMask (Bug A) and cumulative base..candidate diff (Bug B)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-f3-"));
    const env = await seedControlEnv(tmp);
    try {
      const { repoId } = await createSampleRepo(tmp, "repo-f3", env.worktrees);
      const runId = "run-f3";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-f3",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      // Seed att-frontier (C1) on lane-1 that passes g_alpha (watchPaths: ["src/alpha.js"])
      const wt1 = await env.worktrees.createTrialWorktree({ repoId, trialId: "att-f3-seed" });
      const headSha = wt1.baseCommit;
      await fs.writeFile(
        path.join(wt1.worktreeDir, "src/alpha.js"),
        "export const a = 1;\n",
        "utf8",
      );
      const c1 = await commitTrialChanges(wt1.worktreeDir, {
        editablePaths: ["src/**"],
        message: "pass alpha",
      });
      await env.worktrees.pinAttemptRef(repoId, runId, "att-f3-frontier", c1.commitRef);
      await wt1.destroy();

      await env.srv.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId: "att-f3-frontier",
        laneId: "lane-1",
        commitRef: c1.commitRef,
        baseCommitRef: headSha,
        changedFiles: ["src/alpha.js"],
        summary: "alpha met",
      });
      await env.srv.record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-f3-frontier",
        verdict: {
          outcome: "fail",
          summary: "1/2 goals passed",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["g_alpha"],
            goalChecks: [
              { goalId: "g_alpha", command: "./alpha", jobOutcome: "ok", passed: true },
              { goalId: "g_beta", command: "./beta", jobOutcome: "invalid", passed: false },
            ],
          },
        },
        judgePlugin: "statistical-judge",
        judgeVersion: "1.0.0",
      });
      assert.deepEqual(env.srv.record.getState().runs[runId]?.frontierMetMask, ["g_alpha"]);

      // --- Bug A: lane-2 branches from repo HEAD (NOT att-f3-frontier!) and edits only src/beta.js ---
      // Because HEAD does NOT have g_alpha met, g_alpha MUST NOT be carried_forward (and clean-room must NOT falsely fire)!
      const goals = [
        { id: "g_alpha", run: "./alpha", watchPaths: ["src/alpha.js"] },
        { id: "g_beta", run: "./beta", watchPaths: ["src/beta.js"] },
      ];
      let warmGoalsRanA: string[] = [];
      let cleanRoomCallsA = 0;
      const engineA = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/beta.js", content: "export const b = 1;\n" },
            { callId: "w-a", signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g_beta",
            summary: "edit beta on HEAD",
            callIdPrefix: "f3-a",
          });
          return { text: "edit beta on HEAD" };
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async (_job, ctx) => {
          const stepGoals = (ctx.steps ?? []).filter((s) => s.kind === "goal").map((s) => s.id);
          if (ctx.cleanRoom) {
            cleanRoomCallsA += 1;
          } else {
            warmGoalsRanA = stepGoals;
          }
          return {
            outcome: "invalid",
            stepResults: stepGoals.map((id) => ({
              id,
              kind: "goal" as const,
              outcome: id === "g_beta" ? ("ok" as const) : ("invalid" as const),
              exitCode: id === "g_beta" ? 0 : 1,
            })),
          };
        },
      });
      await engineA.runGoalAttempt({
        runId,
        attemptId: "att-f3-bugA",
        laneId: "lane-2",
        repoId,
        baseRef: headSha,
        forceBase: true,
        editablePaths: ["src/**"],
        machineId: "m-t1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        goals,
        goalValidation: "affected",
        targetGoalIds: ["g_beta"],
        instructions: "Fix beta",
        prompt: "Fix beta",
      });
      assert.equal(
        cleanRoomCallsA,
        0,
        "Bug A: g_alpha is unmet on HEAD so clean-room promotion sweep must NOT trigger via bogus carried_forward",
      );
      assert.deepEqual(warmGoalsRanA, ["g_beta"]);
      const bugADetails = env.srv.record.getState().attempts["att-f3-bugA"]?.verdict
        ?.details as Record<string, unknown>;
      assert.equal(
        bugADetails.carriedForwardGoalIds,
        undefined,
        "Bug A: g_alpha MUST NOT be carried_forward when branching from HEAD where g_alpha is unmet",
      );
      assert.deepEqual(
        bugADetails.passedGoalIds,
        ["g_beta"],
        "Bug A: g_alpha must NOT appear in passedGoalIds when branching from HEAD",
      );

      // --- Bug B: multi-hop carried-forward diff ---
      // att-f3-hop1 branches from att-f3-frontier (C1), edits src/alpha.js, and suppose it carries g_alpha from att-f3-frontier;
      // then att-f3-hop2 branches from att-f3-hop1 (C2) and edits ONLY src/beta.js.
      // Cumulative diff C1..C3 includes src/alpha.js, so g_alpha MUST be re-run (NOT carried forward)!
      const wt2 = await env.worktrees.createTrialWorktree({
        repoId,
        trialId: "att-f3-hop1",
        ref: c1.commitRef,
      });
      await fs.writeFile(
        path.join(wt2.worktreeDir, "src/alpha.js"),
        "export const a = 999;\n",
        "utf8",
      );
      const c2 = await commitTrialChanges(wt2.worktreeDir, {
        editablePaths: ["src/**"],
        message: "hop1 touches alpha",
      });
      await env.worktrees.pinAttemptRef(repoId, runId, "att-f3-hop1", c2.commitRef);
      await wt2.destroy();

      await env.srv.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId: "att-f3-hop1",
        laneId: "lane-1",
        parentId: "att-f3-frontier",
        commitRef: c2.commitRef,
        baseCommitRef: c1.commitRef,
        changedFiles: ["src/alpha.js"],
        summary: "hop1",
      });
      await env.srv.record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-f3-hop1",
        verdict: {
          outcome: "fail",
          summary: "hop1 carried alpha from frontier",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["g_alpha"],
            carriedForwardGoalIds: ["g_alpha"],
            goalChecks: [
              {
                goalId: "g_alpha",
                command: "./alpha",
                jobOutcome: "ok",
                passed: true,
                carriedForward: true,
                carriedFromAttemptId: "att-f3-frontier",
              },
              { goalId: "g_beta", command: "./beta", jobOutcome: "invalid", passed: false },
            ],
          },
        },
        judgePlugin: "statistical-judge",
        judgeVersion: "1.0.0",
      });

      let warmGoalsRanB: string[] = [];
      const engineB = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/beta.js", content: "export const b = 2;\n" },
            { callId: "w-b", signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g_beta",
            summary: "hop2 touches only beta",
            callIdPrefix: "f3-b",
          });
          return { text: "hop2 touches only beta" };
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async (_job, ctx) => {
          const stepGoals = (ctx.steps ?? []).filter((s) => s.kind === "goal").map((s) => s.id);
          if (!ctx.cleanRoom) warmGoalsRanB = stepGoals;
          return {
            outcome: "invalid",
            stepResults: stepGoals.map((id) => ({
              id,
              kind: "goal" as const,
              outcome: id === "g_beta" ? ("ok" as const) : ("invalid" as const),
              exitCode: id === "g_beta" ? 0 : 1,
            })),
          };
        },
      });

      await engineB.runGoalAttempt({
        runId,
        attemptId: "att-f3-hop2",
        laneId: "lane-1",
        repoId,
        parentId: "att-f3-hop1",
        baseRef: c2.commitRef,
        editablePaths: ["src/**"],
        machineId: "m-t1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        goals,
        goalValidation: "affected",
        targetGoalIds: ["g_beta"],
        instructions: "Fix beta",
        prompt: "Fix beta",
      });

      assert.ok(
        warmGoalsRanB.includes("g_alpha"),
        `Bug B: cumulative diff att-f3-frontier..att-f3-hop2 modified src/alpha.js, so g_alpha MUST run (got: ${warmGoalsRanB.join(",")})`,
      );
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("F4: truncated worker turns (turns_limit, wall_limit, token_limit, context_full) never auto-submit to Judge and still account usage", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-f4-"));
    const env = await seedControlEnv(tmp);
    try {
      const { repoId } = await createSampleRepo(tmp, "repo-f4", env.worktrees);
      const runId = "run-f4";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-f4",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      let judgeJobCalls = 0;
      for (const stopReason of [
        "turns_limit",
        "wall_limit",
        "token_limit",
        "context_full",
      ] as const) {
        const attemptId = `att-f4-${stopReason}`;
        const engine = createCampaignEngine({
          record: env.srv.record,
          pluginHost: env.pluginHost,
          harness: makeHarness(async (spec) => {
            const wr = spec.tools.find((t) => t.name === "write_file");
            await wr?.execute(
              { path: "src/matmul.mjs", content: `// partial truncated edit (${stopReason})\n` },
              { callId: `w-${stopReason}`, signal: new AbortController().signal },
            );
            return {
              text: "ran out of budget mid-edit",
              stopReason,
              usage: { tokensIn: 100, tokensOut: 25 },
            };
          }),
          wall: createWallToolsPlugin(),
          worktrees: env.worktrees,
          scratchRoot: env.scratchRoot,
          modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
          runJob: async () => {
            judgeJobCalls += 1;
            return { outcome: "ok", stepResults: [{ id: "g1", kind: "goal", outcome: "ok" }] };
          },
        });

        const truncRes = await engine.runGoalAttempt({
          runId,
          attemptId,
          laneId: "lane-1",
          repoId,
          editablePaths: ["src/**"],
          machineId: "m-t1",
          deviceIds: ["cpu-0"],
          snapshotDir: env.snapshotDir,
          goals: [{ id: "g1", run: "true" }],
          instructions: "Work",
          prompt: "Work",
        });
        assert.equal(
          "turnOutcome" in truncRes ? truncRes.turnOutcome : undefined,
          "wip_checkpointed",
          `stopReason="${stopReason}" must auto-checkpoint WIP without submitting to Judge`,
        );
        assert.equal(
          "contextFull" in truncRes ? truncRes.contextFull : undefined,
          stopReason === "context_full",
        );

        assert.equal(
          env.srv.record.getState().attempts[attemptId],
          undefined,
          `stopReason="${stopReason}" must NEVER dispatch attempt.submitted`,
        );
      }
      assert.equal(judgeJobCalls, 0, "truncated turns must dispatch 0 Judge jobs");
      assert.equal(
        env.srv.record.getState().runs[runId]?.usage?.inputTokens,
        400,
        "truncated turns must still account model usage cleanly",
      );
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("F5: worker_preview grace-waits transient machine_ineligible (offline/draining) and fails cleanly past grace or on retired/degraded", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-f5-"));
    const env = await seedControlEnv(tmp);
    try {
      const { repoId } = await createSampleRepo(tmp, "repo-f5", env.worktrees);
      const runId = "run-f5";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-f5",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      // Enroll a second worker machine that starts offline (simulating brief runner reconnect)
      await env.srv.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-worker-preview",
        devices: [{ id: "cuda-1", kind: "cuda", name: "GPU-1" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await env.srv.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-worker-preview",
        passed: true,
        proofDigest: "sha256:worker-wall",
      });
      await env.srv.record.dispatch({
        type: "machine.status_changed",
        machineId: "m-worker-preview",
        status: "offline",
      });

      // Case 1: Machine reconnects after 150ms -> worker_preview MUST wait cleanly and SUCCEED!
      let previewResult: Record<string, unknown> | undefined;
      let previewJobRan = 0;
      const engineReconnect = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: "// preview test\nexport const p = 1;\n" },
            { callId: "w-prev", signal: new AbortController().signal },
          );
          const runExp = spec.tools.find((t) => t.name === "run_experiment");
          assert.ok(runExp, "expected run_experiment tool");
          // Schedule machine coming back online after 150ms while preview is waiting
          setTimeout(() => {
            void env.srv.record.dispatch({
              type: "machine.status_changed",
              machineId: "m-worker-preview",
              status: "online",
            });
          }, 150);
          const raw = await runExp.execute(
            { goalId: "g1" },
            { callId: "prev-1", signal: new AbortController().signal },
          );
          previewResult =
            typeof raw === "string"
              ? (JSON.parse(raw) as Record<string, unknown>)
              : (raw as Record<string, unknown>);
          return { text: "previewed" };
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async (job) => {
          if (job.kind === "worker_preview") {
            previewJobRan += 1;
            return {
              outcome: "ok",
              stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
            };
          }
          return {
            outcome: "ok",
            stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
          };
        },
      });

      await engineReconnect.runGoalAttempt({
        runId,
        attemptId: "att-f5-1",
        laneId: "lane-1",
        repoId,
        editablePaths: ["src/**"],
        machineId: "m-t1",
        deviceIds: ["cuda-0"],
        workerPreviewMachineId: "m-worker-preview",
        workerPreviewLease: { gpuMilliShare: 1000, deviceIds: ["cuda-1"], exclusive: true },
        enableWorkerPreview: true,
        snapshotDir: env.snapshotDir,
        goals: [{ id: "g1", run: "true" }],
        instructions: "Preview",
        prompt: "Preview",
      });

      assert.equal(previewJobRan, 1, "worker_preview must wait for brief reconnect and execute");
      assert.equal(previewResult?.outcome, "ok");

      // Case 2: Machine is retired -> MUST fail immediately with crash_infra (no 30s hang!)
      await env.srv.record.dispatch({
        type: "machine.status_changed",
        machineId: "m-worker-preview",
        status: "retired",
      });
      const runId2 = "run-f5-retired";
      await env.srv.record.dispatch({
        type: "run.created",
        runId: runId2,
        campaignId: "cmp-f5",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      let retiredPreviewResult: Record<string, unknown> | undefined;
      const t0 = Date.now();
      const engineRetired = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: "// preview retired\nexport const p = 2;\n" },
            { callId: "w-prev2", signal: new AbortController().signal },
          );
          const runExp = spec.tools.find((t) => t.name === "run_experiment");
          assert.ok(runExp);
          const raw = await runExp.execute(
            { goalId: "g1" },
            { callId: "prev-2", signal: new AbortController().signal },
          );
          retiredPreviewResult =
            typeof raw === "string"
              ? (JSON.parse(raw) as Record<string, unknown>)
              : (raw as Record<string, unknown>);
          return { text: "done" };
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async () => ({
          outcome: "ok",
          stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
        }),
      });
      await engineRetired.runGoalAttempt({
        runId: runId2,
        attemptId: "att-f5-2",
        laneId: "lane-1",
        repoId,
        editablePaths: ["src/**"],
        machineId: "m-t1",
        deviceIds: ["cuda-0"],
        workerPreviewMachineId: "m-worker-preview",
        workerPreviewLease: { gpuMilliShare: 1000, deviceIds: ["cuda-1"], exclusive: true },
        enableWorkerPreview: true,
        snapshotDir: env.snapshotDir,
        goals: [{ id: "g1", run: "true" }],
        instructions: "Preview",
        prompt: "Preview",
      });
      assert.equal(retiredPreviewResult?.outcome, "crash_infra");
      assert.ok(
        Date.now() - t0 < 5_000,
        "retired machine must fail immediately without waiting grace",
      );

      // Case 3: Machine stays offline past previewReconnectGraceMs -> fails cleanly with crash_infra!
      await env.srv.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-worker-timeout",
        devices: [{ id: "cuda-2", kind: "cuda", name: "GPU-2" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await env.srv.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-worker-timeout",
        passed: true,
        proofDigest: "sha256:worker-wall-2",
      });
      await env.srv.record.dispatch({
        type: "machine.status_changed",
        machineId: "m-worker-timeout",
        status: "draining",
      });
      let expiredPreviewResult: Record<string, unknown> | undefined;
      const engineExpire = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        previewReconnectGraceMs: 120,
        harness: makeHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: "// preview expire\nexport const p = 3;\n" },
            { callId: "w-prev3", signal: new AbortController().signal },
          );
          const runExp = spec.tools.find((t) => t.name === "run_experiment");
          assert.ok(runExp);
          const raw = await runExp.execute(
            { goalId: "g1" },
            { callId: "prev-3", signal: new AbortController().signal },
          );
          expiredPreviewResult =
            typeof raw === "string"
              ? (JSON.parse(raw) as Record<string, unknown>)
              : (raw as Record<string, unknown>);
          return { text: "done" };
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async () => ({
          outcome: "ok",
          stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
        }),
      });
      const tExpire0 = Date.now();
      await engineExpire.runGoalAttempt({
        runId: runId2,
        attemptId: "att-f5-3",
        laneId: "lane-1",
        repoId,
        editablePaths: ["src/**"],
        machineId: "m-t1",
        deviceIds: ["cuda-0"],
        workerPreviewMachineId: "m-worker-timeout",
        workerPreviewLease: { gpuMilliShare: 1000, deviceIds: ["cuda-2"], exclusive: true },
        enableWorkerPreview: true,
        snapshotDir: env.snapshotDir,
        goals: [{ id: "g1", run: "true" }],
        instructions: "Preview",
        prompt: "Preview",
      });
      assert.equal(expiredPreviewResult?.outcome, "crash_infra");
      assert.ok(
        Date.now() - tExpire0 >= 100,
        "draining machine must wait at least previewReconnectGraceMs before failing",
      );
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("F6(c) & F6(d): boot reconciles orphaned submitted attempts with 0 active jobs AND activeWorkerLanes excludes epoch-baseline and retired lanes", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-f6cd-"));
    const sql = await createTestPgSql();
    const bus1 = createTestBus();
    const clock = createFakeClock();
    const auth = OWNER_AUTH(clock.now());
    const dataDir = path.join(tmp, "data");

    const runId = "run-f6-boot";
    // Part 1 (F6d): verify runs.get poolUtilization.activeWorkerLanes directly on a running run with ControlServer
    const pluginHost1 = makePluginHost();
    const srv1 = await createControlServer({ sql, bus: bus1, pluginHost: pluginHost1 });
    try {
      await srv1.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-f6",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU-0", cpuCores: 4 }],
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
      });
      await srv1.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-f6",
        passed: true,
        proofDigest: "sha256:f6",
      });
      await srv1.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-f6",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          parallelism: { workerLanes: 3 },
        },
      });

      // Seed 3 worker lanes + epoch-baseline lane as active in RunState.lanes
      for (const lid of ["epoch-baseline", "lane-1", "lane-2", "lane-3"]) {
        await srv1.record.dispatch({
          type: "job.dispatched",
          jobId: `job-seed-${lid}`,
          runId,
          laneId: lid,
          machineId: "m-f6",
          deviceIds: ["cpu-0"],
          kind: "experiment",
          deadlineAt: clock.now() + 60_000,
        });
        await srv1.record.dispatch({
          type: "job.finished",
          jobId: `job-seed-${lid}`,
          runId,
          machineId: "m-f6",
          outcome: "invalid",
          errorHash: `seed-${lid}`,
        });
      }
      assert.equal(Object.keys(srv1.record.getState().runs[runId]?.lanes ?? {}).length, 4);

      // Lower workerLanes from 3 -> 1; check F6(d) activeWorkerLanes excludes epoch-baseline, lane-2, lane-3!
      await srv1.record.dispatch({
        type: "run.config_updated",
        runId,
        patch: { parallelism: { workerLanes: 1 } },
        actor: OWNER_ACTOR,
      });
      const runView = await srv1.door.execute("runs.get", { runId }, auth);
      assert.equal(runView.status, "running");
      assert.equal(runView.poolUtilization?.workerLanes, 1);
      assert.equal(
        runView.poolUtilization?.activeWorkerLanes,
        1,
        "activeWorkerLanes must exclude epoch-baseline and idle retired lanes (lane-2, lane-3)",
      );

      // Seed F6(c) cases:
      // 1) att-orphan-no-job: status="submitted" with 0 active jobs + linked claimed idea
      const ideaRes = await srv1.record.dispatch({
        type: "idea.enqueued",
        runId,
        ideaId: "idea-orphan-1",
        title: "Orphaned idea",
        priority: "normal",
        payload: { mode: "goal" },
        provenance: { producerKind: "owner", producerId: "owner-t1" },
      });
      assert.ok(ideaRes.state.ideas["idea-orphan-1"]);
      const claimRes = await srv1.record.dispatch({
        type: "idea.claimed",
        runId,
        ideaId: "idea-orphan-1",
        laneId: "lane-1",
      });
      const claimToken = claimRes.state.ideas["idea-orphan-1"]?.claimToken;
      await srv1.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId: "att-orphan-no-job",
        laneId: "lane-1",
        commitRef: "1111111111111111111111111111111111111111",
        summary: "submitted before crash with no job dispatched",
        ideaId: "idea-orphan-1",
        ...(claimToken !== undefined ? { ideaClaimToken: claimToken } : {}),
      });

      // 2) att-with-active-job: status="submitted" WITH an active running job (reconciled via runner heartbeat)
      await srv1.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId: "att-with-active-job",
        laneId: "lane-1",
        commitRef: "2222222222222222222222222222222222222222",
        summary: "submitted with running job",
      });
      await srv1.record.dispatch({
        type: "job.dispatched",
        jobId: "job-still-active",
        runId,
        attemptId: "att-with-active-job",
        laneId: "lane-1",
        machineId: "m-f6",
        deviceIds: ["cpu-0"],
        kind: "experiment",
        deadlineAt: clock.now() + 60_000,
      });
    } finally {
      await srv1.close();
      await bus1.close();
    }

    // Boot #2 against same DB: MUST abort att-orphan-no-job while leaving att-with-active-job for job reconciliation
    const bus2 = createTestBus();
    const rt2 = await bootControlRuntime({
      dataDir,
      sql,
      bus: bus2,
      clock,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      harness: makeHarness(() => ({ text: "ok" })),
    });
    try {
      const st2 = rt2.server.record.getState();
      assert.equal(
        st2.attempts["att-orphan-no-job"]?.status,
        "aborted",
        "boot reconciliation must abort orphaned submitted attempts with 0 active jobs",
      );
      assert.match(
        st2.attempts["att-orphan-no-job"]?.abortedReason ?? "",
        /orphaned_across_control_restart/,
      );
      assert.equal(
        st2.ideas["idea-orphan-1"]?.status,
        "queued",
        "claimed idea must be released back to queued on boot",
      );
      assert.equal(
        st2.attempts["att-with-active-job"]?.status,
        "submitted",
        "submitted attempt with an active job stays submitted until runner heartbeat reconciles the job",
      );
    } finally {
      await rt2.close();
      await bus2.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("Goal dependsOn re-check on preserved WIP, goal-ready idea claiming, worker_blocked resume session reset, and ghost-lane exclusion in runs.get & Teacher", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-weekend-5bugs-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const clock = createFakeClock();
    const auth = OWNER_AUTH(clock.now());
    const dataDir = path.join(tmp, "data");
    const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "goal-dag-repo");
    const repoPath = origin.bareRepoPath;

    const workerSessions: string[] = [];
    const seenPrompts: string[] = [];
    const teacherPrompts: string[] = [];
    let workerTurn = 0;

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      clock,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      trialPollMs: 10,
      harness: makeHarness(async (spec, prompt) => {
        if (spec.role === "teacher") {
          teacherPrompts.push(prompt);
          const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
          await submit?.execute(
            {
              summary: "teacher check",
              directives: [
                {
                  kind: "focus",
                  laneId: "lane-1",
                  instruction: "Remain paused awaiting operator resolution of worker_blocked need",
                },
              ],
            },
            { callId: "t-sub", signal: new AbortController().signal },
          );
          return { text: "teacher done" };
        }
        workerSessions.push(spec.sessionId);
        seenPrompts.push(prompt);
        workerTurn += 1;
        if (workerTurn === 1) {
          // Turn 1: lane-1 should have dropped from `short` to `sm70-build`; escalate a blocker to test resume
          const esc = spec.tools.find((t) => t.name === "escalate_blocker");
          await esc?.execute(
            {
              category: "env_broken",
              summary: "Simulated GPU missing on first turn",
              evidence: "CUDA_ERROR_NO_DEVICE",
            },
            { callId: "esc-1", signal: new AbortController().signal },
          );
          return { text: "escalated" };
        }
        // Turn 2 (after owner clicks Resume): submit sm70-build cleanly
        const wr = spec.tools.find((t) => t.name === "write_file");
        await wr?.execute(
          { path: "src/matmul.mjs", content: "// sm70 ok\nexport const x = 1;\n" },
          { callId: "wr-2", signal: new AbortController().signal },
        );
        await submitWorkerTools(spec.tools, {
          goalId: "sm70-build",
          summary: "SM70 build verified",
          callIdPrefix: "sub-2",
        });
        return { text: "submitted" };
      }),
    });
    try {
      const { machineId } = await enrollMockRunner(
        rt,
        bus,
        auth,
        "m-goal-dag",
        async (mid, payload, port) => {
          if (payload.laneId === "epoch-baseline") {
            await port.publishJobResult({
              jobId: payload.jobId,
              machineId: mid,
              outcome: "invalid",
              stepResults: [{ id: "build", kind: "build", outcome: "invalid", exitCode: 1 }],
            });
            return;
          }
          await port.publishJobResult({
            jobId: payload.jobId,
            machineId: mid,
            outcome: "ok",
            stepResults: [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0 },
              { id: "sm70-build", kind: "goal", outcome: "ok", exitCode: 0 },
            ],
          });
        },
      );

      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prov-dag",
        kind: "ollama",
        name: "Mock DAG",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const yaml = [
        "name: goal-dag-recovery",
        "mode: goal",
        "device: cpu",
        "objective: Pass sm70-build then short",
        "build: echo build",
        "goals:",
        "  - id: sm70-build",
        "    run: echo sm70",
        "  - id: short",
        "    run: echo short",
        "    dependsOn: [sm70-build]",
        "editable_paths: ['src/**']",
        "parallelism:",
        "  workerLanes: 1",
        "git: { onChampion: none }",
      ].join("\n");

      const created = await rt.server.door.execute(
        "campaigns.create",
        { name: "goal-dag-recovery", repoUrl: repoPath, yaml },
        auth,
      );

      const started = await rt.server.door.execute(
        "runs.start",
        {
          campaignId: created.campaignId,
          models: { default: { providerId: prov.id, modelId: "test-model" } },
          resources: { machines: [{ machineId, deviceIds: ["cpu-0"] }] },
          parallelism: { workerLanes: 1 },
          configOverrides: { teacherIntervalMs: 0 },
        },
        auth,
      );
      const runId = started.runId;

      // Pause briefly to seed: (a) preserved WIP on dependency-blocked `short`, (b) ghost `lane-2`,
      // (c) urgent idea for `short` + high idea for `sm70-build`, and opt-in `goalStallLimit: 8` for worker_blocked resume test.
      await rt.server.door.execute("runs.pause", { runId, reason: "seed" }, auth);
      await waitFor(
        () => rt.server.record.getState().runs[runId]?.status === "paused",
        5_000,
        "run paused for seeding",
      );
      await rt.server.record.dispatch({
        type: "run.config_updated",
        runId,
        patch: { goalStallLimit: 8 },
        actor: { principalId: auth.principalId, principalKind: "owner_session" },
      });

      await rt.server.record.dispatch({
        type: "lane.goal_assigned",
        runId,
        laneId: "lane-1",
        goalId: "short",
        competing: false,
      });
      await rt.server.record.dispatch({
        type: "lane.wip_updated",
        runId,
        laneId: "lane-1",
        workingPhase: "working",
        wipRef: `refs/thermite/runs/${runId}/draft/lane-1`,
        wipCommitRef: "HEAD",
        wipTreeHash: "1111111111111111111111111111111111111111",
      });
      // Inject a ghost lane-2 (beyond workerLanes=1) directly into RunState.lanes
      await rt.server.record.dispatch({
        type: "lane.wip_updated",
        runId,
        laneId: "lane-2",
        workingPhase: "idle",
      });
      await rt.server.record.dispatch({
        type: "idea.enqueued",
        runId,
        ideaId: `idea:${runId}:short-urgent`,
        title: "Run short serving goal",
        priority: "urgent",
        payload: { mode: "goal", targetGoalIds: ["short"] },
        provenance: { producerKind: "teacher", producerId: "teacher" },
      });
      await rt.server.record.dispatch({
        type: "idea.enqueued",
        runId,
        ideaId: `idea:${runId}:build-ready`,
        title: "Verify sm70-build prerequisite first",
        priority: "high",
        payload: { mode: "goal", targetGoalIds: ["sm70-build"] },
        provenance: { producerKind: "teacher", producerId: "teacher" },
      });

      // Verify runs.get excludes ghost lane-2 when workerLanes=1
      const detailSeeded = (await rt.server.door.execute("runs.get", { runId }, auth)) as {
        lanes?: Array<{ laneId: string }>;
      };
      assert.equal(
        detailSeeded.lanes?.some((l) => l.laneId === "lane-2"),
        false,
        "runs.get must omit ghost lane-2 beyond workerLanes=1",
      );

      // Resume run -> Turn 1 runs, MUST reassign lane-1 from `short` -> `sm70-build` and claim `build-ready`
      await rt.server.door.execute("runs.resume", { runId }, auth);
      await waitFor(
        () =>
          Object.values(rt.server.record.getState().needs).some(
            (n) => n.runId === runId && n.kind === "worker_blocked" && n.status === "open",
          ),
        12_000,
        "worker_blocked need opened on turn 1",
      );

      assert.equal(
        rt.server.record.getState().runs[runId]?.lanes["lane-1"]?.activeGoalId,
        "sm70-build",
        "lane-1 with WIP on dependency-blocked `short` must drop back to unmet prerequisite `sm70-build`",
      );
      assert.ok(
        seenPrompts[0]?.includes("Verify sm70-build prerequisite first"),
        `lane-1 must claim ready sm70-build idea ahead of dependency-blocked short idea; got prompt: ${seenPrompts[0]?.slice(0, 400)}`,
      );

      // Trigger Teacher once while ghost lane-2 exists in RunState.lanes -> Teacher prompt MUST NOT mention lane-2
      await rt.server.record.dispatch({
        type: "teacher.triggered",
        runId,
        token: "tch-ghost-check",
        leaseUntil: clock.now() + 60_000,
        reason: "manual",
      });
      await waitFor(() => teacherPrompts.length >= 1, 8_000, "teacher completed");
      assert.equal(
        teacherPrompts[0]?.includes("- lane-2 ("),
        false,
        `Teacher prompt must omit ghost lane-2 beyond workerLanes=1; got:\n${teacherPrompts[0]}`,
      );

      // Resolve worker_blocked need with `resume` -> MUST clear stale Teacher directive AND open a NEW session ID!
      const openBlocker = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === runId && n.kind === "worker_blocked" && n.status === "open",
      );
      assert.ok(openBlocker);
      await rt.server.door.execute(
        "needs.resolve",
        { needId: openBlocker.needId, resolution: "resume" },
        auth,
      );
      await waitFor(() => workerSessions.length >= 2, 8_000, "turn 2 started after resume");
      assert.notEqual(
        workerSessions[1],
        workerSessions[0],
        "resolving worker_blocked with resolution=resume must bump lane session generation to a fresh session",
      );
      assert.equal(
        seenPrompts[1]?.includes("Remain paused awaiting operator resolution"),
        false,
        "resumed worker prompt must not carry stale Teacher pause directive",
      );
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("failed run_experiment populates lastPreview.error + failedStepId in runs.get, Teacher prompt, and resumed worker prompt", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-preview-diag-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const clock = createFakeClock();
    const auth = OWNER_AUTH(clock.now());
    const dataDir = path.join(tmp, "data");
    const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "preview-diag-repo");
    const repoPath = origin.bareRepoPath;

    const teacherPrompts: string[] = [];
    const workerPrompts: string[] = [];
    const workerInstructions: string[] = [];
    let workerTurn = 0;
    let releaseTurn2: (() => void) | undefined;
    const turn2Hold = new Promise<void>((resolve) => {
      releaseTurn2 = resolve;
    });

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      clock,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      trialPollMs: 10,
      harness: makeHarness(async (spec, prompt, turnOpts) => {
        if (spec.role === "teacher") {
          teacherPrompts.push(prompt);
          const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
          await submit?.execute(
            {
              summary: "Saw exact preview error",
              directives: [
                {
                  kind: "focus",
                  laneId: "lane-1",
                  instruction: "Port the missing SM70 kernel image.",
                },
              ],
            },
            { callId: "t-diag", signal: new AbortController().signal },
          );
          return { text: "teacher done" };
        }
        workerTurn += 1;
        workerPrompts.push(prompt);
        workerInstructions.push(spec.instructions);
        if (workerTurn === 1) {
          const runExp = spec.tools.find((t) => t.name === "run_experiment");
          assert.ok(runExp, "run_experiment tool must be exposed");
          await runExp.execute(
            { goalId: "short", build: true, check: false },
            { callId: "exp-1", signal: new AbortController().signal },
          );
          return {
            text: "Short preview failed because the SM70 image omits min_sm=80 kernels; preparing incremental port.",
          };
        }
        await Promise.race([
          turn2Hold,
          new Promise<void>((resolve) => {
            if (turnOpts?.signal?.aborted) resolve();
            else turnOpts?.signal?.addEventListener("abort", () => resolve(), { once: true });
          }),
        ]);
        return { text: "" };
      }),
    });
    try {
      const { machineId } = await enrollMockRunner(
        rt,
        bus,
        auth,
        "m-preview-diag",
        async (mid, payload, port) => {
          await port.publishJobResult({
            jobId: payload.jobId,
            machineId: mid,
            outcome: "invalid",
            error: "native server exited (1): empty GPU image",
            stepResults: [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 50 },
              {
                id: "short",
                kind: "goal",
                outcome: "invalid",
                exitCode: 1,
                durationMs: 25,
                error: "error: empty GPU image: this binary was built without kernels",
              },
            ],
          });
        },
      );

      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prov-diag",
        kind: "ollama",
        name: "Mock Diag",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const yaml = [
        "name: preview-diag-observability",
        "mode: goal",
        "device: cpu",
        "objective: Port target kernels to SM70 and pass short serving.",
        "build: echo build",
        "check: echo check",
        "goals:",
        "  - id: short",
        "    run: echo short",
        "editable_paths: ['src/**']",
        "parallelism:",
        "  workerLanes: 1",
        "git: { onChampion: none }",
      ].join("\n");

      const created = await rt.server.door.execute(
        "campaigns.create",
        { name: "preview-diag-observability", repoUrl: repoPath, yaml },
        auth,
      );
      const started = await rt.server.door.execute(
        "runs.start",
        {
          campaignId: created.campaignId,
          models: { default: { providerId: prov.id, modelId: "test-model" } },
          resources: {
            pools: [{ poolId: "shared-cpu", role: "shared", machineId, deviceIds: ["cpu-0"] }],
          },
          parallelism: { workerLanes: 1 },
          configOverrides: { teacherIntervalMs: 0 },
        },
        auth,
      );
      const { runId } = started;

      await waitFor(() => workerTurn >= 2, 10_000, "worker completed turn 1 and started turn 2");

      // 1. Trigger Teacher while run is running -> Teacher MUST see both lastPreviewError and wipSummary!
      await rt.server.record.dispatch({
        type: "teacher.triggered",
        runId,
        token: "tch-diag-obs",
        leaseUntil: clock.now() + 60_000,
        reason: "manual",
      });
      await waitFor(() => teacherPrompts.length >= 1, 8_000, "teacher saw preview diagnostic");
      await rt.server.door.execute("runs.pause", { runId, reason: "inspect" }, auth);

      // 2. runs.get projects lastPreview.error, lastPreview.failedStepId, and wipSummary
      const detail = (await rt.server.door.execute("runs.get", { runId }, auth)) as {
        lanes?: Array<{
          laneId: string;
          wipSummary?: string;
          lastPreview?: { error?: string; failedStepId?: string };
        }>;
      };
      const lane1 = detail.lanes?.find((l) => l.laneId === "lane-1");
      assert.equal(lane1?.lastPreview?.failedStepId, "short");
      assert.ok(
        lane1?.lastPreview?.error?.includes("empty GPU image"),
        `runs.get must project lastPreview.error; got: ${JSON.stringify(lane1?.lastPreview)}`,
      );
      assert.ok(
        lane1?.wipSummary?.includes("min_sm=80"),
        `runs.get must project wipSummary; got: ${lane1?.wipSummary}`,
      );

      // 3. Turn 2 worker prompt includes lastPreviewError AND anti-refusal / incremental check:false guidance
      assert.ok(
        workerPrompts[1]?.includes("lastPreviewError: [short] error: empty GPU image"),
        `turn 2 worker prompt must include lastPreviewError; got:\n${workerPrompts[1]}`,
      );
      assert.match(workerInstructions[0] ?? "", /zero-edit text-only refusals/i);
      assert.match(workerInstructions[0] ?? "", /check: false/i);

      // 4. Verify Teacher prompt received both lastPreviewError and wipSummary!
      assert.ok(
        teacherPrompts[0]?.includes("lastPreviewError: [short] error: empty GPU image"),
        `Teacher prompt must include lastPreviewError; got:\n${teacherPrompts[0]}`,
      );
      assert.ok(
        teacherPrompts[0]?.includes(
          "wipSummary: Short preview failed because the SM70 image omits min_sm=80",
        ),
        `Teacher prompt must include lane wipSummary; got:\n${teacherPrompts[0]}`,
      );
    } finally {
      releaseTurn2?.();
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
