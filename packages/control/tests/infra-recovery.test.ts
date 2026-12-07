import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  createJudgeSnapshot,
  createMatmulSampleBareRepo,
  MATMUL_CPU_SAMPLE_YAML,
  parseCampaignYaml,
} from "../src/campaigns/index.ts";
import {
  createCampaignEngine,
  type JobRunResult,
  registerDefaultJudge,
} from "../src/engine/index.ts";
import { bootControlRuntime, type Clock } from "../src/index.ts";
import { createControlRecord, migrateControlDb } from "../src/record/index.ts";
import { createWallToolsPlugin, createWorktreeManager } from "../src/walls/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function ownerAuth() {
  return {
    principalId: "owner:test",
    grant: createGrantFromProfile({
      id: "grant-owner-infra",
      label: "infra-test-owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

function createScriptedGoalWorkerHarness(): HarnessPlugin {
  return {
    id: "scripted-goal-worker",
    name: "Scripted Goal Worker",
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
    async openSession(spec: HarnessSessionSpec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(): AsyncIterable<HarnessEvent> {
          const writeTool = spec.tools.find((t) => t.name === "write_file");
          if (writeTool) {
            await writeTool.execute(
              {
                path: "src/candidate.txt",
                content: "candidate change\n",
              },
              { signal: new AbortController().signal, callId: "call-1" },
            );
          }
          yield { type: "text_delta", delta: "Submitted candidate patch for verification." };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "steer-1", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

const TEST_MODEL_CFG = {
  model: { id: "test-model", contextWindow: 8192 },
  provider: {
    id: "test-provider",
    kind: "openai_compatible" as const,
    authKind: "api_key" as const,
    apiShape: "openai_chat" as const,
  },
  credentials: async () => ({ apiKey: "test-key" }),
};

const TEST_PLUGIN_HOST_OPTS = {
  thermiteVersion: "1.0.0",
  callAction: async () => {
    throw new Error("Unexpected callAction in unit test");
  },
};

describe("Control P0/P2 infra crash recovery & goal-loop short-circuit", () => {
  test("runGoalAttempt short-circuits on crash_infra, dispatches zero phantom jobs, skips reviewer & judgeAndPromote, and surfaces redacted error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-p0-goal-"));
    const sql = await createTestPgSql();
    let snap: Awaited<ReturnType<typeof createJudgeSnapshot>> | undefined;
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createPluginHost(TEST_PLUGIN_HOST_OPTS);
      await registerDefaultJudge(pluginHost, {
        aaBlocks: [
          { a1: [10, 10.1], a2: [10.05, 9.95] },
          { a1: [10.02, 9.98], a2: [10.01, 9.99] },
          { a1: [9.97, 10.03], a2: [10.0, 10.02] },
        ],
      });
      const mirrorsDir = join(dir, "mirrors");
      const worktreesDir = join(dir, "worktrees");
      const scratchRoot = join(dir, "scratch");
      const snapshotsDir = join(dir, "snapshots");
      const worktrees = createWorktreeManager({ mirrorsDir, worktreesDir });
      const origin = await createMatmulSampleBareRepo(join(dir, "origin"), "goal-repo");
      await worktrees.ensureBareMirror("goal-repo", origin.bareRepoPath);
      const parsed = parseCampaignYaml(MATMUL_CPU_SAMPLE_YAML);
      assert.ok(parsed.manifest);
      snap = await createJudgeSnapshot(parsed.manifest, {
        snapshotRoot: snapshotsDir,
        forbiddenRoots: [worktreesDir],
      });
      const wall = createWallToolsPlugin();
      const harness = createScriptedGoalWorkerHarness();

      let runJobCalls = 0;
      let advisorCalls = 0;
      const errHash = "3e60642cca6ca46aea6fad085661295ce45119e8b665b4918e705841a7497d53";
      const rawError =
        "git failed: spawn git ENOENT (http://x-access-token:demo_tok_99@127.0.0.1:8800/git/repo.git)";

      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness,
        wall,
        worktrees,
        scratchRoot,
        modelConfig: TEST_MODEL_CFG,
        runJob: async (): Promise<JobRunResult> => {
          runJobCalls += 1;
          return {
            outcome: "crash_infra",
            errorHash: errHash,
            error: rawError,
            passed: false,
          };
        },
        onAdvisor: async () => {
          advisorCalls += 1;
          return {
            finding: { kind: "defect", summary: "Spurious review after infra crash" },
          };
        },
      });

      await engine.dispatch({
        type: "machine.enrolled",
        machineId: "m-v100",
        devices: [{ id: "cuda-0", kind: "cuda", name: "V100" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await engine.dispatch({
        type: "machine.wall_checked",
        machineId: "m-v100",
        passed: true,
        proofDigest: "a".repeat(64),
      });
      await engine.dispatch({
        type: "run.created",
        runId: "run-goal-infra",
        campaignId: "cmp-goal-infra",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          infraCrashLimit: 3,
        },
      });

      // Seed 2 prior infra crashes so goal #1 of this attempt trips infra_paused + degrades m-v100.
      for (let i = 1; i <= 2; i += 1) {
        const jid = `seed-infra-${i}`;
        await engine.dispatch({
          type: "job.dispatched",
          jobId: jid,
          runId: "run-goal-infra",
          laneId: "lane-1",
          machineId: "m-v100",
          deviceIds: ["cuda-0"],
          kind: "experiment",
          deadlineAt: Date.now() + 30_000,
        });
        await engine.dispatch({
          type: "job.finished",
          jobId: jid,
          machineId: "m-v100",
          runId: "run-goal-infra",
          outcome: "crash_infra",
          errorHash: errHash,
        });
      }

      const res = await engine.runGoalAttempt({
        runId: "run-goal-infra",
        laneId: "lane-1",
        attemptId: "att-goal-infra-1",
        repoId: "goal-repo",
        machineId: "m-v100",
        deviceIds: ["cuda-0"],
        snapshotDir: snap.dir,
        editablePaths: ["**"],
        instructions: "Edit candidate.",
        prompt: "Create candidate file.",
        reviewPanel: true,
        goals: [
          { id: "g1", run: "echo g1" },
          { id: "g2", run: "echo g2" },
          { id: "g3", run: "echo g3" },
          { id: "g4", run: "echo g4", review: true },
        ],
      });

      // Must stop after goal #1 (0 phantom jobs for g2..g4).
      assert.equal(runJobCalls, 1, "must break immediately on crash_infra with 0 phantom jobs");
      // Must NOT invoke reviewer advisor or open audit_hold.
      assert.equal(advisorCalls, 0, "must not invoke reviewer after crash_infra / infra_paused");
      assert.equal(res.verdict, undefined, "must not call judgeAndPromote on crash_infra");
      assert.equal(res.promoted, false);
      assert.equal(res.held, false);

      const st = record.getState();
      assert.equal(st.runs["run-goal-infra"]?.status, "paused");
      assert.equal(st.runs["run-goal-infra"]?.advisorsPaused, true);
      assert.equal(st.machines["m-v100"]?.degraded, true);

      // No spurious audit_hold need, and attempt terminalizes cleanly to "aborted" (GOAL-08).
      const auditNeeds = Object.values(st.needs).filter((n) => n.kind === "audit_hold");
      assert.equal(auditNeeds.length, 0, "must not open spurious audit_hold need");
      const att = st.attempts["att-goal-infra-1"];
      assert.equal(att?.status, "aborted");
      assert.ok(att?.abortedReason, "aborted attempt must record abortedReason");
      assert.equal(att?.verdicts.length, 0);

      // infra_paused need summary surfaces human-readable error and redacts credentials.
      const infraNeed = Object.values(st.needs).find((n) => n.kind === "infra_paused");
      assert.ok(infraNeed);
      assert.match(infraNeed.summary, /git failed: spawn git ENOENT/);
      assert.ok(!infraNeed.summary.includes("demo_tok_99"), "need summary must redact credentials");

      // Goal check detail surfaces human-readable error + hash prefix and redacts credentials.
      assert.ok("goalChecks" in res && res.goalChecks && res.goalChecks.length === 1);
      assert.match(res.goalChecks[0]?.detail ?? "", /git failed: spawn git ENOENT/);
      assert.ok(
        !(res.goalChecks[0]?.detail ?? "").includes("demo_tok_99"),
        "goalChecks detail must redact credentials",
      );
    } finally {
      await snap?.cleanup();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("execJob aborts cleanly without invoking runJob when job.dispatched is nooped for a degraded machine", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-p0-noop-"));
    const sql = await createTestPgSql();
    let snap: Awaited<ReturnType<typeof createJudgeSnapshot>> | undefined;
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createPluginHost(TEST_PLUGIN_HOST_OPTS);
      await registerDefaultJudge(pluginHost, {
        aaBlocks: [
          { a1: [10, 10.1], a2: [10.05, 9.95] },
          { a1: [10.02, 9.98], a2: [10.01, 9.99] },
          { a1: [9.97, 10.03], a2: [10.0, 10.02] },
        ],
      });
      const mirrorsDir = join(dir, "mirrors");
      const worktreesDir = join(dir, "worktrees");
      const scratchRoot = join(dir, "scratch");
      const snapshotsDir = join(dir, "snapshots");
      const worktrees = createWorktreeManager({ mirrorsDir, worktreesDir });
      const origin = await createMatmulSampleBareRepo(join(dir, "origin"), "noop-repo");
      await worktrees.ensureBareMirror("noop-repo", origin.bareRepoPath);
      const parsed = parseCampaignYaml(MATMUL_CPU_SAMPLE_YAML);
      assert.ok(parsed.manifest);
      snap = await createJudgeSnapshot(parsed.manifest, {
        snapshotRoot: snapshotsDir,
        forbiddenRoots: [worktreesDir],
      });
      const wall = createWallToolsPlugin();

      let runJobCalls = 0;
      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness: {
          ...createScriptedGoalWorkerHarness(),
          async openSession(spec: HarnessSessionSpec) {
            return {
              sessionId: spec.sessionId,
              async *runTurn(): AsyncIterable<HarnessEvent> {
                const writeTool = spec.tools.find((t) => t.name === "write_file");
                if (writeTool) {
                  await writeTool.execute(
                    { path: "src/noop.txt", content: "hi\n" },
                    { signal: new AbortController().signal, callId: "call-1" },
                  );
                }
                // Simulate machine degrading concurrently during the worker turn before goal jobs run.
                for (let i = 1; i <= 3; i += 1) {
                  const jid = `other-run-crash-${i}`;
                  await record.dispatch({
                    type: "job.dispatched",
                    jobId: jid,
                    runId: "run-other",
                    machineId: "m-deg",
                    deviceIds: ["cpu-0"],
                    kind: "experiment",
                    deadlineAt: Date.now() + 10_000,
                  });
                  await record.dispatch({
                    type: "job.finished",
                    jobId: jid,
                    machineId: "m-deg",
                    runId: "run-other",
                    outcome: "crash_infra",
                  });
                }
                yield { type: "text_delta", delta: "Done." };
                yield { type: "turn_end", stopReason: "end_turn" };
              },
              async steer() {
                return { id: "steer-1", mode: "queued" as const };
              },
              async cancel() {},
              async close() {},
            };
          },
        },
        wall,
        worktrees,
        scratchRoot,
        modelConfig: TEST_MODEL_CFG,
        runJob: async () => {
          runJobCalls += 1;
          return { outcome: "ok", metrics: { primary: 1.0 }, passed: true };
        },
      });

      await engine.dispatch({
        type: "machine.enrolled",
        machineId: "m-deg",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
      });
      await engine.dispatch({
        type: "machine.wall_checked",
        machineId: "m-deg",
        passed: true,
        proofDigest: "a".repeat(64),
      });
      await engine.dispatch({
        type: "run.created",
        runId: "run-other",
        campaignId: "cmp-other",
        mode: "hill_climb",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          infraCrashLimit: 3,
        },
      });
      await engine.dispatch({
        type: "run.created",
        runId: "run-hc-noop",
        campaignId: "cmp-hc-noop",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          infraCrashLimit: 3,
        },
      });

      // Worker turn degrades m-deg mid-attempt -> runGoalAttempt / execJob must NOT invoke runJob!
      const gl = await engine.runGoalAttempt({
        runId: "run-hc-noop",
        laneId: "lane-1",
        attemptId: "att-hc-noop",
        repoId: "noop-repo",
        machineId: "m-deg",
        deviceIds: ["cpu-0"],
        snapshotDir: snap.dir,
        editablePaths: ["**"],
        instructions: "Edit.",
        prompt: "Go.",
        goals: [
          { id: "g1", run: "echo g1" },
          { id: "g2", run: "echo g2" },
        ],
      });

      assert.equal(record.getState().machines["m-deg"]?.degraded, true);
      assert.equal(runJobCalls, 0, "execJob must never call runJob when job.dispatched was nooped");
      assert.equal(gl.verdict, undefined);
      assert.equal("jobOutcome" in gl ? gl.jobOutcome : undefined, "crash_infra");
    } finally {
      await snap?.cleanup();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("bootControlRuntime: machines.reverify recovers degraded machine and surfaces self_test error detail on failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-p0-reverify-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      sql,
      bus,
      dataDir: join(dir, "data"),
      port: 0,
      host: "127.0.0.1",
      natsUrl: "nats://127.0.0.1:4222",
      autoResumeRuns: false,
    });
    try {
      const auth = ownerAuth();
      const tok = await rt.server.door.execute(
        "machines.token_create",
        { label: "recover-node", ttlSeconds: 300 },
        auth,
      );
      const runnerKey = createUser();
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          name: "recover-node",
          publicKey: runnerKey.getPublicKey(),
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [{ id: "cuda-0", kind: "cuda", name: "V100" }],
        },
        auth,
      );
      const machineId = enrolled.machineId;
      const runnerPort = bus.createRunnerPort(machineId);

      try {
        // Initial wall pass + run creation + 3 infra crashes -> machine degraded.
        await rt.server.record.dispatch({
          type: "machine.wall_checked",
          machineId,
          passed: true,
          proofDigest: "1".repeat(64),
        });
        await rt.server.record.dispatch({
          type: "run.created",
          runId: "run-rt-rec",
          campaignId: "cmp-rt-rec",
          mode: "goal",
          config: {
            mode: "goal",
            live: false,
            gitPolicy: { onChampion: "none" },
            infraCrashLimit: 3,
          },
        });
        for (let i = 1; i <= 3; i += 1) {
          const jobId = `exp-rt-crash-${i}`;
          await rt.server.record.dispatch({
            type: "job.dispatched",
            jobId,
            runId: "run-rt-rec",
            laneId: "lane-1",
            machineId,
            deviceIds: ["cuda-0"],
            kind: "experiment",
            deadlineAt: Date.now() + 30_000,
          });
          const pulled = await runnerPort.pullJob(1_000);
          assert.ok(pulled && pulled.job.jobId === jobId);
          await runnerPort.publishJobResult({
            jobId,
            runId: "run-rt-rec",
            machineId,
            outcome: "crash_infra",
            errorHash: "3e60642cca6ca46aea6fad085661295ce45119e8b665b4918e705841a7497d53",
            error: "git failed: spawn git ENOENT",
          });
          await pulled.ack();
        }
        await waitFor(() => rt.server.record.getState().machines[machineId]?.degraded === true);
        const infraNeed = Object.values(rt.server.record.getState().needs).find(
          (n) => n.kind === "infra_paused" && n.runId === "run-rt-rec",
        );
        assert.ok(infraNeed, "expected infra_paused need from NATS job result");
        assert.match(infraNeed.summary, /git failed: spawn git ENOENT/);

        // Trigger reverify -> failing self_test surfaces error detail and keeps degraded=true.
        await rt.server.door.execute("machines.reverify", { machineId }, auth);
        const pFail = await runnerPort.pullJob(1_000);
        assert.ok(pFail && pFail.job.kind === "self_test");
        const failDigest = createHash("sha256")
          .update(`wall-fail:${pFail.job.env?.THERMITE_SELF_TEST_NONCE}`)
          .digest("hex");
        await runnerPort.publishJobResult({
          jobId: pFail.job.jobId,
          runId: pFail.job.runId,
          machineId,
          outcome: "invalid",
          artifactsDigest: failDigest,
          selfTestNonce: pFail.job.selfTestNonce,
          error: "git binary not found on runner host; install git and reverify",
        });
        await pFail.ack();
        await waitFor(() => rt.server.record.getState().machines[machineId]?.wallPassed === false);
        assert.equal(rt.server.record.getState().machines[machineId]?.degraded, true);
        assert.match(
          rt.server.record.getState().machines[machineId]?.wallDetail ?? "",
          /git binary not found/,
        );

        // Trigger reverify again after operator installs git -> passing self_test un-degrades machine!
        await rt.server.door.execute("machines.reverify", { machineId }, auth);
        const pPass = await runnerPort.pullJob(1_000);
        assert.ok(pPass && pPass.job.kind === "self_test");
        const passDigest = createHash("sha256")
          .update(`wall-ok:${pPass.job.env?.THERMITE_SELF_TEST_NONCE}`)
          .digest("hex");
        await runnerPort.publishJobResult({
          jobId: pPass.job.jobId,
          runId: pPass.job.runId,
          machineId,
          outcome: "ok",
          artifactsDigest: passDigest,
          selfTestNonce: pPass.job.selfTestNonce,
        });
        await pPass.ack();
        await waitFor(
          () =>
            rt.server.record.getState().machines[machineId]?.wallPassed === true &&
            rt.server.record.getState().machines[machineId]?.degraded === false,
        );
        const recovered = rt.server.record.getState().machines[machineId];
        assert.equal(recovered?.degraded, false);
        assert.equal(recovered?.infraCrashStreak, 0);
        assert.equal(recovered?.status, "online");
      } finally {
        await runnerPort.close();
      }
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runGoalAttempt stops cleanly when run pauses mid-loop and execJob never calls runJob when job.dispatched returns noop", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-p0-pause-"));
    const sql = await createTestPgSql();
    let snap: Awaited<ReturnType<typeof createJudgeSnapshot>> | undefined;
    try {
      await migrateControlDb(sql);
      const record = await createControlRecord({ sql });
      const pluginHost = createPluginHost(TEST_PLUGIN_HOST_OPTS);
      await registerDefaultJudge(pluginHost, {
        aaBlocks: [
          { a1: [10, 10.1], a2: [10.05, 9.95] },
          { a1: [10.02, 9.98], a2: [10.01, 9.99] },
          { a1: [9.97, 10.03], a2: [10.0, 10.02] },
        ],
      });
      const mirrorsDir = join(dir, "mirrors");
      const worktreesDir = join(dir, "worktrees");
      const scratchRoot = join(dir, "scratch");
      const snapshotsDir = join(dir, "snapshots");
      const worktrees = createWorktreeManager({ mirrorsDir, worktreesDir });
      const origin = await createMatmulSampleBareRepo(join(dir, "origin"), "pause-repo");
      await worktrees.ensureBareMirror("pause-repo", origin.bareRepoPath);
      const parsed = parseCampaignYaml(MATMUL_CPU_SAMPLE_YAML);
      assert.ok(parsed.manifest);
      snap = await createJudgeSnapshot(parsed.manifest, {
        snapshotRoot: snapshotsDir,
        forbiddenRoots: [worktreesDir],
      });
      const wall = createWallToolsPlugin();
      const harness = createScriptedGoalWorkerHarness();

      let runJobCalls = 0;
      let advisorCalls = 0;

      // Case A: Run pauses while goal #1 is executing -> goal #2, reviewer, and judge are skipped.
      const engine = createCampaignEngine({
        record,
        pluginHost,
        harness,
        wall,
        worktrees,
        scratchRoot,
        modelConfig: TEST_MODEL_CFG,
        runJob: async (): Promise<JobRunResult> => {
          runJobCalls += 1;
          await record.dispatch({
            type: "run.status_changed",
            runId: "run-pause-mid",
            status: "paused",
            reason: "operator_pause",
            actor: { principalId: "owner-1", principalKind: "owner_session" },
          });
          return { outcome: "ok", passed: true };
        },
        onAdvisor: async () => {
          advisorCalls += 1;
          return { finding: { kind: "defect", summary: "should not run when paused" } };
        },
      });

      await engine.dispatch({
        type: "machine.enrolled",
        machineId: "m-pause",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
      });
      await engine.dispatch({
        type: "machine.wall_checked",
        machineId: "m-pause",
        passed: true,
        proofDigest: "2".repeat(64),
      });
      await engine.dispatch({
        type: "run.created",
        runId: "run-pause-mid",
        campaignId: "cmp-pause-mid",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      const pauseRes = await engine.runGoalAttempt({
        runId: "run-pause-mid",
        laneId: "lane-1",
        attemptId: "att-pause-1",
        repoId: "pause-repo",
        machineId: "m-pause",
        deviceIds: ["cpu-0"],
        snapshotDir: snap.dir,
        editablePaths: ["**"],
        instructions: "Edit.",
        prompt: "Go.",
        reviewPanel: true,
        goals: [
          { id: "g1", run: "echo g1" },
          { id: "g2", run: "echo g2", review: true },
        ],
      });
      assert.equal(runJobCalls, 1, "must not run goal #2 after run paused during goal #1");
      assert.equal(advisorCalls, 0, "must not invoke reviewer after run paused");
      assert.equal(pauseRes.verdict, undefined);
      assert.equal(record.getState().attempts["att-pause-1"]?.verdicts.length, 0);

      // Case B: Direct execJob noop guard when dispatch("job.dispatched") returns noop (race).
      let noopRunJobCalls = 0;
      const racingRecord = {
        sql: record.sql,
        getState: () => record.getState(),
        listEvents: (s?: number) => record.listEvents(s),
        async dispatch(ev: Parameters<typeof record.dispatch>[0]) {
          if (ev.type === "job.dispatched") {
            // Simulate concurrent machine drain/degrade right as job.dispatched arrives -> reducer noop!
            await record.dispatch({
              type: "machine.status_changed",
              machineId: ev.machineId,
              status: "offline",
            });
          }
          return record.dispatch(ev);
        },
      };
      await record.dispatch({
        type: "run.created",
        runId: "run-race-noop",
        campaignId: "cmp-race-noop",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      const raceEngine = createCampaignEngine({
        record: racingRecord,
        pluginHost,
        harness,
        wall,
        worktrees,
        scratchRoot,
        modelConfig: TEST_MODEL_CFG,
        runJob: async () => {
          noopRunJobCalls += 1;
          return { outcome: "ok", passed: true };
        },
      });

      const raceRes = await raceEngine.runGoalAttempt({
        runId: "run-race-noop",
        laneId: "lane-1",
        attemptId: "att-race-1",
        repoId: "pause-repo",
        machineId: "m-pause",
        deviceIds: ["cpu-0"],
        snapshotDir: snap.dir,
        editablePaths: ["**"],
        instructions: "Edit.",
        prompt: "Go.",
        goals: [{ id: "g1", run: "echo g1" }],
      });
      assert.equal(noopRunJobCalls, 0, "execJob must not call runJob if job.dispatched was nooped");
      assert.equal(raceRes.verdict, undefined);
      assert.ok("goalChecks" in raceRes && raceRes.goalChecks?.[0]?.detail?.includes("offline"));
    } finally {
      await snap?.cleanup();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CRIT-01: Control 5s clock.tick loop enforces 30s boot grace, expires stale runners, and triggers audit_timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thermite-p0-clock-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();

    let nowMs = 1_000_000;
    const waiters: Array<{
      wakeAt: number;
      resolve: (ok: boolean) => void;
      cleanup: () => void;
    }> = [];
    const fakeClock: Clock = {
      now: () => nowMs,
      sleep(ms, signal) {
        if (signal?.aborted) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
          const entry = {
            wakeAt: nowMs + Math.max(0, ms),
            resolve,
            cleanup: () => signal?.removeEventListener("abort", onAbort),
          };
          const onAbort = () => {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve(false);
          };
          waiters.push(entry);
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };
    const advanceClock = async (ms: number) => {
      nowMs += ms;
      const ready = waiters.filter((w) => w.wakeAt <= nowMs);
      for (const w of ready) {
        const idx = waiters.indexOf(w);
        if (idx >= 0) waiters.splice(idx, 1);
        w.cleanup();
        w.resolve(true);
      }
      for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
    };

    const hangingAuditorHarness: HarnessPlugin = {
      id: "hang-auditor",
      name: "hang-auditor",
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
          async *runTurn(_prompt, turnOpts) {
            await new Promise<void>((resolve) => {
              const sig = turnOpts?.signal;
              if (sig?.aborted) return resolve();
              sig?.addEventListener("abort", () => resolve(), { once: true });
            });
            yield { type: "turn_end", stopReason: "cancelled" };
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
      bus,
      harness: hangingAuditorHarness,
      dataDir: join(dir, "data"),
      port: 0,
      host: "127.0.0.1",
      natsUrl: "nats://127.0.0.1:4222",
      autoResumeRuns: false,
      clock: fakeClock,
      clockTickMs: 5_000,
      bootGraceMs: 30_000,
    });
    try {
      await rt.server.providerStore?.connectProvider({
        kind: "openai",
        name: "Stub OpenAI",
        apiKey: "test-key-clock",
        enabled: true,
      });
      await rt.server.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-clock",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
      });
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-clock",
        passed: true,
        proofDigest: "4".repeat(64),
      });
      await rt.server.record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-clock",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });

      // Within 30s boot grace window (t0 + 20s): machine stays online.
      await advanceClock(20_000);
      assert.equal(rt.server.record.getState().machines["m-clock"]?.status, "online");

      // Advance past boot grace (t0 + 30s) AND heartbeat timeout (>30s since t0 -> t0 + 65s): flips offline!
      await advanceClock(45_000);
      await waitFor(() => rt.server.record.getState().machines["m-clock"]?.status === "offline");
      assert.equal(rt.server.record.getState().machines["m-clock"]?.status, "offline");

      // Create a valid campaign + bring m-clock back online so run-clock-aud stays "running" while auditor hangs.
      const auth = ownerAuth();
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );
      await rt.server.record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-clock",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      await rt.server.record.dispatch({
        type: "run.created",
        runId: "run-clock-aud",
        campaignId: cmp.campaignId,
        mode: "hill_climb",
        repoId: "matmul-cpu",
        campaignYaml: MATMUL_CPU_SAMPLE_YAML,
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          auditTimeoutMs: 10_000,
          onAuditTimeout: "need_owner",
        },
      });
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId: "run-clock-aud",
        laneId: "lane-1",
        attemptId: "att-clock-1",
        commitRef: "b".repeat(40),
        summary: "Audit timeout candidate",
      });
      await rt.server.record.dispatch({
        type: "attempt.judged",
        runId: "run-clock-aud",
        attemptId: "att-clock-1",
        verdict: { outcome: "improve", score: 1, metricDelta: 1, summary: "Better" },
        judgePlugin: "statistical-judge",
        judgeVersion: "1.0.0",
      });
      assert.ok(rt.server.record.getState().runs["run-clock-aud"]?.pendingAudits["att-clock-1"]);

      // Advance past auditTimeoutMs (10s) -> clock.tick opens audit_timeout Need and holds attempt!
      await advanceClock(15_000);
      await waitFor(() =>
        Object.values(rt.server.record.getState().needs).some(
          (n) => n.runId === "run-clock-aud" && n.kind === "audit_timeout",
        ),
      );
      assert.equal(rt.server.record.getState().attempts["att-clock-1"]?.status, "held");
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("HIGH-03 / HIGH-09 / MED-01: degradedReason exposed, infra_paused resolve auto-queues ctrl-lane reverify without no_machine, and heartbeat cancel mirror re-emits cancel", async () => {
    const dir = await mkdtemp(join(tmpdir(), "thm-p2-infra-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    let nowMs = 1_750_000_000_000;
    const clock = {
      now: () => nowMs,
      sleep: async () => false,
    };
    const harness: HarnessPlugin = {
      id: "mock-p2-infra",
      name: "Mock P2 Infra",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "none",
        durableResume: false,
        interactiveTerminal: false,
        supportsResearch: false,
        compactionControl: "native_only",
      },
      supportsAuth: () => true,
      openSession: async (spec) => ({
        sessionId: spec.sessionId,
        async *runTurn() {
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        steer: async () => ({ id: "st", mode: "queued" }),
        cancel: async () => {},
        close: async () => {},
      }),
    };
    const rt = await bootControlRuntime({
      dataDir: dir,
      sql,
      bus,
      clock,
      harness,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
      trialPollMs: 50,
    });
    try {
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_p2_infra",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);
      const auth = ownerAuth();
      const tok = await rt.server.door.execute(
        "machines.token_create",
        { label: "gpu-ctrl", ttlSeconds: 300 },
        auth,
      );
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          publicKey: createUser().getPublicKey(),
          name: "gpu-ctrl",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", cpuCores: 4 }],
        },
        auth,
      );
      const mid = enrolled.machineId;
      const runnerPort = bus.createRunnerPort(mid);
      const selfTestJobIds: string[] = [];

      // Heartbeat advertising ctrlLane: true -> triggers initial wall probe on ctrl lane!
      await runnerPort.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
        runtimeCapabilities: { ctrlLane: true },
      });
      const initialProbe = await runnerPort.pullCtrlJob(2_000);
      assert.ok(initialProbe && initialProbe.job.kind === "self_test");
      assert.equal(
        bus.dispatchedLanes.get(initialProbe.job.jobId),
        "ctrl",
        "self_test must route to ctrl lane when runner advertises ctrlLane: true",
      );
      await initialProbe.ack();
      await runnerPort.publishJobResult({
        jobId: initialProbe.job.jobId,
        machineId: mid,
        outcome: "ok",
        artifactsDigest: "a".repeat(64),
        selfTestNonce: initialProbe.job.selfTestNonce,
      });
      await waitFor(() => rt.server.record.getState().machines[mid]?.wallPassed === true);

      // Create run and trip Breaker 1 (3 crash_infra)
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
        auth,
      );
      await rt.server.record.dispatch({
        type: "run.created",
        runId: "run-p2-deg",
        campaignId: cmp.campaignId,
        mode: "hill_climb",
        repoId: "matmul-cpu",
        campaignYaml: MATMUL_CPU_SAMPLE_YAML,
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: { machineId: mid },
        },
      });
      for (let i = 1; i <= 3; i += 1) {
        const jid = `job:run-p2-deg:crash-${i}`;
        await rt.server.record.dispatch({
          type: "job.dispatched",
          jobId: jid,
          runId: "run-p2-deg",
          laneId: "lane-1",
          machineId: mid,
          deviceIds: ["cpu-0"],
          kind: "measure",
          deadlineAt: nowMs + 60_000,
        });
        await rt.server.record.dispatch({
          type: "job.finished",
          jobId: jid,
          runId: "run-p2-deg",
          machineId: mid,
          outcome: "crash_infra",
          error: "cuda init failed: ECC error",
        });
      }
      const machDetail = await rt.server.door.execute("machines.get", { machineId: mid }, auth);
      assert.equal(machDetail.degraded, true);
      assert.match(machDetail.degradedReason ?? "", /3 consecutive infra crashes.*ECC error/i);
      assert.equal(machDetail.infraCrashStreak, 3);
      assert.equal(machDetail.runtimeCapabilities?.ctrlLane, true);

      const infraNeed = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === "run-p2-deg" && n.kind === "infra_paused" && n.status === "open",
      );
      assert.ok(infraNeed);

      // Resolve infra_paused with approve -> Control MUST auto-queue reverifyMachineWall on ctrl lane instead of bouncing into no_machine!
      await rt.server.door.execute(
        "needs.resolve",
        { needId: infraNeed.needId, runId: "run-p2-deg", resolution: "approve" },
        auth,
      );
      const reverifyProbe = await runnerPort.pullCtrlJob(2_000);
      assert.ok(
        reverifyProbe && reverifyProbe.job.kind === "self_test",
        "resolving infra_paused on degraded pool must auto-queue self_test reverify",
      );
      selfTestJobIds.push(reverifyProbe.job.jobId);
      assert.equal(bus.dispatchedLanes.get(reverifyProbe.job.jobId), "ctrl");
      // Must NOT have opened a no_machine Need!
      const noMachineNeed = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === "run-p2-deg" && n.kind === "custom" && n.status === "open",
      );
      assert.equal(noMachineNeed, undefined, "must not bounce straight into no_machine");

      // Passing self_test clears degraded + degradedReason cleanly
      await reverifyProbe.ack();
      await runnerPort.publishJobResult({
        jobId: reverifyProbe.job.jobId,
        machineId: mid,
        outcome: "ok",
        artifactsDigest: "b".repeat(64),
        selfTestNonce: reverifyProbe.job.selfTestNonce,
      });
      await waitFor(() => rt.server.record.getState().machines[mid]?.degraded === false);
      const recoveredDetail = await rt.server.door.execute(
        "machines.get",
        { machineId: mid },
        auth,
      );
      assert.equal(recoveredDetail.degraded, false);
      assert.equal(recoveredDetail.degradedReason, undefined);

      // MED-01 heartbeat cancel mirror: when runner reports an already-finished or cancelling job in activeJobs, Control re-emits cancelJob!
      const cancelsBefore = bus.cancels.length;
      nowMs += 5_000;
      await runnerPort.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: ["job:run-p2-deg:crash-3"],
      });
      await waitFor(() =>
        bus.cancels
          .slice(cancelsBefore)
          .some((c) => c.machineId === mid && c.jobId === "job:run-p2-deg:crash-3"),
      );

      await rt.server.door.execute("runs.close", { runId: "run-p2-deg", reason: "done" }, auth);
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
