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
import type * as M from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessTool,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  buildWorkerPrompts,
  createCampaignEngine,
  createControlRecord,
  createWallToolsPlugin,
  createWorktreeManager,
  type EngineAuditEntry,
  type JobRunContext,
  type JobRunResult,
  migrateControlDb,
  registerDefaultJudge,
  runShelvedWipRefName,
  runWipDraftRefName,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);
const OWNER_ACTOR = { principalId: "owner-wvs", principalKind: "owner_session" as const };
const OWNER_AUTH = (nowMs = Date.now()) => ({
  principalId: "owner-wvs",
  grant: createGrantFromProfile({
    id: "gr-wvs-owner",
    label: "owner",
    profile: "owner",
    grantedBy: "test",
    principalKind: "owner_session",
  }),
  nowMs,
});

const MODEL_CFG = {
  model: { id: "wvs-test-model", contextWindow: 16_384, maxOutputTokens: 1024 },
  provider: {
    id: "wvs-test-prov",
    authKind: "api_key" as const,
    apiShape: "openai_chat" as const,
    baseUrl: "http://127.0.0.1:9",
  },
  credentials: async () => ({ apiKey: ["mock", "wvs", "key", "test"].join("-") }),
};

async function initTempRepo(
  tmp: string,
  name: string,
  files: Record<string, string>,
): Promise<{ bareDir: string; repoId: string; headSha: string }> {
  const workDir = path.join(tmp, `${name}-work`);
  const bareDir = path.join(tmp, `${name}.git`);
  await fs.mkdir(workDir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Thermite Test",
    GIT_AUTHOR_EMAIL: "test@thermite.local",
    GIT_COMMITTER_NAME: "Thermite Test",
    GIT_COMMITTER_EMAIL: "test@thermite.local",
  };
  await execFileP("git", ["init", "-b", "main"], { cwd: workDir, env });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(workDir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }
  await execFileP("git", ["add", "-A"], { cwd: workDir, env });
  await execFileP("git", ["commit", "-m", "init"], { cwd: workDir, env });
  const headSha = (
    await execFileP("git", ["rev-parse", "HEAD"], { cwd: workDir, env })
  ).stdout.trim();
  await execFileP("git", ["clone", "--bare", workDir, bareDir], { env });
  return { bareDir, repoId: name, headSha };
}

function getTool(tools: readonly HarnessTool[], name: string): HarnessTool {
  const found = tools.find((t) => t.name === name);
  assert.ok(
    found,
    `Expected tool "${name}" to be registered; available: ${tools.map((t) => t.name).join(", ")}`,
  );
  return found;
}

function makeToolCtx() {
  return { signal: new AbortController().signal, callId: "test-call" };
}

