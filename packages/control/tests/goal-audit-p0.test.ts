import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { isThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  buildRunDetailProgress,
  buildWorkerPrompts,
  commitTrialChanges,
  createCampaignEngine,
  createControlServer,
  createMatmulSampleBareRepo,
  createWallToolsPlugin,
  createWorktreeManager,
  registerDefaultJudge,
  resolveRunBareRepoPath,
  runAttemptRefName,
  runFrontierRefName,
  summarizeRunForList,
} from "../src/index.ts";
import type { Clock } from "../src/lib/task-scope.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const execFileAsync = promisify(execFile);

const AA_BLOCKS = [
  { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
  { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
  { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
];

const CLEAN_ADVISOR_JSON = JSON.stringify({
  finding: { kind: "clean", severity: "low", summary: "Audit clean" },
  directives: [],
});

const GOAL_CFG = (machineId?: string): M.RunConfig => ({
  mode: "goal",
  live: false,
  gitPolicy: { onChampion: "none" },
  ...(machineId ? { resources: { machines: [{ machineId, deviceIds: ["cpu-0"] }] } } : {}),
});

const OWNER_AUTH = (nowMs = Date.now()) => ({
  principalId: "owner-p0",
  grant: createGrantFromProfile({
    id: "gr-p0-owner",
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
  credentials: async () => ({ apiKey: "mock-test-key" }),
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

function createFakeClock(startMs = 1_750_000_000_000): Clock & { advance(ms: number): void } {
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

function gitBare(mirrorDir: string, ...args: string[]) {
  return execFileAsync("git", ["--git-dir", mirrorDir, ...args], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}

async function refExists(mirrorDir: string, refName: string): Promise<boolean> {
  try {
    const out = await gitBare(mirrorDir, "rev-parse", "--verify", refName);
    return Boolean(out.stdout.trim());
  } catch {
    return false;
  }
}

async function objectExists(mirrorDir: string, sha: string): Promise<boolean> {
  try {
    await gitBare(mirrorDir, "cat-file", "-e", `${sha}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

function makeSimpleHarness(
  onTurn: (
    spec: Parameters<HarnessPlugin["openSession"]>[0],
    prompt: string,
    instructions: string,
  ) => Promise<string | undefined> | string | undefined,
): HarnessPlugin {
  return {
    id: "mock-p0-harness",
    name: "mock-p0-harness",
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
        async *runTurn(prompt, turnOpts): AsyncIterable<HarnessEvent> {
          if (turnOpts?.signal?.aborted) {
            yield { type: "turn_end", stopReason: "cancelled" };
            return;
          }
          const out = await onTurn(spec, prompt, spec.instructions);
          if (out) yield { type: "text_delta", delta: out };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "st-p0", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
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

describe("goal-audit-20261206 P0 (packages/control)", () => {
  test("1. GOAL-07: pinned attempt & frontier refs survive git gc --prune=now and ensureBareMirror, and runs.close cleans non-promoted refs", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p0-refs-"));
    try {
      const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-p0");
      const wtMgr = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
      });
      const { mirrorDir } = await wtMgr.ensureBareMirror("repo-p0", origin.bareRepoPath);

      // Commit attempt 1 (non-promoted) and attempt 2 (promoted, branched from attempt 1)
      const wt1 = await wtMgr.createTrialWorktree({ repoId: "repo-p0", trialId: "att-1" });
      await fs.writeFile(path.join(wt1.worktreeDir, "src/matmul.mjs"), "// attempt 1\n", "utf8");
      const c1 = await commitTrialChanges(wt1.worktreeDir, {
        editablePaths: ["src/**"],
        message: "Attempt 1",
      });
      const ref1 = await wtMgr.pinAttemptRef("repo-p0", "run-gc", "att-1", c1.commitRef);
      const frontierRef = await wtMgr.pinFrontierRef("repo-p0", "run-gc", "lane-1", c1.commitRef);
      await wt1.destroy();

      const wt2 = await wtMgr.createTrialWorktree({
        repoId: "repo-p0",
        trialId: "att-2",
        ref: c1.commitRef,
      });
      await fs.writeFile(path.join(wt2.worktreeDir, "src/matmul.mjs"), "// attempt 2\n", "utf8");
      const c2 = await commitTrialChanges(wt2.worktreeDir, {
        editablePaths: ["src/**"],
        message: "Attempt 2",
      });
      const ref2 = await wtMgr.pinAttemptRef("repo-p0", "run-gc", "att-2", c2.commitRef);
      await wtMgr.pinFrontierRef("repo-p0", "run-gc", "lane-1", c2.commitRef);
      await wt2.destroy();

      // Aggressive gc + mirror refresh must NOT prune refs/thermite/runs/*
      await gitBare(mirrorDir, "gc", "--prune=now");
      await wtMgr.ensureBareMirror("repo-p0", origin.bareRepoPath);
      await gitBare(mirrorDir, "gc", "--prune=now");

      assert.equal(ref1, runAttemptRefName("run-gc", "att-1"));
      assert.equal(ref2, runAttemptRefName("run-gc", "att-2"));
      assert.equal(frontierRef, runFrontierRefName("run-gc", "lane-1"));
      assert.equal(await refExists(mirrorDir, ref1), true);
      assert.equal(await refExists(mirrorDir, ref2), true);
      assert.equal(await refExists(mirrorDir, frontierRef), true);
      assert.equal(await objectExists(mirrorDir, c1.commitRef), true);
      assert.equal(await objectExists(mirrorDir, c2.commitRef), true);

      // Verify diffStat works across pinned refs
      const stat = await wtMgr.diffStat("repo-p0", wt1.baseCommit, c2.commitRef);
      assert.ok(
        stat?.includes("src/matmul.mjs"),
        `expected diffstat to mention src/matmul.mjs: ${stat}`,
      );

      // Cleanup preserving promoted att-2 deletes att-1 and frontier ref, keeps att-2
      const deleted = await wtMgr.cleanupRunRefs("repo-p0", "run-gc", {
        preserveAttemptIds: ["att-2"],
        preserveCommitRefs: [c2.commitRef],
      });
      assert.equal(deleted, 2);
      assert.equal(await refExists(mirrorDir, ref1), false);
      assert.equal(await refExists(mirrorDir, frontierRef), false);
      assert.equal(await refExists(mirrorDir, ref2), true);

      // Verify runs.close in bootControlRuntime invokes non-blocking cleanupRunRefs on dataDir/repos
      const dataDir = path.join(tmp, "data");
      const sql = await createTestPgSql();
      const bus = createTestBus();
      const clock = createFakeClock();
      const auth = OWNER_AUTH(clock.now());
      const rt = await bootControlRuntime({
        dataDir,
        sql,
        bus,
        clock,
        harness: makeSimpleHarness(() => CLEAN_ADVISOR_JSON),
        port: 0,
        host: "127.0.0.1",
        noAuthLoopback: true,
        autoResumeRuns: false,
      });
      try {
        const cmp = await rt.server.door.execute(
          "campaigns.create",
          {
            name: "gc-close",
            repoUrl: origin.bareRepoPath,
            yaml: [
              "name: gc-close",
              "mode: hill_climb",
              "device: cpu",
              "editable_paths: [src/**]",
              'run: "node bench.mjs"',
              "score: { metric: time_s, direction: min }",
              "git: { onChampion: none }",
            ].join("\n"),
          },
          auth,
        );
        const created = await rt.server.door.execute(
          "runs.start",
          { campaignId: cmp.campaignId },
          auth,
        );
        const runId = created.runId;
        const repoId = rt.server.record.getState().runs[runId]?.repoId;
        assert.ok(repoId, "run must have pinned repoId");

        const runtimeWorktrees = createWorktreeManager({
          mirrorsDir: path.join(dataDir, "repos"),
          worktreesDir: path.join(dataDir, "worktrees"),
        });
        const { mirrorDir: rtMirror } = await runtimeWorktrees.ensureBareMirror(
          repoId,
          origin.bareRepoPath,
        );
        const headSha = await runtimeWorktrees.resolveCommitSha(repoId, "HEAD");
        assert.ok(headSha);

        // Pin two attempts under this run; mark one promoted (hill_climb stays non-terminal) and one loser
        await rt.server.record.dispatch({
          type: "attempt.submitted",
          runId,
          laneId: "lane-1",
          attemptId: "att-loser",
          commitRef: headSha,
          summary: "loser",
        });
        await rt.server.record.dispatch({
          type: "attempt.submitted",
          runId,
          laneId: "lane-1",
          attemptId: "att-champ",
          commitRef: headSha,
          summary: "champ",
        });
        await rt.server.record.dispatch({
          type: "attempt.judged",
          runId,
          attemptId: "att-champ",
          verdict: { outcome: "improve", summary: "ok" },
          judgePlugin: "builtin",
          judgeVersion: "1.0.0",
        });
        await rt.server.record.dispatch({
          type: "attempt.promoted",
          runId,
          attemptId: "att-champ",
          commitRef: headSha,
          metricDelta: -10,
          actor: { principalId: "owner-p0", principalKind: "owner_session" },
        });
        const loserRef = await runtimeWorktrees.pinAttemptRef(repoId, runId, "att-loser", headSha);
        const champRef = await runtimeWorktrees.pinAttemptRef(repoId, runId, "att-champ", headSha);
        const laneFrontRef = await runtimeWorktrees.pinFrontierRef(
          repoId,
          runId,
          "lane-1",
          headSha,
        );

        await rt.server.door.execute("runs.close", { runId }, auth);
        await waitFor(
          () => rt.server.record.getState().runs[runId]?.status === "closed",
          3_000,
          "run closed",
        );
        let cleaned = false;
        const dl = Date.now() + 5_000;
        while (Date.now() < dl) {
          if (
            !(await refExists(rtMirror, loserRef)) &&
            !(await refExists(rtMirror, laneFrontRef))
          ) {
            cleaned = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(cleaned, true, "runs.close must clean up non-promoted & frontier refs");
        assert.equal(await refExists(rtMirror, champRef), true, "promoted ref must be preserved");
      } finally {
        await rt.close();
        await sql.end();
      }
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("2. GOAL-01 & GOAL-15: tracked Goal baseline (crash_infra honesty, clock.now, seeded frontier), cumulative frontier base selection & multi-lane promotion guard", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p0-baseline-"));
    const dataDir = path.join(tmp, "data");
    const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "goal-p0-e2e");
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const clock = createFakeClock(1_760_000_000_000);
    const auth = OWNER_AUTH(clock.now());

    const capturedPrompts: string[] = [];
    let workerTurns = 0;

    const harness = makeSimpleHarness(async (spec, prompt) => {
      if (spec.role !== "worker") return CLEAN_ADVISOR_JSON;
      workerTurns += 1;
      capturedPrompts.push(prompt);
      const wr = spec.tools.find((t) => t.name === "write_file");
      const rd = spec.tools.find((t) => t.name === "read_file");
      assert.ok(wr && rd, "worker should have read_file and write_file");
      const existing = await rd.execute(
        { path: "src/matmul.mjs" },
        { callId: `r-${workerTurns}`, signal: new AbortController().signal },
      );
      const prevText =
        typeof existing === "string"
          ? existing
          : typeof existing === "object" && existing && "content" in existing
            ? String((existing as { content?: string }).content ?? "")
            : "";
      if (workerTurns === 2) {
        assert.ok(
          prevText.includes("STEP1_FRONTIER_MARKER"),
          `Attempt 2 worktree must branch from Attempt 1 frontier commit; got:\n${prevText.slice(0, 300)}`,
        );
      }
      const marker = workerTurns === 1 ? "STEP1_FRONTIER_MARKER" : "STEP2_WIN_MARKER";
      await wr.execute(
        {
          path: "src/matmul.mjs",
          content: `${prevText}\n// ${marker}\n`,
        },
        { callId: `w-${workerTurns}`, signal: new AbortController().signal },
      );
      await submitWorkerTools(spec.tools, {
        summary: `Applied ${marker}`,
        prompt,
        instructions: spec.instructions,
        callIdPrefix: `p0-t2-${workerTurns}`,
      });
      return `Applied ${marker}`;
    });

    const rt = await bootControlRuntime({
      dataDir,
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
        id: "prv_p0_base",
        kind: "ollama",
        name: "Local Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      let baselineCalls = 0;
      let experimentCalls = 0;
      await enrollMockRunner(rt, bus, auth, "cpu-goal-p0", async (mid, payload, port) => {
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
          baselineCalls += 1;
          if (baselineCalls === 1) {
            await port.publishJobResult({
              jobId: payload.jobId,
              runId: payload.runId,
              machineId: mid,
              outcome: "crash_infra",
              error: "Container runtime socket unavailable",
            });
            return;
          }
          await port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "ok",
            stepResults: [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 12 },
              { id: "check", kind: "check", outcome: "ok", exitCode: 0, durationMs: 15 },
              { id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 10 },
              {
                id: "g2",
                kind: "goal",
                outcome: "invalid",
                exitCode: 1,
                durationMs: 20,
                error: "line1: assertion failed\nline2: expected 42 got 7",
              },
            ],
          });
          return;
        }
        experimentCalls += 1;
        if (experimentCalls === 1) {
          await port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "ok",
            stepResults: [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 10 },
              { id: "check", kind: "check", outcome: "ok", exitCode: 0, durationMs: 10 },
              { id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 10 },
              { id: "g2", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 10 },
              {
                id: "g3",
                kind: "goal",
                outcome: "invalid",
                exitCode: 2,
                durationMs: 15,
                error: "src/matmul.mjs:14:9 error: missing SIMD kernel\n  note: g3 failed",
              },
            ],
          });
          return;
        }
        await port.publishJobResult({
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "ok",
          stepResults: [
            { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 10 },
            { id: "check", kind: "check", outcome: "ok", exitCode: 0, durationMs: 10 },
            { id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 10 },
            { id: "g2", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 10 },
            { id: "g3", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 10 },
          ],
        });
      });

      const goalYaml = [
        "name: goal-p0-e2e",
        "mode: goal",
        "device: cpu",
        "editable_paths: [src/**]",
        "build: make",
        "check: ctest",
        "goals:",
        '  - { id: g1, run: "./g1" }',
        '  - { id: g2, run: "./g2" }',
        '  - { id: g3, run: "./g3" }',
        "git: { onChampion: none }",
      ].join("\n");
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "goal-p0-e2e", repoUrl: origin.bareRepoPath, yaml: goalYaml },
        auth,
      );

      // Start run -> baseline #1 crashes with crash_infra -> must pause run with failed baseline & 0 worker turns!
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      );
      const runId = started.runId;
      await waitFor(
        () => {
          const r = rt.server.record.getState().runs[runId];
          return r?.epochBaseline?.status === "failed" && r.status === "paused";
        },
        8_000,
        "failed baseline recorded and run paused",
      );
      const stAfterFail = rt.server.record.getState();
      const runFail = stAfterFail.runs[runId];
      assert.ok(runFail);
      assert.equal(runFail.epochBaseline?.status, "failed");
      assert.equal(workerTurns, 0, "crash_infra baseline must NOT spend worker turns");
      assert.equal(
        runFail.epochBaseline?.measuredAt,
        clock.now(),
        "baseline measuredAt must come from clock.now(), not Date.now()",
      );
      const baselineJobs = Object.values(stAfterFail.jobs).filter(
        (j) => j.runId === runId && !j.attemptId,
      );
      assert.ok(baselineJobs.length >= 1, "Goal baseline job must be tracked in state.jobs");
      assert.equal(baselineJobs[0]?.outcome, "crash_infra");

      // Resume run -> baseline #2 measures g1 passed, seeds frontier, then Attempt 1 (g1+g2) -> Attempt 2 (all 3, promoted!)
      clock.advance(5_000);
      await rt.server.door.execute("runs.resume", { runId }, auth);
      await waitFor(
        () => rt.server.record.getState().runs[runId]?.championAttemptId !== undefined,
        10_000,
        "goal champion promoted",
      );

      const stDone = rt.server.record.getState();
      const runDone = stDone.runs[runId];
      assert.ok(runDone);
      assert.equal(runDone.epochBaseline?.status, "measured");
      assert.equal(runDone.epochBaseline?.stage, "check_ok_partial_goals");
      assert.deepEqual(runDone.epochBaseline?.passedGoalIds, ["g1"]);

      // Verify runs.get_campaign surfaces epochBaseline.stage & passedGoalIds
      const campOut = await rt.server.door.execute("runs.get_campaign", { runId }, auth);
      assert.equal(campOut.epochBaseline?.stage, "check_ok_partial_goals");
      assert.deepEqual(campOut.epochBaseline?.passedGoalIds, ["g1"]);

      // Verify cumulative chaining: att2.parentId === att1.attemptId && att2.baseCommitRef === att1.commitRef
      const atts = Object.values(stDone.attempts).filter((a) => a.runId === runId);
      assert.equal(
        atts.length,
        2,
        `expected 2 attempts, got ${JSON.stringify(atts.map((a) => ({ id: a.attemptId, lane: a.laneId, status: a.status, parent: a.parentId, verdict: a.verdict?.outcome })))}`,
      );
      const [att1, att2] = atts;
      assert.ok(att1 && att2);
      assert.ok(att1.baseCommitRef && att1.changedFiles?.includes("src/matmul.mjs"));
      assert.equal(att2.parentId, att1.attemptId);
      assert.equal(att2.baseCommitRef, att1.commitRef);
      assert.deepEqual(att2.changedFiles, ["src/matmul.mjs"]);

      // Verify Attempt 2 prompt included frontier status, cumulative diffstat, and Attempt 1's multi-line error block!
      assert.equal(capturedPrompts.length, 2);
      const p2 = capturedPrompts[1] ?? "";
      assert.ok(
        p2.includes(`frontierAttemptId=${att1.attemptId}`),
        `Prompt 2 missing frontierAttemptId: ${p2}`,
      );
      assert.ok(p2.includes("frontierMetMask=[g1, g2]"), `Prompt 2 missing frontierMetMask: ${p2}`);
      assert.ok(
        p2.includes("Cumulative diffstat vs epoch base"),
        `Prompt 2 missing cumulative diffstat: ${p2}`,
      );
      assert.ok(p2.includes("goal:g3=invalid (exit 2)"), `Prompt 2 missing step matrix: ${p2}`);
      assert.ok(
        p2.includes("src/matmul.mjs:14:9 error: missing SIMD kernel"),
        `Prompt 2 missing multi-line error block: ${p2}`,
      );

      // Verify pinned frontier & attempt refs exist in per-run bare repo (dataDir/repos/runs/<runId>.git)
      const rtMirror = resolveRunBareRepoPath(path.join(dataDir, "repos"), runId);
      assert.equal(
        await refExists(rtMirror, runFrontierRefName(runId, att1.laneId)),
        true,
        "frontier ref must be pinned in bare mirror",
      );
      assert.equal(
        await refExists(rtMirror, runAttemptRefName(runId, att1.attemptId)),
        true,
        "attempt 1 ref must be pinned in bare mirror",
      );

      // Multi-lane Goal double-promotion guard: competing lane pass cannot replace existing championAttemptId
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-2",
        attemptId: "att-competing",
        commitRef: att2.commitRef,
        summary: "competing lane",
      });
      await rt.server.record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-competing",
        verdict: { outcome: "pass", summary: "passed later" },
        judgePlugin: "builtin",
        judgeVersion: "1.0.0",
      });
      assert.equal(
        rt.server.record.getState().runs[runId]?.championAttemptId,
        att2.attemptId,
        "existing Goal championAttemptId must not be overwritten by a competing lane",
      );
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("3. GOAL-10: shared evaluateGoalSteps in executeRejudgeJob preserves goalChecks, per-step metrics, per-goal review scoping, and reviewStatus='skipped'", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p0-rejudge-"));
    const snapshotDir = path.join(tmp, "snapshot");
    const scratchRoot = path.join(tmp, "scratch");
    await fs.mkdir(snapshotDir, { recursive: true });
    await fs.mkdir(scratchRoot, { recursive: true });
    const sql = await createTestPgSql();
    const pluginHost = makePluginHost();
    await registerDefaultJudge(pluginHost, { aaBlocks: AA_BLOCKS });
    const srv = await createControlServer({
      sql,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
      });

      const runId = "run-rejudge-p0";
      const machineId = "mach-rj";
      const actor = { principalId: "owner-p0", principalKind: "owner_session" as const };
      await srv.record.dispatch({
        type: "machine.enrolled",
        machineId,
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
      await srv.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await srv.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: "a".repeat(64),
      });
      await srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-rj",
        mode: "goal",
        config: GOAL_CFG(machineId),
        actor,
      });
      await srv.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-rj-1",
        commitRef: "1111111111111111111111111111111111111111",
        summary: "candidate",
      });

      const goals = [
        { id: "speed", run: "./bench", metric: "tok_s", op: ">=" as const, value: 120 },
        { id: "docs", run: "./check-docs", review: true },
      ];

      // Case A: deterministic check fails (tok_s=95 < 120) -> reviewer MUST NOT run, reviewStatus='skipped', per-step metric preserved!
      let reviewerCallsA = 0;
      let stepSpecsSeen: readonly M.JobStepSpec[] = [];
      const engineA = createCampaignEngine({
        record: srv.record,
        pluginHost,
        harness: makeSimpleHarness(() => "ok"),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        onAdvisor: async (ef) => {
          if (ef.role === "reviewer") reviewerCallsA += 1;
          return { finding: { kind: "clean", severity: "low", summary: "ok" } };
        },
        runJob: async (_job, ctx) => {
          stepSpecsSeen = ctx.steps ?? [];
          return {
            outcome: "ok",
            stepResults: [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 5 },
              { id: "check", kind: "check", outcome: "ok", exitCode: 0, durationMs: 5 },
              {
                id: "speed",
                kind: "goal",
                outcome: "ok",
                exitCode: 0,
                durationMs: 10,
                metrics: { primary: 95, extra: { tok_s: 95 } },
              },
              {
                id: "docs",
                kind: "goal",
                outcome: "ok",
                exitCode: 0,
                durationMs: 5,
                metrics: { primary: 1 },
              },
            ],
          };
        },
      });

      const jobA: M.JobSpec = {
        jobId: "job-rj-a",
        runId,
        laneId: "lane-1",
        attemptId: "att-rj-1",
        deviceIds: ["cpu-0"],
        kind: "experiment",
        rejudgeOf: "att-rj-1",
        deadlineAt: Date.now() + 60_000,
      };
      await srv.record.dispatch({ type: "job.dispatched", machineId, ...jobA });
      const resA = await engineA.executeRejudgeJob({
        job: jobA,
        machineId,
        runId,
        attemptId: "att-rj-1",
        reason: "p0_test_fail",
        build: "make",
        check: "ctest",
        goals,
        snapshotDir,
      });

      assert.equal(
        stepSpecsSeen.map((s) => `${s.kind}:${s.id}`).join(","),
        "build:build,check:check,goal:speed,goal:docs",
      );
      assert.equal(reviewerCallsA, 0, "reviewer must NOT run when deterministic goal fails");
      assert.equal(resA.verdict.outcome, "fail");
      const detA = resA.verdict.details as Record<string, unknown>;
      assert.equal(detA.reviewStatus, "skipped");
      assert.deepEqual(detA.reviewGoalIds, ["docs"]);
      const checksA = detA.goalChecks as { goalId: string; passed: boolean; actual?: number }[];
      assert.equal(checksA.length, 2);
      assert.equal(checksA[0]?.goalId, "speed");
      assert.equal(checksA[0]?.passed, false);
      assert.equal(checksA[0]?.actual, 95);
      assert.equal(checksA[1]?.goalId, "docs");
      assert.equal(checksA[1]?.passed, true);

      // Case B: deterministic checks pass (tok_s=135 >= 120) -> reviewer runs and produces verdict pass!
      let reviewerCallsB = 0;
      const engineB = createCampaignEngine({
        record: srv.record,
        pluginHost,
        harness: makeSimpleHarness(() => "ok"),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        onAdvisor: async (ef) => {
          if (ef.role === "reviewer") reviewerCallsB += 1;
          return { finding: { kind: "clean", severity: "low", summary: "Docs look great" } };
        },
        runJob: async () => ({
          outcome: "ok",
          stepResults: [
            { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 5 },
            { id: "check", kind: "check", outcome: "ok", exitCode: 0, durationMs: 5 },
            {
              id: "speed",
              kind: "goal",
              outcome: "ok",
              exitCode: 0,
              durationMs: 10,
              metrics: { extra: { tok_s: 135 } },
            },
            { id: "docs", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 5 },
          ],
        }),
      });
      const jobB: M.JobSpec = {
        jobId: "job-rj-b",
        runId,
        laneId: "lane-1",
        attemptId: "att-rj-1",
        deviceIds: ["cpu-0"],
        kind: "experiment",
        rejudgeOf: "att-rj-1",
        deadlineAt: Date.now() + 60_000,
      };
      await srv.record.dispatch({ type: "job.dispatched", machineId, ...jobB });
      const resB = await engineB.executeRejudgeJob({
        job: jobB,
        machineId,
        runId,
        attemptId: "att-rj-1",
        reason: "p0_test_pass",
        build: "make",
        check: "ctest",
        goals,
        snapshotDir,
      });
      assert.equal(reviewerCallsB, 1, "reviewer must run when deterministic checks pass");
      assert.equal(resB.verdict.outcome, "pass");
      const detB = resB.verdict.details as Record<string, unknown>;
      assert.equal(detB.reviewStatus, "passed");
      assert.deepEqual(detB.reviewGoalIds, ["docs"]);
    } finally {
      await srv.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("4. GOAL-04: manifest.limits.timeoutMs is honored in execJob deadlineAt", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p0-timeout-"));
    const snapshotDir = path.join(tmp, "snapshot");
    const scratchRoot = path.join(tmp, "scratch");
    await fs.mkdir(snapshotDir, { recursive: true });
    await fs.mkdir(scratchRoot, { recursive: true });
    const sql = await createTestPgSql();
    const pluginHost = makePluginHost();
    await registerDefaultJudge(pluginHost, { aaBlocks: AA_BLOCKS });
    const srv = await createControlServer({
      sql,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-to");
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
      });
      await worktrees.ensureBareMirror("repo-to", origin.bareRepoPath);

      const fixedNow = 1_765_000_000_000;
      const runId = "run-timeout-p0";
      const machineId = "mach-to";
      const actor = { principalId: "owner-p0", principalKind: "owner_session" as const };
      await srv.record.dispatch({
        type: "machine.enrolled",
        machineId,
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
      await srv.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await srv.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: "b".repeat(64),
      });
      await srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-to",
        mode: "goal",
        campaignYaml: [
          "name: slow-build",
          "mode: goal",
          "device: cpu",
          "editable_paths: [src/**]",
          "limits: { timeoutMs: 1234000 }",
          'goals: [{ id: g1, run: "true" }]',
          "git: { onChampion: none }",
        ].join("\n"),
        config: GOAL_CFG(machineId),
        actor,
      });

      const seenDeadlines: number[] = [];
      const engine = createCampaignEngine({
        record: srv.record,
        pluginHost,
        harness: makeSimpleHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: "// timeout test\n" },
            { callId: "w-to", signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g1",
            summary: "timeout test",
            callIdPrefix: "p0-to",
          });
          return "edited";
        }),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        now: () => fixedNow,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async (job) => {
          const jState = srv.record.getState().jobs[job.jobId];
          if (jState) seenDeadlines.push(jState.deadlineAt);
          return {
            outcome: "ok",
            stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 5 }],
          };
        },
      });

      await engine.runGoalAttempt({
        runId,
        attemptId: "att-to-1",
        laneId: "lane-1",
        repoId: "repo-to",
        editablePaths: ["src/**"],
        instructions: "edit",
        prompt: "edit",
        machineId,
        deviceIds: ["cpu-0"],
        snapshotDir,
        goals: [{ id: "g1", run: "true" }],
      });
      assert.equal(seenDeadlines.length, 2);
      assert.deepEqual(
        seenDeadlines,
        [fixedNow + 1_234_000, fixedNow + 1_234_000],
        "execJob (judge + clean-room confirmation) must honor manifest.limits.timeoutMs from run.campaignYaml",
      );
    } finally {
      await srv.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("5. GOAL-08: pre-dispatch, pre-run, and pre-reviewer failures dispatch attempt.aborted (zero stuck 'submitted' attempts)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p0-abort-"));
    const snapshotDir = path.join(tmp, "snapshot");
    const scratchRoot = path.join(tmp, "scratch");
    await fs.mkdir(snapshotDir, { recursive: true });
    await fs.mkdir(scratchRoot, { recursive: true });
    const sql = await createTestPgSql();
    const pluginHost = makePluginHost();
    await registerDefaultJudge(pluginHost, { aaBlocks: AA_BLOCKS });
    const srv = await createControlServer({
      sql,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-ab");
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
      });
      await worktrees.ensureBareMirror("repo-ab", origin.bareRepoPath);

      const runId = "run-abort-p0";
      const machineId = "mach-ab";
      const actor = { principalId: "owner-p0", principalKind: "owner_session" as const };
      await srv.record.dispatch({
        type: "machine.enrolled",
        machineId,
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
      await srv.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await srv.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: "c".repeat(64),
      });
      await srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-ab",
        mode: "goal",
        config: GOAL_CFG(machineId),
        actor,
      });

      // Scenario A: run pauses DURING worker turn (before job dispatch) -> pre-run abort dispatches attempt.aborted
      const enginePreRun = createCampaignEngine({
        record: srv.record,
        pluginHost,
        harness: makeSimpleHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: "// pre-run pause\n" },
            { callId: "w-ab1", signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g1",
            summary: "edited before pause",
            callIdPrefix: "p0-ab1",
          });
          await srv.record.dispatch({
            type: "run.status_changed",
            runId,
            status: "paused",
            reason: "user_pause",
            actor,
          });
          return "edited before pause";
        }),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async () => {
          throw new Error("runJob must not be invoked after pre-run pause");
        },
      });
      await enginePreRun.runGoalAttempt({
        runId,
        attemptId: "att-ab-prerun",
        laneId: "lane-1",
        repoId: "repo-ab",
        editablePaths: ["src/**"],
        instructions: "edit",
        prompt: "edit",
        machineId,
        deviceIds: ["cpu-0"],
        snapshotDir,
        goals: [{ id: "g1", run: "true" }],
      });
      assert.equal(srv.record.getState().attempts["att-ab-prerun"]?.status, "aborted");
      assert.ok(srv.record.getState().attempts["att-ab-prerun"]?.abortedReason);

      // Resume run for Scenario B: job throws mid-run -> catch path dispatches attempt.aborted
      await srv.record.dispatch({
        type: "run.status_changed",
        runId,
        status: "running",
        reason: "resume_for_throw",
        actor,
      });
      const engineThrow = createCampaignEngine({
        record: srv.record,
        pluginHost,
        harness: makeSimpleHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: "// runner throw\n" },
            { callId: "w-ab2", signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g1",
            summary: "edited before throw",
            callIdPrefix: "p0-ab2",
          });
          return "edited before throw";
        }),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async () => {
          throw new Error("Simulated transport drop");
        },
      });
      await assert.rejects(
        () =>
          engineThrow.runGoalAttempt({
            runId,
            attemptId: "att-ab-throw",
            laneId: "lane-1",
            repoId: "repo-ab",
            editablePaths: ["src/**"],
            instructions: "edit",
            prompt: "edit",
            machineId,
            deviceIds: ["cpu-0"],
            snapshotDir,
            goals: [{ id: "g1", run: "true" }],
          }),
        /Simulated transport drop/,
      );
      assert.equal(srv.record.getState().attempts["att-ab-throw"]?.status, "aborted");
      assert.match(
        srv.record.getState().attempts["att-ab-throw"]?.abortedReason ?? "",
        /Simulated transport drop/,
      );

      // Scenario C: run pauses after deterministic goal passes, right before reviewer -> pre-reviewer abort!
      let reviewerCalled = false;
      const enginePreRev = createCampaignEngine({
        record: srv.record,
        pluginHost,
        harness: makeSimpleHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: "// pre-reviewer pause\n" },
            { callId: "w-ab3", signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g1",
            summary: "edited",
            callIdPrefix: "p0-ab3",
          });
          return "edited";
        }),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        onAdvisor: async () => {
          reviewerCalled = true;
          return { finding: { kind: "clean", severity: "low", summary: "ok" } };
        },
        runJob: async () => {
          await srv.record.dispatch({
            type: "run.status_changed",
            runId,
            status: "paused",
            reason: "stop_before_review",
            actor,
          });
          return {
            outcome: "ok",
            stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 5 }],
          };
        },
      });
      await enginePreRev.runGoalAttempt({
        runId,
        attemptId: "att-ab-prerev",
        laneId: "lane-1",
        repoId: "repo-ab",
        editablePaths: ["src/**"],
        instructions: "edit",
        prompt: "edit",
        machineId,
        deviceIds: ["cpu-0"],
        snapshotDir,
        goals: [{ id: "g1", run: "true", review: true }],
      });
      assert.equal(reviewerCalled, false);
      assert.equal(srv.record.getState().attempts["att-ab-prerev"]?.status, "aborted");

      // Scenario D: machine degrades right after worker turn -> execJob dispatch rejected -> attempt.aborted!
      await srv.record.dispatch({
        type: "run.status_changed",
        runId,
        status: "running",
        reason: "resume_for_degraded",
        actor,
      });
      const engineDegraded = createCampaignEngine({
        record: srv.record,
        pluginHost,
        harness: makeSimpleHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: "// degraded machine\n" },
            { callId: "w-ab4", signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g1",
            summary: "edited before machine offline",
            callIdPrefix: "p0-ab4",
          });
          await srv.record.dispatch({
            type: "machine.status_changed",
            machineId,
            status: "offline",
          });
          return "edited before machine offline";
        }),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async () => {
          throw new Error("runJob must not run when machine is offline");
        },
      });
      await engineDegraded.runGoalAttempt({
        runId,
        attemptId: "att-ab-offline",
        laneId: "lane-1",
        repoId: "repo-ab",
        editablePaths: ["src/**"],
        instructions: "edit",
        prompt: "edit",
        machineId,
        deviceIds: ["cpu-0"],
        snapshotDir,
        goals: [{ id: "g1", run: "true" }],
      });
      assert.equal(srv.record.getState().attempts["att-ab-offline"]?.status, "aborted");
      assert.match(
        srv.record.getState().attempts["att-ab-offline"]?.abortedReason ?? "",
        /ineligible/i,
      );
    } finally {
      await srv.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("6. GOAL-12: fail-closed auditor try/catch & no-provider early return, pendingAudits hold guard, and promotions.approve status check", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p0-audit-"));
    const dataDir = path.join(tmp, "data");
    const origin = await createMatmulSampleBareRepo(
      path.join(tmp, "origin"),
      "goal-aud-failclosed",
    );
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const clock = createFakeClock();
    const auth = OWNER_AUTH(clock.now());

    // Part A: auditor throws during run -> must dispatch advisor.failed AND fail-closed defect advisor.completed!
    let workerCalls = 0;
    const harness: HarnessPlugin = {
      id: "mock-p0-audit",
      name: "mock-p0-audit",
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
        if (
          spec.role === "auditor" ||
          spec.role === "teacher" ||
          spec.role === "reviewer" ||
          spec.role === "combiner" ||
          spec.role === "advisor"
        ) {
          throw new Error("Synthetic auditor transport crash");
        }
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            workerCalls += 1;
            const wr = spec.tools.find((t) => t.name === "write_file");
            await wr?.execute(
              { path: "src/matmul.mjs", content: `// audit test ${workerCalls}\n` },
              { callId: `w-aud-${workerCalls}`, signal: new AbortController().signal },
            );
            await submitWorkerTools(spec.tools, {
              goalId: "g1",
              summary: "pass candidate",
              prompt,
              instructions: spec.instructions,
              callIdPrefix: `p0-aud-${workerCalls}`,
            });
            yield { type: "text_delta", delta: "pass candidate" };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          async steer() {
            return { id: "st-a", mode: "queued" as const };
          },
          async cancel() {},
          async close() {},
        };
      },
    };

    const rt = await bootControlRuntime({
      dataDir,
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
        id: "prv_p0_aud",
        kind: "ollama",
        name: "Local Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      await enrollMockRunner(rt, bus, auth, "cpu-aud-p0", async (mid, payload, port) => {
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
          await port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId: mid,
            outcome: "ok",
            stepResults: [
              { id: "g1", kind: "goal", outcome: "invalid", exitCode: 1, durationMs: 5 },
            ],
          });
          return;
        }
        await port.publishJobResult({
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "ok",
          stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 5 }],
        });
      });

      const cmp = await rt.server.door.execute(
        "campaigns.create",
        {
          name: "goal-aud-failclosed",
          repoUrl: origin.bareRepoPath,
          yaml: [
            "name: goal-aud-failclosed",
            "mode: goal",
            "device: cpu",
            "editable_paths: [src/**]",
            'goals: [{ id: g1, run: "./g1" }]',
            "git: { onChampion: none }",
          ].join("\n"),
        },
        auth,
      );
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      );
      const runId = started.runId;

      await waitFor(
        () => {
          const s = rt.server.record.getState();
          const atts = Object.values(s.attempts).filter((a) => a.runId === runId);
          return atts.some((a) => a.status === "held");
        },
        10_000,
        "attempt held by fail-closed auditor",
      );

      const st = rt.server.record.getState();
      const heldAtt = Object.values(st.attempts).find(
        (a) => a.runId === runId && a.status === "held",
      );
      assert.ok(heldAtt);
      assert.equal(
        st.runs[runId]?.pendingAudits[heldAtt.attemptId],
        undefined,
        "pendingAudits must not orphan",
      );
      assert.equal(
        st.runs[runId]?.championAttemptId,
        undefined,
        "held attempt must NOT be promoted",
      );
      const holdNeed = Object.values(st.needs).find(
        (n) => n.runId === runId && n.kind === "audit_hold" && n.status === "open",
      );
      assert.ok(holdNeed, "fail-closed auditor must raise an open audit_hold Need");
      assert.match(holdNeed.summary, /Auditor failed closed/i);

      const evRows = await sql<{ type: string }>`
        SELECT type FROM thermite_events WHERE type = 'advisor.failed'
      `;
      assert.ok(evRows.length >= 1, "advisor.failed must be persisted when auditor throws");

      await new Promise((r) => setTimeout(r, 120));
      assert.equal(workerCalls, 1, "must not launch redundant worker retries while lane is held");

      // Part B: promotions.approve rejects held / submitted / aborted attempts
      await assert.rejects(
        () =>
          rt.server.door.execute(
            "promotions.approve",
            { runId, attemptId: heldAtt.attemptId },
            auth,
          ),
        (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
        "promotions.approve must reject held attempt",
      );

      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-sub-only",
        commitRef: heldAtt.commitRef,
        summary: "submitted only",
      });
      await assert.rejects(
        () =>
          rt.server.door.execute("promotions.approve", { runId, attemptId: "att-sub-only" }, auth),
        (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
        "promotions.approve must reject submitted attempt",
      );

      await rt.server.record.dispatch({
        type: "attempt.aborted",
        runId,
        attemptId: "att-sub-only",
        laneId: "lane-1",
        outcome: "cancelled",
        reason: "stopped",
      });
      await assert.rejects(
        () =>
          rt.server.door.execute("promotions.approve", { runId, attemptId: "att-sub-only" }, auth),
        (err: unknown) => isThermiteError(err) && err.code === "CONFLICT",
        "promotions.approve must reject aborted attempt",
      );

      // Part C: no-provider early return for auditor also fails closed on an active running run
      await rt.server.providerStore.removeProvider(prov.id);
      const run2Id = "run-aud-noprov";
      await rt.server.record.dispatch({
        type: "run.created",
        runId: run2Id,
        campaignId: cmp.campaignId,
        mode: "goal",
        config: GOAL_CFG(),
        actor: { principalId: "owner-p0", principalKind: "owner_session" },
      });
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId: run2Id,
        laneId: "lane-1",
        attemptId: "att-noprov-1",
        commitRef: heldAtt.commitRef,
        summary: "candidate without provider",
      });
      await rt.server.record.dispatch({
        type: "attempt.judged",
        runId: run2Id,
        attemptId: "att-noprov-1",
        verdict: { outcome: "pass", summary: "passed" },
        judgePlugin: "builtin",
        judgeVersion: "1.0.0",
      });
      await waitFor(
        () => rt.server.record.getState().attempts["att-noprov-1"]?.status === "held",
        5_000,
        "no-provider auditor fail-closed hold",
      );
      assert.equal(
        rt.server.record.getState().runs[run2Id]?.pendingAudits["att-noprov-1"],
        undefined,
      );
      const need2 = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === run2Id && n.kind === "audit_hold",
      );
      assert.ok(need2);
      assert.match(need2.summary, /Auditor failed closed/i);

      // Part D: scheduler judgeAndPromote treats unresolved pendingAudits[attemptId] as held (never promotes)
      const snapPend = path.join(tmp, "snap-pend");
      const scratchPend = path.join(tmp, "scratch-pend");
      await fs.mkdir(snapPend, { recursive: true });
      await fs.mkdir(scratchPend, { recursive: true });
      const sqlPend = await createTestPgSql();
      const phPend = makePluginHost();
      await registerDefaultJudge(phPend, { aaBlocks: AA_BLOCKS });
      const srvPend = await createControlServer({
        sql: sqlPend,
        pluginHost: phPend,
        port: 0,
        noAuthLoopback: true,
      });
      try {
        const wtPend = createWorktreeManager({
          mirrorsDir: path.join(tmp, "mirrors-pend"),
          worktreesDir: path.join(tmp, "wt-pend"),
        });
        await wtPend.ensureBareMirror("repo-pend", origin.bareRepoPath);
        const actorP = { principalId: "owner-p0", principalKind: "owner_session" as const };
        await srvPend.record.dispatch({
          type: "machine.enrolled",
          machineId: "m-pend",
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
        await srvPend.record.dispatch({
          type: "machine.heartbeat",
          machineId: "m-pend",
          devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
          activeJobs: [],
        });
        await srvPend.record.dispatch({
          type: "machine.wall_checked",
          machineId: "m-pend",
          passed: true,
          proofDigest: "1".repeat(64),
        });
        await srvPend.record.dispatch({
          type: "run.created",
          runId: "run-pend-audit",
          campaignId: "cmp-pend",
          mode: "goal",
          config: GOAL_CFG("m-pend"),
          actor: actorP,
        });
        const engPend = createCampaignEngine({
          record: srvPend.record,
          pluginHost: phPend,
          harness: makeSimpleHarness(async (spec) => {
            const wr = spec.tools.find((t) => t.name === "write_file");
            await wr?.execute(
              { path: "src/matmul.mjs", content: "// pending audit hold\n" },
              { callId: "w-pend", signal: new AbortController().signal },
            );
            await submitWorkerTools(spec.tools, {
              goalId: "g1",
              summary: "candidate",
              callIdPrefix: "p0-pend",
            });
            return "candidate";
          }),
          wall: createWallToolsPlugin(),
          worktrees: wtPend,
          scratchRoot: scratchPend,
          effectsManagedByRecord: true,
          awaitPendingAudit: async () => {
            // Simulate pendingAudits remaining unresolved after await returns
          },
          modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
          runJob: async () => ({
            outcome: "ok",
            stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 5 }],
          }),
        });
        const pendRes = await engPend.runGoalAttempt({
          runId: "run-pend-audit",
          attemptId: "att-pend-1",
          laneId: "lane-1",
          repoId: "repo-pend",
          editablePaths: ["src/**"],
          instructions: "edit",
          prompt: "edit",
          machineId: "m-pend",
          deviceIds: ["cpu-0"],
          snapshotDir: snapPend,
          goals: [{ id: "g1", run: "true" }],
        });
        assert.equal(pendRes.held, true, "unresolved pendingAudits must be treated as held");
        assert.equal(
          pendRes.promoted,
          false,
          "attempt with unresolved pendingAudits must NOT promote",
        );
        assert.equal(
          srvPend.record.getState().runs["run-pend-audit"]?.championAttemptId,
          undefined,
        );
        assert.ok(srvPend.record.getState().runs["run-pend-audit"]?.pendingAudits["att-pend-1"]);

        // Once auditor completes clean, promotions.approve succeeds on status==="judged"
        await srvPend.record.dispatch({
          type: "advisor.completed",
          runId: "run-pend-audit",
          role: "auditor",
          targetId: "att-pend-1",
          finding: { kind: "clean", severity: "low", summary: "ok" },
        });
        const approved = await srvPend.door.execute(
          "promotions.approve",
          { runId: "run-pend-audit", attemptId: "att-pend-1" },
          OWNER_AUTH(),
        );
        assert.equal(approved.attemptId, "att-pend-1");
        assert.equal(
          srvPend.record.getState().runs["run-pend-audit"]?.championAttemptId,
          "att-pend-1",
        );
      } finally {
        await srvPend.close();
        await sqlPend.end();
      }
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("7. GOAL-02: server.ts redelivery guard (persisted===false skips pluginHost.emitEvent) & newline-preserving scrubbed/capped stepResults", async () => {
    const sql = await createTestPgSql();
    const pluginHost = makePluginHost();
    const emitted: { type: string; jobId?: string }[] = [];
    await pluginHost.load({
      manifest: {
        name: "p0-event-spy",
        version: "1.0.0",
        description: "Counts emitted job.finished events",
        extensions: { "com.usethermite": { minThermite: "1.0.0" } },
      },
      setup(api) {
        api.onEvent("job.finished", (ev) => {
          emitted.push({ type: ev.type, jobId: ev.jobId });
        });
      },
    });

    const bus = createTestBus();
    const srv = await createControlServer({
      sql,
      pluginHost,
      bus,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const actor = { principalId: "owner-p0", principalKind: "owner_session" as const };
      const machineId = "mach-redeliv";
      const runId = "run-redeliv";
      await srv.record.dispatch({
        type: "machine.enrolled",
        machineId,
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
      await srv.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await srv.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: "d".repeat(64),
      });
      await srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-rd",
        mode: "goal",
        config: GOAL_CFG(),
        actor,
      });
      await srv.record.dispatch({
        type: "job.dispatched",
        jobId: "job-rd-1",
        runId,
        laneId: "lane-1",
        machineId,
        deviceIds: ["cpu-0"],
        kind: "experiment",
        deadlineAt: Date.now() + 60_000,
      });

      const port = bus.createRunnerPort(machineId);
      const bigLine = "error: template instantiation failed in kernel.cu ".repeat(110);
      const noisySteps: M.JobStepResult[] = [1, 2, 3, 4, 5].map((idx) => ({
        id: `step-${idx}`,
        kind: idx === 1 ? "build" : "goal",
        outcome: "invalid",
        exitCode: idx,
        durationMs: 12,
        error: [
          `\u001b[31mStep ${idx} line 1:\u001b[0m Authorization: Bearer demo-token-val`,
          `Step ${idx} line 2: password=demo_pass_123 thm_tok_test_fixture_0001`,
          `Step ${idx} line 3: https://demo:demo@example.test/repo`,
          bigLine,
        ].join("\n"),
      }));

      const resultPayload = {
        jobId: "job-rd-1",
        runId,
        machineId,
        outcome: "invalid" as const,
        error: "Top-level error line 1\nTop-level line 2 Bearer demo-token-val",
        stepResults: noisySteps,
      };

      // Publish first time -> persisted === true -> pluginHost emits ONCE
      await port.publishJobResult(resultPayload);
      await waitFor(
        () => srv.record.getState().jobs["job-rd-1"]?.status === "finished",
        3_000,
        "job-rd-1 finished",
      );

      // Publish duplicate redelivery -> persisted === false -> pluginHost MUST NOT re-emit!
      await port.publishJobResult(resultPayload);
      await port.publishJobResult(resultPayload);
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(
        emitted.filter((e) => e.jobId === "job-rd-1").length,
        1,
        "duplicate job.finished redelivery must never re-emit plugin events",
      );

      // Untracked control-lane self_test:* job emits once and deduplicates redeliveries too
      await port.publishJobResult({
        jobId: "self_test:probe-1",
        machineId,
        outcome: "ok",
      });
      await port.publishJobResult({
        jobId: "self_test:probe-1",
        machineId,
        outcome: "ok",
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        emitted.filter((e) => e.jobId === "self_test:probe-1").length,
        1,
        "untracked control-lane job should emit once and ignore redeliveries",
      );

      // Inspect stored job for newline preservation, secret scrubbing, and byte caps
      const job = srv.record.getState().jobs["job-rd-1"];
      assert.ok(job);
      assert.ok(
        job.error && !job.error.includes("\n"),
        "top-level job.error must remain single-line",
      );
      assert.ok(!job.error.includes("demo-token-val"), "top-level job.error must scrub secrets");
      assert.equal(job.stepResults?.length, 5);
      let totalBytes = 0;
      for (const sr of job.stepResults ?? []) {
        const err = sr.error ?? "";
        const bytes = Buffer.byteLength(err, "utf8");
        totalBytes += bytes;
        assert.ok(bytes <= 4096, `step ${sr.id} error exceeded 4 KiB (${bytes})`);
        assert.ok(err.includes("\n"), `step ${sr.id} error must preserve newlines`);
        assert.ok(!err.includes("\u001b["), `step ${sr.id} error must strip ANSI escapes`);
        assert.ok(!err.includes("demo-token-val"), `step ${sr.id} must redact Bearer token`);
        assert.ok(!err.includes("demo_pass_123"), `step ${sr.id} must redact password`);
        assert.ok(!err.includes("thm_tok_test_fixture_0001"), `step ${sr.id} must redact thm_tok`);
        assert.ok(!err.includes("demo:demo@"), `step ${sr.id} must redact URL credentials`);
      }
      assert.ok(
        totalBytes <= 16_384,
        `total job stepResults error bytes exceeded 16 KiB (${totalBytes})`,
      );
    } finally {
      await srv.close();
      await sql.end();
    }
  });

  test("8. GOAL-09: honest Blocked by build, frontier preservation during active builds, ignoring prepare-runtime & worker_preview, per-goal g.review & goalFrontier on runs.get", async () => {
    const yaml = [
      "name: honest-progress",
      "mode: goal",
      "device: cpu",
      "build: cmake --build build",
      "check: ctest",
      "goals:",
      '  - { id: g1, run: "./g1" }',
      '  - { id: g2, run: "./g2" }',
      '  - { id: g3, run: "./g3", review: true }',
      "git: { onChampion: none }",
    ].join("\n");
    const parsed = parseCampaignYaml(yaml);
    assert.ok(parsed.valid && parsed.manifest);
    const manifest = parsed.manifest;
    const actor = { principalId: "owner-p0", principalKind: "owner_session" as const };
    let state = M.createInitialState();
    const apply = (event: M.DomainEvent) => {
      const r = M.reduce(state, event, 1_760_000_000_000);
      state = r.state;
    };
    const runId = "run-prog-p0";
    apply({
      type: "machine.enrolled",
      machineId: "m1",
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
      type: "machine.heartbeat",
      machineId: "m1",
      devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
      activeJobs: [],
    });
    apply({
      type: "machine.wall_checked",
      machineId: "m1",
      passed: true,
      proofDigest: "e".repeat(64),
    });
    apply({
      type: "run.created",
      runId,
      campaignId: "cmp-prog",
      mode: "goal",
      campaignYaml: yaml,
      config: GOAL_CFG(),
      actor,
    });

    // 1. Active prepare-runtime & worker_preview jobs must be completely ignored!
    apply({
      type: "job.dispatched",
      jobId: `${runId}:prep_1`,
      runId,
      laneId: "prepare-runtime",
      machineId: "m1",
      deviceIds: ["cpu-0"],
      kind: "experiment",
      deadlineAt: 1_760_000_060_000,
    });
    apply({
      type: "job.dispatched",
      jobId: "job-prev-1",
      runId,
      laneId: "lane-1",
      machineId: "m1",
      deviceIds: ["cpu-0"],
      kind: "worker_preview",
      deadlineAt: 1_760_000_060_000,
    });
    const run0 = state.runs[runId];
    assert.ok(run0);
    const det0 = await buildRunDetailProgress({ run: run0, state, manifest });
    assert.deepEqual(
      det0.goals?.map((g) => g.status),
      ["unmeasured", "unmeasured", "unmeasured"],
      "prepare-runtime and worker_preview jobs must not mark goals as measuring/building",
    );

    // 2. Attempt 1 achieves g1 (frontier), fails g2, deterministic fail skips review on g3
    apply({
      type: "attempt.submitted",
      runId,
      laneId: "lane-1",
      attemptId: "att-p1",
      commitRef: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      summary: "meets g1",
    });
    apply({
      type: "attempt.judged",
      runId,
      attemptId: "att-p1",
      verdict: {
        outcome: "fail",
        summary: "1/3 goals passed",
        details: {
          buildPassed: true,
          checkPassed: true,
          blockedByBuild: false,
          goalStage: "check_ok_partial_goals",
          passedGoalIds: ["g1"],
          reviewRequired: true,
          reviewStatus: "skipped",
          reviewGoalIds: ["g3"],
          goalChecks: [
            { goalId: "g1", command: "./g1", passed: true },
            { goalId: "g2", command: "./g2", passed: false, detail: "exit 1" },
            { goalId: "g3", command: "./g3", passed: true },
          ],
        },
      },
      judgePlugin: "builtin",
      judgeVersion: "1.0.0",
    });
    const run1 = state.runs[runId];
    assert.ok(run1);
    const sum1 = summarizeRunForList({ run: run1, state, manifest });
    assert.equal(
      sum1.goalSummary?.reviewPending,
      false,
      "reviewStatus='skipped' must NOT set reviewPending=true",
    );
    // g1 and g3 (deterministic + review whose ./g3 command passed) both count as met deterministically
    // while reviewStatus='skipped' keeps reviewPending=false until g2 also passes.
    assert.equal(sum1.goalSummary?.met, 2);

    // 3. Active build job for Attempt 2 preserves g1/g3='met' from frontier while g2 shows 'building'
    apply({
      type: "job.dispatched",
      jobId: "job-build-2",
      runId,
      laneId: "lane-1",
      attemptId: "att-p2",
      machineId: "m1",
      deviceIds: ["cpu-0"],
      kind: "experiment",
      deadlineAt: 1_760_000_060_000,
    });
    const runBuilding = state.runs[runId];
    assert.ok(runBuilding);
    const detBuilding = await buildRunDetailProgress({ run: runBuilding, state, manifest });
    assert.deepEqual(
      detBuilding.goals?.map((g) => g.status),
      ["met", "building", "met"],
      "frontier met goals g1 & g3 must stay 'met' while remaining unmet goal g2 shows 'building'",
    );
    const sumBuilding = summarizeRunForList({ run: runBuilding, state, manifest });
    assert.match(sumBuilding.progressSummary, /building/);

    // 4. Attempt 2 build fails -> g1 & g3 stay 'met' (frontier), g2 becomes 'blocked_by_build' (NOT 'failing'!)
    apply({
      type: "job.finished",
      jobId: "job-build-2",
      machineId: "m1",
      outcome: "invalid",
      stepResults: [
        {
          id: "build",
          kind: "build",
          outcome: "invalid",
          exitCode: 2,
          durationMs: 30,
          error: "compile error",
        },
      ],
    });
    apply({
      type: "attempt.submitted",
      runId,
      laneId: "lane-1",
      attemptId: "att-p2",
      parentId: "att-p1",
      commitRef: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      summary: "wip compile fail",
    });
    apply({
      type: "attempt.judged",
      runId,
      attemptId: "att-p2",
      verdict: {
        outcome: "fail",
        summary: "build failed",
        details: {
          buildPassed: false,
          blockedByBuild: true,
          goalStage: "build_fail",
          passedGoalIds: [],
          reviewRequired: true,
          reviewStatus: "skipped",
          reviewGoalIds: ["g3"],
          goalChecks: [
            { goalId: "g1", command: "./g1", passed: false, detail: "blocked by build" },
            { goalId: "g2", command: "./g2", passed: false, detail: "blocked by build" },
            { goalId: "g3", command: "./g3", passed: false, detail: "blocked by build" },
          ],
        },
      },
      judgePlugin: "builtin",
      judgeVersion: "1.0.0",
    });

    const runBlocked = state.runs[runId];
    assert.ok(runBlocked);
    const detBlocked = await buildRunDetailProgress({ run: runBlocked, state, manifest });
    assert.deepEqual(
      detBlocked.goals?.map((g) => g.status),
      ["met", "blocked_by_build", "met"],
      "build failure must mark non-frontier goal g2 'blocked_by_build' while preserving frontier 'met' goals",
    );
    assert.equal(detBlocked.goalFrontier?.frontierAttemptId, "att-p1");
    assert.equal(detBlocked.goalFrontier?.frontierStage, "check_ok_partial_goals");
    assert.deepEqual(detBlocked.goalFrontier?.frontierMetMask, ["g1", "g3"]);
    assert.equal(detBlocked.goalFrontier?.wipHeadAttemptId, "att-p2");
    assert.equal(detBlocked.goalFrontier?.wipStreak, 1);

    const sumBlocked = summarizeRunForList({ run: runBlocked, state, manifest });
    assert.equal(
      sumBlocked.goalSummary?.failing,
      0,
      "blocked_by_build goals must NOT count as failing",
    );
    assert.equal(sumBlocked.goalSummary?.reviewPending, false);
    assert.match(sumBlocked.progressSummary, /blocked by build/);
  });

  test("9. GOAL-14 & GOAL-02: enriched attempts.list (order/offset/status/epoch/stepResults/isFrontier), attempts.diff (parentCommitRef, compareTo='epoch_base'), and buildWorkerPrompts feedback", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p0-door-"));
    const sql = await createTestPgSql();
    const mirrorsDir = path.join(tmp, "mirrors");
    const srv = await createControlServer({
      sql,
      pluginHost: makePluginHost(),
      port: 0,
      noAuthLoopback: true,
      reposDir: mirrorsDir,
    });
    try {
      const origin = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "cmp-door");
      const worktrees = createWorktreeManager({
        mirrorsDir,
        worktreesDir: path.join(tmp, "worktrees"),
      });
      await worktrees.ensureBareMirror("cmp-door", origin.bareRepoPath);
      const epochBaseSha = await worktrees.resolveCommitSha("cmp-door", "HEAD");
      assert.ok(epochBaseSha);

      // Build real 2-commit chain: epochBase -> att1 (adds a.txt) -> att2 (adds b.txt)
      const wt1 = await worktrees.createTrialWorktree({
        repoId: "cmp-door",
        trialId: "d1",
        ref: epochBaseSha,
      });
      await fs.writeFile(path.join(wt1.worktreeDir, "src/a.txt"), "alpha\n", "utf8");
      const c1 = await commitTrialChanges(wt1.worktreeDir, {
        editablePaths: ["src/**"],
        message: "att1",
      });
      await worktrees.pinAttemptRef("cmp-door", "run-door", "att-d1", c1.commitRef);
      await wt1.destroy();

      const wt2 = await worktrees.createTrialWorktree({
        repoId: "cmp-door",
        trialId: "d2",
        ref: c1.commitRef,
      });
      await fs.writeFile(path.join(wt2.worktreeDir, "src/b.txt"), "beta\n", "utf8");
      const c2 = await commitTrialChanges(wt2.worktreeDir, {
        editablePaths: ["src/**"],
        message: "att2",
      });
      await worktrees.pinAttemptRef("cmp-door", "run-door", "att-d2", c2.commitRef);
      await wt2.destroy();

      const auth = OWNER_AUTH();
      const actor = { principalId: "owner-p0", principalKind: "owner_session" as const };
      const runId = "run-door";
      const goalYaml = [
        "name: door-goal",
        "mode: goal",
        "device: cpu",
        "editable_paths: [src/**]",
        "build: make",
        'goals: [{ id: g1, run: "./g1" }, { id: g2, run: "./g2" }]',
        "git: { onChampion: none }",
      ].join("\n");
      await srv.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-d",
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
      await srv.record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-d",
        devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
        activeJobs: [],
      });
      await srv.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-d",
        passed: true,
        proofDigest: "f".repeat(64),
      });
      await srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-door",
        repoId: "cmp-door",
        mode: "goal",
        campaignYaml: goalYaml,
        config: GOAL_CFG(),
        actor,
      });
      await srv.record.dispatch({
        type: "run.epoch_baseline_recorded",
        runId,
        judgeEpoch: 1,
        campaignRevision: 0,
        baseCommitRef: epochBaseSha,
        status: "measured",
        stage: "build_ok_check_fail",
        passedGoalIds: [],
      });

      // Attempt 1: frontier (judged fail, partial g1 passed)
      await srv.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-d1",
        commitRef: c1.commitRef,
        baseCommitRef: epochBaseSha,
        changedFiles: ["src/a.txt"],
        summary: "Added alpha helper",
      });
      await srv.record.dispatch({
        type: "job.dispatched",
        jobId: "job-d1",
        runId,
        laneId: "lane-1",
        attemptId: "att-d1",
        machineId: "m-d",
        deviceIds: ["cpu-0"],
        kind: "experiment",
        deadlineAt: Date.now() + 60_000,
      });
      await srv.record.dispatch({
        type: "job.finished",
        jobId: "job-d1",
        machineId: "m-d",
        outcome: "ok",
        stepResults: [
          { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 25 },
          { id: "g1", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 12 },
          {
            id: "g2",
            kind: "goal",
            outcome: "invalid",
            exitCode: 1,
            durationMs: 15,
            error: "g2.cc:44: error: expected 10\ng2.cc:45: note: got 9",
          },
        ],
      });
      await srv.record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-d1",
        verdict: {
          outcome: "fail",
          summary: "g1 passed, g2 failed",
          details: {
            buildPassed: true,
            goalStage: "check_ok_partial_goals",
            passedGoalIds: ["g1"],
            goalChecks: [
              { goalId: "g1", command: "./g1", passed: true },
              { goalId: "g2", command: "./g2", passed: false, detail: "exit 1" },
            ],
          },
        },
        judgePlugin: "builtin",
        judgeVersion: "1.0.0",
      });

      // Attempt 2: branched from att-d1, aborted (infra failure)
      await srv.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-d2",
        parentId: "att-d1",
        commitRef: c2.commitRef,
        baseCommitRef: c1.commitRef,
        changedFiles: ["src/b.txt"],
        summary: "Added beta helper",
      });
      await srv.record.dispatch({
        type: "attempt.aborted",
        runId,
        attemptId: "att-d2",
        laneId: "lane-1",
        outcome: "crash_infra",
        reason: "Runner lost connection",
      });

      // 1. attempts.list: default order="asc", desc, offset, status, epoch, enriched fields
      const listAsc = await srv.door.execute("attempts.list", { runId }, auth);
      assert.deepEqual(
        listAsc.attempts.map((a) => a.attemptId),
        ["att-d1", "att-d2"],
      );
      const d1Out = listAsc.attempts[0];
      const d2Out = listAsc.attempts[1];
      assert.ok(d1Out && d2Out);
      assert.equal(d1Out.baseCommitRef, epochBaseSha);
      assert.equal(d1Out.jobOutcome, "ok");
      assert.equal(d1Out.isFrontier, true);
      assert.equal(d1Out.frontierStage, "check_ok_partial_goals");
      assert.equal(d1Out.stepResults?.length, 3);
      assert.ok(
        d1Out.stepResults?.[2]?.error?.includes("\n"),
        "stepResults error newlines preserved in attempts.list",
      );

      assert.equal(d2Out.baseCommitRef, c1.commitRef);
      assert.equal(d2Out.status, "aborted");
      assert.equal(d2Out.abortedReason, "crash_infra: Runner lost connection");
      assert.equal(d2Out.isFrontier, false);

      const listDesc = await srv.door.execute(
        "attempts.list",
        { runId, order: "desc", limit: 1, offset: 0 },
        auth,
      );
      assert.deepEqual(
        listDesc.attempts.map((a) => a.attemptId),
        ["att-d2"],
      );

      const listDescOff1 = await srv.door.execute(
        "attempts.list",
        { runId, order: "desc", limit: 1, offset: 1 },
        auth,
      );
      assert.deepEqual(
        listDescOff1.attempts.map((a) => a.attemptId),
        ["att-d1"],
      );

      const listAborted = await srv.door.execute(
        "attempts.list",
        { runId, status: "aborted" },
        auth,
      );
      assert.deepEqual(
        listAborted.attempts.map((a) => a.attemptId),
        ["att-d2"],
      );

      const listEpoch2 = await srv.door.execute("attempts.list", { runId, epoch: 2 }, auth);
      assert.equal(listEpoch2.attempts.length, 0);

      // 2. attempts.diff: compareTo="parent" vs compareTo="epoch_base"
      const diffParent = await srv.door.execute(
        "attempts.diff",
        { runId, attemptId: "att-d2", compareTo: "parent" },
        auth,
      );
      assert.equal(diffParent.parentCommitRef, c1.commitRef);
      assert.deepEqual(diffParent.files, ["src/b.txt"]);
      assert.ok(diffParent.diffText.includes("+beta"));
      assert.ok(!diffParent.diffText.includes("+alpha"));

      const diffEpoch = await srv.door.execute(
        "attempts.diff",
        { runId, attemptId: "att-d2", compareTo: "epoch_base" },
        auth,
      );
      assert.equal(diffEpoch.parentCommitRef, c1.commitRef);
      assert.deepEqual([...diffEpoch.files].sort(), ["src/a.txt", "src/b.txt"]);
      assert.ok(diffEpoch.diffText.includes("+alpha"));
      assert.ok(diffEpoch.diffText.includes("+beta"));

      // 3. runs.get exposes goalFrontier
      const runDetail = await srv.door.execute("runs.get", { runId }, auth);
      assert.equal(runDetail.goalFrontier?.frontierAttemptId, "att-d1");
      assert.deepEqual(runDetail.goalFrontier?.frontierMetMask, ["g1"]);

      // 4. buildWorkerPrompts includes non-suppressed attempt summary, multi-line error block, and distinguishes aborted attempts!
      const state = srv.record.getState();
      const run = state.runs[runId];
      assert.ok(run);
      const parsedYaml = parseCampaignYaml(goalYaml);
      assert.ok(parsedYaml.valid && parsedYaml.manifest);
      const { prompt } = buildWorkerPrompts(parsedYaml.manifest, run, 3, state, {
        laneId: "lane-1",
        baseCommitRef: c1.commitRef,
        baseAttemptId: "att-d1",
        cumulativeDiffStat: " src/a.txt | 1 +\n 1 file changed, 1 insertion(+)",
      });
      assert.ok(prompt.includes("Goal frontier status: frontierAttemptId=att-d1"), prompt);
      assert.ok(prompt.includes("Attempt summary: Added alpha helper"), prompt);
      assert.ok(prompt.includes("g2.cc:44: error: expected 10"), prompt);
      assert.ok(prompt.includes("g2.cc:45: note: got 9"), prompt);
      assert.ok(
        prompt.includes("att-d2 [aborted — infra/cancelled, NOT a code failure]"),
        `aborted attempt must not be presented as a code failure:\n${prompt}`,
      );

      // 5. Multi-lane WIP isolation in buildWorkerPrompts: never leak run.wipHeadAttemptId / run.wipStreak across lanes
      const mlYaml = [
        "name: ml-wip-iso",
        "mode: goal",
        "device: cpu",
        "editable_paths: [src/**]",
        "build: make",
        'goals: [{ id: g1, run: "./g1" }]',
        "git: { onChampion: none }",
      ].join("\n");
      const mlParsed = parseCampaignYaml(mlYaml);
      assert.ok(mlParsed.valid && mlParsed.manifest);
      const mlManifest = mlParsed.manifest;
      let mlState = M.createInitialState();
      const mlApply = (ev: M.DomainEvent) => {
        mlState = M.reduce(mlState, ev, 1_760_000_000_000).state;
      };
      mlApply({
        type: "run.created",
        runId: "run-ml-wip",
        campaignId: "cmp-ml",
        mode: "goal",
        campaignYaml: mlYaml,
        config: GOAL_CFG(),
        actor,
      });
      // Lane 2 fails build once -> sets run.wipHeadAttemptId & lane-2.wipHeadAttemptId
      mlApply({
        type: "attempt.submitted",
        runId: "run-ml-wip",
        laneId: "lane-2",
        attemptId: "att-l2-fail1",
        commitRef: c1.commitRef,
        summary: "lane-2 broken build",
      });
      mlApply({
        type: "attempt.judged",
        runId: "run-ml-wip",
        attemptId: "att-l2-fail1",
        verdict: {
          outcome: "fail",
          summary: "build failed",
          details: { buildPassed: false, blockedByBuild: true, goalStage: "build_fail" },
        },
        judgePlugin: "builtin",
        judgeVersion: "1.0.0",
      });
      const mlRunA = mlState.runs["run-ml-wip"];
      assert.ok(mlRunA);
      assert.equal(mlRunA.wipHeadAttemptId, "att-l2-fail1");
      assert.equal(mlRunA.wipStreak, 1);

      // Case A: lane-1 has not run yet -> must NOT see lane-2's WIP head or streak
      const { prompt: l1FreshPrompt } = buildWorkerPrompts(mlManifest, mlRunA, 1, mlState, {
        laneId: "lane-1",
      });
      assert.ok(
        l1FreshPrompt.includes("wipHeadAttemptId=none, wipStreak=0/3"),
        `lane-1 before first attempt leaked run WIP state:\n${l1FreshPrompt}`,
      );
      assert.ok(
        !l1FreshPrompt.includes("WIP repair head att-l2-fail1"),
        `lane-1 must not present lane-2 WIP head:\n${l1FreshPrompt}`,
      );

      // Case B: lane-1 fails K=3 times and rolls back (lane-1.wipHead=undefined, wipStreak=0) while run.wipHead is still set
      for (const idx of [1, 2, 3]) {
        const aid = `att-l1-fail${idx}`;
        mlApply({
          type: "attempt.submitted",
          runId: "run-ml-wip",
          laneId: "lane-1",
          attemptId: aid,
          commitRef: c2.commitRef,
          summary: `lane-1 fail ${idx}`,
        });
        mlApply({
          type: "attempt.judged",
          runId: "run-ml-wip",
          attemptId: aid,
          verdict: {
            outcome: "fail",
            summary: "build failed",
            details: { buildPassed: false, blockedByBuild: true, goalStage: "build_fail" },
          },
          judgePlugin: "builtin",
          judgeVersion: "1.0.0",
        });
      }
      const mlRunB = mlState.runs["run-ml-wip"];
      assert.ok(mlRunB);
      assert.equal(mlRunB.lanes["lane-1"]?.wipHeadAttemptId, undefined);
      assert.equal(mlRunB.lanes["lane-1"]?.wipStreak, 0);
      // Run-level wipHeadAttemptId is non-empty (e.g. from att-l1-fail3 after earlier run rollback)
      assert.ok(mlRunB.wipHeadAttemptId, "expected run.wipHeadAttemptId to remain populated");

      const { prompt: l1RolledBackPrompt } = buildWorkerPrompts(mlManifest, mlRunB, 4, mlState, {
        laneId: "lane-1",
      });
      assert.ok(
        l1RolledBackPrompt.includes("wipHeadAttemptId=none, wipStreak=0/3"),
        `lane-1 after rollback leaked run WIP state:\n${l1RolledBackPrompt}`,
      );

      // Case C: omitting laneId retains run-level fallback
      const { prompt: runFallbackPrompt } = buildWorkerPrompts(mlManifest, mlRunB, 4, mlState);
      assert.ok(
        runFallbackPrompt.includes(
          `wipHeadAttemptId=${mlRunB.wipHeadAttemptId}, wipStreak=${mlRunB.wipStreak}/3`,
        ),
        `omitting laneId should still surface run-level WIP state:\n${runFallbackPrompt}`,
      );
    } finally {
      await srv.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
