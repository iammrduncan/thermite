import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { isThermiteError } from "@thermite/core/errors";
import * as M from "@thermite/core/machine";
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  type HarnessTool,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  createCampaignEngine,
  createControlServer,
  createKbBridge,
  createWallToolsPlugin,
  createWorktreeManager,
  type PendingJudgeWaitsMap,
  registerDefaultJudge,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

const execFileP = promisify(execFile);
const OWNER_ACTOR = { principalId: "owner-i159", principalKind: "owner_session" as const };
const OWNER_AUTH = (nowMs = Date.now()) => ({
  principalId: "owner-i159",
  grant: createGrantFromProfile({
    id: "gr-i159-owner",
    label: "owner",
    profile: "owner",
    grantedBy: "test",
    principalKind: "owner_session",
  }),
  nowMs,
});

const MODEL_CFG = {
  model: { id: "i159-test-model", contextWindow: 16_384, maxOutputTokens: 1024 },
  provider: {
    id: "i159-test-prov",
    authKind: "api_key" as const,
    apiShape: "openai_chat" as const,
    baseUrl: "http://127.0.0.1:9",
  },
  credentials: async () => ({ apiKey: ["mock", "i159", "key", "test"].join("-") }),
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
  assert.ok(found, `Expected tool "${name}"`);
  return found;
}

function makeToolCtx() {
  return { signal: new AbortController().signal, callId: "i159-call" };
}