function makeScriptedHarness(
  onTurn: (
    spec: Parameters<HarnessPlugin["openSession"]>[0],
    prompt: string,
    turnIndex: number,
  ) => Promise<
    | {
        text?: string;
        stopReason?: Extract<HarnessEvent, { type: "turn_end" }>["stopReason"];
      }
    | undefined
  >,
): HarnessPlugin {
  let idx = 0;
  return {
    id: "wvs-scripted-harness",
    name: "WVS Scripted Harness",
    version: "1.0.0",
    capabilities: {
      tools: "host_fn",
      steering: "none",
      durableResume: false,
      interactiveTerminal: false,
      supportsResearch: false,
      compactionControl: "host",
    },
    supportsAuth: () => true,
    async openSession(spec) {
      return {
        sessionId: spec.sessionId,
        async *runTurn(prompt) {
          idx += 1;
          const out = await onTurn(spec, prompt, idx);
          if (out?.text) yield { type: "text_delta", delta: out.text };
          yield { type: "turn_end", stopReason: out?.stopReason ?? "end_turn" };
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

async function waitFor(fn: () => boolean, timeoutMs = 15_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function bootEngineHarness(opts: {
  tmp: string;
  mode: "goal" | "hill_climb" | "research";
  files: Record<string, string>;
  wallPlugin?: string;
  config?: Partial<M.RunConfig>;
  campaignYaml?: string;
  harness: HarnessPlugin;
  runJob: (job: M.JobSpec, ctx: JobRunContext) => Promise<JobRunResult>;
  onAdvisor?: (
    ef: Extract<M.Effect, { kind: "trigger_advisor" }>,
    s: M.ControlState,
  ) => Promise<unknown> | unknown;
  recordAudit?: (entry: EngineAuditEntry) => Promise<void> | void;
  readAttemptDiff?: (input: {
    runId: string;
    attemptId: string;
    compareTo?: "parent" | "epoch_base";
  }) => Promise<unknown>;
  readAttemptLogs?: (input: { runId: string; attemptId: string }) => Promise<unknown>;
}) {
  const sql = await createTestPgSql();
  await migrateControlDb(sql);
  const record = await createControlRecord({ sql, now: () => Date.now() });
  const mirrorsDir = path.join(opts.tmp, "mirrors");
  const worktreesDir = path.join(opts.tmp, "worktrees");
  const scratchRoot = path.join(opts.tmp, "scratch");
  const snapshotDir = path.join(opts.tmp, "snapshot");
  await fs.mkdir(mirrorsDir, { recursive: true });
  await fs.mkdir(worktreesDir, { recursive: true });
  await fs.mkdir(scratchRoot, { recursive: true });
  await fs.mkdir(snapshotDir, { recursive: true });

  const repo = await initTempRepo(opts.tmp, "repo-wvs", opts.files);
  const worktrees = createWorktreeManager({
    mirrorsDir,
    worktreesDir,
    allowLoopback: true,
  });
  await worktrees.ensureBareMirror(repo.repoId, repo.bareDir);

  const pluginHost = createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
  await registerDefaultJudge(pluginHost, {
    aaBlocks: Array.from({ length: 5 }, () => ({ a1: [1.0, 1.0, 1.0], a2: [1.0, 1.0, 1.0] })),
  });
  const wall = createWallToolsPlugin();
  const machineId = "gpu-box-1";
  await record.dispatch({
    type: "machine.enrolled",
    machineId,
    devices: [
      { id: "cuda-0", kind: "cuda", name: "GPU 0" },
      { id: "cuda-1", kind: "cuda", name: "GPU 1" },
    ],
    wallPlugin: opts.wallPlugin ?? "wall-container",
    wallVersion: "1.0.0",
  });
  await record.dispatch({
    type: "machine.wall_checked",
    machineId,
    passed: true,
    proofDigest: "sha256:wvs-ok",
  });

  const runId = `run_wvs_${opts.mode}`;
  const defaultCfg: M.RunConfig = {
    mode: opts.mode,
    live: true,
    gitPolicy: { onChampion: "none" },
    ...(opts.config ?? {}),
  };
  await record.dispatch({
    type: "run.created",
    runId,
    campaignId: `cmp_${opts.mode}`,
    mode: opts.mode,
    config: defaultCfg,
    ...(opts.campaignYaml ? { campaignYaml: opts.campaignYaml, yamlSha256: "sha256:yaml" } : {}),
    repoId: repo.repoId,
    actor: OWNER_ACTOR,
  });

  const engine = createCampaignEngine({
    record,
    pluginHost,
    harness: opts.harness,
    wall,
    worktrees,
    runJob: opts.runJob,
    modelConfig: MODEL_CFG,
    scratchRoot,
    onAdvisor: (opts.onAdvisor ??
      (async (ef: Extract<M.Effect, { kind: "trigger_advisor" }>) =>
        ef.role === "auditor" ? { finding: { kind: "clean", summary: "ok" } } : null)) as never,
    ...(opts.recordAudit ? { recordAudit: opts.recordAudit } : {}),
    ...(opts.readAttemptDiff ? { readAttemptDiff: opts.readAttemptDiff } : {}),
    ...(opts.readAttemptLogs ? { readAttemptLogs: opts.readAttemptLogs } : {}),
  });

  return {
    sql,
    record,
    worktrees,
    repo,
    machineId,
    runId,
    snapshotDir,
    engine,
    cleanup: async () => {
      await sql.end();
    },
  };
}

describe("Worker-Verified Submission Loop (M1-M3)", () => {
  test("1. M1 Goal submit_attempt hard tree-hash & target gate: NO_CHANGES, OUT_OF_SCOPE_FILES, STALE_OR_MISSING_PREVIEW, TARGET_MISMATCH, CHECK_NOT_VERIFIED, TARGET_GOAL_FAILED, happy accept", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t1-"));
    const previewCalls: Array<{ steps?: readonly M.JobStepSpec[] }> = [];
    const judgeCalls: Array<{ executionRole?: string; cleanRoom?: boolean }> = [];
    let goalPassSwitch = false;
    const gateResults: Record<string, unknown> = {};

    const harness = makeScriptedHarness(async (spec) => {
      const writeTool = getTool(spec.tools, "write_file");
      const checkpointTool = getTool(spec.tools, "checkpoint_wip");
      const previewTool = getTool(spec.tools, "run_experiment");
      const submitTool = getTool(spec.tools, "submit_attempt");

      // a. Zero-diff checkpoint_wip returns noop: true without throwing "No changes to commit"
      gateResults.cpNoop = await checkpointTool.execute(
        { summary: "initial check" },
        makeToolCtx(),
      );

      // b. Zero-diff submit_attempt -> NOT_READY: NO_CHANGES (0 Judge jobs)
      gateResults.noChanges = await submitTool.execute(
        { goalId: "g1", summary: "empty submit" },
        makeToolCtx(),
      );

      // c. Out-of-scope file created directly in worktree -> OUT_OF_SCOPE_FILES (structured NOT_READY, no crash)
      assert.ok(spec.workspaceDir);
      await fs.writeFile(path.join(spec.workspaceDir, "forbidden.txt"), "nope\n", "utf8");
      gateResults.cpOutOfScope = await checkpointTool.execute(
        { summary: "bad edit" },
        makeToolCtx(),
      );
      gateResults.submitOutOfScope = await submitTool.execute(
        { goalId: "g1", summary: "bad edit" },
        makeToolCtx(),
      );
      await fs.rm(path.join(spec.workspaceDir, "forbidden.txt"));

      // d. Edit allowed file, submit without preview -> STALE_OR_MISSING_PREVIEW
      await writeTool.execute({ path: "src/kernel.c", content: "int v = 1;\n" }, makeToolCtx());
      gateResults.missingPreview = await submitTool.execute(
        { goalId: "g1", summary: "unverified edit" },
        makeToolCtx(),
      );

      // e. Hidden goal in run_experiment -> FORBIDDEN
      await assert.rejects(
        () => previewTool.execute({ goalId: "g_hidden" }, makeToolCtx()),
        (err: unknown) => err instanceof Error && /Hidden goals/i.test(err.message),
      );

      // f. Cherry-picking another public goal while activeGoalId is g1 -> TARGET_MISMATCH
      gateResults.previewWrongGoal = await previewTool.execute({ goalId: "g2" }, makeToolCtx());

      // g. Preview g1 fails -> submit_attempt returns TARGET_GOAL_FAILED (0 Judge jobs)
      goalPassSwitch = false;
      gateResults.previewFail = await previewTool.execute(
        { goalId: "g1", check: true },
        makeToolCtx(),
      );
      gateResults.submitGoalFailed = await submitTool.execute(
        { goalId: "g1", summary: "still failing" },
        makeToolCtx(),
      );

      // h. Preview g1 passes with check: false -> submit_attempt returns CHECK_NOT_VERIFIED (0 Judge jobs)
      goalPassSwitch = true;
      gateResults.previewNoCheck = await previewTool.execute(
        { goalId: "g1", check: false },
        makeToolCtx(),
      );
      gateResults.submitCheckNotVerified = await submitTool.execute(
        { goalId: "g1", summary: "skipped check" },
        makeToolCtx(),
      );

      // i. Preview g1 passes with check: true, then edit again -> STALE_OR_MISSING_PREVIEW
      gateResults.previewPass1 = await previewTool.execute(
        { goalId: "g1", check: true },
        makeToolCtx(),
      );
      await writeTool.execute({ path: "src/kernel.c", content: "int v = 2;\n" }, makeToolCtx());
      gateResults.submitStale = await submitTool.execute(
        { goalId: "g1", summary: "stale after edit" },
        makeToolCtx(),
      );

      // j. Wrong goalId on submit_attempt -> TARGET_MISMATCH
      gateResults.submitWrongGoal = await submitTool.execute(
        { goalId: "g2", summary: "wrong target" },
        makeToolCtx(),
      );

      // k. Re-verify fresh treeHash with check: true -> submit_attempt ACCEPTS and dispatches Judge!
      gateResults.previewPass2 = await previewTool.execute(
        { goalId: "g1", check: true },
        makeToolCtx(),
      );
      gateResults.submitAccepted = await submitTool.execute(
        { goalId: "g1", summary: "verified v2 kernel fix" },
        makeToolCtx(),
      );
      return { text: "Submitted verified fix." };
    });

    const env = await bootEngineHarness({
      tmp,
      mode: "goal",
      files: { "src/kernel.c": "int v = 0;\n" },
      harness,
      runJob: async (job, ctx) => {
        if (job.kind === "worker_preview" || ctx.executionRole === "worker_preview") {
          previewCalls.push({ steps: ctx.steps });
          const stepResults: M.JobStepResult[] = (ctx.steps ?? []).map((st) => ({
            id: st.id,
            kind: st.kind,
            outcome: st.kind === "goal" && !goalPassSwitch ? "invalid" : "ok",
            ...(st.kind === "goal" && !goalPassSwitch ? { error: "g1 assertion failed" } : {}),
          }));
          return {
            outcome: stepResults.some((s) => s.outcome !== "ok") ? "invalid" : "ok",
            stepResults,
          };
        }
        judgeCalls.push({ executionRole: ctx.executionRole, cleanRoom: ctx.cleanRoom });
        const stepResults: M.JobStepResult[] = (ctx.steps ?? []).map((st) => ({
          id: st.id,
          kind: st.kind,
          outcome: "ok",
        }));
        return { outcome: "ok", stepResults };
      },
    });
    try {
      await env.record.dispatch({
        type: "lane.goal_assigned",
        runId: env.runId,
        laneId: "lane-1",
        goalId: "g1",
        competing: false,
      });

      const res = await env.engine.runGoalAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-gate-1",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        workerPreviewMachineId: env.machineId,
        workerPreviewLease: { gpuMilliShare: 1000, deviceIds: ["cuda-1"], exclusive: true },
        editablePaths: ["src/**"],
        instructions: "Fix g1",
        prompt: "Fix g1",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        build: "make build",
        check: "make check",
        goals: [
          { id: "g1", run: "./test g1" },
          { id: "g2", run: "./test g2" },
          { id: "g_hidden", run: "./test hidden", hidden: true },
        ],
      });

      assert.equal((gateResults.cpNoop as { ok: boolean; noop: boolean }).ok, true);
      assert.equal((gateResults.cpNoop as { noop: boolean }).noop, true);
      assert.equal((gateResults.noChanges as { reasonCode: string }).reasonCode, "NO_CHANGES");
      assert.equal(
        (gateResults.cpOutOfScope as { reasonCode: string }).reasonCode,
        "OUT_OF_SCOPE_FILES",
      );
      assert.equal(
        (gateResults.submitOutOfScope as { reasonCode: string }).reasonCode,
        "OUT_OF_SCOPE_FILES",
      );
      assert.equal(
        (gateResults.missingPreview as { reasonCode: string }).reasonCode,
        "STALE_OR_MISSING_PREVIEW",
      );
      assert.equal(
        (gateResults.previewWrongGoal as { reasonCode: string }).reasonCode,
        "TARGET_MISMATCH",
      );
      assert.equal(
        (gateResults.submitGoalFailed as { reasonCode: string }).reasonCode,
        "TARGET_GOAL_FAILED",
      );
      assert.equal(
        (gateResults.submitCheckNotVerified as { reasonCode: string }).reasonCode,
        "CHECK_NOT_VERIFIED",
      );
      assert.equal(
        (gateResults.submitStale as { reasonCode: string }).reasonCode,
        "STALE_OR_MISSING_PREVIEW",
      );
      assert.equal(
        (gateResults.submitWrongGoal as { reasonCode: string }).reasonCode,
        "TARGET_MISMATCH",
      );
      assert.equal(
        (gateResults.submitAccepted as { ok: boolean; accepted: boolean }).accepted,
        true,
      );
      assert.equal(previewCalls.length, 4);
      assert.ok(judgeCalls.length >= 1, "Expected Judge dispatch only after verified accept");
      assert.equal(
        "goalChecks" in res ? res.goalChecks.find((c) => c.goalId === "g1")?.passed : undefined,
        true,
      );
      const postRun = env.record.getState().runs[env.runId];
      assert.equal(postRun?.bestFrontierAttemptId, "att-gate-1");
      assert.ok(postRun?.frontierMetMask?.includes("g1"), "g1 must advance frontier mask");
      // Draft ref was cleared on accept
      assert.equal(await env.worktrees.readWipDraftRef(env.repo.repoId, env.runId, "lane-1"), null);
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("2. M1 Hill-Climb propose_idea(claimForSelf) + run_experiment(ideaId) + discard_wip shelving at 0 Judge cost", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t2-"));
    let judgeCount = 0;
    const results: Record<string, unknown> = {};
    let claimedId = "";

    const harness = makeScriptedHarness(async (spec) => {
      const writeTool = getTool(spec.tools, "write_file");
      const proposeTool = getTool(spec.tools, "propose_idea");
      const previewTool = getTool(spec.tools, "run_experiment");
      const discardTool = getTool(spec.tools, "discard_wip");

      // Calling run_experiment before claiming an idea guides worker to propose_idea(claimForSelf: true)
      results.noIdea = await previewTool.execute({ ideaId: "nonexistent" }, makeToolCtx());

      // Register & self-claim a real ideaId on empty queue
      const prop = (await proposeTool.execute(
        {
          title: "Unroll inner loop 4x",
          hypothesis: "Reduces loop overhead on cuda-1",
          claimForSelf: true,
        },
        makeToolCtx(),
      )) as { ok: boolean; ideaId: string; claimed: boolean };
      results.proposed = prop;
      claimedId = prop.ideaId;

      // Wrong ideaId rejected
      results.wrongIdea = await previewTool.execute({ ideaId: "idea-other" }, makeToolCtx());

      await writeTool.execute({ path: "src/gemm.cu", content: "// slow unroll\n" }, makeToolCtx());
      results.preview = await previewTool.execute({ ideaId: claimedId }, makeToolCtx());

      // Discard dead-end -> shelves to shelved/lane-1/1, resets worktree, dismisses idea, 0 Judge jobs
      results.discard = await discardTool.execute(
        { reason: "Regressed +12% on worker GPU", ideaId: claimedId },
        makeToolCtx(),
      );
      // Verify worktree was cleanly reset back to original content
      assert.ok(spec.workspaceDir);
      results.resetContent = await fs.readFile(path.join(spec.workspaceDir, "src/gemm.cu"), "utf8");
      return { text: "Discarded regressed approach." };
    });

    const env = await bootEngineHarness({
      tmp,
      mode: "hill_climb",
      files: { "src/gemm.cu": "// baseline\n" },
      harness,
      runJob: async (job) => {
        if (job.kind === "worker_preview") {
          const isBase = job.jobId.startsWith("preview-base:");
          return { outcome: "ok", metrics: { primary: isBase ? 40.0 : 44.8 } };
        }
        judgeCount += 1;
        return { outcome: "ok", metrics: { primary: 40.0 } };
      },
    });
    try {
      const res = await env.engine.runHillClimbAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-hc-discard",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        workerPreviewMachineId: env.machineId,
        workerPreviewLease: { gpuMilliShare: 1000, deviceIds: ["cuda-1"], exclusive: true },
        editablePaths: ["src/**"],
        instructions: "Optimize gemm",
        prompt: "Optimize gemm",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        direction: "min",
      });

      assert.equal((results.noIdea as { code: string }).code, "NOT_READY");
      assert.match((results.noIdea as { nextAction: string }).nextAction, /claimForSelf/);
      assert.equal((results.proposed as { claimed: boolean }).claimed, true);
      assert.equal((results.wrongIdea as { reasonCode: string }).reasonCode, "TARGET_MISMATCH");
      assert.equal((results.discard as { ok: boolean; judgeJobsUsed: number }).judgeJobsUsed, 0);
      assert.equal(results.resetContent, "// baseline\n");
      assert.equal(judgeCount, 0, "discard_wip must burn 0 Judge jobs");
      assert.equal("turnOutcome" in res ? res.turnOutcome : undefined, "discarded");

      const state = env.record.getState();
      const lane = state.runs[env.runId]?.lanes["lane-1"];
      assert.equal(lane?.shelvedCount, 1);
      assert.equal(lane?.recentShelved?.length, 1);
      assert.equal(lane?.recentShelved?.[0]?.primary, 44.8);
      assert.equal(lane?.recentShelved?.[0]?.baselinePrimary, 40.0);
      assert.ok((lane?.recentShelved?.[0]?.relativeDeltaPct ?? 0) < -10);
      assert.equal(state.ideas[claimedId]?.status, "dismissed");
      assert.match(state.ideas[claimedId]?.dismissedReason ?? "", /discard_wip/);
      // Shelved ref exists in bare mirror
      const shelvedRef = await env.worktrees.readRefCommit(
        env.repo.repoId,
        runShelvedWipRefName(env.runId, "lane-1", 1),
      );
      assert.ok(shelvedRef?.commitRef, "Shelved git ref must be pinned in mirror");
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("3. M1 escalate_blocker deduplicates worker_blocked Need, pauses only affected lane, and needs.resolve resumes or redirects", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t3-"));
    let judgeCount = 0;
    const escOut: Array<Record<string, unknown>> = [];

    const harness = makeScriptedHarness(async (spec) => {
      const writeTool = getTool(spec.tools, "write_file");
      const escalateTool = getTool(spec.tools, "escalate_blocker");
      await writeTool.execute({ path: "src/a.txt", content: "partial wip\n" }, makeToolCtx());
      const e1 = (await escalateTool.execute(
        {
          category: "missing_asset",
          summary: "Dataset weights missing at /data/weights.bin",
          evidence: "ls /data/weights.bin -> ENOENT",
          goalId: "g1",
        },
        makeToolCtx(),
      )) as Record<string, unknown>;
      const e2 = (await escalateTool.execute(
        {
          category: "missing_asset",
          summary: "Duplicate report",
          evidence: "still ENOENT",
          goalId: "g1",
        },
        makeToolCtx(),
      )) as Record<string, unknown>;
      escOut.push(e1, e2);
      return { text: "Escalated missing dataset." };
    });

    const env = await bootEngineHarness({
      tmp,
      mode: "goal",
      files: { "src/a.txt": "init\n" },
      config: { goalStallLimit: 8 },
      harness,
      runJob: async () => {
        judgeCount += 1;
        return { outcome: "ok" };
      },
    });
    try {
      await env.record.dispatch({
        type: "lane.goal_assigned",
        runId: env.runId,
        laneId: "lane-1",
        goalId: "g1",
      });
      await env.record.dispatch({
        type: "lane.goal_assigned",
        runId: env.runId,
        laneId: "lane-2",
        goalId: "g2",
      });

      const res = await env.engine.runGoalAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-esc-1",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        editablePaths: ["src/**"],
        instructions: "Fix g1",
        prompt: "Fix g1",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        goals: [
          { id: "g1", run: "./g1" },
          { id: "g2", run: "./g2" },
          { id: "g3", run: "./g3" },
        ],
      });

      assert.equal("turnOutcome" in res ? res.turnOutcome : undefined, "escalated");
      assert.equal(judgeCount, 0, "escalate_blocker must burn 0 Judge jobs");
      assert.equal(escOut[0]?.deduplicated, false);
      assert.equal(escOut[1]?.deduplicated, true);
      assert.equal(escOut[0]?.needId, escOut[1]?.needId);

      const s1 = env.record.getState();
      const run1 = s1.runs[env.runId];
      assert.equal(run1?.status, "running", "Run itself must stay running for sibling lanes");
      assert.equal(run1?.lanes["lane-1"]?.status, "paused");
      assert.equal(run1?.lanes["lane-1"]?.workingPhase, "blocked");
      assert.equal(run1?.lanes["lane-2"]?.status, "active", "Sibling lane-2 stays active");
      assert.deepEqual(run1?.blockedGoalIds, ["g1"]);
      assert.ok(run1?.lanes["lane-1"]?.wipCommitRef, "Dirty WIP auto-checkpointed before pause");

      const needId = String(escOut[0]?.needId);
      const need = s1.needs[needId];
      assert.equal(need?.kind, "worker_blocked");
      assert.equal(need?.blocker?.judgeJobsWasted, 0);
      assert.ok(need?.blocker?.alternateGoalIds?.includes("g3"));

      // Resolve with resume -> unpauses lane-1, clears blockedGoalIds, keeps activeGoalId
      await env.record.dispatch({
        type: "need.resolved",
        needId,
        runId: env.runId,
        resolution: "resume",
        actor: OWNER_ACTOR,
      });
      const s2 = env.record.getState();
      assert.equal(s2.runs[env.runId]?.lanes["lane-1"]?.status, "active");
      assert.equal(s2.runs[env.runId]?.lanes["lane-1"]?.activeGoalId, "g1");
      assert.equal(s2.runs[env.runId]?.blockedGoalIds, undefined);

      // Re-open blocker and resolve with redirect (override) -> keeps g1 blocked, clears activeGoalId
      const needId2 = `need:${env.runId}:worker_blocked:lane-1:redir`;
      await env.record.dispatch({
        type: "need.opened",
        runId: env.runId,
        needId: needId2,
        kind: "worker_blocked",
        scope: { laneId: "lane-1", goalId: "g1" },
        summary: "Still missing",
        blocker: {
          category: "missing_asset",
          laneId: "lane-1",
          goalId: "g1",
          evidence: "ENOENT",
          judgeJobsWasted: 0,
        },
      });
      await env.record.dispatch({
        type: "need.resolved",
        needId: needId2,
        runId: env.runId,
        resolution: "override",
        action: "redirect",
        actor: OWNER_ACTOR,
      });
      const s3 = env.record.getState();
      assert.equal(s3.runs[env.runId]?.lanes["lane-1"]?.status, "active");
      assert.equal(s3.runs[env.runId]?.lanes["lane-1"]?.activeGoalId, undefined);
      assert.deepEqual(s3.runs[env.runId]?.blockedGoalIds, ["g1"]);
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("3a. escalate_blocker ignores open advisory worker_blocked Needs and opens a real blocking Need", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t3a-"));
    let escResult: Record<string, unknown> | undefined;

    const harness = makeScriptedHarness(async (spec) => {
      const escalateTool = getTool(spec.tools, "escalate_blocker");
      escResult = (await escalateTool.execute(
        {
          category: "missing_asset",
          summary: "Weights missing on disk",
          evidence: "ENOENT /data/weights.bin",
          goalId: "g1",
        },
        makeToolCtx(),
      )) as Record<string, unknown>;
      return { text: "Escalated blocking asset." };
    });

    const env = await bootEngineHarness({
      tmp,
      mode: "goal",
      files: { "src/a.txt": "init\n" },
      config: { goalStallLimit: 8 },
      harness,
      runJob: async () => ({ outcome: "ok" }),
    });
    try {
      await env.record.dispatch({
        type: "lane.goal_assigned",
        runId: env.runId,
        laneId: "lane-1",
        goalId: "g1",
      });
      await env.record.dispatch({
        type: "need.opened",
        needId: "need-adv-same-scope",
        runId: env.runId,
        kind: "worker_blocked",
        advisory: true,
        scope: { laneId: "lane-1", goalId: "g1" },
        summary: "Advisory stall on lane-1/g1",
      });
      assert.equal(env.record.getState().runs[env.runId]?.lanes["lane-1"]?.status, "active");

      const res = await env.engine.runGoalAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-esc-adv",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        editablePaths: ["src/**"],
        instructions: "Fix g1",
        prompt: "Fix g1",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        goals: [{ id: "g1", run: "./g1" }],
      });

      assert.equal("turnOutcome" in res ? res.turnOutcome : undefined, "escalated");
      assert.equal(escResult?.deduplicated, false);
      assert.notEqual(escResult?.needId, "need-adv-same-scope");
      const st = env.record.getState();
      assert.equal(st.runs[env.runId]?.lanes["lane-1"]?.status, "paused");
      const blockingNeed = st.needs[String(escResult?.needId)];
      assert.equal(blockingNeed?.kind, "worker_blocked");
      assert.notEqual(blockingNeed?.advisory, true);
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("3b. Default autonomous mode hides escalate_blocker and accurately flags zeroActionTurn across clean, edited, and dirty-refusal turns", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t3b-"));
    const sawEscalateTool: boolean[] = [];

    const harness = makeScriptedHarness(async (spec, _prompt, idx) => {
      sawEscalateTool.push(spec.tools.some((t) => t.name === "escalate_blocker"));
      const writeTool = getTool(spec.tools, "write_file");
      const previewTool = getTool(spec.tools, "run_experiment");
      if (idx === 1) {
        // Turn 1: text-only chicken-out on clean tree (0 edits, 0 remote calls)
        return { text: "Looks hard, I think this is blocked." };
      }
      if (idx === 2) {
        // Turn 2: real file edit (no submit) -> NOT zero-action
        await writeTool.execute({ path: "src/a.txt", content: "wip-progress\n" }, makeToolCtx());
        return { text: "Wrote partial implementation." };
      }
      if (idx === 3) {
        // Turn 3: text-only chicken-out on ALREADY-DIRTY WIP tree (0 NEW edits, 0 remote calls)
        return { text: "Still unsure how to proceed." };
      }
      // Turn 4: 0 new edits, but executes remote run_experiment -> NOT zero-action
      await previewTool.execute({ goalId: "g1", check: true }, makeToolCtx());
      return { text: "Verified behavior remotely." };
    });

    const env = await bootEngineHarness({
      tmp,
      mode: "goal",
      files: { "src/a.txt": "init\n" },
      harness,
      runJob: async () => ({
        outcome: "invalid",
        stepResults: [{ id: "g1", kind: "goal", outcome: "invalid", error: "assertion failed" }],
      }),
    });
    try {
      await env.record.dispatch({
        type: "lane.goal_assigned",
        runId: env.runId,
        laneId: "lane-1",
        goalId: "g1",
      });

      const runTurnOnce = (attemptId: string) =>
        env.engine.runGoalAttempt({
          runId: env.runId,
          laneId: "lane-1",
          attemptId,
          repoId: env.repo.repoId,
          machineId: env.machineId,
          deviceIds: ["cuda-0"],
          workerPreviewMachineId: env.machineId,
          workerPreviewLease: { gpuMilliShare: 1000, deviceIds: ["cuda-1"], exclusive: true },
          editablePaths: ["src/**"],
          instructions: "Fix g1",
          prompt: "Fix g1",
          snapshotDir: env.snapshotDir,
          enableWorkerPreview: true,
          goals: [{ id: "g1", run: "./g1" }],
        });

      const r1 = await runTurnOnce("att-za-1");
      const r2 = await runTurnOnce("att-za-2");
      const r3 = await runTurnOnce("att-za-3");
      const r4 = await runTurnOnce("att-za-4");

      assert.deepEqual(
        sawEscalateTool,
        [false, false, false, false],
        "escalate_blocker must NOT be exposed in default autonomous mode",
      );
      assert.equal("turnOutcome" in r1 ? r1.turnOutcome : undefined, "wip_checkpointed");
      assert.equal("zeroActionTurn" in r1 ? r1.zeroActionTurn : undefined, true);
      assert.equal("zeroActionTurn" in r2 ? r2.zeroActionTurn : undefined, false);
      assert.equal(
        "zeroActionTurn" in r3 ? r3.zeroActionTurn : undefined,
        true,
        "text-only refusal on already-dirty WIP tree with 0 new edits must still flag zeroActionTurn",
      );
      assert.equal(
        "zeroActionTurn" in r4 ? r4.zeroActionTurn : undefined,
        false,
        "running run_experiment counts as real action even with 0 new edits",
      );
      const st = env.record.getState();
      assert.equal(st.runs[env.runId]?.lanes["lane-1"]?.status, "active");
      assert.equal(
        Object.values(st.needs).filter((n) => n.kind === "worker_blocked" && n.status === "open")
          .length,
        0,
      );
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("3c. Live runtime nudges zero-action refusal turns immediately, triggers Teacher on 2nd consecutive refusal, and resets streak on real progress", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t3c-"));
    const repo = await initTempRepo(tmp, "repo-za", { "src/a.txt": "init\n" });
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const workerPrompts: string[] = [];
    const teacherPrompts: string[] = [];
    let workerTurnCount = 0;

    const harness = makeScriptedHarness(async (spec, promptText) => {
      if (spec.role === "teacher") {
        teacherPrompts.push(promptText);
        const submitAdvisor = spec.tools.find((t) => t.name === "submit_advisor_output");
        if (submitAdvisor) {
          await submitAdvisor.execute(
            {
              summary: "Push through by editing src/a.txt",
              directives: [{ kind: "focus", instruction: "Edit src/a.txt and run_experiment." }],
            },
            makeToolCtx(),
          );
        }
        return { text: "Steered worker forward." };
      }
      if (spec.role !== "worker") return { text: "ok" };
      workerTurnCount += 1;
      workerPrompts.push(promptText);
      if (workerTurnCount <= 2) {
        // Turns 1 & 2: zero-action text-only chicken-out
        return { text: "I don't think I can solve this." };
      }
      if (workerTurnCount === 3) {
        // Turn 3: worker makes a real edit -> resets zeroActionStreak to 0
        const writeTool = getTool(spec.tools, "write_file");
        await writeTool.execute({ path: "src/a.txt", content: "real-edit\n" }, makeToolCtx());
        return { text: "Edited src/a.txt." };
      }
      // Turn 4+: pause cleanly after observing streak reset
      return { text: "Continuing work." };
    });

    const rt = await bootControlRuntime({
      sql,
      bus,
      dataDir: path.join(tmp, "data"),
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      allowLoopbackGit: true,
      harness,
      trialPollMs: 20,
    });
    try {
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_za",
        kind: "ollama",
        name: "Mock Local",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "wvs-model", modelIds: ["wvs-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const auth = OWNER_AUTH();
      const tok = await rt.server.door.execute("machines.token_create", { label: "m-za" }, auth);
      const kp = createUser();
      const enrolled = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          publicKey: kp.getPublicKey(),
          name: "m-za",
          wallPlugin: "wall-container",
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
            void port.publishJobResult({
              jobId: payload.jobId,
              runId: payload.runId,
              machineId: mid,
              outcome: "invalid",
              stepResults: (payload.steps ?? []).map((s) => ({
                id: s.id,
                kind: s.kind,
                outcome: "invalid",
                error: "not yet implemented",
              })),
            });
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

      const goalYaml = [
        "name: zero-action-e2e",
        "mode: goal",
        "objective: Finish g1",
        "editable_paths: ['src/**']",
        "goals:",
        "  - id: g1",
        "    run: './g1'",
      ].join("\n");
      const created = (await rt.server.door.execute(
        "campaigns.create",
        { name: "Zero Action E2E", repoUrl: repo.bareDir, yaml: goalYaml },
        auth,
      )) as { campaignId: string };
      const started = (await rt.server.door.execute(
        "runs.start",
        {
          campaignId: created.campaignId,
          configOverrides: {
            models: { default: { providerId: prov.id, modelId: "wvs-model" } },
            parallelism: { workerLanes: 1 },
          },
        },
        auth,
      )) as { runId: string };

      await waitFor(
        () => workerPrompts.length >= 4 && teacherPrompts.length >= 1,
        10_000,
        "4 worker turns and Teacher zero-action wake",
      );
      await rt.server.door.execute("runs.pause", { runId: started.runId, reason: "done" }, auth);

      assert.doesNotMatch(workerPrompts[0] ?? "", /Action Required \(zero-action turn/);
      assert.match(workerPrompts[1] ?? "", /Action Required \(zero-action turn #1\)/);
      assert.match(workerPrompts[2] ?? "", /Action Required \(zero-action turn #2\)/);
      assert.doesNotMatch(
        workerPrompts[3] ?? "",
        /Action Required \(zero-action turn/,
        "real edit on turn 3 must reset zeroActionStreak before turn 4",
      );
      assert.ok(teacherPrompts.length >= 1, "2 consecutive zero-action turns must wake Teacher");
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("4. M1 Non-submitting turns auto-checkpoint persistent draft across turns_limit/context_full/end_turn and fire Stage 1 Teacher + Stage 2 lane-only pause", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t4-"));
    const teacherReasons: string[] = [];
    let judgeCount = 0;
    let sawTurn1EditInTurn2 = false;

    const stopReasons: Array<Extract<HarnessEvent, { type: "turn_end" }>["stopReason"]> = [
      "end_turn",
      "turns_limit",
      "context_full",
      "wall_limit",
      "token_limit",
      "end_turn",
      "end_turn",
      "end_turn",
    ];

    const harness = makeScriptedHarness(async (spec, _prompt, idx) => {
      const writeTool = getTool(spec.tools, "write_file");
      const readTool = getTool(spec.tools, "read_file");
      if (idx === 1) {
        await writeTool.execute({ path: "src/work.txt", content: "step-1\n" }, makeToolCtx());
      } else if (idx === 2) {
        const prev = String(await readTool.execute({ path: "src/work.txt" }, makeToolCtx()));
        sawTurn1EditInTurn2 = prev.includes("step-1");
        await writeTool.execute(
          { path: "src/work.txt", content: "step-1\nstep-2\n" },
          makeToolCtx(),
        );
      }
      return {
        text: `Working turn ${idx}`,
        stopReason: stopReasons[idx - 1] ?? "end_turn",
      };
    });

    const env = await bootEngineHarness({
      tmp,
      mode: "goal",
      files: { "src/work.txt": "base\n" },
      config: { goalStallLimit: 8 },
      harness,
      onAdvisor: (ef) => {
        if (ef.role === "teacher") teacherReasons.push(ef.reason);
        return { directives: [] };
      },
      runJob: async () => {
        judgeCount += 1;
        return { outcome: "ok" };
      },
    });
    try {
      await env.record.dispatch({
        type: "lane.goal_assigned",
        runId: env.runId,
        laneId: "lane-1",
        goalId: "g1",
      });

      for (let t = 1; t <= 8; t += 1) {
        const res = await env.engine.runGoalAttempt({
          runId: env.runId,
          laneId: "lane-1",
          attemptId: `att-wip-${t}`,
          repoId: env.repo.repoId,
          machineId: env.machineId,
          deviceIds: ["cuda-0"],
          editablePaths: ["src/**"],
          instructions: "Work on g1",
          prompt: `Turn ${t}`,
          snapshotDir: env.snapshotDir,
          enableWorkerPreview: true,
          goals: [{ id: "g1", run: "./g1" }],
        });
        assert.equal("turnOutcome" in res ? res.turnOutcome : undefined, "wip_checkpointed");
        if (t === 3) {
          assert.equal("contextFull" in res ? res.contextFull : undefined, true);
        }
        if (t === 4) {
          assert.ok(
            teacherReasons.includes("lane_stagnation"),
            `Stage 1 must trigger Teacher lane_stagnation at turn 4, got: ${JSON.stringify(teacherReasons)}`,
          );
        }
        if (t === 8) {
          assert.equal("laneBlocked" in res ? res.laneBlocked : undefined, true);
        }
      }

      assert.equal(
        sawTurn1EditInTurn2,
        true,
        "Turn 2 must resume persistent draft/<laneId> edits from Turn 1",
      );
      assert.equal(judgeCount, 0, "Non-submitting WIP turns must burn 0 Judge jobs");
      assert.equal(Object.keys(env.record.getState().attempts).length, 0, "0 attempts submitted");

      const finalState = env.record.getState();
      const lane = finalState.runs[env.runId]?.lanes["lane-1"];
      assert.equal(lane?.status, "paused");
      assert.equal(lane?.workingPhase, "blocked");
      assert.equal(lane?.noSubmitTurns, 8);
      assert.ok(lane?.wipRef === runWipDraftRefName(env.runId, "lane-1"));
      const openNeed = Object.values(finalState.needs).find(
        (n) => n.runId === env.runId && n.kind === "worker_blocked" && n.status === "open",
      );
      assert.ok(openNeed, "Stage 2 stagnation must open deduplicated worker_blocked Need");
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("5. M1 list_attempts and resolveAttemptIdPrefix in read_attempt_diff/read_attempt_logs (code + research)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t5-"));
    const diffLookups: string[] = [];
    const logLookups: string[] = [];
    const captured: Record<string, unknown> = {};

    const harness = makeScriptedHarness(async (spec) => {
      const listTool = getTool(spec.tools, "list_attempts");
      const diffTool = getTool(spec.tools, "read_attempt_diff");
      const logsTool = getTool(spec.tools, "read_attempt_logs");

      captured.list = await listTool.execute({ limit: 10 }, makeToolCtx());
      // Unique >= 6 char prefix resolves cleanly
      captured.diffOk = await diffTool.execute({ attemptId: "att_alpha" }, makeToolCtx());
      captured.logsOk = await logsTool.execute({ attemptId: "att_bravo" }, makeToolCtx());
      // Ambiguous prefix fails with VALIDATION_ERROR listing matches
      await assert.rejects(
        () => diffTool.execute({ attemptId: "att_sh" }, makeToolCtx()),
        (err: unknown) => err instanceof Error && /Ambiguous/i.test(err.message),
      );
      // Unknown prefix fails with NOT_FOUND
      await assert.rejects(
        () => logsTool.execute({ attemptId: "att_missing" }, makeToolCtx()),
        (err: unknown) => err instanceof Error && /not found/i.test(err.message),
      );
      return { text: "inspected" };
    });

    const env = await bootEngineHarness({
      tmp,
      mode: "goal",
      files: { "src/a.txt": "0\n" },
      harness,
      runJob: async () => ({ outcome: "ok" }),
      readAttemptDiff: async (inp) => {
        diffLookups.push(inp.attemptId);
        return { attemptId: inp.attemptId, diff: "+ok" };
      },
      readAttemptLogs: async (inp) => {
        logLookups.push(inp.attemptId);
        return { attemptId: inp.attemptId, entries: [] };
      },
    });
    try {
      for (const aid of ["att_alpha_1111", "att_bravo_2222", "att_shared_aaa", "att_shared_bbb"]) {
        await env.record.dispatch({
          type: "attempt.submitted",
          runId: env.runId,
          laneId: "lane-1",
          attemptId: aid,
          commitRef: env.repo.headSha,
          summary: `Attempt ${aid}`,
        });
      }

      await env.engine.runGoalAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-inspect-turn",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        editablePaths: ["src/**"],
        instructions: "Inspect attempts",
        prompt: "Inspect attempts",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        goals: [{ id: "g1", run: "./g1" }],
      });

      const listRes = captured.list as { attempts: Array<{ attemptId: string; shortId: string }> };
      assert.equal(listRes.attempts.length, 4);
      assert.deepEqual(diffLookups, ["att_alpha_1111"]);
      assert.deepEqual(logLookups, ["att_bravo_2222"]);

      // Also verify research mode receives list_attempts + prefix lookup!
      let researchHasListAttempts = false;
      const resHarness = makeScriptedHarness(async (spec) => {
        researchHasListAttempts = spec.tools.some((t) => t.name === "list_attempts");
        const roundTool = getTool(spec.tools, "record_hypothesis_round");
        await roundTool.execute(
          { decision: "support", certainty: "medium", summary: "checked" },
          makeToolCtx(),
        );
      });
      const resEnv = await bootEngineHarness({
        tmp: await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t5r-")),
        mode: "research",
        files: { "README.md": "hi\n" },
        harness: resHarness,
        runJob: async () => ({ outcome: "ok" }),
        readAttemptDiff: async () => ({}),
        readAttemptLogs: async () => ({}),
      });
      try {
        await resEnv.engine.runResearchLane({
          runId: resEnv.runId,
          topic: "Test topic",
          lane: { laneId: "r-1", hypothesisId: "h1", question: "Does X hold?" },
          archived: [],
          instructions: "Research",
          maxRounds: 1,
        });
        assert.equal(researchHasListAttempts, true, "Research lane must expose list_attempts");
      } finally {
        await resEnv.cleanup();
      }
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("6. M2 Hill-Climb lazy worker baseline cache, invalidation, 5% soft regression guard, audited override, and explicit_only auto-degrade", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t6-"));
    let baselinePreviewRuns = 0;
    let candidatePrimary = 41.2; // 3% slower than 40.0 (admitted <= 5%)
    let candidateMemMb = 50;
    const auditEntries: EngineAuditEntry[] = [];
    const checks: Record<string, unknown> = {};

    const harness = makeScriptedHarness(async (spec, _prompt, idx) => {
      const writeTool = getTool(spec.tools, "write_file");
      const proposeTool = getTool(spec.tools, "propose_idea");
      const previewTool = spec.tools.find((t) => t.name === "run_experiment");
      const submitTool = getTool(spec.tools, "submit_attempt");

      const prop = (await proposeTool.execute(
        { title: `Opt #${idx}`, hypothesis: `Try variant ${idx}`, claimForSelf: true },
        makeToolCtx(),
      )) as { ideaId: string };
      const ideaId = prop.ideaId;

      if (idx === 1) {
        // 1a. Public guard failure (peak_mb = 200 > 100) -> PREVIEW_METRIC_OR_GUARD_FAILED
        await writeTool.execute({ path: "src/gemm.cu", content: "// guard fail\n" }, makeToolCtx());
        candidatePrimary = 35.0;
        candidateMemMb = 200;
        assert.ok(previewTool);
        await previewTool.execute({ ideaId }, makeToolCtx());
        checks.guardFail = await submitTool.execute(
          {
            ideaId,
            summary: "fast but OOM",
            allowRegressionOverride: true,
            overrideReason: "Attempting to bypass guard must still fail",
          },
          makeToolCtx(),
        );

        // 1b. 12% regression (44.8 vs 40.0) -> WORKER_REGRESSION; short override rejected
        await writeTool.execute(
          { path: "src/gemm.cu", content: "// 12% regress\n" },
          makeToolCtx(),
        );
        candidatePrimary = 44.8;
        candidateMemMb = 50;
        await previewTool.execute({ ideaId }, makeToolCtx());
        checks.regressBlocked = await submitTool.execute(
          { ideaId, summary: "regressed" },
          makeToolCtx(),
        );
        checks.shortOverride = await submitTool.execute(
          {
            ideaId,
            summary: "regressed",
            allowRegressionOverride: true,
            overrideReason: "too short",
          },
          makeToolCtx(),
        );

        // 1c. Noisy 3% regression (41.2 vs 40.0) -> admitted without override!
        await writeTool.execute({ path: "src/gemm.cu", content: "// 3% noisy\n" }, makeToolCtx());
        candidatePrimary = 41.2;
        candidateMemMb = 50;
        await previewTool.execute({ ideaId }, makeToolCtx());
        checks.noisyAdmitted = await submitTool.execute(
          { ideaId, summary: "3% noisy candidate" },
          makeToolCtx(),
        );
      } else if (idx === 2) {
        // 2. 12% regression with valid >= 16 char overrideReason -> admitted & audited!
        await writeTool.execute(
          { path: "src/gemm.cu", content: "// stepping stone\n" },
          makeToolCtx(),
        );
        candidatePrimary = 44.8;
        candidateMemMb = 50;
        assert.ok(previewTool);
        await previewTool.execute({ ideaId }, makeToolCtx());
        checks.overrideAdmitted = await submitTool.execute(
          {
            ideaId,
            summary: "stepping stone refactor",
            allowRegressionOverride: true,
            overrideReason: "Different warp scheduler on Judge cuda-0 vs worker cuda-1",
          },
          makeToolCtx(),
        );
      } else if (idx === 3) {
        // 3. explicit_only auto-degrade when enableWorkerPreview is false -> no preview needed!
        assert.equal(previewTool, undefined, "run_experiment must be absent when preview disabled");
        await writeTool.execute(
          { path: "src/gemm.cu", content: "// explicit only\n" },
          makeToolCtx(),
        );
        checks.explicitOnlyAdmitted = await submitTool.execute(
          { ideaId, summary: "explicit_only submit" },
          makeToolCtx(),
        );
      }
      return { text: `Done #${idx}` };
    });

    const env = await bootEngineHarness({
      tmp,
      mode: "hill_climb",
      files: { "src/gemm.cu": "// base\n" },
      harness,
      recordAudit: (e) => {
        auditEntries.push(e);
      },
      runJob: async (job, ctx) => {
        if (job.kind === "worker_preview") {
          if (job.jobId.startsWith("preview-base:")) {
            baselinePreviewRuns += 1;
            return { outcome: "ok", metrics: { primary: 40.0, extra: { peak_mb: 40 } } };
          }
          return {
            outcome: "ok",
            metrics: { primary: candidatePrimary, extra: { peak_mb: candidateMemMb } },
          };
        }
        // Judge A/B blocks: promote attempt 2 cleanly so champion advances & invalidates workerBaselines!
        const isCand = ctx.role === "candidate";
        const jitter = (ctx.blockIndex ?? 0) % 2 === 0 ? -0.05 : 0.05;
        return {
          outcome: "ok",
          metrics: {
            primary: (isCand ? (job.attemptId === "att-hc-2" ? 30.0 : 40.5) : 40.0) + jitter,
            extra: { peak_mb: 40 },
          },
        };
      },
    });
    try {
      const guards: M.GuardMetric[] = [{ metric: "peak_mb", op: "<=", value: 100 }];
      await env.engine.runHillClimbAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-hc-1",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        workerPreviewMachineId: env.machineId,
        workerPreviewLease: { gpuMilliShare: 1000, deviceIds: ["cuda-1"], exclusive: true },
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "Optimize 1",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        direction: "min",
        blocks: 2,
        guards,
      });
      // 3 candidate previews in turn 1, but ONLY 1 cached worker baseline measurement!
      assert.equal(
        baselinePreviewRuns,
        1,
        "Worker baseline must be lazily measured once and cached",
      );
      assert.equal(
        (checks.guardFail as { reasonCode: string }).reasonCode,
        "PREVIEW_METRIC_OR_GUARD_FAILED",
      );
      assert.equal(
        (checks.regressBlocked as { reasonCode: string }).reasonCode,
        "WORKER_REGRESSION",
      );
      assert.equal(
        (checks.shortOverride as { reasonCode: string }).reasonCode,
        "WORKER_REGRESSION",
      );
      assert.equal((checks.noisyAdmitted as { accepted: boolean }).accepted, true);

      // Turn 2: reuses SAME cached baseline (still 1 baseline run!), tests override & promotion clears cache
      const r2 = await env.engine.runHillClimbAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-hc-2",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        workerPreviewMachineId: env.machineId,
        workerPreviewLease: { gpuMilliShare: 1000, deviceIds: ["cuda-1"], exclusive: true },
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "Optimize 2",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        direction: "min",
        blocks: 4,
        guards,
      });
      assert.equal(
        baselinePreviewRuns,
        1,
        "Baseline cache must be reused across turns before promotion",
      );
      assert.equal((checks.overrideAdmitted as { accepted: boolean }).accepted, true);
      assert.equal(auditEntries.length, 1);
      assert.equal(auditEntries[0]?.action, "worker.submit_regression_override");
      assert.equal(r2.promoted, true);
      assert.equal(
        env.record.getState().runs[env.runId]?.workerBaselines,
        undefined,
        "Champion promotion must invalidate cached workerBaselines",
      );

      // Turn 3: enableWorkerPreview: false -> explicit_only auto-degrade admits without preview
      const r3 = await env.engine.runHillClimbAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-hc-3",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "Optimize 3",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: false,
        hasWorkerPreviewDevice: false,
        direction: "min",
        blocks: 2,
      });
      assert.equal((checks.explicitOnlyAdmitted as { accepted: boolean }).accepted, true);
      assert.ok(r3.verdict !== undefined);
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("7. M2 Walled run_probe runs as worker_preview with includeHidden=false, 60 KiB cap, never satisfies gate, and is blocked on --wall host or Judge-only", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t7-"));
    const probeJobs: Array<{ job: M.JobSpec; ctx: JobRunContext }> = [];
    const probeRes: Record<string, unknown> = {};

    const harness = makeScriptedHarness(async (spec, _prompt, idx) => {
      if (idx === 1) {
        const writeTool = getTool(spec.tools, "write_file");
        const probeTool = getTool(spec.tools, "run_probe");
        const submitTool = getTool(spec.tools, "submit_attempt");

        await writeTool.execute({ path: "src/a.c", content: "int x = 1;\n" }, makeToolCtx());
        probeRes.out = await probeTool.execute(
          { command: "echo diagnostic-probe", timeoutMs: 10_000 },
          makeToolCtx(),
        );
        // run_probe MUST NOT satisfy submit_attempt tree-hash gate!
        probeRes.submitAfterProbe = await submitTool.execute(
          { goalId: "g1", summary: "tried submitting after probe only" },
          makeToolCtx(),
        );
      } else {
        probeRes[`hasProbeTurn${idx}`] = spec.tools.some((t) => t.name === "run_probe");
      }
    });

    const env = await bootEngineHarness({
      tmp,
      mode: "goal",
      files: { "src/a.c": "int x = 0;\n" },
      wallPlugin: "wall-container",
      harness,
      runJob: async (job, ctx) => {
        probeJobs.push({ job, ctx });
        // Return > 60 KiB output to verify 60 KiB byte cap!
        return {
          outcome: "ok",
          exitCode: 0,
          durationMs: 42,
          output: "A".repeat(70 * 1024),
        };
      },
    });
    try {
      // Turn 1: OS-walled container worker device -> run_probe works, caps at 60 KiB, never sets lastPreview
      await env.engine.runGoalAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-probe-1",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        workerPreviewMachineId: env.machineId,
        workerPreviewLease: { gpuMilliShare: 1000, deviceIds: ["cuda-1"], exclusive: true },
        editablePaths: ["src/**"],
        instructions: "Probe",
        prompt: "Probe",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        goals: [{ id: "g1", run: "./g1" }],
      });
      assert.equal(probeJobs.length, 1);
      assert.equal(probeJobs[0]?.job.kind, "worker_preview");
      assert.equal(probeJobs[0]?.job.executionRole, "worker_preview");
      assert.equal(probeJobs[0]?.ctx.cleanRoom, false);
      assert.equal(probeJobs[0]?.ctx.includeHidden, false);
      assert.equal(probeJobs[0]?.ctx.rawCommand, true);
      const outObj = probeRes.out as { exitCode: number; output: string; truncated: boolean };
      assert.equal(outObj.exitCode, 0);
      assert.equal(outObj.truncated, true);
      assert.ok(Buffer.byteLength(outObj.output, "utf8") <= 60 * 1024);
      assert.equal(
        (probeRes.submitAfterProbe as { reasonCode: string }).reasonCode,
        "STALE_OR_MISSING_PREVIEW",
        "run_probe must NEVER satisfy submit_attempt tree-hash gate",
      );
      assert.equal(env.record.getState().runs[env.runId]?.lanes["lane-1"]?.lastPreview, undefined);

      // Turn 2: Judge-only device (hasWorkerPreviewDevice: false) -> run_probe absent
      await env.engine.runGoalAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-probe-2",
        repoId: env.repo.repoId,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        editablePaths: ["src/**"],
        instructions: "Probe",
        prompt: "Probe",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        hasWorkerPreviewDevice: false,
        goals: [{ id: "g1", run: "./g1" }],
      });
      assert.equal(probeRes.hasProbeTurn2, false);

      // Turn 3: wall-host machine -> run_probe blocked
      const hostEnv = await bootEngineHarness({
        tmp: await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t7h-")),
        mode: "goal",
        files: { "src/a.c": "int x = 0;\n" },
        wallPlugin: "wall-host",
        harness,
        runJob: async () => ({ outcome: "ok" }),
      });
      try {
        await hostEnv.engine.runGoalAttempt({
          runId: hostEnv.runId,
          laneId: "lane-1",
          attemptId: "att-probe-3",
          repoId: hostEnv.repo.repoId,
          machineId: hostEnv.machineId,
          deviceIds: ["cuda-0"],
          editablePaths: ["src/**"],
          instructions: "Probe",
          prompt: "Probe",
          snapshotDir: hostEnv.snapshotDir,
          enableWorkerPreview: true,
          goals: [{ id: "g1", run: "./g1" }],
        });
        assert.equal(probeRes.hasProbeTurn3, false, "run_probe must be blocked on --wall host");
      } finally {
        await hostEnv.cleanup();
      }
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("8. M3 Goal Multi-Lane Rebase-on-Submit (clean + auto-preview, conflict, post-rebase fail, already-met) and Tier 3 buildWatchPaths/checkWatchPaths + unconditional clean-room", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t8-"));
    const recorded: Record<string, unknown> = {};
    let postRebaseShouldFail = false;

    const harness = makeScriptedHarness(async (spec, _prompt, idx) => {
      const writeTool = getTool(spec.tools, "write_file");
      const previewTool = getTool(spec.tools, "run_experiment");
      const submitTool = getTool(spec.tools, "submit_attempt");

      if (idx === 1) {
        // Lane 1 advances frontier with src/a.txt for gA
        await writeTool.execute({ path: "src/a.txt", content: "goal-A-done\n" }, makeToolCtx());
        await previewTool.execute({ goalId: "gA", check: true }, makeToolCtx());
        recorded.l1Sub = await submitTool.execute(
          { goalId: "gA", summary: "Solve gA" },
          makeToolCtx(),
        );
      } else if (idx === 2) {
        // Case A: Lane 2 was working on gA on old base -> GOAL_ALREADY_MET_BY_FRONTIER (0 Judge jobs)
        await writeTool.execute({ path: "src/a.txt", content: "competing-A\n" }, makeToolCtx());
        await previewTool.execute({ goalId: "gA", check: true }, makeToolCtx());
        recorded.alreadyMet = await submitTool.execute(
          { goalId: "gA", summary: "Competing gA" },
          makeToolCtx(),
        );
      } else if (idx === 3) {
        // Case B conflict: Lane 2 edits conflicting line of src/shared.txt for gB -> REBASE_CONFLICT
        await writeTool.execute(
          { path: "src/shared.txt", content: "line1-lane2\n" },
          makeToolCtx(),
        );
        await previewTool.execute({ goalId: "gB", check: true }, makeToolCtx());
        recorded.conflict = await submitTool.execute(
          { goalId: "gB", summary: "Conflicting gB" },
          makeToolCtx(),
        );
        // Resolve conflict in-turn, re-preview, and submit cleanly!
        await writeTool.execute(
          { path: "src/shared.txt", content: "line1-merged\n" },
          makeToolCtx(),
        );
        await previewTool.execute({ goalId: "gB", check: true }, makeToolCtx());
        recorded.resolvedSubmit = await submitTool.execute(
          { goalId: "gB", summary: "Resolved gB after rebase conflict" },
          makeToolCtx(),
        );
      } else if (idx === 4) {
        // Case B post-rebase preview failure -> POST_REBASE_PREVIEW_FAILED, then clean retry succeeds
        await writeTool.execute({ path: "src/b.txt", content: "goal-B-done\n" }, makeToolCtx());
        postRebaseShouldFail = false;
        await previewTool.execute({ goalId: "gB", check: true }, makeToolCtx());
        postRebaseShouldFail = true;
        recorded.postRebaseFail = await submitTool.execute(
          { goalId: "gB", summary: "gB before post-rebase fix" },
          makeToolCtx(),
        );
        // Fix & submit (now base IS frontier, so fresh preview + accept succeeds!)
        postRebaseShouldFail = false;
        await writeTool.execute({ path: "src/b.txt", content: "goal-B-fixed\n" }, makeToolCtx());
        await previewTool.execute({ goalId: "gB", check: true }, makeToolCtx());
        recorded.afterFixSubmit = await submitTool.execute(
          { goalId: "gB", summary: "gB fixed after post-rebase fail" },
          makeToolCtx(),
        );
      } else if (idx === 5) {
        // Case B clean rebase + automatic green post-rebase preview -> directly accepted & Judge receives [a, b]!
        await writeTool.execute({ path: "src/b.txt", content: "goal-B-clean\n" }, makeToolCtx());
        await previewTool.execute({ goalId: "gB", check: true }, makeToolCtx());
        recorded.cleanRebaseSubmit = await submitTool.execute(
          { goalId: "gB", summary: "Clean rebase gB" },
          makeToolCtx(),
        );
      }
    });

    const jobStepsLog: Array<{
      role?: string;
      cleanRoom?: boolean;
      steps: readonly string[];
    }> = [];

    const env = await bootEngineHarness({
      tmp,
      mode: "goal",
      files: {
        "src/a.txt": "init-a\n",
        "src/b.txt": "init-b\n",
        "src/shared.txt": "line1-base\n",
        "docs/note.md": "doc\n",
      },
      harness,
      runJob: async (job, ctx) => {
        const stepIds = (ctx.steps ?? []).map((s) => `${s.kind}:${s.id}`);
        jobStepsLog.push({ role: ctx.executionRole, cleanRoom: ctx.cleanRoom, steps: stepIds });
        if (job.kind === "worker_preview") {
          const fail = postRebaseShouldFail;
          const stepResults: M.JobStepResult[] = (ctx.steps ?? []).map((st) => ({
            id: st.id,
            kind: st.kind,
            outcome: fail && st.kind === "goal" ? "invalid" : "ok",
            ...(fail && st.kind === "goal" ? { error: "post-rebase check failed" } : {}),
          }));
          return { outcome: fail ? "invalid" : "ok", stepResults };
        }
        // Judge: gA passes if src/a.txt changed; gB passes if src/b.txt or src/shared.txt changed
        const stepResults: M.JobStepResult[] = (ctx.steps ?? []).map((st) => {
          if (st.kind !== "goal") return { id: st.id, kind: st.kind, outcome: "ok" };
          if (st.id === "gA") return { id: st.id, kind: st.kind, outcome: "ok" };
          // Only pass gB on attempts that solved gB (idx >= 3)
          const passGb = job.attemptId !== "att-reb-1";
          return { id: st.id, kind: st.kind, outcome: passGb ? "ok" : "invalid" };
        });
        return {
          outcome: stepResults.some((s) => s.outcome !== "ok") ? "invalid" : "ok",
          stepResults,
        };
      },
    });
    try {
      const goals = [
        { id: "gA", run: "./gA" },
        { id: "gB", run: "./gB" },
      ];
      const baseSha = env.repo.headSha;

      // Turn 1: Lane 1 solves gA -> advances bestFrontierAttemptId = att-reb-1
      await env.record.dispatch({
        type: "lane.goal_assigned",
        runId: env.runId,
        laneId: "lane-1",
        goalId: "gA",
      });
      await env.engine.runGoalAttempt({
        runId: env.runId,
        laneId: "lane-1",
        attemptId: "att-reb-1",
        repoId: env.repo.repoId,
        baseRef: baseSha,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        editablePaths: ["src/**", "docs/**"],
        instructions: "gA",
        prompt: "gA",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        build: "make build",
        check: "make check",
        goals,
      });
      assert.equal(env.record.getState().runs[env.runId]?.bestFrontierAttemptId, "att-reb-1");

      // Turn 2: Lane 2 worked on gA from baseSha -> GOAL_ALREADY_MET_BY_FRONTIER (auto-shelved + reassigned to gB)
      await env.record.dispatch({
        type: "lane.goal_assigned",
        runId: env.runId,
        laneId: "lane-2",
        goalId: "gA",
      });
      const r2 = await env.engine.runGoalAttempt({
        runId: env.runId,
        laneId: "lane-2",
        attemptId: "att-reb-2",
        repoId: env.repo.repoId,
        baseRef: baseSha,
        machineId: env.machineId,
        deviceIds: ["cuda-0"],
        editablePaths: ["src/**", "docs/**"],
        instructions: "gA",
        prompt: "gA",
        snapshotDir: env.snapshotDir,
        enableWorkerPreview: true,
        build: "make build",
        check: "make check",
        goals,
      });
      assert.equal(
        (recorded.alreadyMet as { reasonCode: string }).reasonCode,
        "GOAL_ALREADY_MET_BY_FRONTIER",
      );
      assert.equal(
        (recorded.alreadyMet as { meta?: { nextGoalId?: string } }).meta?.nextGoalId,
        "gB",
      );
      assert.equal("turnOutcome" in r2 ? r2.turnOutcome : undefined, "wip_checkpointed");

      // Advance frontier with a conflicting edit to src/shared.txt on a separate run to test conflict cleanly
      const envConflict = await bootEngineHarness({
        tmp: await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t8c-")),
        mode: "goal",
        files: {
          "src/a.txt": "init-a\n",
          "src/b.txt": "init-b\n",
          "src/shared.txt": "line1-base\n",
        },
        harness: makeScriptedHarness(async (spec, _prompt, callIdx) => {
          const writeTool = getTool(spec.tools, "write_file");
          const previewTool = getTool(spec.tools, "run_experiment");
          const submitTool = getTool(spec.tools, "submit_attempt");
          if (callIdx === 1) {
            await writeTool.execute(
              { path: "src/shared.txt", content: "line1-frontier\n" },
              makeToolCtx(),
            );
            await previewTool.execute({ goalId: "gA", check: true }, makeToolCtx());
            await submitTool.execute({ goalId: "gA", summary: "frontier edit" }, makeToolCtx());
          } else {
            await writeTool.execute(
              { path: "src/shared.txt", content: "line1-lane2\n" },
              makeToolCtx(),
            );
            await previewTool.execute({ goalId: "gB", check: true }, makeToolCtx());
            recorded.conflict = await submitTool.execute(
              { goalId: "gB", summary: "conflict" },
              makeToolCtx(),
            );
            // Resolve conflict & submit cleanly!
            await writeTool.execute(
              { path: "src/shared.txt", content: "line1-both\n" },
              makeToolCtx(),
            );
            await previewTool.execute({ goalId: "gB", check: true }, makeToolCtx());
            recorded.resolvedSubmit = await submitTool.execute(
              { goalId: "gB", summary: "resolved" },
              makeToolCtx(),
            );
          }
        }),
        runJob: async (job, ctx) => {
          const stepResults: M.JobStepResult[] = (ctx.steps ?? []).map((st) => ({
            id: st.id,
            kind: st.kind,
            outcome:
              st.kind === "goal" && st.id === "gB" && job.attemptId === "att-c1" ? "invalid" : "ok",
          }));
          return {
            outcome: stepResults.some((s) => s.outcome !== "ok") ? "invalid" : "ok",
            stepResults,
          };
        },
      });
      try {
        await envConflict.record.dispatch({
          type: "lane.goal_assigned",
          runId: envConflict.runId,
          laneId: "lane-1",
          goalId: "gA",
        });
        await envConflict.engine.runGoalAttempt({
          runId: envConflict.runId,
          laneId: "lane-1",
          attemptId: "att-c1",
          repoId: envConflict.repo.repoId,
          baseRef: envConflict.repo.headSha,
          machineId: envConflict.machineId,
          deviceIds: ["cuda-0"],
          editablePaths: ["src/**"],
          instructions: "gA",
          prompt: "gA",
          snapshotDir: envConflict.snapshotDir,
          enableWorkerPreview: true,
          build: "make build",
          check: "make check",
          goals,
        });
        await envConflict.record.dispatch({
          type: "lane.goal_assigned",
          runId: envConflict.runId,
          laneId: "lane-2",
          goalId: "gB",
        });
        const rConf = await envConflict.engine.runGoalAttempt({
          runId: envConflict.runId,
          laneId: "lane-2",
          attemptId: "att-c2",
          repoId: envConflict.repo.repoId,
          baseRef: envConflict.repo.headSha,
          machineId: envConflict.machineId,
          deviceIds: ["cuda-0"],
          editablePaths: ["src/**"],
          instructions: "gB",
          prompt: "gB",
          snapshotDir: envConflict.snapshotDir,
          enableWorkerPreview: true,
          build: "make build",
          check: "make check",
          goals,
        });
        assert.equal((recorded.conflict as { reasonCode: string }).reasonCode, "REBASE_CONFLICT");
        assert.deepEqual(
          (recorded.conflict as { meta?: { conflictedFiles?: string[] } }).meta?.conflictedFiles,
          ["src/shared.txt"],
        );
        assert.equal((recorded.resolvedSubmit as { accepted: boolean }).accepted, true);
        assert.equal(rConf.promoted, true);
      } finally {
        await envConflict.cleanup();
      }

      // Clean rebase + post-rebase preview failure & clean auto-preview on fresh runs:
      // Test post-rebase fail on env (lane-3 on baseSha editing src/b.txt)
      await env.record.dispatch({
        type: "lane.goal_assigned",
        runId: env.runId,
        laneId: "lane-3",
        goalId: "gB",
      });
      // Skip harness idx 3 by driving a clean dedicated harness for post-rebase fail + clean rebase + watch paths
      const envWatch = await bootEngineHarness({
        tmp: await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t8w-")),
        mode: "goal",
        files: { "src/a.txt": "a0\n", "src/b.txt": "b0\n", "docs/readme.md": "d0\n" },
        harness: makeScriptedHarness(async (spec, _prompt, callIdx) => {
          const writeTool = getTool(spec.tools, "write_file");
          const previewTool = getTool(spec.tools, "run_experiment");
          const submitTool = getTool(spec.tools, "submit_attempt");
          if (callIdx === 1) {
            await writeTool.execute({ path: "src/a.txt", content: "a1\n" }, makeToolCtx());
            await previewTool.execute({ goalId: "gA", check: true }, makeToolCtx());
            await submitTool.execute({ goalId: "gA", summary: "solve gA" }, makeToolCtx());
          } else if (callIdx === 2) {
            // Post-rebase preview fails first, then clean rebase succeeds on retry!
            await writeTool.execute(
              { path: "docs/readme.md", content: "doc-update\n" },
              makeToolCtx(),
            );
            postRebaseShouldFail = false;
            await previewTool.execute({ goalId: "gB", check: true }, makeToolCtx());
            postRebaseShouldFail = true;
            recorded.postRebaseFail = await submitTool.execute(
              { goalId: "gB", summary: "fails post-rebase" },
              makeToolCtx(),
            );
            postRebaseShouldFail = false;
            await previewTool.execute({ goalId: "gB", check: true }, makeToolCtx());
            recorded.cleanRebaseSubmit = await submitTool.execute(
              { goalId: "gB", summary: "clean doc-only edit for gB" },
              makeToolCtx(),
            );
          }
        }),
        runJob: async (job, ctx) => {
          const stepIds = (ctx.steps ?? []).map((s) => `${s.kind}:${s.id}`);
          jobStepsLog.push({ role: ctx.executionRole, cleanRoom: ctx.cleanRoom, steps: stepIds });
          if (job.kind === "worker_preview") {
            const fail = postRebaseShouldFail;
            const stepResults: M.JobStepResult[] = (ctx.steps ?? []).map((st) => ({
              id: st.id,
              kind: st.kind,
              outcome: fail && st.kind === "goal" ? "invalid" : "ok",
            }));
            return { outcome: fail ? "invalid" : "ok", stepResults };
          }
          const stepResults: M.JobStepResult[] = (ctx.steps ?? []).map((st) => ({
            id: st.id,
            kind: st.kind,
            outcome:
              st.kind === "goal" && st.id === "gB" && job.attemptId === "att-w1" ? "invalid" : "ok",
          }));
          return {
            outcome: stepResults.some((s) => s.outcome !== "ok") ? "invalid" : "ok",
            stepResults,
          };
        },
      });
      try {
        // Record passing epochBaseline so base build/check are verified!
        await envWatch.record.dispatch({
          type: "run.epoch_baseline_recorded",
          runId: envWatch.runId,
          judgeEpoch: 1,
          campaignRevision: 0,
          baseCommitRef: envWatch.repo.headSha,
          status: "measured",
          stage: "check_ok_partial_goals",
          passedGoalIds: [],
        });
        await envWatch.record.dispatch({
          type: "lane.goal_assigned",
          runId: envWatch.runId,
          laneId: "lane-1",
          goalId: "gA",
        });
        await envWatch.engine.runGoalAttempt({
          runId: envWatch.runId,
          laneId: "lane-1",
          attemptId: "att-w1",
          repoId: envWatch.repo.repoId,
          baseRef: envWatch.repo.headSha,
          machineId: envWatch.machineId,
          deviceIds: ["cuda-0"],
          editablePaths: ["src/**", "docs/**"],
          instructions: "gA",
          prompt: "gA",
          snapshotDir: envWatch.snapshotDir,
          enableWorkerPreview: true,
          build: "make build",
          check: "make check",
          buildWatchPaths: ["src/**"],
          checkWatchPaths: ["src/**"],
          goals: [
            { id: "gA", run: "./gA", watchPaths: ["src/a.txt"] },
            { id: "gB", run: "./gB", watchPaths: ["docs/**"] },
          ],
        });
        jobStepsLog.length = 0;

        await envWatch.record.dispatch({
          type: "lane.goal_assigned",
          runId: envWatch.runId,
          laneId: "lane-2",
          goalId: "gB",
        });
        const rWatch = await envWatch.engine.runGoalAttempt({
          runId: envWatch.runId,
          laneId: "lane-2",
          attemptId: "att-w2",
          repoId: envWatch.repo.repoId,
          baseRef: envWatch.repo.headSha,
          machineId: envWatch.machineId,
          deviceIds: ["cuda-0"],
          editablePaths: ["src/**", "docs/**"],
          instructions: "gB",
          prompt: "gB",
          snapshotDir: envWatch.snapshotDir,
          enableWorkerPreview: true,
          build: "make build",
          check: "make check",
          buildWatchPaths: ["src/**"],
          checkWatchPaths: ["src/**"],
          goals: [
            { id: "gA", run: "./gA", watchPaths: ["src/a.txt"] },
            { id: "gB", run: "./gB", watchPaths: ["docs/**"] },
          ],
        });
        assert.equal(
          (recorded.postRebaseFail as { reasonCode: string }).reasonCode,
          "POST_REBASE_PREVIEW_FAILED",
        );
        assert.equal((recorded.cleanRebaseSubmit as { accepted: boolean }).accepted, true);
        assert.equal(rWatch.promoted, true);

        // Verify incremental Judge skipped build+check for docs-only diff, while clean-room ALWAYS ran full build+check!
        const incJudge = jobStepsLog.find((j) => j.role === "judge" && j.cleanRoom === false);
        const crJudge = jobStepsLog.find((j) => j.role === "clean_room" && j.cleanRoom === true);
        assert.ok(incJudge, "Expected incremental Judge job");
        assert.ok(
          !incJudge.steps.includes("build:build"),
          `Incremental Judge should skip build for docs-only diff: ${incJudge.steps}`,
        );
        assert.ok(
          !incJudge.steps.includes("check:check"),
          `Incremental Judge should skip check for docs-only diff: ${incJudge.steps}`,
        );
        assert.ok(crJudge, "Expected clean-room promotion sweep");
        assert.ok(
          crJudge.steps.includes("build:build"),
          "Clean-room MUST unconditionally run build",
        );
        assert.ok(
          crJudge.steps.includes("check:check"),
          "Clean-room MUST unconditionally run check",
        );
      } finally {
        await envWatch.cleanup();
      }
    } finally {
      await env.cleanup();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("9. M3 runtime laneSubmitPolicy (await_verdict vs async_continue), single-goal focus prompts, and Goal DAG selection", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-wvs-t9-"));
    const goalYaml = [
      "name: dag-async-test",
      "mode: goal",
      "device: cpu",
      "editable_paths: [src/**]",
      'build: "true"',
      'check: "true"',
      "goals:",
      '  - { id: g1, run: "./g1" }',
      '  - { id: g2, run: "./g2" }',
      '  - { id: g3, run: "./g3", dependsOn: [g1, g2] }',
      "parallelism:",
      "  workerLanes: 1",
      "  laneSubmitPolicy: async_continue",
      "git: { onChampion: none }",
    ].join("\n");
    const parsed = parseCampaignYaml(goalYaml);
    assert.ok(parsed.valid && parsed.manifest);

    // Verify buildWorkerPrompts renders Goal DAG statuses & spotlight without legacy auto-submit copy
    const fakeRun: M.RunState = {
      runId: "run-prompt-check",
      campaignId: "cmp-prompt",
      mode: "goal",
      status: "running",
      config: { mode: "goal", live: true, gitPolicy: { onChampion: "none" } },
      infraCrashStreak: 0,
      advisorsPaused: false,
      advisorLastAt: {},
      activeDirectives: [],
      pendingAudits: {},
      pendingRejudges: [],
      frontierMetMask: ["g1"],
      lanes: {
        "lane-1": {
          laneId: "lane-1",
          status: "active",
          identicalInvalidStreak: 0,
          activeGoalId: "g2",
        },
      },
      hypotheses: {},
    };
    const { instructions, prompt } = buildWorkerPrompts(parsed.manifest, fakeRun, 1, undefined, {
      laneId: "lane-1",
      activeGoalId: "g2",
      enableWorkerPreview: true,
      workerProbeEnabled: true,
    });
    assert.ok(!instructions.includes("Do not finish without modifying files"));
    assert.ok(!instructions.includes("automatically commits your patch"));
    assert.match(prompt, /g1 \[met\]/);
    assert.match(prompt, /g2 \[active \[this lane\]\]/);
    assert.match(prompt, /g3 \[waiting on: \[g2\]\]/);
    assert.match(prompt, /Spotlight Focus Goal \(g2\)/);
    assert.match(instructions, /run_experiment/);
    assert.match(instructions, /submit_attempt/);
    assert.match(instructions, /discard_wip/);
    assert.doesNotMatch(
      instructions,
      /escalate_blocker/,
      "default autonomous mode must not mention escalate_blocker escape hatch in worker instructions",
    );
    assert.match(instructions, /run_probe/);

    // Opt-in stall pause limit re-exposes escalate_blocker guidance, and zeroActionStreak injects push-through nudge
    const strictBuilt = buildWorkerPrompts(
      parsed.manifest,
      { ...fakeRun, config: { ...fakeRun.config, goalStallLimit: 8 } },
      2,
      undefined,
      {
        laneId: "lane-1",
        activeGoalId: "g2",
        enableWorkerPreview: true,
        workerProbeEnabled: true,
        zeroActionStreak: 2,
      },
    );
    assert.match(strictBuilt.instructions, /escalate_blocker/);
    assert.match(strictBuilt.prompt, /Action Required \(zero-action turn #2\)/);

    // Live runtime test for laneSubmitPolicy: async_continue vs await_verdict
    async function runPolicyScenario(policy: "await_verdict" | "async_continue") {
      const subTmp = path.join(tmp, `policy-${policy}`);
      await fs.mkdir(subTmp, { recursive: true });
      const repo = await initTempRepo(subTmp, `repo-${policy}`, {
        "src/f1.txt": "0\n",
        "src/f2.txt": "0\n",
      });
      const sql = await createTestPgSql();
      const bus = createTestBus();
      let releaseFirstJudge!: () => void;
      let markFirstJudgeStarted!: () => void;
      const firstJudgeGate = new Promise<void>((r) => {
        markFirstJudgeStarted = r;
      });
      const firstJudgeHold = new Promise<void>((r) => {
        releaseFirstJudge = r;
      });
      let turn2StartedWhileJudge1InFlight = false;
      let judge1Done = false;
      let judgeAttemptCount = 0;
      const turnGoalsSeen: string[] = [];

      const harness = makeScriptedHarness(async (spec, promptText, idx) => {
        if (spec.role !== "worker") return { text: "ok" };
        const m = /Spotlight Focus Goal \(([^)]+)\)/.exec(promptText);
        const gid = m?.[1] ?? (idx === 1 ? "g1" : "g2");
        turnGoalsSeen.push(gid);
        if (turnGoalsSeen.length === 2 && !judge1Done) {
          turn2StartedWhileJudge1InFlight = true;
          releaseFirstJudge();
        }
        const writeTool = getTool(spec.tools, "write_file");
        const previewTool = getTool(spec.tools, "run_experiment");
        const submitTool = getTool(spec.tools, "submit_attempt");
        await writeTool.execute(
          { path: `src/f${turnGoalsSeen.length}.txt`, content: `v${turnGoalsSeen.length}\n` },
          makeToolCtx(),
        );
        await previewTool.execute({ goalId: gid, check: true }, makeToolCtx());
        await submitTool.execute({ goalId: gid, summary: `Solved ${gid}` }, makeToolCtx());
        return { text: `Done ${gid}` };
      });

      const rt = await bootControlRuntime({
        sql,
        bus,
        dataDir: path.join(subTmp, "data"),
        port: 0,
        host: "127.0.0.1",
        noAuthLoopback: true,
        allowLoopbackGit: true,
        harness,
        trialPollMs: 20,
      });
      try {
        assert.ok(rt.server.providerStore);
        const prov = await rt.server.providerStore.connectProvider({
          id: `prv_${policy}`,
          kind: "ollama",
          name: "Mock Local",
          authKind: "local_http",
          apiShape: "openai_chat",
          baseUrl: "http://127.0.0.1:11434/v1",
          config: { defaultModel: "wvs-model", modelIds: ["wvs-model"] },
          enabled: true,
        });
        await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

        const auth = OWNER_AUTH();
        const tok = await rt.server.door.execute(
          "machines.token_create",
          { label: `m-${policy}` },
          auth,
        );
        const kp = createUser();
        const enrolled = await rt.server.door.execute(
          "machines.enroll",
          {
            token: tok.token,
            publicKey: kp.getPublicKey(),
            name: `m-${policy}`,
            wallPlugin: "wall-container",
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
              void (async () => {
                if (payload.executionRole === "worker_preview") {
                  const stepResults: M.JobStepResult[] = (payload.steps ?? []).map((s) => ({
                    id: s.id,
                    kind: s.kind,
                    outcome: "ok",
                  }));
                  await port.publishJobResult({
                    jobId: payload.jobId,
                    runId: payload.runId,
                    machineId: mid,
                    outcome: "ok",
                    stepResults,
                  });
                  return;
                }
                if (!payload.attemptId) {
                  // Initial baseline job: build + check pass, goals fail initially
                  const stepResults: M.JobStepResult[] = (payload.steps ?? []).map((s) => ({
                    id: s.id,
                    kind: s.kind,
                    outcome: s.kind === "goal" ? "invalid" : "ok",
                  }));
                  await port.publishJobResult({
                    jobId: payload.jobId,
                    runId: payload.runId,
                    machineId: mid,
                    outcome: "invalid",
                    stepResults,
                  });
                  return;
                }
                judgeAttemptCount += 1;
                if (judgeAttemptCount === 1 && !judge1Done) {
                  markFirstJudgeStarted();
                  await firstJudgeHold;
                  judge1Done = true;
                }
                const stepResults: M.JobStepResult[] = (payload.steps ?? []).map((s) => ({
                  id: s.id,
                  kind: s.kind,
                  outcome:
                    s.kind === "goal" &&
                    (s.id === "g3" || (judgeAttemptCount === 1 && s.id === "g2"))
                      ? "invalid"
                      : "ok",
                }));
                await port.publishJobResult({
                  jobId: payload.jobId,
                  runId: payload.runId,
                  machineId: mid,
                  outcome: stepResults.some((s) => s.outcome !== "ok") ? "invalid" : "ok",
                  stepResults,
                });
              })();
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

        const created = (await rt.server.door.execute(
          "campaigns.create",
          { name: `Policy ${policy}`, repoUrl: repo.bareDir, yaml: goalYaml },
          auth,
        )) as { campaignId: string };
        const started = (await rt.server.door.execute(
          "runs.start",
          {
            campaignId: created.campaignId,
            configOverrides: {
              models: { default: { providerId: prov.id, modelId: "wvs-model" } },
              parallelism: { workerLanes: 1, laneSubmitPolicy: policy },
            },
          },
          auth,
        )) as { runId: string };

        await firstJudgeGate;
        if (policy === "await_verdict") {
          // Wait briefly while Judge 1 is held: turn 2 MUST NOT start yet!
          await new Promise((r) => setTimeout(r, 150));
          assert.equal(
            turnGoalsSeen.length,
            1,
            "await_verdict must hold turn 2 until Judge 1 completes",
          );
          const activeLane = Object.values(
            rt.server.record.getState().runs[started.runId]?.lanes ?? {},
          ).find((l) => l.laneId.startsWith("lane-"));
          assert.equal(activeLane?.workingPhase, "awaiting_verdict");
          releaseFirstJudge();
        }
        await waitFor(
          () => turnGoalsSeen.length >= 2 && judge1Done,
          10_000,
          `${policy} second turn started`,
        );
        return { turn2StartedWhileJudge1InFlight, turnGoalsSeen };
      } finally {
        releaseFirstJudge();
        await rt.close();
        await sql.end();
      }
    }

    try {
      const awaitRes = await runPolicyScenario("await_verdict");
      assert.equal(awaitRes.turn2StartedWhileJudge1InFlight, false);
      assert.deepEqual(awaitRes.turnGoalsSeen.slice(0, 2), ["g1", "g2"]);

      const asyncRes = await runPolicyScenario("async_continue");
      assert.equal(
        asyncRes.turn2StartedWhileJudge1InFlight,
        true,
        "async_continue lane must advance to Turn 2 (g2) while Judge 1 (g1) is still in-flight",
      );
      assert.deepEqual(asyncRes.turnGoalsSeen.slice(0, 2), ["g1", "g2"]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
