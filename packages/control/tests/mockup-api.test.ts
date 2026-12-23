import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessSessionSpec,
} from "@thermite/core/plugin";
import { createLibfxHarnessPlugin } from "@thermite/harness-libfx";
import {
  bootControlRuntime,
  buildTurnInstructions,
  commitTrialChanges,
  createCampaignEngine,
  createControlRecord,
  createControlServer,
  createJudgeSnapshot,
  createMatmulSampleBareRepo,
  createWallToolsPlugin,
  createWorktreeManager,
  listProviderModels,
  MATMUL_CPU_JUDGE_FILES,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
  manifestToRunConfig,
  migrateControlDb,
  parseCampaignYaml,
  registerDefaultJudge,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const DEFAULT_AA_BLOCKS = [
  { a1: [10.0, 10.1, 9.9, 10.0], a2: [10.0, 10.05, 9.95, 10.0] },
  { a1: [10.0, 10.02, 9.98, 10.0], a2: [10.01, 9.99, 10.0, 10.0] },
  { a1: [10.0, 10.01, 9.99, 10.0], a2: [10.0, 10.0, 10.0, 10.0] },
] as const;

function createMockPluginHost() {
  return createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("Unexpected callAction");
    },
  });
}

test("scheduler propagates turn_end error/cancelled instead of masking as 'No changes to commit', and runtime wires onCredentials", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-turn-err-"));
  const sql = await createTestPgSql();
  const [mirrorsDir, worktreesDir, scratchRoot, snapRoot] = [
    path.join(dir, "mirrors"),
    path.join(dir, "worktrees"),
    path.join(dir, "scratch"),
    path.join(dir, "snapshots"),
  ];
  let snapshot: Awaited<ReturnType<typeof createJudgeSnapshot>> | null = null;
  try {
    await migrateControlDb(sql);
    await createMatmulSampleBareRepo(mirrorsDir, "matmul-cpu");
    const parsed = parseCampaignYaml(MATMUL_CPU_SAMPLE_YAML);
    assert.ok(parsed.manifest);
    snapshot = await createJudgeSnapshot(parsed.manifest, {
      snapshotRoot: snapRoot,
      judgeFiles: MATMUL_CPU_JUDGE_FILES,
      forbiddenRoots: [worktreesDir],
    });
    const snapshotDir = snapshot.dir;
    const record = await createControlRecord({ sql });
    const pluginHost = createMockPluginHost();
    await registerDefaultJudge(pluginHost, { aaBlocks: DEFAULT_AA_BLOCKS });

    await record.dispatch({
      type: "machine.enrolled",
      machineId: "m-err",
      devices: [{ id: "cpu-0", kind: "cpu", name: "Test CPU", capabilities: ["cpu"] }],
      wallPlugin: "wall-tools",
      wallVersion: "1.0.0",
    });
    await record.dispatch({
      type: "machine.wall_checked",
      machineId: "m-err",
      passed: true,
      proofDigest: "a".repeat(64),
    });
    await record.dispatch({
      type: "run.created",
      runId: "run-err",
      campaignId: "cmp-err",
      mode: "hill_climb",
      config: manifestToRunConfig(parsed.manifest),
    });

    const worktrees = createWorktreeManager({ mirrorsDir, worktreesDir });
    const wall = createWallToolsPlugin();

    // 1. Real libfx harness receiving HTTP 400 JSON body -> surfaces provider error, NEVER "No changes to commit"
    const libfx400 = createLibfxHarnessPlugin({
      async fetch() {
        return new Response(
          JSON.stringify({ error: { message: "Unsupported reasoning parameter for model" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      },
    });
    const engine400 = createCampaignEngine({
      record,
      pluginHost,
      harness: libfx400,
      wall,
      worktrees,
      runJob: async () => ({ outcome: "ok" }),
      modelConfig: {
        model: { id: "gpt-5" },
        provider: {
          id: "mock-openai",
          authKind: "api_key",
          apiShape: "openai_chat",
          baseUrl: "http://127.0.0.1/mock-v1",
        },
        credentials: async () => ({ apiKey: "mock-key" }),
      },
      scratchRoot,
    });
    await assert.rejects(
      () =>
        engine400.runHillClimbAttempt({
          runId: "run-err",
          laneId: "lane-1",
          attemptId: "att-400",
          repoId: "matmul-cpu",
          machineId: "m-err",
          deviceIds: ["cpu-0"],
          editablePaths: ["src/matmul.mjs"],
          instructions: "Optimize matmul.",
          prompt: "Improve src/matmul.mjs",
          snapshotDir,
        }),
      (err: unknown) => {
        assert.ok(isThermiteError(err));
        assert.equal(err.code, "INTERNAL");
        assert.ok(err.message.includes("Model turn failed: Provider HTTP 400:"));
        assert.ok(err.message.includes("Unsupported reasoning parameter for model"));
        assert.equal(err.message.includes("No changes to commit"), false);
        return true;
      },
    );

    // 2. Cancelled turn_end -> surfaces "Model turn stopped (cancelled)" + verifies onCredentials forwarding
    let seenOnCredentials: HarnessSessionSpec["onCredentials"];
    const cancelHarness: HarnessPlugin = {
      id: "stub-cancel",
      name: "stub-cancel",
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
        seenOnCredentials = spec.onCredentials;
        return {
          sessionId: spec.sessionId,
          async *runTurn(): AsyncIterable<HarnessEvent> {
            yield { type: "turn_end", stopReason: "cancelled" };
          },
          steer: async () => ({ id: "s1", mode: "queued" }),
          cancel: async () => {},
          close: async () => {},
        };
      },
    };
    const refreshed: Record<string, unknown>[] = [];
    const engineCancel = createCampaignEngine({
      record,
      pluginHost,
      harness: cancelHarness,
      wall,
      worktrees,
      runJob: async () => ({ outcome: "ok" }),
      modelConfig: {
        model: { id: "gpt-5" },
        provider: { id: "codex-p", authKind: "chatgpt_plan", apiShape: "plan" },
        credentials: async () => ({ accessToken: "old-tok", refreshToken: "old-ref" }),
        onCredentials: async (next) => {
          refreshed.push(next);
        },
      },
      scratchRoot,
    });
    await assert.rejects(
      () =>
        engineCancel.runHillClimbAttempt({
          runId: "run-err",
          laneId: "lane-1",
          attemptId: "att-cancel",
          repoId: "matmul-cpu",
          machineId: "m-err",
          deviceIds: ["cpu-0"],
          editablePaths: ["src/matmul.mjs"],
          instructions: "Optimize matmul.",
          prompt: "Improve src/matmul.mjs",
          snapshotDir,
        }),
      (err: unknown) => {
        assert.ok(isThermiteError(err));
        assert.equal(err.code, "INTERNAL");
        assert.equal(err.message, "Model turn stopped (cancelled)");
        return true;
      },
    );
    assert.ok(seenOnCredentials, "scheduler must forward onCredentials into openSession");
    await seenOnCredentials({ accessToken: "new-tok", refreshToken: "new-ref" });
    assert.deepEqual(refreshed, [{ accessToken: "new-tok", refreshToken: "new-ref" }]);

    // 3. bootControlRuntime wires onCredentials -> providerStore.updateCredentials + strengthens worker prompt
    const rtDir = path.join(dir, "runtime");
    const rtSql = await createTestPgSql();
    const rtBus = createTestBus();
    let capturedPrompt = "";
    let capturedInstructions = "";
    let runtimeOnCredentials: HarnessSessionSpec["onCredentials"];
    const rtHarness: HarnessPlugin = {
      id: "rt-stub",
      name: "rt-stub",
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
        if (spec.role !== "worker") {
          return {
            sessionId: spec.sessionId,
            async *runTurn(): AsyncIterable<HarnessEvent> {
              yield { type: "turn_end", stopReason: "end_turn" };
            },
            steer: async () => ({ id: "s1", mode: "queued" }),
            cancel: async () => {},
            close: async () => {},
          };
        }
        capturedInstructions = spec.instructions;
        runtimeOnCredentials = spec.onCredentials;
        return {
          sessionId: spec.sessionId,
          async *runTurn(prompt): AsyncIterable<HarnessEvent> {
            capturedPrompt = prompt;
            await spec.onCredentials?.({
              accessToken: "refreshed-access-token",
              refreshToken: "refreshed-refresh-token",
              expiresAt: 1_999_999_999_000,
            });
            yield { type: "turn_end", stopReason: "error", error: "Provider HTTP 400: test stop" };
          },
          steer: async () => ({ id: "s1", mode: "queued" }),
          cancel: async () => {},
          close: async () => {},
        };
      },
    };
    const rt = await bootControlRuntime({
      sql: rtSql,
      bus: rtBus,
      dataDir: rtDir,
      port: 0,
      noAuthLoopback: true,
      harness: rtHarness,
      maxAttemptsPerRun: 1,
      trialPollMs: 10,
    });
    try {
      const client = createThermiteClient({ baseUrl: rt.url });
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        kind: "openai-chatgpt",
        accessToken: "initial-access",
        refreshToken: "initial-refresh",
        accountId: "acct-1",
      });
      const tok = await client.call("machines.token_create", { label: "rt-runner" });
      const enr = await client.call("machines.enroll", {
        token: tok.token,
        publicKey: createUser().getPublicKey(),
        name: "rt-box",
        wallPlugin: "wall-tools",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "Local CPU (8 cores)", capabilities: ["cpu"] }],
      });
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId: enr.machineId,
        passed: true,
        proofDigest: "b".repeat(64),
      });
      const cmp = await client.call("campaigns.create", {
        name: "matmul-cpu",
        yaml: MATMUL_CPU_SAMPLE_YAML,
      });
      const run = await client.call("runs.start", { campaignId: cmp.campaignId });
      for (let i = 0; i < 60 && !runtimeOnCredentials; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(runtimeOnCredentials, "runtime must wire onCredentials into harness session");
      const savedCreds = await rt.server.providerStore.resolveCredentials(prov.id);
      assert.equal(savedCreds.accessToken, "refreshed-access-token");
      assert.equal(savedCreds.refreshToken, "refreshed-refresh-token");
      assert.equal(savedCreds.expiresAt, 1_999_999_999_000);
      assert.ok(
        capturedInstructions.includes("list_files") &&
          capturedInstructions.includes("read_file") &&
          capturedInstructions.includes("edit_file") &&
          capturedInstructions.includes("write_file"),
      );
      assert.ok(
        capturedPrompt.includes("run_experiment") && capturedPrompt.includes("submit_attempt"),
      );
      await client.call("runs.close", { runId: run.runId, reason: "done" });
    } finally {
      await rt.close();
      await rtSql.end();
    }
  } finally {
    await snapshot?.cleanup().catch(() => {});
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("enriched runs.list/runs.get/attempts.list/machines.list + 4 new REST endpoints (/v1/campaigns, /v1/events, diff, directives)", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-mockup-api-"));
  const reposDir = path.join(dir, "repos");
  const worktreesDir = path.join(dir, "worktrees");
  const sql = await createTestPgSql();
  let fakeNow = 1_760_000_000_000;
  const ctl = await createControlServer({
    sql,
    reposDir,
    port: 0,
    noAuthLoopback: false,
    now: () => fakeNow,
    gitPreflightCache: createMockGitPreflightCache(),
  });

  try {
    // Bootstrap owner + create viewer & scoped tokens
    const bootRes = await fetch(`${ctl.url}/v1/auth/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "owner", password: "super-strong-password" }),
    });
    assert.equal(bootRes.status, 201);
    const cookie = (bootRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const ownerClient = createThermiteClient({ baseUrl: ctl.url, headers: { cookie } });

    const viewerTok = await ownerClient.call("tokens.create", {
      label: "viewer-1",
      principalKind: "operator_token",
      profile: "viewer",
    });
    const operatorTok = await ownerClient.call("tokens.create", {
      label: "op-1",
      principalKind: "operator_token",
      profile: "operator",
    });

    // Prepare a real bare mirror & commit a real matmul optimization for diff endpoint test
    await createMatmulSampleBareRepo(reposDir, "matmul-cpu");
    const wtMgr = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir });
    const wt = await wtMgr.createTrialWorktree({ repoId: "matmul-cpu", trialId: "trial-diff-1" });
    let realCommitRef = "";
    try {
      await fs.writeFile(
        path.join(wt.worktreeDir, "src", "matmul.mjs"),
        MATMUL_CPU_OPTIMIZED_KERNEL,
        "utf8",
      );
      const committed = await commitTrialChanges(wt.worktreeDir, {
        editablePaths: ["src/matmul.mjs"],
        message: "Cache-friendly i-k-j kernel",
      });
      realCommitRef = committed.commitRef;
    } finally {
      await wt.destroy();
    }

    // Enroll machine + push heartbeat telemetry & activeJobs
    const join = await ownerClient.call("machines.token_create", { label: "ws-box" });
    const enr = await ownerClient.call("machines.enroll", {
      token: join.token,
      publicKey: createUser().getPublicKey(),
      name: "workstation-1",
      wallPlugin: "wall-os",
      wallVersion: "1.0.0",
      devices: [
        {
          id: "cpu-0",
          kind: "cpu",
          name: "Ryzen 9 7950X (16 cores)",
          cpuCores: 16,
          memoryBytes: 64 * 1024 * 1024 * 1024,
          capabilities: ["cpu"],
        },
      ],
    });
    await ctl.record.dispatch({
      type: "machine.wall_checked",
      machineId: enr.machineId,
      passed: true,
      proofDigest: "c".repeat(64),
    });
    await ctl.record.dispatch({
      type: "machine.heartbeat",
      machineId: enr.machineId,
      devices: [
        {
          id: "cpu-0",
          utilizationPct: 42.5,
          memoryUsedBytes: 8_589_934_592,
          temperatureC: 61.2,
          drained: true,
        },
      ],
      activeJobs: ["job-live-1"],
    });

    // Verify machines.list and machines.get expose activeJobs + telemetry
    const mList = await ownerClient.call("machines.list", {});
    assert.equal(mList.machines.length, 1);
    assert.deepEqual(mList.machines[0]?.activeJobs, ["job-live-1"]);
    assert.deepEqual(mList.machines[0]?.telemetry, [
      {
        id: "cpu-0",
        utilizationPct: 42.5,
        memoryUsedBytes: 8_589_934_592,
        temperatureC: 61.2,
        drained: true,
      },
    ]);
    const mGet = await ownerClient.call("machines.get", { machineId: enr.machineId });
    assert.deepEqual(mGet.activeJobs, ["job-live-1"]);
    assert.equal(mGet.telemetry?.[0]?.temperatureC, 61.2);

    // Create two campaigns at different timestamps to test GET /v1/campaigns DESC ordering
    fakeNow = 1_760_000_010_000;
    const cmp1 = await ownerClient.call("campaigns.create", {
      name: "matmul-cpu",
      yaml: MATMUL_CPU_SAMPLE_YAML,
      repoUrl: "https://example.test/matmul-cpu.git",
    });
    fakeNow = 1_760_000_020_000;
    const cmp2 = await ownerClient.call("campaigns.create", {
      name: "second-goal",
      yaml: "name: second-goal\nmode: goal\ngoals:\n  - id: g1\n    run: npm test\n",
    });

    // Start a run on cmp1, submit & judge 3 attempts (promoted, held, invalid), add gitSync + active job
    fakeNow = 1_760_000_030_000;
    const run1 = await ownerClient.call("runs.start", {
      campaignId: cmp1.campaignId,
      resources: { machineId: enr.machineId, cpuCores: 8 },
    });
    const run2 = await ownerClient.call("runs.start", { campaignId: cmp2.campaignId });

    fakeNow = 1_760_000_040_000;
    await ctl.record.dispatch({
      type: "attempt.submitted",
      runId: run1.runId,
      laneId: "lane-1",
      attemptId: "att-1",
      commitRef: realCommitRef,
      summary: "Cache-friendly i-k-j kernel",
      usage: {
        inputTokens: 12_000,
        outputTokens: 1_500,
        cacheReadTokens: 6_000,
        cacheWriteTokens: 800,
        reasoningTokens: 250,
        costUsd: 0.032,
        calls: 3,
      },
    });
    await ctl.record.dispatch({
      type: "attempt.judged",
      runId: run1.runId,
      attemptId: "att-1",
      judgePlugin: "thermite-stat-judge",
      judgeVersion: "1.0.0",
      verdict: {
        outcome: "improve",
        metricDelta: 25,
        score: 0.2231,
        summary: "improve (significant_improvement): delta=25.00%",
        metrics: { primary: 8.0, extra: { baselinePrimary: 10.0 } },
      },
    });
    await ctl.record.dispatch({
      type: "advisor.completed",
      runId: run1.runId,
      role: "auditor",
      targetId: "att-1",
      finding: { kind: "clean", summary: "clean" },
    });
    await ctl.record.dispatch({
      type: "attempt.promoted",
      runId: run1.runId,
      attemptId: "att-1",
      commitRef: realCommitRef,
      metricDelta: 25,
      actor: { principalId: "owner:owner", principalKind: "owner_session" },
    });
    await ctl.record.dispatch({
      type: "git.sync_finished",
      runId: run1.runId,
      attemptId: "att-1",
      ok: true,
      ref: "refs/heads/thermite/matmul-cpu",
    });

    fakeNow = 1_760_000_050_000;
    await ctl.record.dispatch({
      type: "attempt.submitted",
      runId: run1.runId,
      laneId: "lane-1",
      attemptId: "att-2",
      parentId: "att-1",
      commitRef: "deadbeef0000",
      summary: "Unrolled attempt under audit",
      usage: {
        inputTokens: 8_000,
        outputTokens: 1_000,
        cacheReadTokens: 4_000,
        cacheWriteTokens: 200,
        costUsd: null,
        calls: 2,
      },
    });
    await ctl.record.dispatch({
      type: "attempt.judged",
      runId: run1.runId,
      attemptId: "att-2",
      judgePlugin: "thermite-stat-judge",
      judgeVersion: "1.0.0",
      verdict: {
        outcome: "improve",
        metricDelta: 12.5,
        score: 0.1178,
        summary: "improve: delta=12.50%",
        metrics: { primary: 7.0, extra: { baselinePrimary: 8.0 } },
      },
    });
    await ctl.record.dispatch({
      type: "need.opened",
      runId: run1.runId,
      needId: "need-hold-1",
      kind: "audit_hold",
      scope: { attemptId: "att-2" },
      summary: "Verify numerical tolerance",
    });

    fakeNow = 1_760_000_060_000;
    await ctl.record.dispatch({
      type: "attempt.submitted",
      runId: run1.runId,
      laneId: "lane-2",
      attemptId: "att-3",
      parentId: "att-1",
      commitRef: "0000badc0ffe",
      summary: "Broken build attempt",
    });
    await ctl.record.dispatch({
      type: "attempt.invalidated",
      runId: run1.runId,
      attemptId: "att-3",
      reason: "Invalid build output",
      actor: { principalId: "owner:owner", principalKind: "owner_session" },
    });
    await ctl.record.dispatch({
      type: "job.dispatched",
      jobId: "job-lane-2-active",
      runId: run1.runId,
      laneId: "lane-2",
      machineId: enr.machineId,
      deviceIds: ["cpu-0"],
      kind: "measure",
      deadlineAt: fakeNow + 60_000,
    });
    await ctl.record.dispatch({
      type: "usage.recorded",
      runId: run1.runId,
      laneId: "lane-2",
      role: "worker",
      usage: {
        inputTokens: 2_500,
        outputTokens: 400,
        cacheReadTokens: 1_000,
        cacheWriteTokens: 0,
        reasoningTokens: 50,
        costUsd: 0.008,
        calls: 1,
      },
    });

    // 1. Enriched runs.list & runs.get
    const listedRuns = await ownerClient.call("runs.list", { campaignId: cmp1.campaignId });
    assert.equal(listedRuns.runs.length, 1);
    const rSummary = listedRuns.runs[0];
    assert.ok(rSummary);
    assert.equal(rSummary.campaignName, "matmul-cpu");
    assert.equal(rSummary.metricName, "time_ms");
    assert.equal(rSummary.metricDirection, "min");
    assert.equal(rSummary.gitOnChampion, "push");
    assert.equal(rSummary.gitBranch, "thermite/matmul-cpu");
    assert.equal(rSummary.attemptsCount, 3);
    assert.equal(rSummary.promotedCount, 1);
    assert.equal(rSummary.heldCount, 1);
    assert.equal(rSummary.invalidCount, 1);
    assert.equal(rSummary.openNeedsCount, 1);
    assert.equal(rSummary.baselineMetric, 10.0);
    assert.equal(rSummary.championMetric, 8.0);
    assert.equal(rSummary.championDeltaPct, 20);
    assert.deepEqual(rSummary.sparkline, [8.0, 7.0]);
    assert.equal(rSummary.assignedMachineName, "workstation-1");
    assert.equal(rSummary.assignedDeviceLabel, "Ryzen 9 7950X (16 cores)");
    const expectedRunUsage = {
      inputTokens: 22_500,
      outputTokens: 2_900,
      cacheReadTokens: 11_000,
      cacheWriteTokens: 1_000,
      reasoningTokens: 300,
      costUsd: 0.04,
      calls: 6,
    };
    assert.deepEqual(rSummary.usage, expectedRunUsage);

    const rDetail = await ownerClient.call("runs.get", { runId: run1.runId });
    assert.deepEqual(rDetail.usage, expectedRunUsage);
    assert.equal((await ownerClient.call("runs.get", { runId: run2.runId })).usage, undefined);
    assert.equal(rDetail.infraCrashStreak, 0);
    assert.equal(rDetail.gitSync?.ok, true);
    assert.equal(rDetail.gitSync?.ref, "refs/heads/thermite/matmul-cpu");
    assert.equal(rDetail.lanes?.length, 2);
    assert.equal(
      rDetail.lanes?.find((l) => l.laneId === "lane-2")?.activeJobId,
      "job-lane-2-active",
    );
    assert.deepEqual(rDetail.directives, []);

    // 2. Enriched attempts.list
    const attList = await ownerClient.call("attempts.list", { runId: run1.runId });
    assert.equal(attList.attempts.length, 3);
    const a1 = attList.attempts.find((a) => a.attemptId === "att-1");
    const a2 = attList.attempts.find((a) => a.attemptId === "att-2");
    assert.equal(a1?.judgePlugin, "thermite-stat-judge");
    assert.equal(a1?.verdictOutcome, "improve");
    assert.equal(a1?.baselinePrimary, 10.0);
    assert.equal(a1?.candidatePrimary, 8.0);
    assert.equal(a1?.metricDelta, 25);
    assert.ok(a1?.verdictSummary?.includes("significant_improvement"));
    assert.equal(a1?.createdAt, new Date(1_760_000_040_000).toISOString());
    assert.deepEqual(a1?.usage, {
      inputTokens: 12_000,
      outputTokens: 1_500,
      cacheReadTokens: 6_000,
      cacheWriteTokens: 800,
      reasoningTokens: 250,
      costUsd: 0.032,
      calls: 3,
    });
    assert.equal(a2?.parentId, "att-1");
    assert.equal(a2?.baselinePrimary, 8.0);
    assert.equal(a2?.candidatePrimary, 7.0);
    assert.deepEqual(a2?.usage, {
      inputTokens: 8_000,
      outputTokens: 1_000,
      cacheReadTokens: 4_000,
      cacheWriteTokens: 200,
      costUsd: null,
      calls: 2,
    });
    const a3 = attList.attempts.find((a) => a.attemptId === "att-3");
    assert.equal(a3?.usage, undefined);

    // 3. GET /v1/campaigns (authz + DESC order + campaignIds scope)
    assert.equal((await fetch(`${ctl.url}/v1/campaigns`)).status, 401);
    const cmpRes = await fetch(`${ctl.url}/v1/campaigns`, {
      headers: { authorization: `Bearer ${viewerTok.token}` },
    });
    assert.equal(cmpRes.status, 200);
    const cmpBody = (await cmpRes.json()) as {
      campaigns: Array<{ campaignId: string; name: string; repoUrl: string | null }>;
    };
    assert.equal(cmpBody.campaigns.length, 2);
    assert.equal(cmpBody.campaigns[0]?.campaignId, cmp2.campaignId);
    assert.equal(cmpBody.campaigns[1]?.campaignId, cmp1.campaignId);
    assert.equal(cmpBody.campaigns[1]?.repoUrl, "https://example.test/matmul-cpu.git");

    const scopedCampTok = await ownerClient.call("tokens.create", {
      label: "scoped-cmp1",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { campaignIds: [cmp1.campaignId] },
    });
    const scopedCmpRes = await fetch(`${ctl.url}/v1/campaigns`, {
      headers: { authorization: `Bearer ${scopedCampTok.token}` },
    });
    assert.equal(scopedCmpRes.status, 200);
    const scopedCmpBody = (await scopedCmpRes.json()) as {
      campaigns: Array<{ campaignId: string }>;
    };
    assert.deepEqual(
      scopedCmpBody.campaigns.map((c) => c.campaignId),
      [cmp1.campaignId],
    );

    // 4. GET /v1/events (DESC default, ASC with sinceSeq, filters, clamping, validation, scope)
    assert.equal((await fetch(`${ctl.url}/v1/events`)).status, 401);
    const evDescRes = await fetch(`${ctl.url}/v1/events?runId=${run1.runId}&limit=5`, {
      headers: { authorization: `Bearer ${viewerTok.token}` },
    });
    assert.equal(evDescRes.status, 200);
    const evDesc = (await evDescRes.json()) as {
      events: Array<{ seq: number; at: number; type: string; runId: string | null }>;
    };
    assert.equal(evDesc.events.length, 5);
    assert.ok((evDesc.events[0]?.seq ?? 0) > (evDesc.events[1]?.seq ?? 0), "default order is DESC");
    assert.ok(evDesc.events.every((e) => e.runId === run1.runId));

    const evAscRes = await fetch(
      `${ctl.url}/v1/events?runId=${run1.runId}&type=attempt.submitted&sinceSeq=0&limit=999`,
      { headers: { authorization: `Bearer ${viewerTok.token}` } },
    );
    assert.equal(evAscRes.status, 200);
    const evAsc = (await evAscRes.json()) as {
      events: Array<{ seq: number; type: string; payload: Record<string, unknown> }>;
    };
    assert.equal(evAsc.events.length, 3);
    assert.ok((evAsc.events[0]?.seq ?? 0) < (evAsc.events[2]?.seq ?? 0), "sinceSeq order is ASC");
    assert.ok(evAsc.events.every((e) => e.type === "attempt.submitted"));

    assert.equal(
      (
        await fetch(`${ctl.url}/v1/events?sinceSeq=-5`, {
          headers: { authorization: `Bearer ${viewerTok.token}` },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/events?limit=notanumber`, {
          headers: { authorization: `Bearer ${viewerTok.token}` },
        })
      ).status,
      400,
    );

    const scopedRunTok = await ownerClient.call("tokens.create", {
      label: "only-run1",
      principalKind: "operator_token",
      profile: "viewer",
      scope: { runIds: [run1.runId] },
    });
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/events?runId=${run2.runId}`, {
          headers: { authorization: `Bearer ${scopedRunTok.token}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/events`, {
          headers: { authorization: `Bearer ${scopedRunTok.token}` },
        })
      ).status,
      403,
    );
    const scopedRun1EvRes = await fetch(`${ctl.url}/v1/events?runId=${run1.runId}`, {
      headers: { authorization: `Bearer ${scopedRunTok.token}` },
    });
    assert.equal(scopedRun1EvRes.status, 200);
    const scopedRun1Ev = (await scopedRun1EvRes.json()) as {
      events: Array<{ runId: string | null }>;
    };
    assert.ok(scopedRun1Ev.events.length > 0);
    assert.ok(scopedRun1Ev.events.every((e) => e.runId === run1.runId));

    // 5. GET /v1/runs/:runId/attempts/:attemptId/diff (real bare mirror diff + graceful empty fallback)
    assert.equal((await fetch(`${ctl.url}/v1/runs/${run1.runId}/attempts/att-1/diff`)).status, 401);
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/runs/${run2.runId}/attempts/att-1/diff`, {
          headers: { authorization: `Bearer ${scopedRunTok.token}` },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/runs/${run1.runId}/attempts/missing-att/diff`, {
          headers: { authorization: `Bearer ${viewerTok.token}` },
        })
      ).status,
      404,
    );

    const realDiffRes = await fetch(`${ctl.url}/v1/runs/${run1.runId}/attempts/att-1/diff`, {
      headers: { authorization: `Bearer ${viewerTok.token}` },
    });
    assert.equal(realDiffRes.status, 200);
    const realDiff = (await realDiffRes.json()) as {
      attemptId: string;
      runId: string;
      commitRef: string;
      parentRef: string | null;
      files: string[];
      diffText: string;
    };
    assert.equal(realDiff.attemptId, "att-1");
    assert.equal(realDiff.runId, run1.runId);
    assert.equal(realDiff.commitRef, realCommitRef);
    assert.equal(realDiff.parentRef, null);
    assert.deepEqual(realDiff.files, ["src/matmul.mjs"]);
    assert.ok(realDiff.diffText.includes("diff --git a/src/matmul.mjs b/src/matmul.mjs"));
    assert.ok(realDiff.diffText.includes("@@"));

    // Unavailable commit ref returns 200 with empty files/diffText instead of 500
    const missingCommitRes = await fetch(`${ctl.url}/v1/runs/${run1.runId}/attempts/att-2/diff`, {
      headers: { authorization: `Bearer ${viewerTok.token}` },
    });
    assert.equal(missingCommitRes.status, 200);
    assert.deepEqual(await missingCommitRes.json(), {
      attemptId: "att-2",
      runId: run1.runId,
      commitRef: "deadbeef0000",
      parentRef: "att-1",
      parentCommitRef: realCommitRef,
      files: [],
      diffText: "",
    });

    // 6. POST /v1/runs/:runId/directives (authz, validation, add, visible in runs.get + buildTurnInstructions, remove)
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/runs/${run1.runId}/directives`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${viewerTok.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: "add", kind: "focus", instruction: "Unroll inner loop" }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${ctl.url}/v1/runs/${run1.runId}/directives`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${operatorTok.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ action: "add", kind: "focus", instruction: "" }),
        })
      ).status,
      400,
    );

    const addDirRes = await fetch(`${ctl.url}/v1/runs/${run1.runId}/directives`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${operatorTok.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        action: "add",
        kind: "avoid",
        instruction: "Do not allocate temporary arrays inside the inner loop",
        laneId: "lane-1",
        pathPattern: "src/matmul.mjs",
      }),
    });
    assert.equal(addDirRes.status, 200);
    const added = (await addDirRes.json()) as {
      runId: string;
      directives: Array<{
        id: string;
        kind: string;
        instruction: string;
        laneId?: string;
        pathPattern?: string;
        sourceRole?: string;
      }>;
    };
    assert.equal(added.runId, run1.runId);
    assert.equal(added.directives.length, 1);
    const dirId = added.directives[0]?.id ?? "";
    assert.ok(dirId.startsWith("dir_"));
    assert.equal(added.directives[0]?.kind, "avoid");
    assert.equal(added.directives[0]?.sourceRole, "owner");

    const runAfterAdd = await ownerClient.call("runs.get", { runId: run1.runId });
    assert.equal(runAfterAdd.directives?.length, 1);
    assert.equal(runAfterAdd.directives?.[0]?.id, dirId);

    const stateRunAdd = ctl.record.getState().runs[run1.runId];
    assert.ok(stateRunAdd);
    const instrWithDir = buildTurnInstructions(
      "Base instructions.",
      stateRunAdd,
      "lane-1",
      fakeNow,
    );
    assert.ok(instrWithDir.includes("Do not allocate temporary arrays inside the inner loop"));

    const remDirRes = await fetch(`${ctl.url}/v1/runs/${run1.runId}/directives`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${operatorTok.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "remove", directiveId: dirId }),
    });
    assert.equal(remDirRes.status, 200);
    const afterRem = (await remDirRes.json()) as { runId: string; directives: unknown[] };
    assert.deepEqual(afterRem, { runId: run1.runId, directives: [] });

    const runAfterRem = await ownerClient.call("runs.get", { runId: run1.runId });
    assert.deepEqual(runAfterRem.directives, []);

    const stateRunRem = ctl.record.getState().runs[run1.runId];
    assert.ok(stateRunRem);
    const instrAfterRem = buildTurnInstructions(
      "Base instructions.",
      stateRunRem,
      "lane-1",
      fakeNow,
    );
    assert.equal(instrAfterRem, "Base instructions.");
  } finally {
    await ctl.close();
    await sql.end();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("listProviderModels probes chatgpt_plan Codex catalog with client_version, chatgpt-account-id, slug parsing, and visibility/priority ordering", async () => {
  let seenUrl = "";
  let seenAuth = "";
  let seenAccountId = "";
  const fakeJwt = `eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.${Buffer.from(
    JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_from_jwt" } }),
  ).toString("base64url")}.sig`;
  const fakeFetch: typeof fetch = async (input, init) => {
    seenUrl = String(input);
    const hdrs = new Headers(init?.headers);
    seenAuth = hdrs.get("authorization") ?? "";
    seenAccountId = hdrs.get("chatgpt-account-id") ?? "";
    return new Response(
      JSON.stringify({
        models: [
          { slug: "codex-auto-review", visibility: "hide", priority: 0, supported_in_api: true },
          { slug: "gpt-6.1-sol", visibility: "list", priority: 5, supported_in_api: true },
          { slug: "gpt-6.2-sol", visibility: "list", priority: 1, supported_in_api: true },
          { slug: "gpt-disabled", visibility: "list", priority: 2, supported_in_api: false },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const models = await listProviderModels(
    {
      kind: "openai-chatgpt",
      authKind: "chatgpt_plan",
      apiShape: "plan",
      accessToken: fakeJwt,
    },
    { fetch: fakeFetch },
  );
  assert.ok(seenUrl.includes("/backend-api/codex/models?client_version="));
  assert.equal(seenAuth, `Bearer ${fakeJwt}`);
  assert.equal(seenAccountId, "acct_from_jwt");
  assert.deepEqual(
    models.map((m) => m.id),
    ["gpt-6.2-sol", "gpt-6.1-sol"],
  );
});