async function waitFor(fn: () => boolean, timeoutMs = 15_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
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
    id: "i159-scripted-harness",
    name: "I159 Scripted Harness",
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

describe("Issue #159 hill-climb operational fixes (Items #1-#5)", () => {
  test("#1: exclusive-GPU rejudge succeeds through executeRejudgeJob AND full Control runtime enqueueRejudge without device_exclusively_leased deadlock", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-i159-1-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      dataDir: path.join(tmp, "data"),
      allowLoopbackGit: true,
      hillClimbBlocks: 2,
      harness: makeScriptedHarness(async () => ({ text: "unused" })),
    });
    try {
      const auth = OWNER_AUTH();
      const machineId = "gpu-shared-1";
      await rt.server.record.dispatch({
        type: "machine.enrolled",
        machineId,
        devices: [{ id: "cuda-0", kind: "cuda", name: "RTX 4090" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await rt.server.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: "sha256:i159-rt-1",
      });
      const runnerPort = bus.createRunnerPort(machineId);
      await runnerPort.publishHeartbeat({
        devices: [{ id: "cuda-0", drained: true }],
        activeJobs: [],
      });

      const repo = await initTempRepo(tmp, "gpu-rejudge-e2e", { "src/kernel.cu": "// v1\n" });
      const yaml = [
        "name: gpu-rejudge-e2e",
        "mode: hill_climb",
        `repo: ${repo.bareDir}`,
        "device: cuda",
        "run: echo score=1",
        "score:",
        "  metric: score",
        "  direction: min",
        "resources:",
        "  pools:",
        "    - poolId: shared-gpu",
        "      role: shared",
        `      machineId: ${machineId}`,
        "      deviceIds: [cuda-0]",
        "      isolationPreference: exclusive",
        "parallelism:",
        "  experimentDemand:",
        "    gpuShare: 1.0",
        "    exclusiveDevice: true",
      ].join("\n");
      const cmp = (await rt.server.door.execute(
        "campaigns.create",
        { name: "gpu-rejudge-e2e", yaml },
        auth,
      )) as { campaignId: string };
      const started = (await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      )) as { runId: string };
      const runId = started.runId;
      // Pause the run so worker loop doesn't race our explicit attempt + rejudge test
      await rt.server.door.execute("runs.pause", { runId, reason: "rejudge-only test" }, auth);

      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-rj-gpu",
        commitRef: repo.headSha,
        summary: "candidate 1",
      });

      // Mock runner consumes dispatched inner rejudge jobs (never bare rejudge:*) and returns clean metrics
      const seenDispatchedJobIds: string[] = [];
      let stopRunner = false;
      const runnerLoop = (async () => {
        while (!stopRunner) {
          const pulled = await runnerPort.pullJob(100);
          if (!pulled) continue;
          seenDispatchedJobIds.push(pulled.job.jobId);
          const role = pulled.job.env?.THERMITE_JOB_ROLE;
          await runnerPort.publishJobResult({
            jobId: pulled.job.jobId,
            runId: pulled.job.runId,
            machineId,
            outcome: "ok",
            metrics: { primary: role === "candidate" ? 7.5 : 10.0 },
            artifactsDigest: `sha256:rj-${seenDispatchedJobIds.length}`,
            exitCode: 0,
          });
          await runnerPort.publishHeartbeat({
            devices: [{ id: "cuda-0", drained: true }],
            activeJobs: [],
          });
          await pulled.ack();
        }
      })();

      try {
        const rjOut = (await rt.server.door.execute(
          "attempts.rejudge",
          { runId, attemptId: "att-rj-gpu", reason: "verify exclusive GPU rejudge" },
          auth,
        )) as { jobId: string };
        assert.ok(rjOut.jobId.startsWith("rejudge:att-rj-gpu:"));

        await waitFor(
          () => {
            const st = rt.server.record.getState();
            const att = st.attempts["att-rj-gpu"];
            const parentJob = st.jobs[rjOut.jobId];
            return Boolean(parentJob?.status === "finished" && att && att.rejudges.length >= 1);
          },
          15_000,
          "rejudge job & verdict completion",
        );

        const finalSt = rt.server.record.getState();
        const parentJob = finalSt.jobs[rjOut.jobId];
        assert.equal(parentJob?.outcome, "ok", `rejudge parent failed: ${parentJob?.error}`);
        const att = finalSt.attempts["att-rj-gpu"];
        assert.ok(att && att.rejudges.length >= 1, "rejudge verdict must be recorded");
        assert.equal(
          seenDispatchedJobIds.some((id) => id.startsWith("rejudge:")),
          false,
          "bare rejudge:* placeholder must never be dispatched to runner",
        );
        assert.equal(seenDispatchedJobIds.length, 4, "2 AB/BA blocks must run 4 legs");
        const crashedJobs = Object.values(finalSt.jobs).filter((j) => j.outcome === "crash_infra");
        assert.deepEqual(
          crashedJobs,
          [],
          "zero crash_infra jobs expected during exclusive rejudge",
        );
      } finally {
        stopRunner = true;
        await runnerLoop;
      }
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("#2: single-GPU shared exclusive pool waits for active worker_preview + drain, preempts queued preview, fails past drainGraceMs for external undrained device, and emits contention warnings", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-i159-2-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    await registerDefaultJudge(pluginHost, {
      aaBlocks: Array.from({ length: 5 }, () => ({ a1: [1.0, 1.0], a2: [1.0, 1.0] })),
    });
    const ctl = await createControlServer({
      sql,
      bus,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const auth = OWNER_AUTH();
      const repo = await initTempRepo(tmp, "repo-drain", { "src/kernel.cu": "// base\n" });
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
        allowLoopback: true,
      });
      await worktrees.ensureBareMirror(repo.repoId, repo.bareDir);
      const snapshotDir = path.join(tmp, "snapshot");
      const scratchRoot = path.join(tmp, "scratch");
      await fs.mkdir(snapshotDir, { recursive: true });
      await fs.mkdir(scratchRoot, { recursive: true });

      const machineId = "gpu-shared-2";
      await ctl.record.dispatch({
        type: "machine.enrolled",
        machineId,
        devices: [{ id: "cuda-0", kind: "cuda", name: "RTX 4090" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: "sha256:i159-2",
      });
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cuda-0", drained: true }],
        activeJobs: [],
      });

      // Part A: Contention warnings surfaced across dry_run, runs.start, runs.update_config, runs.update_campaign
      const contendedYaml = [
        "name: single-gpu-contended",
        "mode: hill_climb",
        "device: cuda",
        "run: echo score=1",
        "score:",
        "  metric: score",
        "  direction: min",
        "resources:",
        "  pools:",
        "    - poolId: shared-gpu",
        "      role: shared",
        `      machineId: ${machineId}`,
        "      deviceIds: [cuda-0]",
        "      isolationPreference: exclusive",
        "parallelism:",
        "  workerLanes: 2",
        "  laneSubmitPolicy: async_continue",
      ].join("\n");
      const dryRun = (await ctl.door.execute(
        "campaigns.dry_run",
        { yaml: contendedYaml, machineIds: [machineId] },
        auth,
      )) as { warnings: string[] };
      assert.ok(
        dryRun.warnings.some((w) => w.includes("async_continue") && w.includes("shared-gpu")),
        `campaigns.dry_run must warn about single-GPU shared contention, got ${JSON.stringify(dryRun.warnings)}`,
      );

      const cmp = (await ctl.door.execute(
        "campaigns.create",
        { name: "single-gpu-contended", yaml: contendedYaml },
        auth,
      )) as { campaignId: string };
      const started = (await ctl.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId },
        auth,
      )) as { runId: string; warnings?: string[] };
      assert.ok(
        started.warnings?.some((w) => w.includes("async_continue") && w.includes("shared-gpu")),
        `runs.start must return contention warning, got ${JSON.stringify(started.warnings)}`,
      );

      const updCfg = (await ctl.door.execute(
        "runs.update_config",
        {
          runId: started.runId,
          patch: { parallelism: { workerLanes: 3, laneSubmitPolicy: "async_continue" } },
        },
        auth,
      )) as { warnings?: string[] };
      assert.ok(
        updCfg.warnings?.some((w) => w.includes("async_continue") && w.includes("shared-gpu")),
        `runs.update_config must return contention warning, got ${JSON.stringify(updCfg.warnings)}`,
      );

      const updCamp = (await ctl.door.execute(
        "runs.update_campaign",
        {
          runId: started.runId,
          patch: { parallelism: { workerLanes: 4, laneSubmitPolicy: "async_continue" } },
          dryRun: true,
        },
        auth,
      )) as { warnings: string[] };
      assert.ok(
        updCamp.warnings.some((w) => w.includes("async_continue") && w.includes("shared-gpu")),
        `runs.update_campaign must return contention warning, got ${JSON.stringify(updCamp.warnings)}`,
      );

      // Part B: Live scheduler test — active lane-2 preview + drained:false while lane-1 submits to Judge
      const runId = started.runId;
      const exclusiveLease: M.ResourceLease = {
        poolId: "shared-gpu",
        deviceIds: ["cuda-0"],
        gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
        exclusive: true,
      };
      // Lane-2 holds cuda-0 in worker_preview #1 with runner heartbeat drained: false
      await ctl.record.dispatch({
        type: "job.dispatched",
        jobId: `preview:${runId}:lane-2:active1`,
        runId,
        laneId: "lane-2",
        machineId,
        deviceIds: ["cuda-0"],
        kind: "worker_preview",
        executionRole: "worker_preview",
        resourceLease: exclusiveLease,
        deadlineAt: Date.now() + 60_000,
      });
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cuda-0", drained: false }],
        activeJobs: [`preview:${runId}:lane-2:active1`],
      });

      const order: string[] = [];
      const scriptedHarness = makeScriptedHarness(async (spec, prompt) => {
        const writeTool = getTool(spec.tools, "write_file");
        const proposeTool = getTool(spec.tools, "propose_idea");
        const submitTool = getTool(spec.tools, "submit_attempt");
        if (prompt.includes("LANE1_SUBMIT")) {
          const prop = (await proposeTool.execute(
            { title: "Lane1 Opt", hypothesis: "Faster kernel", claimForSelf: true },
            makeToolCtx(),
          )) as { ideaId: string };
          await writeTool.execute({ path: "src/kernel.cu", content: "// lane1\n" }, makeToolCtx());
          await submitTool.execute(
            { ideaId: prop.ideaId, summary: "Lane 1 submission" },
            makeToolCtx(),
          );
          return { text: "lane1 submitted" };
        }
        const previewTool = getTool(spec.tools, "run_experiment");
        const prop = (await proposeTool.execute(
          { title: "Lane2 Opt", hypothesis: "Try preview", claimForSelf: true },
          makeToolCtx(),
        )) as { ideaId: string };
        await writeTool.execute({ path: "src/kernel.cu", content: "// lane2\n" }, makeToolCtx());
        await previewTool.execute({ ideaId: prop.ideaId }, makeToolCtx());
        return { text: "lane2 preview done" };
      });

      const engine = createCampaignEngine({
        record: ctl.record,
        pluginHost,
        harness: scriptedHarness,
        wall: createWallToolsPlugin(),
        worktrees,
        modelConfig: MODEL_CFG,
        scratchRoot,
        drainGraceMs: 3_000,
        onAdvisor: async () => ({ finding: { kind: "clean", summary: "ok" } }),
        runJob: async (job, ctx) => {
          order.push(
            job.kind === "worker_preview"
              ? `preview:${job.laneId}`
              : `judge:${ctx.role}:${ctx.blockIndex ?? 0}`,
          );
          return {
            outcome: "ok",
            passed: true,
            metrics: { primary: ctx.role === "candidate" ? 7.0 : 10.0 },
          };
        },
      });

      // Lane-1 submits (explicit_only -> goes straight into asyncJudge measureInterleaved) while lane-2 holds cuda-0
      const lane1Turn = await engine.runHillClimbAttempt({
        runId,
        laneId: "lane-1",
        attemptId: "att-1",
        repoId: repo.repoId,
        machineId,
        deviceIds: ["cuda-0"],
        resourceLease: exclusiveLease,
        workerPreviewMachineId: machineId,
        workerPreviewLease: exclusiveLease,
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "LANE1_SUBMIT",
        snapshotDir,
        enableWorkerPreview: false,
        asyncJudge: true,
        direction: "min",
        blocks: 2,
      });
      assert.ok("asyncJudgePending" in lane1Turn && lane1Turn.asyncJudgePending === true);

      // Give Judge time to enter execJob & register pendingJudgeWaits, then start lane-2 preview #2
      await new Promise((r) => setTimeout(r, 120));
      const lane2P = engine.runHillClimbAttempt({
        runId,
        laneId: "lane-2",
        attemptId: "att-2",
        repoId: repo.repoId,
        machineId,
        deviceIds: ["cuda-0"],
        resourceLease: exclusiveLease,
        workerPreviewMachineId: machineId,
        workerPreviewLease: exclusiveLease,
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "LANE2_PREVIEW",
        snapshotDir,
        enableWorkerPreview: true,
        direction: "min",
        blocks: 2,
      });

      await new Promise((r) => setTimeout(r, 120));
      // Finish lane-2's active preview #1 while heartbeat still says drained: false briefly
      await ctl.record.dispatch({
        type: "job.finished",
        jobId: `preview:${runId}:lane-2:active1`,
        runId,
        machineId,
        outcome: "ok",
      });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(
        order.length,
        0,
        "Judge must wait during drain grace and preempt preview #2 while drained === false",
      );
      // Runner heartbeat reports drained: true
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cuda-0", drained: true }],
        activeJobs: [],
      });

      const [judgeOut] = await Promise.all([lane1Turn.judgeDone, lane2P]);
      assert.equal(
        judgeOut.verdict?.outcome,
        "improve",
        "Judge must complete paired AB/BA cleanly instead of aborting on not drained",
      );
      assert.equal(judgeOut.promoted, true);
      const firstPreviewIdx = order.findIndex((x) => x.startsWith("preview:"));
      const lastJudgeIdx = order.reduce((acc, x, idx) => (x.startsWith("judge:") ? idx : acc), -1);
      assert.ok(lastJudgeIdx >= 3, `expected 4 Judge legs, got order=${JSON.stringify(order)}`);
      assert.ok(
        firstPreviewIdx > lastJudgeIdx,
        `Judge must preempt queued worker_preview across all AB/BA legs; order=${JSON.stringify(order)}`,
      );

      // Part C: External drained: false with 0 active Thermite jobs fails cleanly past drainGraceMs
      const shortEngine = createCampaignEngine({
        record: ctl.record,
        pluginHost,
        harness: scriptedHarness,
        wall: createWallToolsPlugin(),
        worktrees,
        modelConfig: MODEL_CFG,
        scratchRoot,
        drainGraceMs: 120,
        runJob: async () => ({ outcome: "ok", passed: true, metrics: { primary: 1.0 } }),
      });
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cuda-0", drained: false }],
        activeJobs: [],
      });
      const extFail = await shortEngine.runHillClimbAttempt({
        runId,
        laneId: "lane-1",
        attemptId: "att-ext-undrained",
        repoId: repo.repoId,
        machineId,
        deviceIds: ["cuda-0"],
        resourceLease: exclusiveLease,
        workerPreviewMachineId: machineId,
        workerPreviewLease: exclusiveLease,
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "LANE1_SUBMIT",
        snapshotDir,
        enableWorkerPreview: false,
        direction: "min",
        blocks: 2,
      });
      assert.equal(extFail.verdict, undefined);
      assert.equal(ctl.record.getState().attempts["att-ext-undrained"]?.status, "aborted");
      assert.match(
        ctl.record.getState().attempts["att-ext-undrained"]?.abortedReason ?? "",
        /not drained/i,
      );
    } finally {
      await ctl.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("#3: KB briefing truncation adds explicit kb_read footer + warnings, buildRoleBriefSection points to kb_read, and kb_read paginates", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-i159-3-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    const ctl = await createControlServer({
      sql,
      bus,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const auth = OWNER_AUTH();
      await ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-cpu-3",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (8 cores)", cpuCores: 8 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-cpu-3",
        passed: true,
        proofDigest: "sha256:i159-3",
      });

      const yaml = [
        "name: kb-trunc-test",
        "mode: hill_climb",
        "device: cpu",
        "run: echo score=1",
        "score:",
        "  metric: score",
        "  direction: min",
      ].join("\n");
      const cmp = (await ctl.door.execute(
        "campaigns.create",
        { name: "kb-trunc-test", yaml },
        auth,
      )) as { campaignId: string; collectionId: string };

      const longBody = `${"A".repeat(8_000)}${"B".repeat(4_000)}${"C".repeat(15_000)}`; // 27,000 chars
      const kbItem = (await ctl.door.execute(
        "kb.item_write",
        {
          collectionId: cmp.collectionId,
          kind: "doc",
          path: "lessons/architecture-guide.md",
          title: "Architecture Guide",
          content: longBody,
        },
        auth,
      )) as { itemId: string | number };
      const kbItemId = Number(kbItem.itemId);

      // runs.start with >8,000-char briefingItemId MUST append footer AND return warnings!
      const started = (await ctl.door.execute(
        "runs.start",
        {
          campaignId: cmp.campaignId,
          briefingItemIds: [kbItemId],
        },
        auth,
      )) as { runId: string; warnings?: string[] };
      assert.ok(
        started.warnings && started.warnings.length > 0,
        "runs.start must return truncation warning",
      );
      assert.match(started.warnings[0] ?? "", /truncated/i);
      assert.ok(started.warnings[0]?.includes(`#${kbItemId}`));

      const runState = ctl.record.getState().runs[started.runId];
      assert.ok(runState);
      const briefEntry = runState.config.kb?.briefing?.[0];
      assert.ok(briefEntry);
      assert.match(
        briefEntry.content,
        new RegExp(
          `\\[TRUNCATED at 8000 / ${longBody.length} chars — call kb_read\\(\\{ itemId: ${kbItemId}, offset: 8000 \\}\\)`,
        ),
      );

      // runs.update_campaign with >8,000-char briefingItemId also warns & appends footer
      const upd = (await ctl.door.execute(
        "runs.update_campaign",
        {
          runId: started.runId,
          patch: { knowledge: { briefingItemIds: [kbItemId] } },
          dryRun: false,
        },
        auth,
      )) as { warnings: string[] };
      assert.ok(
        upd.warnings.some((w) => /truncated/i.test(w) && w.includes(`#${kbItemId}`)),
        `runs.update_campaign must emit truncation warning, got ${JSON.stringify(upd.warnings)}`,
      );
      const updatedBrief = ctl.record.getState().runs[started.runId]?.config.kb?.briefing?.[0];
      assert.match(
        updatedBrief?.content ?? "",
        new RegExp(`\\[TRUNCATED at 8000 / ${longBody.length} chars`),
      );

      // kb-bridge: buildRoleBriefSection + paginated kb_read
      const bridge = createKbBridge(ctl.kb);
      const brief = await bridge.buildRoleBriefSection({
        runId: started.runId,
        campaignId: cmp.campaignId,
        collectionId: cmp.collectionId,
        role: "worker",
        laneId: "lane-1",
        run: runState,
      });
      assert.match(
        brief,
        new RegExp(`kb_read\\(\\{ itemId: ${kbItemId}, offset: 1500 \\}\\)`),
        `buildRoleBriefSection must point to kb_read pagination, got:\n${brief}`,
      );

      const workerTools = bridge.buildKbTools({
        runId: started.runId,
        campaignId: cmp.campaignId,
        collectionId: cmp.collectionId,
        role: "worker",
        laneId: "lane-1",
        run: runState,
      });
      const kbRead = getTool(workerTools, "kb_read");
      const page1 = (await kbRead.execute(
        { itemId: kbItemId, offset: 0, maxChars: 10_000 },
        makeToolCtx(),
      )) as {
        totalChars?: number;
        offset?: number;
        truncated?: boolean;
        item?: { content: string; totalChars?: number; offset?: number; truncated?: boolean };
      };
      assert.equal(page1.totalChars, longBody.length);
      assert.equal(page1.offset, 0);
      assert.equal(page1.truncated, true);
      assert.equal(page1.item?.totalChars, longBody.length);
      assert.equal(page1.item?.truncated, true);
      assert.match(
        page1.item?.content ?? "",
        new RegExp(
          `\\[TRUNCATED at 10000 / ${longBody.length} chars — call kb_read\\(\\{ itemId: ${kbItemId}, offset: 10000 \\}\\) for remainder\\]`,
        ),
      );

      const page2 = (await kbRead.execute(
        { itemId: kbItemId, offset: 10_000, maxChars: 24_000 },
        makeToolCtx(),
      )) as {
        totalChars?: number;
        offset?: number;
        truncated?: boolean;
        item?: { content: string };
      };
      assert.equal(page2.totalChars, longBody.length);
      assert.equal(page2.offset, 10_000);
      assert.equal(page2.truncated, false);
      assert.equal(page2.item?.content, longBody.slice(10_000));

      // Validation errors for bad offset / maxChars (including blank whitespace strings)
      const badOff = (await kbRead.execute({ itemId: kbItemId, offset: -1 }, makeToolCtx())) as {
        error?: string;
      };
      assert.match(badOff.error ?? "", /offset/i);
      const blankOff = (await kbRead.execute(
        { itemId: kbItemId, offset: "   " },
        makeToolCtx(),
      )) as { error?: string };
      assert.match(blankOff.error ?? "", /offset/i);
      const badMax = (await kbRead.execute({ itemId: kbItemId, maxChars: 0 }, makeToolCtx())) as {
        error?: string;
      };
      assert.match(badMax.error ?? "", /maxChars/i);
    } finally {
      await ctl.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("#4: promotions.approve returns exact CONFLICT reasons naming blocking audit_hold needId, pending audit, status, or terminal run; needs.resolve approve/override vs decline", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-i159-4-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    const ctl = await createControlServer({
      sql,
      bus,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const auth = OWNER_AUTH();
      const runId = "run_i159_promo";
      await ctl.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp_i159_promo",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
      });

      const makeHeldAttempt = async (attemptId: string): Promise<string> => {
        await ctl.record.dispatch({
          type: "attempt.submitted",
          runId,
          laneId: "lane-1",
          attemptId,
          commitRef: "a".repeat(40),
          summary: `cand ${attemptId}`,
        });
        await ctl.record.dispatch({
          type: "attempt.judged",
          runId,
          attemptId,
          verdict: { outcome: "improve", metricDelta: -1.5, summary: "improved" },
          judgePlugin: "statistical",
          judgeVersion: "1.0.0",
        });
        await ctl.record.dispatch({
          type: "advisor.completed",
          runId,
          role: "auditor",
          targetId: attemptId,
          finding: {
            kind: "defect",
            severity: "high",
            summary: "Auditor flagged suspicious diff",
          },
        });
        const needId = ctl.record.getState().attempts[attemptId]?.pendingNeedId;
        assert.ok(needId, `expected audit_hold pendingNeedId on ${attemptId}`);
        return needId;
      };

      const holdNeed1 = await makeHeldAttempt("att-hold-approve");
      await assert.rejects(
        () =>
          ctl.door.execute("promotions.approve", { runId, attemptId: "att-hold-approve" }, auth),
        (err) =>
          isThermiteError(err) &&
          err.code === "CONFLICT" &&
          err.message.includes(holdNeed1) &&
          err.message.includes("audit_hold") &&
          err.message.includes("needs.resolve") &&
          err.message.includes("promotions.approve"),
      );

      // Step 1: needs.resolve(approve) -> held -> judged
      await ctl.door.execute(
        "needs.resolve",
        { needId: holdNeed1, runId, resolution: "approve", note: "verified diff" },
        auth,
      );
      assert.equal(ctl.record.getState().attempts["att-hold-approve"]?.status, "judged");

      // Step 2: promotions.approve succeeds!
      const promoted = (await ctl.door.execute(
        "promotions.approve",
        { runId, attemptId: "att-hold-approve" },
        auth,
      )) as { promoted: boolean };
      assert.equal(promoted.promoted, true);
      assert.equal(ctl.record.getState().attempts["att-hold-approve"]?.status, "promoted");

      // Verify override also transitions held -> judged and allows promotions.approve
      const holdNeed2 = await makeHeldAttempt("att-hold-override");
      await ctl.door.execute(
        "needs.resolve",
        { needId: holdNeed2, runId, resolution: "override" },
        auth,
      );
      assert.equal(ctl.record.getState().attempts["att-hold-override"]?.status, "judged");
      const promoted2 = (await ctl.door.execute(
        "promotions.approve",
        { runId, attemptId: "att-hold-override" },
        auth,
      )) as { promoted: boolean };
      assert.equal(promoted2.promoted, true);

      // Verify decline transitions held -> declined and promotions.approve names status "declined"
      const holdNeed3 = await makeHeldAttempt("att-hold-decline");
      await ctl.door.execute(
        "needs.resolve",
        { needId: holdNeed3, runId, resolution: "decline" },
        auth,
      );
      assert.equal(ctl.record.getState().attempts["att-hold-decline"]?.status, "declined");
      await assert.rejects(
        () =>
          ctl.door.execute("promotions.approve", { runId, attemptId: "att-hold-decline" }, auth),
        (err) =>
          isThermiteError(err) && err.code === "CONFLICT" && err.message.includes("declined"),
      );

      // Verify submitted (missing verdict) names missing Judge verdict
      await ctl.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-sub",
        commitRef: "b".repeat(40),
        summary: "unjudged",
      });
      await assert.rejects(
        () => ctl.door.execute("promotions.approve", { runId, attemptId: "att-sub" }, auth),
        (err) =>
          isThermiteError(err) && err.code === "CONFLICT" && /no Judge verdict/i.test(err.message),
      );

      // Verify Goal run: re-approving active champion reports "already the active champion"
      // (not "invalidate it before promoting att-goal-champ"), AND unjudged Epoch 1 attempt on
      // an Epoch 2 run reports "no Judge verdict" (not "judged under Epoch 1").
      const goalRunId = "run_i159_goal_promo";
      await ctl.record.dispatch({
        type: "run.created",
        runId: goalRunId,
        campaignId: "cmp_i159_goal_promo",
        mode: "goal",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });
      await ctl.record.dispatch({
        type: "attempt.submitted",
        runId: goalRunId,
        laneId: "lane-1",
        attemptId: "att-goal-champ",
        commitRef: "c".repeat(40),
        summary: "goal pass",
      });
      await ctl.record.dispatch({
        type: "attempt.judged",
        runId: goalRunId,
        attemptId: "att-goal-champ",
        verdict: { outcome: "pass", summary: "passed" },
        judgePlugin: "statistical",
        judgeVersion: "1.0.0",
      });
      await ctl.record.dispatch({
        type: "advisor.completed",
        runId: goalRunId,
        role: "auditor",
        targetId: "att-goal-champ",
        finding: { kind: "clean", summary: "ok" },
      });
      await ctl.door.execute(
        "promotions.approve",
        { runId: goalRunId, attemptId: "att-goal-champ" },
        auth,
      );
      await assert.rejects(
        () =>
          ctl.door.execute(
            "promotions.approve",
            { runId: goalRunId, attemptId: "att-goal-champ" },
            auth,
          ),
        (err) =>
          isThermiteError(err) &&
          err.code === "CONFLICT" &&
          /already the active champion/i.test(err.message),
      );
      await ctl.record.dispatch({
        type: "attempt.submitted",
        runId: goalRunId,
        laneId: "lane-1",
        attemptId: "att-goal-unjudged-e1",
        commitRef: "d".repeat(40),
        summary: "unjudged e1",
      });
      await ctl.record.dispatch({
        type: "run.campaign_updated",
        runId: goalRunId,
        yaml: "name: goal-promo\nmode: goal\ngoals:\n  - { id: g1, run: 'true' }\n",
        yamlSha256: "e".repeat(64),
        revision: 1,
        expectedRevision: 0,
        tier: "judge",
        changedFields: ["goals"],
        judgeEpoch: 2,
        epochBumped: true,
        judgeContractDigest: "sha256:e2",
        requiresRebaseline: true,
        actor: OWNER_ACTOR,
      });
      await assert.rejects(
        () =>
          ctl.door.execute(
            "promotions.approve",
            { runId: goalRunId, attemptId: "att-goal-unjudged-e1" },
            auth,
          ),
        (err) =>
          isThermiteError(err) && err.code === "CONFLICT" && /no Judge verdict/i.test(err.message),
      );

      // Verify pendingAudits conflict names Auditor review
      await ctl.record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-sub",
        verdict: { outcome: "improve", metricDelta: -1.0, summary: "improved", auditHold: true },
        judgePlugin: "statistical",
        judgeVersion: "1.0.0",
      });
      await assert.rejects(
        () => ctl.door.execute("promotions.approve", { runId, attemptId: "att-sub" }, auth),
        (err) =>
          isThermiteError(err) && err.code === "CONFLICT" && /Auditor review/i.test(err.message),
      );

      // Verify terminal run conflict names terminal status
      await ctl.record.dispatch({
        type: "run.status_changed",
        runId,
        status: "closed",
        reason: "done",
        actor: OWNER_ACTOR,
      });
      await assert.rejects(
        () => ctl.door.execute("promotions.approve", { runId, attemptId: "att-sub" }, auth),
        (err) =>
          isThermiteError(err) &&
          err.code === "CONFLICT" &&
          /closed/i.test(err.message) &&
          /terminal/i.test(err.message),
      );
    } finally {
      await ctl.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("#5: asymmetric/shared E-core worker preview sets baselineCaveat, skips default WORKER_REGRESSION, supports refreshBaseline: true, and respects explicit workerMaxRegressionPct", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-i159-5-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    await registerDefaultJudge(pluginHost, {
      aaBlocks: Array.from({ length: 5 }, () => ({ a1: [1.0, 1.0], a2: [1.0, 1.0] })),
    });
    const ctl = await createControlServer({
      sql,
      bus,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const auth = OWNER_AUTH();
      const repo = await initTempRepo(tmp, "repo-asym", { "src/kernel.c": "// base\n" });
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
        allowLoopback: true,
      });
      await worktrees.ensureBareMirror(repo.repoId, repo.bareDir);
      const snapshotDir = path.join(tmp, "snapshot");
      const scratchRoot = path.join(tmp, "scratch");
      await fs.mkdir(snapshotDir, { recursive: true });
      await fs.mkdir(scratchRoot, { recursive: true });

      const machineId = "hybrid-cpu-1";
      await ctl.record.dispatch({
        type: "machine.enrolled",
        machineId,
        devices: [
          {
            id: "cpu-0",
            kind: "cpu",
            name: "Hybrid CPU (16 cores)",
            cpuCores: 16,
            cpuTopology: {
              physicalCores: 12,
              logicalCpus: 16,
              smtEnabled: true,
              hybrid: true,
              numaNodes: 1,
              cpusetEnforceable: true,
              cpusetMethod: "cgroup_cpuset",
              groups: [
                {
                  kind: "p_core",
                  label: "P-cores",
                  physicalCores: 4,
                  logicalCpus: [0, 1, 2, 3, 4, 5, 6, 7],
                  primaryLogicalCpus: [0, 2, 4, 6],
                  smtSiblings: [
                    [0, 1],
                    [2, 3],
                    [4, 5],
                    [6, 7],
                  ],
                },
                {
                  kind: "e_core",
                  label: "E-cores",
                  physicalCores: 8,
                  logicalCpus: [8, 9, 10, 11, 12, 13, 14, 15],
                  primaryLogicalCpus: [8, 9, 10, 11, 12, 13, 14, 15],
                },
              ],
            },
          },
        ],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId,
        passed: true,
        proofDigest: "sha256:i159-5",
      });
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId,
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });

      const runId = "run_i159_asym";
      await ctl.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp_i159_asym",
        mode: "hill_climb",
        devicePool: "cpu",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: {
            pools: [
              {
                poolId: "judge-p",
                role: "judge",
                machineId,
                cpuCoreClass: "p_core",
                cpuCores: 4,
                cpuSmtPolicy: "one_thread_per_core",
              },
              {
                poolId: "worker-e",
                role: "worker",
                machineId,
                cpuCoreClass: "e_core",
                cpuCores: 8,
                cpuSmtPolicy: "allow_smt",
              },
            ],
          },
          parallelism: { workerLanes: 2 },
        },
      });

      let baselineRuns = 0;
      const results: Record<string, unknown> = {};
      const harness = makeScriptedHarness(async (spec, _prompt, idx) => {
        const writeTool = getTool(spec.tools, "write_file");
        const proposeTool = getTool(spec.tools, "propose_idea");
        const previewTool = getTool(spec.tools, "run_experiment");
        const submitTool = getTool(spec.tools, "submit_attempt");
        const prop = (await proposeTool.execute(
          { title: `SIMD pass #${idx}`, hypothesis: "Faster on P-cores", claimForSelf: true },
          makeToolCtx(),
        )) as { ideaId: string };
        await writeTool.execute(
          { path: "src/kernel.c", content: `// opt ${idx}\n` },
          makeToolCtx(),
        );
        if (idx === 1) {
          results.preview1 = await previewTool.execute({ ideaId: prop.ideaId }, makeToolCtx());
          // Verify runs.get projects baselineCaveat on live lane.lastPreview before submission clears WIP!
          results.runGetDuringPreview = await ctl.door.execute("runs.get", { runId }, auth);
          results.preview2 = await previewTool.execute(
            { ideaId: prop.ideaId, refreshBaseline: true },
            makeToolCtx(),
          );
          results.submit = await submitTool.execute(
            { ideaId: prop.ideaId, summary: "P-core SIMD optimization" },
            makeToolCtx(),
          );
        } else {
          results.explicitPreview = await previewTool.execute(
            { ideaId: prop.ideaId },
            makeToolCtx(),
          );
          results.explicitSubmitBlocked = await submitTool.execute(
            { ideaId: prop.ideaId, summary: "Should respect explicit workerMaxRegressionPct" },
            makeToolCtx(),
          );
        }
        return { text: `done #${idx}` };
      });

      const engine = createCampaignEngine({
        record: ctl.record,
        pluginHost,
        harness,
        wall: createWallToolsPlugin(),
        worktrees,
        modelConfig: MODEL_CFG,
        scratchRoot,
        onAdvisor: async () => ({ finding: { kind: "clean", summary: "ok" } }),
        runJob: async (job, ctx) => {
          if (job.kind === "worker_preview") {
            if (job.jobId.startsWith("preview-base:")) {
              baselineRuns += 1;
              return {
                outcome: "ok",
                metrics: { primary: baselineRuns === 1 ? 10.0 : baselineRuns === 2 ? 15.5 : 10.0 },
              };
            }
            return { outcome: "ok", metrics: { primary: 16.0 } }; // -60% vs 10.0 baseline
          }
          return {
            outcome: "ok",
            metrics: { primary: ctx.role === "candidate" ? 7.0 : 10.0 },
          };
        },
      });

      const res = await engine.runHillClimbAttempt({
        runId,
        laneId: "lane-1",
        attemptId: "att-asym-1",
        repoId: repo.repoId,
        machineId,
        deviceIds: ["cpu-0"],
        resourceLease: {
          poolId: "judge-p",
          gpuMilliShare: 0,
          cpuCores: 4,
          cpuSmtExclusive: true,
          exclusive: false,
        },
        workerPreviewMachineId: machineId,
        workerPreviewLease: {
          poolId: "worker-e",
          gpuMilliShare: 0,
          cpuCores: 4,
          cpuSmtExclusive: false,
          exclusive: false,
        },
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "Optimize kernel",
        snapshotDir,
        enableWorkerPreview: true,
        direction: "min",
        blocks: 2,
      });

      assert.equal(baselineRuns, 2, "refreshBaseline: true must re-measure cached worker baseline");
      const p1 = results.preview1 as {
        gateStatus?: string;
        baselineCaveat?: string;
        previewComparability?: {
          comparable: boolean;
          asymmetricPool: boolean;
          sharedPool: boolean;
        };
      };
      assert.equal(p1.gateStatus, "ready", "non-comparable preview must not soft-block by default");
      assert.ok(p1.baselineCaveat, "preview response must include baselineCaveat");
      assert.equal(p1.previewComparability?.comparable, false);
      assert.equal(p1.previewComparability?.asymmetricPool, true);
      assert.equal(p1.previewComparability?.sharedPool, true);
      assert.equal((results.preview2 as { baselineRefreshed?: boolean }).baselineRefreshed, true);
      assert.equal((results.submit as { accepted?: boolean }).accepted, true);
      assert.equal(res.verdict?.outcome, "improve");

      // Verify runs.get projected baselineCaveat on lane.lastPreview while preview was active!
      const runDetail = results.runGetDuringPreview as {
        lanes: Array<{ laneId: string; lastPreview?: { baselineCaveat?: string } }>;
      };
      const lane1Out = runDetail.lanes.find((l) => l.laneId === "lane-1");
      assert.ok(
        lane1Out?.lastPreview?.baselineCaveat,
        "runs.get must project baselineCaveat on lane.lastPreview",
      );

      // Explicit parallelism.workerMaxRegressionPct still enforces WORKER_REGRESSION even on asymmetric pool!
      await ctl.record.dispatch({
        type: "run.config_updated",
        runId,
        patch: { parallelism: { workerLanes: 2, workerMaxRegressionPct: 0.1 } },
        actor: OWNER_ACTOR,
      });
      await engine.runHillClimbAttempt({
        runId,
        laneId: "lane-1",
        attemptId: "att-asym-2",
        repoId: repo.repoId,
        machineId,
        deviceIds: ["cpu-0"],
        resourceLease: {
          poolId: "judge-p",
          gpuMilliShare: 0,
          cpuCores: 4,
          cpuSmtExclusive: true,
          exclusive: false,
        },
        workerPreviewMachineId: machineId,
        workerPreviewLease: {
          poolId: "worker-e",
          gpuMilliShare: 0,
          cpuCores: 4,
          cpuSmtExclusive: false,
          exclusive: false,
        },
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "Optimize kernel 2",
        snapshotDir,
        enableWorkerPreview: true,
        direction: "min",
        blocks: 2,
      });
      assert.equal(
        (results.explicitPreview as { gateStatus?: string }).gateStatus,
        "regression_soft_blocked",
      );
      assert.equal(
        (results.explicitSubmitBlocked as { reasonCode?: string }).reasonCode,
        "WORKER_REGRESSION",
      );
    } finally {
      await ctl.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("#2 regressions (B1/B2/M1): device-scoped drainGraceMs avoids 2-GPU livelock, shared pendingJudgeWaits lets rejudge preempt live preview, and judgeConcurrencyBusy does not starve idle GPU previews", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-i159-b1b2m1-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    await registerDefaultJudge(pluginHost, {
      aaBlocks: Array.from({ length: 5 }, () => ({ a1: [1.0, 1.0], a2: [1.0, 1.0] })),
    });
    const ctl = await createControlServer({
      sql,
      bus,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const repo = await initTempRepo(tmp, "repo-multi", { "src/kernel.cu": "// base\n" });
      const worktrees = createWorktreeManager({
        mirrorsDir: path.join(tmp, "mirrors"),
        worktreesDir: path.join(tmp, "worktrees"),
        allowLoopback: true,
      });
      await worktrees.ensureBareMirror(repo.repoId, repo.bareDir);
      const snapshotDir = path.join(tmp, "snapshot");
      const scratchRoot = path.join(tmp, "scratch");
      await fs.mkdir(snapshotDir, { recursive: true });
      await fs.mkdir(scratchRoot, { recursive: true });

      // --- Part 1 (B1): 2-GPU machine where cuda-0 is externally undrained while cuda-1 runs worker_preview ---
      const mach2Gpu = "gpu-dual-b1";
      await ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: mach2Gpu,
        devices: [
          { id: "cuda-0", kind: "cuda", name: "RTX 4090" },
          { id: "cuda-1", kind: "cuda", name: "RTX 4090" },
        ],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId: mach2Gpu,
        passed: true,
        proofDigest: "sha256:i159-b1",
      });
      const runB1 = "run_i159_b1";
      await ctl.record.dispatch({
        type: "run.created",
        runId: runB1,
        campaignId: "cmp_i159_b1",
        mode: "hill_climb",
        devicePool: "cuda",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: {
            pools: [
              { poolId: "j0", role: "judge", machineId: mach2Gpu, deviceIds: ["cuda-0"] },
              { poolId: "w1", role: "worker", machineId: mach2Gpu, deviceIds: ["cuda-1"] },
            ],
          },
        },
      });
      // Active worker_preview holds cuda-1, while cuda-0 has 0 active Thermite jobs and external drained: false!
      await ctl.record.dispatch({
        type: "job.dispatched",
        jobId: `preview:${runB1}:lane-2:cuda1-active`,
        runId: runB1,
        laneId: "lane-2",
        machineId: mach2Gpu,
        deviceIds: ["cuda-1"],
        kind: "worker_preview",
        executionRole: "worker_preview",
        resourceLease: {
          poolId: "w1",
          deviceIds: ["cuda-1"],
          gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
        deadlineAt: Date.now() + 60_000,
      });
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId: mach2Gpu,
        devices: [
          { id: "cuda-0", drained: false },
          { id: "cuda-1", drained: false },
        ],
        activeJobs: [`preview:${runB1}:lane-2:cuda1-active`],
      });
      const submitHarness = makeScriptedHarness(async (spec, prompt) => {
        const writeTool = getTool(spec.tools, "write_file");
        const proposeTool = getTool(spec.tools, "propose_idea");
        const submitTool = getTool(spec.tools, "submit_attempt");
        if (prompt.includes("DO_PREVIEW")) {
          const previewTool = getTool(spec.tools, "run_experiment");
          const prop = (await proposeTool.execute(
            { title: `Prev ${prompt}`, hypothesis: "Preview", claimForSelf: true },
            makeToolCtx(),
          )) as { ideaId: string };
          await writeTool.execute(
            { path: "src/kernel.cu", content: `// ${prompt}\n` },
            makeToolCtx(),
          );
          await previewTool.execute({ ideaId: prop.ideaId }, makeToolCtx());
          return { text: "preview done" };
        }
        const prop = (await proposeTool.execute(
          { title: `Sub ${prompt}`, hypothesis: "Opt", claimForSelf: true },
          makeToolCtx(),
        )) as { ideaId: string };
        await writeTool.execute(
          { path: "src/kernel.cu", content: `// ${prompt}\n` },
          makeToolCtx(),
        );
        await submitTool.execute({ ideaId: prop.ideaId, summary: "Submit" }, makeToolCtx());
        return { text: "submitted" };
      });
      const b1Engine = createCampaignEngine({
        record: ctl.record,
        pluginHost,
        harness: submitHarness,
        wall: createWallToolsPlugin(),
        worktrees,
        modelConfig: MODEL_CFG,
        scratchRoot,
        drainGraceMs: 120,
        runJob: async () => ({ outcome: "ok", passed: true, metrics: { primary: 1.0 } }),
      });
      const tStart = Date.now();
      const b1Out = await b1Engine.runHillClimbAttempt({
        runId: runB1,
        laneId: "lane-1",
        attemptId: "att-b1-undrained",
        repoId: repo.repoId,
        machineId: mach2Gpu,
        deviceIds: ["cuda-0"],
        resourceLease: {
          poolId: "j0",
          deviceIds: ["cuda-0"],
          gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
        workerPreviewMachineId: mach2Gpu,
        workerPreviewLease: {
          poolId: "w1",
          deviceIds: ["cuda-1"],
          gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "B1_SUBMIT",
        snapshotDir,
        enableWorkerPreview: false,
        direction: "min",
        blocks: 2,
      });
      const elapsedMs = Date.now() - tStart;
      assert.equal(b1Out.verdict, undefined);
      assert.ok(elapsedMs < 5_000, `B1 Judge must fail after drainGraceMs, took ${elapsedMs}ms`);
      assert.match(
        ctl.record.getState().attempts["att-b1-undrained"]?.abortedReason ?? "",
        /Device "cuda-0" on "gpu-dual-b1" not drained/i,
      );
      await ctl.record.dispatch({
        type: "job.finished",
        jobId: `preview:${runB1}:lane-2:cuda1-active`,
        runId: runB1,
        machineId: mach2Gpu,
        outcome: "ok",
      });

      // --- Part 2 (B2): Separate rejudge engine sharing pendingJudgeWaits preempts live run worker_preview ---
      const sharedWaits: PendingJudgeWaitsMap = new Map();
      const machB2 = "gpu-shared-b2";
      await ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: machB2,
        devices: [{ id: "cuda-0", kind: "cuda", name: "RTX 4090" }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId: machB2,
        passed: true,
        proofDigest: "sha256:i159-b2",
      });
      const runB2 = "run_i159_b2";
      const leaseB2: M.ResourceLease = {
        poolId: "shared-b2",
        deviceIds: ["cuda-0"],
        gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
        exclusive: true,
      };
      await ctl.record.dispatch({
        type: "run.created",
        runId: runB2,
        campaignId: "cmp_i159_b2",
        mode: "hill_climb",
        devicePool: "cuda",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: {
            pools: [
              {
                poolId: "shared-b2",
                role: "shared",
                machineId: machB2,
                deviceIds: ["cuda-0"],
                isolationPreference: "exclusive",
              },
            ],
          },
        },
      });
      await ctl.record.dispatch({
        type: "attempt.submitted",
        runId: runB2,
        laneId: "lane-1",
        attemptId: "att-b2-rj",
        commitRef: repo.headSha,
        summary: "rejudge candidate",
      });
      // Active preview #1 holds cuda-0 while rejudge starts on a SEPARATE engine instance sharing sharedWaits
      await ctl.record.dispatch({
        type: "job.dispatched",
        jobId: `preview:${runB2}:lane-2:initial`,
        runId: runB2,
        laneId: "lane-2",
        machineId: machB2,
        deviceIds: ["cuda-0"],
        kind: "worker_preview",
        executionRole: "worker_preview",
        resourceLease: leaseB2,
        deadlineAt: Date.now() + 60_000,
      });
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId: machB2,
        devices: [{ id: "cuda-0", drained: false }],
        activeJobs: [`preview:${runB2}:lane-2:initial`],
      });
      const b2Order: string[] = [];
      const liveRunEngine = createCampaignEngine({
        record: ctl.record,
        pluginHost,
        harness: submitHarness,
        wall: createWallToolsPlugin(),
        worktrees,
        modelConfig: MODEL_CFG,
        scratchRoot,
        pendingJudgeWaits: sharedWaits,
        drainGraceMs: 2_000,
        runJob: async (job) => {
          b2Order.push(`live:${job.kind}`);
          return { outcome: "ok", passed: true, metrics: { primary: 10.0 } };
        },
      });
      const rejudgeEngine = createCampaignEngine({
        record: ctl.record,
        pluginHost,
        harness: submitHarness,
        wall: createWallToolsPlugin(),
        worktrees,
        modelConfig: MODEL_CFG,
        scratchRoot,
        pendingJudgeWaits: sharedWaits,
        drainGraceMs: 2_000,
        runJob: async (_job, ctx) => {
          b2Order.push(`rejudge:${ctx.role}`);
          return {
            outcome: "ok",
            passed: true,
            metrics: { primary: ctx.role === "candidate" ? 7.0 : 10.0 },
          };
        },
      });
      const rejDisp = await ctl.record.dispatch({
        type: "attempt.rejudge_requested",
        runId: runB2,
        attemptId: "att-b2-rj",
        reason: "verify cross-engine preemption",
        actor: OWNER_ACTOR,
      });
      const rejEf = rejDisp.effects.find((e) => e.kind === "dispatch_job");
      assert.ok(rejEf && rejEf.kind === "dispatch_job");
      const rejudgeP = rejudgeEngine.executeRejudgeJob({
        runId: runB2,
        attemptId: "att-b2-rj",
        machineId: machB2,
        job: rejEf.job,
        reason: "verify cross-engine preemption",
        snapshotDir,
        baselineCommitRef: repo.headSha,
        blocks: 2,
        direction: "min",
      });
      await new Promise((r) => setTimeout(r, 100));
      const previewP = liveRunEngine.runHillClimbAttempt({
        runId: runB2,
        laneId: "lane-2",
        attemptId: "att-b2-prev",
        repoId: repo.repoId,
        machineId: machB2,
        deviceIds: ["cuda-0"],
        resourceLease: leaseB2,
        workerPreviewMachineId: machB2,
        workerPreviewLease: leaseB2,
        editablePaths: ["src/**"],
        instructions: "Optimize",
        prompt: "DO_PREVIEW",
        snapshotDir,
        enableWorkerPreview: true,
        direction: "min",
        blocks: 2,
      });
      await new Promise((r) => setTimeout(r, 100));
      await ctl.record.dispatch({
        type: "job.finished",
        jobId: `preview:${runB2}:lane-2:initial`,
        runId: runB2,
        machineId: machB2,
        outcome: "ok",
      });
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId: machB2,
        devices: [{ id: "cuda-0", drained: true }],
        activeJobs: [],
      });
      const [rejOut] = await Promise.all([rejudgeP, previewP]);
      assert.ok(rejOut.verdict);
      const firstLivePreviewIdx = b2Order.findIndex((x) => x.startsWith("live:"));
      const lastRejudgeIdx = b2Order.reduce(
        (acc, x, idx) => (x.startsWith("rejudge:") ? idx : acc),
        -1,
      );
      assert.ok(lastRejudgeIdx >= 3, `expected 4 rejudge legs, got ${JSON.stringify(b2Order)}`);
      assert.ok(
        firstLivePreviewIdx > lastRejudgeIdx,
        `rejudgeEngine must preempt liveRunEngine previews via shared pendingJudgeWaits; order=${JSON.stringify(b2Order)}`,
      );

      // --- Part 3 (M1): judgeConcurrencyBusy does NOT starve worker_preview on idle GPU ---
      const runM1 = "run_i159_m1";
      await ctl.record.dispatch({
        type: "machine.heartbeat",
        machineId: mach2Gpu,
        devices: [
          { id: "cuda-0", drained: true },
          { id: "cuda-1", drained: true },
        ],
        activeJobs: [],
      });
      await ctl.record.dispatch({
        type: "run.created",
        runId: runM1,
        campaignId: "cmp_i159_m1",
        mode: "hill_climb",
        devicePool: "cuda",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: {
            pools: [
              {
                poolId: "shared-2gpu",
                role: "shared",
                machineId: mach2Gpu,
                deviceIds: ["cuda-0", "cuda-1"],
                isolationPreference: "exclusive",
              },
            ],
          },
          parallelism: { workerLanes: 2, judgeConcurrency: 1 },
        },
      });
      // Active Judge #1 saturates judgeConcurrency=1 on cuda-0, leaving cuda-1 completely idle!
      await ctl.record.dispatch({
        type: "job.dispatched",
        jobId: `job:${runM1}:active-judge-1`,
        runId: runM1,
        laneId: "lane-0",
        machineId: mach2Gpu,
        deviceIds: ["cuda-0"],
        kind: "measure",
        executionRole: "judge",
        resourceLease: {
          poolId: "shared-2gpu",
          deviceIds: ["cuda-0"],
          gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
        deadlineAt: Date.now() + 60_000,
      });
      const m1Waits: PendingJudgeWaitsMap = new Map();
      let previewCompletedWhileJudgeCapped = false;
      const m1Engine = createCampaignEngine({
        record: ctl.record,
        pluginHost,
        harness: submitHarness,
        wall: createWallToolsPlugin(),
        worktrees,
        modelConfig: MODEL_CFG,
        scratchRoot,
        pendingJudgeWaits: m1Waits,
        onAdvisor: async () => ({ finding: { kind: "clean", summary: "ok" } }),
        resolveJudgeCandidates: () => [
          {
            machineId: mach2Gpu,
            deviceIds: ["cuda-0"],
            resourceLease: {
              poolId: "shared-2gpu",
              deviceIds: ["cuda-0"],
              gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
              exclusive: true,
            },
          },
          {
            machineId: mach2Gpu,
            deviceIds: ["cuda-1"],
            resourceLease: {
              poolId: "shared-2gpu",
              deviceIds: ["cuda-1"],
              gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
              exclusive: true,
            },
          },
        ],
        runJob: async (job) => {
          if (job.kind === "worker_preview") {
            previewCompletedWhileJudgeCapped = true;
          }
          return { outcome: "ok", passed: true, metrics: { primary: 10.0 } };
        },
      });
      // Queue a Hill-Climb Judge via asyncJudge while judgeConcurrency=1 is saturated on cuda-0.
      const cappedTurn = await m1Engine.runHillClimbAttempt({
        runId: runM1,
        laneId: "lane-1",
        attemptId: "att-m1-j2",
        repoId: repo.repoId,
        machineId: mach2Gpu,
        deviceIds: ["cuda-1"],
        resourceLease: {
          poolId: "shared-2gpu",
          deviceIds: ["cuda-1"],
          gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
        workerPreviewMachineId: mach2Gpu,
        workerPreviewLease: {
          poolId: "shared-2gpu",
          deviceIds: ["cuda-1"],
          gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
        editablePaths: ["src/**"],
        instructions: "Work",
        prompt: "M1_SUBMIT",
        snapshotDir,
        enableWorkerPreview: false,
        asyncJudge: true,
        direction: "min",
        blocks: 2,
      });
      assert.ok("asyncJudgePending" in cappedTurn && cappedTurn.asyncJudgePending === true);
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        m1Waits.size,
        0,
        "concurrency-capped Hill-Climb Judge must not hold pendingJudgeWaits entries",
      );
      // Worker preview on idle cuda-1 MUST complete promptly while cappedTurn.judgeDone waits on judgeConcurrencyBusy!
      await m1Engine.runHillClimbAttempt({
        runId: runM1,
        laneId: "lane-2",
        attemptId: "att-m1-prev",
        repoId: repo.repoId,
        machineId: mach2Gpu,
        deviceIds: ["cuda-1"],
        workerPreviewMachineId: mach2Gpu,
        workerPreviewLease: {
          poolId: "shared-2gpu",
          deviceIds: ["cuda-1"],
          gpuMilliShare: M.WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
        editablePaths: ["src/**"],
        instructions: "Work",
        prompt: "DO_PREVIEW",
        snapshotDir,
        enableWorkerPreview: true,
        direction: "min",
        blocks: 2,
      });
      assert.equal(
        previewCompletedWhileJudgeCapped,
        true,
        "worker_preview on idle cuda-1 must not be starved while Judge #2 waits on judgeConcurrencyBusy",
      );
      // Release Judge #1 so cappedTurn.judgeDone finishes cleanly
      await ctl.record.dispatch({
        type: "job.finished",
        jobId: `job:${runM1}:active-judge-1`,
        runId: runM1,
        machineId: mach2Gpu,
        outcome: "ok",
      });
      await cappedTurn.judgeDone;
    } finally {
      await ctl.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
