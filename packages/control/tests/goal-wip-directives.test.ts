import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import { isThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";
import type {
  HarnessEvent,
  HarnessPlugin,
  HarnessSession,
  HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { createMatmulSampleBareRepo } from "../src/campaigns/index.ts";
import { createAdvisorRunner, isGoalZeroFunctionalPassing } from "../src/engine/advisors.ts";
import { buildIdeaQueueTools, type HarnessModelConfig } from "../src/engine/scheduler.ts";
import type { Clock } from "../src/lib/task-scope.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { bootControlRuntime } from "../src/runtime.ts";
import { createControlServer } from "../src/server.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const OWNER_AUTH = (nowMs = Date.now()) => ({
  principalId: "owner-a23",
  grant: createGrantFromProfile({
    id: "gr-a23-owner",
    label: "owner",
    profile: "owner",
    grantedBy: "test",
  }),
  nowMs,
});

function makeModelConfig(modelId: string, providerId = "prov-test"): HarnessModelConfig {
  return {
    model: { id: modelId },
    provider: {
      id: providerId,
      authKind: "api_key",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1/mock",
    },
    credentials: async () => ({ apiKey: "mock-key" }),
  };
}

function makeScriptedHarness(
  handler: (spec: HarnessSessionSpec, prompt: string) => AsyncIterable<HarnessEvent>,
): HarnessPlugin {
  return {
    id: "scripted-a23-harness",
    name: "scripted-a23-harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      supportsResearch: true,
      compactionControl: "native_only",
    },
    supportsAuth: () => true,
    async openSession(spec): Promise<HarnessSession> {
      return {
        sessionId: spec.sessionId,
        runTurn(input) {
          return handler(spec, input);
        },
        async steer() {
          return { id: "st-1", mode: "queued" };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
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

async function waitFor(fn: () => boolean, timeoutMs = 12_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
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
    5_000,
    "runner wall selfTest",
  );
  return machineId;
}

describe("Control A2 + A3: Goal WIP preservation, cumulative Teacher prompt, goalWipRepairLimit Door tunability, and Teacher directive superseding", () => {
  test("Door validates and tunes goalWipRepairLimit, surfaces wipLimit in runs.get, and persists forceBase on Goal ideas", async () => {
    const sql = await createTestPgSql();
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-a23-door-"));
    const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "a23-door");
    const srv = await createControlServer({ sql, dataDir: path.join(tmp, "data"), port: 0 });
    const auth = OWNER_AUTH();

    try {
      const cmp = await srv.door.execute(
        "campaigns.create",
        {
          name: "goal-wip-tune",
          repoUrl: origin.bareRepoPath,
          yaml: [
            "name: goal-wip-tune",
            "mode: goal",
            "device: cpu",
            "editable_paths: [src/**]",
            "build: make",
            'goals: [{ id: g1, run: "./g1" }]',
            "git: { onChampion: none }",
          ].join("\n"),
        },
        auth,
      );

      // Invalid goalWipRepairLimit at runs.start must fail closed with VALIDATION_ERROR
      await assert.rejects(
        () =>
          srv.door.execute(
            "runs.start",
            { campaignId: cmp.campaignId, configOverrides: { goalWipRepairLimit: -2 } },
            auth,
          ),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      const started = await srv.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, configOverrides: { goalWipRepairLimit: 7 } },
        auth,
      );
      const runId = started.runId;

      const d0 = await srv.door.execute("runs.get", { runId }, auth);
      assert.equal(d0.goalFrontier?.wipLimit, 7);

      // Invalid goalWipRepairLimit via runs.update_config must fail closed with VALIDATION_ERROR
      await assert.rejects(
        () =>
          srv.door.execute(
            "runs.update_config",
            { runId, patch: { goalWipRepairLimit: -1 } },
            auth,
          ),
        (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
      );

      // Tune to 0 -> reflected honestly as 0
      await srv.door.execute(
        "runs.update_config",
        { runId, patch: { goalWipRepairLimit: 0 } },
        auth,
      );
      const dZero = await srv.door.execute("runs.get", { runId }, auth);
      assert.equal(dZero.goalFrontier?.wipLimit, 0);

      // Reset to default via null -> reflected as DEFAULT_GOAL_WIP_REPAIR_LIMIT (3)
      await srv.door.execute(
        "runs.update_config",
        { runId, patch: { goalWipRepairLimit: null } },
        auth,
      );
      const dDefault = await srv.door.execute("runs.get", { runId }, auth);
      assert.equal(dDefault.goalFrontier?.wipLimit, M.DEFAULT_GOAL_WIP_REPAIR_LIMIT);

      // ideas.enqueue preserves forceBase: true on Goal payload
      const enq = await srv.door.execute(
        "ideas.enqueue",
        {
          runId,
          title: "Explicit branch reset",
          priority: "high",
          baseAttemptId: "att-1",
          forceBase: true,
        },
        auth,
      );
      assert.equal(enq.idea.payload.mode, "goal");
      assert.equal(enq.idea.payload.baseAttemptId, "att-1");
      assert.equal(enq.idea.payload.forceBase, true);

      // Scheduler propose_idea tool parses forceBase and documents WIP preservation on baseAttemptId
      const liveRun = srv.record.getState().runs[runId];
      assert.ok(liveRun);
      const tools = buildIdeaQueueTools({
        run: liveRun,
        producerKind: "teacher",
        producerId: "teacher",
        getState: () => srv.record.getState(),
        dispatch: (ev) => srv.record.dispatch(ev),
      });
      const propose = tools.find((t) => t.name === "propose_idea");
      assert.ok(propose);
      const props = (
        propose.inputSchema as { properties?: Record<string, { description?: string }> }
      ).properties;
      assert.ok(props?.forceBase, "propose_idea schema must expose forceBase");
      assert.match(
        props?.baseAttemptId?.description ?? "",
        /WIP/i,
        "propose_idea baseAttemptId description must document Goal WIP preservation",
      );
      const toolOut = (await propose.execute(
        {
          title: "Forced tool branch",
          priority: "high",
          baseAttemptId: "att-2",
          forceBase: true,
        },
        { callId: "c-p1", signal: new AbortController().signal },
      )) as { ideaId: string };
      const stored = srv.record.getState().ideas[toolOut.ideaId];
      assert.ok(stored && stored.payload.mode === "goal");
      assert.equal(stored.payload.baseAttemptId, "att-2");
      assert.equal(stored.payload.forceBase, true);
    } finally {
      await srv.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("bootControlRuntime Goal loop preserves active WIP edits against stale Teacher baseAttemptId and honors explicit forceBase: true", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-a2-rt-wip-"));
    const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "a2-rt-wip");
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const clock = createFakeClock();
    const auth = OWNER_AUTH(clock.now());

    const seenTurnFileContents: Array<{ turn: number; content: string; prompt: string }> = [];
    let workerTurn = 0;

    const harness = makeScriptedHarness(async function* (spec, prompt) {
      if (spec.role !== "worker") {
        const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
        if (submit) {
          await submit.execute(
            spec.role === "teacher"
              ? { summary: "ok", directives: [] }
              : { finding: { kind: "clean", summary: "ok" } },
            { callId: "adv-1", signal: new AbortController().signal },
          );
        }
        yield { type: "turn_end", stopReason: "end_turn" };
        return;
      }

      workerTurn += 1;
      const rd = spec.tools.find((t) => t.name === "read_file");
      const wr = spec.tools.find((t) => t.name === "write_file");
      const readRes = await rd?.execute(
        { path: "src/matmul.mjs" },
        { callId: `r-${workerTurn}`, signal: new AbortController().signal },
      );
      const content = typeof readRes === "string" ? readRes : "";
      seenTurnFileContents.push({ turn: workerTurn, content, prompt });

      await wr?.execute(
        {
          path: "src/matmul.mjs",
          content: `${content}\n// turn-${workerTurn}-marker\n`,
        },
        { callId: `w-${workerTurn}`, signal: new AbortController().signal },
      );
      await submitWorkerTools(spec.tools, {
        goalId: "g1",
        summary: `applied turn ${workerTurn}`,
        prompt,
        instructions: spec.instructions,
        callIdPrefix: `a2-${workerTurn}`,
      });
      yield { type: "text_delta", delta: `applied turn ${workerTurn}` };
      yield { type: "turn_end", stopReason: "end_turn" };
    });

    const rt = await bootControlRuntime({
      dataDir: path.join(tmp, "data"),
      sql,
      bus,
      clock,
      harness,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      trialPollMs: 20,
    });

    try {
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_a2_rt",
        kind: "ollama",
        name: "Local Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      let attemptJobIdx = 0;
      await enrollMockRunner(rt, bus, auth, "cpu-a2-rt", async (mid, payload, port) => {
        if (payload.executionRole === "worker_preview" || payload.kind === "worker_preview") {
          await port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "ok",
            stepResults: (payload.steps ?? []).map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome: "ok" as const,
              exitCode: 0,
              durationMs: 5,
            })),
          });
          return;
        }
        if (!payload.attemptId) {
          // Baseline: build fails
          await port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "invalid",
            stepResults: [
              { id: "build", kind: "build", outcome: "invalid", exitCode: 1, durationMs: 5 },
            ],
          });
          return;
        }
        attemptJobIdx += 1;
        if (attemptJobIdx === 1) {
          // Attempt 1 advances frontier to build_ok_check_fail
          await port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "invalid",
            stepResults: [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 5 },
              { id: "check", kind: "check", outcome: "invalid", exitCode: 1, durationMs: 5 },
            ],
          });
          return;
        }
        if (attemptJobIdx === 2) {
          // Attempt 2 fails build -> becomes active wipHeadAttemptId (wipStreak = 1)
          // Before reporting result, enqueue a Teacher idea carrying stale baseAttemptId = frontierAttemptId!
          const curRun = rt.server.record.getState().runs[payload.runId];
          const frontierId = curRun?.frontierAttemptId;
          assert.ok(frontierId, "frontier must be set after attempt 1");
          await rt.server.record.dispatch({
            type: "idea.enqueued",
            runId: payload.runId,
            title: "Stale Teacher idea pinned to old frontier",
            priority: "urgent",
            payload: { mode: "goal", baseAttemptId: frontierId },
            provenance: { producerKind: "teacher", producerId: "teacher" },
          });
          await port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "invalid",
            stepResults: [
              { id: "build", kind: "build", outcome: "invalid", exitCode: 1, durationMs: 5 },
            ],
          });
          return;
        }
        if (attemptJobIdx === 3) {
          // Attempt 3 also fails build -> wipStreak = 2 (< goalWipRepairLimit=5)
          // Enqueue an explicit forceBase: true idea targeting frontierAttemptId for attempt 4!
          const curRun = rt.server.record.getState().runs[payload.runId];
          const frontierId = curRun?.frontierAttemptId;
          assert.ok(frontierId);
          await rt.server.record.dispatch({
            type: "idea.enqueued",
            runId: payload.runId,
            title: "Explicit forced branch off frontier",
            priority: "urgent",
            payload: { mode: "goal", baseAttemptId: frontierId, forceBase: true },
            provenance: { producerKind: "teacher", producerId: "teacher" },
          });
          await port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "invalid",
            stepResults: [
              { id: "build", kind: "build", outcome: "invalid", exitCode: 1, durationMs: 5 },
            ],
          });
          return;
        }
        // Attempt 4+ passes all goals to finish cleanly
        await port.publishJobResult({
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "ok",
          stepResults: [
            { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 5 },
            { id: "check", kind: "check", outcome: "ok", exitCode: 0, durationMs: 5 },
            { id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 5 },
          ],
        });
      });

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        {
          name: "a2-rt-wip",
          repoUrl: origin.bareRepoPath,
          yaml: [
            "name: a2-rt-wip",
            "mode: goal",
            "device: cpu",
            "editable_paths: [src/**]",
            "build: make",
            "check: make check",
            'goals: [{ id: g1, run: "./g1" }]',
            "git: { onChampion: none }",
          ].join("\n"),
        },
        auth,
      );

      const started = await rt.server.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          configOverrides: { goalWipRepairLimit: 5, teacherIntervalMs: 0 },
        },
        auth,
      );
      const runId = started.runId;

      await waitFor(
        () => rt.server.record.getState().runs[runId]?.status === "completed",
        15_000,
        "goal run completion after 4 attempts",
      );

      const attempts = Object.values(rt.server.record.getState().attempts).filter(
        (a) => a.runId === runId,
      );
      assert.ok(attempts.length >= 4, `expected >= 4 attempts, got ${attempts.length}`);
      const [a1, a2, a3, a4] = attempts;
      assert.ok(a1 && a2 && a3 && a4);

      // Attempt 3 claimed the stale Teacher idea, yet MUST continue cumulative WIP head a2 (NOT reset to a1)!
      assert.equal(
        a3.parentId,
        a2.attemptId,
        `Attempt 3 must continue WIP head ${a2.attemptId}, not stale frontier ${a1.attemptId}`,
      );
      const turn3 = seenTurnFileContents.find((t) => t.turn === 3);
      assert.ok(turn3);
      assert.ok(
        turn3.content.includes("// turn-1-marker") && turn3.content.includes("// turn-2-marker"),
        `Attempt 3 workspace must preserve cumulative WIP edits from turn 2:\n${turn3.content}`,
      );

      // Attempt 4 claimed the explicit forceBase: true idea targeting a1 -> MUST branch from a1 (NOT a3)!
      assert.equal(
        a4.parentId,
        a1.attemptId,
        `Attempt 4 with forceBase: true must branch from forced ${a1.attemptId}`,
      );
      const turn4 = seenTurnFileContents.find((t) => t.turn === 4);
      assert.ok(turn4);
      assert.ok(
        turn4.content.includes("// turn-1-marker") && !turn4.content.includes("// turn-2-marker"),
        `Attempt 4 workspace with forceBase: true must start cleanly from ${a1.attemptId}:\n${turn4.content}`,
      );
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("Goal Teacher prompt drives cumulative integration when 0 functional goals pass (including build-only goal met) and inspects active WIP head", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql, now: () => 5_000 });
      const goalYaml = [
        "name: goal-bringup",
        "mode: goal",
        "device: cpu",
        "editable_paths: [src/**]",
        "build: make",
        "goals:",
        "  - id: cuda-build",
        '    run: "make"',
        "  - id: e2e-infer",
        '    run: "./run_infer"',
        "  - id: accuracy",
        '    run: "./run_acc"',
        "git: { onChampion: none }",
      ].join("\n");

      const runId = "run-bringup-teacher";
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-bringup",
        mode: "goal",
        campaignYaml: goalYaml,
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      // Attempt 1 passes ONLY cuda-build (0 functional goals passing!)
      await record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-build-only",
        commitRef: "sha-build-only",
        summary: "build compiles",
      });
      await record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-build-only",
        verdict: {
          outcome: "fail",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["cuda-build"],
            goalChecks: [
              { goalId: "cuda-build", passed: true },
              { goalId: "e2e-infer", passed: false, detail: "missing runtime hook" },
              { goalId: "accuracy", passed: false, detail: "missing runtime hook" },
            ],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      });
      // Attempt 2 is active WIP head on lane-1
      await record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-wip-head",
        parentId: "att-build-only",
        commitRef: "sha-wip-head",
        summary: "wiring e2e runtime entrypoint",
      });
      await record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-wip-head",
        verdict: {
          outcome: "fail",
          details: { goalStage: "build_fail", buildPassed: false },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      });

      let seenInstructions = "";
      let seenPrompt = "";
      let diffAttemptId: string | undefined;
      const harness = makeScriptedHarness(async function* (spec, prompt) {
        seenInstructions = spec.instructions;
        seenPrompt = prompt;
        const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
        await submit?.execute(
          {
            summary: "Continue cumulative bring-up on WIP head",
            directives: [
              {
                kind: "focus",
                instruction: "Fix compile error in wip head and reach e2e-infer execution",
              },
            ],
          },
          { callId: "t-bringup", signal: new AbortController().signal },
        );
        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const runner = createAdvisorRunner({
        harness,
        resolveModel: async () => ({
          config: makeModelConfig("teacher-m"),
          provenance: { providerId: "prov-test", modelId: "teacher-m", harness: "stub" },
        }),
        dispatch: (ev) => record.dispatch(ev),
        now: () => 5_000,
        getCumulativeDiff: async (_run, att) => {
          diffAttemptId = att.attemptId;
          return "+wired entrypoint";
        },
      });

      await runner.runTeacherRound(
        {
          kind: "trigger_advisor",
          runId,
          role: "teacher",
          reason: "teacher_interval",
          deadlineAt: 60_000,
        },
        record.getState(),
      );

      assert.equal(
        diffAttemptId,
        "att-wip-head",
        "Teacher must inspect active wipHeadAttemptId rather than stale frontierAttemptId",
      );
      assert.match(seenInstructions, /cumulative/i);
      assert.match(seenInstructions, /first real execution error/i);
      assert.match(seenInstructions, /omit baseAttemptId/i);
      assert.doesNotMatch(
        seenInstructions,
        /Enqueue at least 1 novel idea/i,
        "0-functional-goal bring-up must NOT demand disconnected novel: true micro-tasks",
      );
      assert.doesNotMatch(seenPrompt, /enqueue at least 1 novel idea/i);
      assert.ok(
        seenPrompt.includes("wipHead=att-wip-head"),
        `prompt missing wipHead:\n${seenPrompt}`,
      );

      // Also verify isGoalZeroFunctionalPassing across empty-mask, build-only-with-functional, single-build-only, and functional-passing states
      const runBuildOnly = record.getState().runs[runId];
      assert.ok(runBuildOnly);
      assert.equal(isGoalZeroFunctionalPassing(runBuildOnly), true);
      assert.equal(
        isGoalZeroFunctionalPassing({
          ...runBuildOnly,
          frontierStage: "build_ok_check_fail",
          frontierMetMask: [],
          lanes: {},
        }),
        true,
      );
      assert.equal(
        isGoalZeroFunctionalPassing({
          ...runBuildOnly,
          campaignYaml: [
            "name: single-build",
            "mode: goal",
            "device: cpu",
            "editable_paths: [src/**]",
            'goals: [{ id: cuda-build, run: "make" }]',
            "git: { onChampion: none }",
          ].join("\n"),
        }),
        false,
      );

      // Contrast: once a functional goal (e2e-infer) passes, Teacher gets standard novel ideation again
      await record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-func-pass",
        commitRef: "sha-func-pass",
        summary: "e2e-infer passes",
      });
      await record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-func-pass",
        verdict: {
          outcome: "fail",
          details: {
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["cuda-build", "e2e-infer"],
          },
        },
        judgePlugin: "judge-goal",
        judgeVersion: "1.0.0",
      });

      await runner.runTeacherRound(
        {
          kind: "trigger_advisor",
          runId,
          role: "teacher",
          reason: "teacher_interval",
          deadlineAt: 60_000,
        },
        record.getState(),
      );
      assert.match(seenInstructions, /novel: true/i);
      assert.match(seenInstructions, /forceBase: true/i);
    } finally {
      await sql.end();
    }
  });

  test("A3 end-to-end: Teacher passes supersede prior teacher directives while keeping owner directives sticky, and prose-only passes do not wipe directives", async () => {
    const sql = await createTestPgSql();
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql, now: () => 10_000 });
      const runId = "run-a3-e2e";
      await record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-a3",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      await record.dispatch({
        type: "run.directive_added",
        runId,
        directive: {
          id: "dir_owner_keep",
          kind: "constraint",
          instruction: "Owner sticky instruction",
          sourceRole: "owner",
        },
        actor: { principalId: "owner-1", principalKind: "owner_session" },
      });

      let pass = 0;
      const prompts: string[] = [];
      const harness = makeScriptedHarness(async function* (spec, prompt) {
        pass += 1;
        prompts.push(prompt);
        const submit = spec.tools.find((t) => t.name === "submit_advisor_output");
        if (pass === 1) {
          await submit?.execute(
            {
              summary: "pass 1",
              directives: [
                { kind: "focus", instruction: "Pass 1 guidance alpha" },
                { kind: "avoid", instruction: "Pass 1 guidance beta" },
              ],
            },
            { callId: "p1", signal: new AbortController().signal },
          );
        } else if (pass === 2) {
          await submit?.execute(
            {
              summary: "pass 2",
              directives: [{ kind: "focus", instruction: "Pass 2 guidance gamma" }],
            },
            { callId: "p2", signal: new AbortController().signal },
          );
        } else if (pass === 3) {
          // Prose-only response without calling submit_advisor_output or JSON
          yield { type: "text_delta", delta: "Looks good, continuing without structured output." };
        } else if (pass === 4) {
          // Explicit empty directives array clears teacher directives
          await submit?.execute(
            { summary: "pass 4 clear", directives: [] },
            { callId: "p4", signal: new AbortController().signal },
          );
        }
        yield { type: "turn_end", stopReason: "end_turn" };
      });

      const runner = createAdvisorRunner({
        harness,
        resolveModel: async () => ({
          config: makeModelConfig("teacher-m"),
          provenance: { providerId: "prov-test", modelId: "teacher-m", harness: "stub" },
        }),
        dispatch: (ev) => record.dispatch(ev),
        now: () => 10_000 + pass * 1_000,
      });

      const runPass = async () => {
        const out = await runner.onAdvisor(
          {
            kind: "trigger_advisor",
            runId,
            role: "teacher",
            reason: "teacher_interval",
            deadlineAt: 60_000,
          },
          record.getState(),
        );
        assert.ok(out);
        await record.dispatch({
          type: "advisor.completed",
          runId,
          role: "teacher",
          ...out,
        });
      };

      // Pass 1 -> owner + 2 teacher directives
      await runPass();
      assert.deepEqual(
        record.getState().runs[runId]?.activeDirectives.map((d) => d.instruction),
        ["Owner sticky instruction", "Pass 1 guidance alpha", "Pass 1 guidance beta"],
      );

      // Pass 2 -> owner + ONLY Pass 2 teacher directive (Pass 1 superseded!)
      await runPass();
      assert.deepEqual(
        record.getState().runs[runId]?.activeDirectives.map((d) => d.instruction),
        ["Owner sticky instruction", "Pass 2 guidance gamma"],
      );
      assert.match(prompts[1] ?? "", /source=owner/);
      assert.match(prompts[1] ?? "", /source=teacher/);

      // Pass 3 (prose-only) -> keeps Pass 2 directive intact (does not wipe on unstructured output)
      await runPass();
      assert.deepEqual(
        record.getState().runs[runId]?.activeDirectives.map((d) => d.instruction),
        ["Owner sticky instruction", "Pass 2 guidance gamma"],
      );

      // Pass 4 (explicit directives: []) -> clears teacher directives, keeps owner directive sticky
      await runPass();
      assert.deepEqual(
        record.getState().runs[runId]?.activeDirectives.map((d) => d.instruction),
        ["Owner sticky instruction"],
      );
    } finally {
      await sql.end();
    }
  });
});
