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
import {
  createPluginHost,
  type HarnessEvent,
  type HarnessPlugin,
  isSafeBuildCacheVolumeName,
} from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import type { JobDispatchPayload } from "../src/bus/control-bus.ts";
import {
  bootControlRuntime,
  buildCacheVolumeNameForEpoch,
  buildJobCacheMounts,
  buildWorkerPrompts,
  createCampaignEngine,
  createControlServer,
  createWallToolsPlugin,
  createWorktreeManager,
  registerDefaultJudge,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const execFileAsync = promisify(execFile);

const CLEAN_ADVISOR_JSON = JSON.stringify({
  finding: { kind: "clean", severity: "low", summary: "Audit clean" },
  directives: [],
});

const AA_BLOCKS = [
  { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
  { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
  { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
];

const OWNER_ACTOR = { principalId: "owner-a4", principalKind: "owner_session" as const };

const MODEL_CFG = {
  model: { id: "test-a4-model", contextWindow: 16_384, maxOutputTokens: 1024 },
  provider: {
    id: "test-a4-prov",
    authKind: "api_key" as const,
    apiShape: "openai_chat" as const,
    baseUrl: "http://127.0.0.1:9",
  },
  credentials: async () => ({ apiKey: "mock-a4-key" }),
};

const OWNER_AUTH = (nowMs = Date.now()) => ({
  principalId: "owner-a4",
  grant: createGrantFromProfile({
    id: "gr-a4-owner",
    label: "owner",
    profile: "owner",
    grantedBy: "test",
    principalKind: "owner_session",
  }),
  nowMs,
});

async function waitFor(fn: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function initTempRepo(
  tmp: string,
  name: string,
  files: Record<string, string>,
): Promise<{ bareDir: string; repoId: string }> {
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
  await execFileAsync("git", ["init", "-b", "main"], { cwd: workDir, env });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(workDir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }
  await execFileAsync("git", ["add", "-A"], { cwd: workDir, env });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: workDir, env });
  await execFileAsync("git", ["clone", "--bare", workDir, bareDir], { env });
  return { bareDir, repoId: name };
}

function makeHarness(
  onTurn: (
    spec: Parameters<HarnessPlugin["openSession"]>[0],
    prompt: string,
  ) => Promise<string> | string,
): HarnessPlugin {
  return {
    id: "test-a4-harness",
    name: "Test A4 Harness",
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
        async *runTurn(prompt): AsyncIterable<HarnessEvent> {
          const text = await onTurn(spec, prompt);
          if (text) yield { type: "text_delta", delta: text };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer(_t, id) {
          return { id: id ?? "s", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe("A4: shared per-(runId, judgeEpoch) build cache and faster advisory run_experiment previews", () => {
  test("A4a: Control shares warm build-cache volume across lanes & previews within (runId, judgeEpoch), isolates across runs/epochs, and keeps clean-room promotion uncached", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-a4a-ctrl-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const dispatched: JobDispatchPayload[] = [];
    const origDispatch = bus.dispatchJob.bind(bus);
    let enrolledMachineId = "";
    let laneAttemptSeq = 0;

    bus.dispatchJob = async (machineId, payload, opts) => {
      dispatched.push(payload);
      const res = await origDispatch(machineId, payload, opts);
      const port = bus.createRunnerPort(machineId);
      setTimeout(() => {
        if (payload.kind === "self_test") {
          const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
          void port.publishJobResult({
            jobId: payload.jobId,
            machineId,
            outcome: "ok",
            artifactsDigest: digest,
            selfTestNonce: payload.selfTestNonce,
          });
        } else if (payload.kind === "prune_cache") {
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: "ok",
          });
        } else if (payload.kind === "worker_preview") {
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: "ok",
            stepResults: (payload.steps ?? []).map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome: "ok" as const,
              exitCode: 0,
              durationMs: 5,
            })),
          });
        } else if (payload.kind === "experiment") {
          const isBaseline = payload.jobId.includes("base") || payload.laneId === "epoch-baseline";
          const isClean = payload.cleanRoom === true || payload.executionRole === "clean_room";
          const isRun2 = firstRunId !== "" && payload.runId !== firstRunId;
          // Let Run 1 fail its first two lane judge jobs so BOTH lane-1 and lane-2 execute, then pass & promote!
          // Keep Run 2 failing in epoch 1 so we can edit_campaign to bump judgeEpoch, then pass in epoch 2.
          const run2EpochNow = rt.server.record.getState().runs[payload.runId]?.judgeEpoch ?? 1;
          const passGoal =
            isClean ||
            (isRun2 ? !isBaseline && run2EpochNow >= 2 : !isBaseline && ++laneAttemptSeq >= 3);
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: passGoal ? "ok" : "invalid",
            stepResults: [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 5 },
              {
                id: "g_ok",
                kind: "goal",
                outcome: passGoal ? "ok" : "invalid",
                exitCode: passGoal ? 0 : 1,
                durationMs: 5,
              },
            ],
          });
        }
      }, 5);
      return res;
    };

    let firstRunId = "";
    let editCounter = 0;
    const rt = await bootControlRuntime({
      dataDir: path.join(tmp, "data"),
      sql,
      bus,
      host: "127.0.0.1",
      port: 0,
      noAuthLoopback: true,
      trialPollMs: 10,
      harness: makeHarness(async (spec, prompt) => {
        if (spec.role !== "worker") return CLEAN_ADVISOR_JSON;
        const sig = new AbortController().signal;
        const wr = spec.tools.find((t) => t.name === "write_file");
        const n = ++editCounter;
        await wr?.execute(
          { path: "src/app.mjs", content: `export const v = ${n};\n` },
          { callId: `w-${n}`, signal: sig },
        );
        await submitWorkerTools(spec.tools, {
          goalId: "g_ok",
          summary: `iter ${n}`,
          prompt,
          instructions: spec.instructions,
          callIdPrefix: `a4a-${n}`,
        });
        return `iter ${n}`;
      }),
      onLog: () => {},
    });

    try {
      const auth = OWNER_AUTH();
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_a4a",
        kind: "ollama",
        name: "Local",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "m-a4a", modelIds: ["m-a4a"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const tok = await rt.server.door.execute("machines.token_create", { label: "m-a4a" }, auth);
      const enr = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          publicKey: createUser().getPublicKey(),
          name: "m-a4a",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [
            { id: "cpu-0", kind: "cpu", name: "CPU0", cpuCores: 4 },
            { id: "cpu-1", kind: "cpu", name: "CPU1", cpuCores: 4 },
          ],
        },
        auth,
      );
      enrolledMachineId = enr.machineId;
      const port = bus.createRunnerPort(enrolledMachineId);
      await port.publishHeartbeat({
        devices: [
          { id: "cpu-0", drained: true },
          { id: "cpu-1", drained: true },
        ],
        activeJobs: [],
      });
      await waitFor(
        () => Boolean(rt.server.record.getState().machines[enrolledMachineId]?.wallPassed),
        5_000,
        "wallPassed",
      );

      const repo = await initTempRepo(tmp, "goal-a4a-shared", {
        "src/app.mjs": "export const v = 0;\n",
      });
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        {
          name: "goal-a4a-shared",
          yaml: [
            "name: goal-a4a-shared",
            "mode: goal",
            `repo: ${repo.bareDir}`,
            "device: cpu",
            "editable_paths: [src/**]",
            'build: "echo build"',
            'goals: [{ id: g_ok, run: "echo ok" }]',
            "parallelism: { worker_lanes: 2, judge_concurrency: 2 }",
            "git: { onChampion: none }",
          ].join("\n"),
        },
        auth,
      );

      // Run 1 with 2 worker lanes so epoch-baseline, lane-1, lane-2, worker_preview, judge, and clean_room all run
      const run1 = await rt.server.door.execute("runs.start", { campaignId: cmp.campaignId }, auth);
      firstRunId = run1.runId;
      await waitFor(
        () => rt.server.record.getState().runs[run1.runId]?.status === "completed",
        10_000,
        "run1 completed",
      );

      const run1WarmJobs = dispatched.filter(
        (j) =>
          j.runId === run1.runId &&
          (j.kind === "experiment" || j.kind === "worker_preview") &&
          j.cleanRoom !== true &&
          j.executionRole !== "clean_room",
      );
      const distinctLanes = new Set(run1WarmJobs.map((j) => j.laneId ?? "default"));
      assert.ok(
        distinctLanes.size >= 2,
        `expected >= 2 distinct lanes in warm jobs, saw [${[...distinctLanes].join(", ")}]`,
      );
      const run1Epoch = rt.server.record.getState().runs[run1.runId]?.judgeEpoch ?? 1;
      const expectedWorkerVol = buildCacheVolumeNameForEpoch(run1.runId, run1Epoch, "default", "w");
      const expectedJudgeVol = buildCacheVolumeNameForEpoch(run1.runId, run1Epoch, "default", "j");
      assert.notEqual(
        expectedWorkerVol,
        expectedJudgeVol,
        "worker and judge cache domains MUST use distinct volumes (REQ-197 B4)",
      );
      assert.equal(isSafeBuildCacheVolumeName(expectedWorkerVol), true);
      assert.equal(isSafeBuildCacheVolumeName(expectedJudgeVol), true);
      for (const wj of run1WarmJobs) {
        const isWorker = wj.executionRole === "worker_preview" || wj.kind === "worker_preview";
        assert.equal(
          wj.cacheMounts?.[0]?.volumeName,
          isWorker ? expectedWorkerVol : expectedJudgeVol,
        );
        assert.equal(wj.cacheMounts?.[0]?.labels?.["thermite.run_id"], run1.runId);
        assert.equal(wj.cacheMounts?.[0]?.labels?.["thermite.epoch"], String(run1Epoch));
        assert.equal(wj.cacheMounts?.[0]?.labels?.["thermite.scope"], "run_epoch");
        assert.equal(
          wj.cacheMounts?.[0]?.labels?.["thermite.cache_domain"],
          isWorker ? "worker" : "judge",
        );
        assert.equal(wj.cacheMounts?.[0]?.labels?.["thermite.lane"], undefined);
      }
      const run1Vol = expectedJudgeVol;

      // Sanitization & clean-room contract on buildCacheVolumeNameForEpoch / buildJobCacheMounts
      for (const [rid, ep] of [
        ["run..evil/../../escape", 0],
        ["RUN WITH SPACES", "2..3"],
        ["...", "..."],
      ] as const) {
        const safeVol = buildCacheVolumeNameForEpoch(rid, ep);
        assert.equal(isSafeBuildCacheVolumeName(safeVol), true);
        assert.equal(safeVol.includes(".."), false);
      }
      const parsedGoal = parseCampaignYaml(
        [
          "name: sanitize-check",
          "mode: goal",
          "device: cpu",
          "editable_paths: [src/**]",
          'goals: [{ id: g1, run: "true" }]',
        ].join("\n"),
      );
      assert.ok(parsedGoal.manifest);
      assert.deepEqual(buildJobCacheMounts(parsedGoal.manifest, "run-clean-unit", 1, true), []);

      // Final clean-room confirmation on Run 1 MUST have ZERO cacheMounts and NO buildCache runtime
      const run1Clean = dispatched.find(
        (j) => j.runId === run1.runId && (j.cleanRoom === true || j.executionRole === "clean_room"),
      );
      assert.ok(run1Clean, "run1 must dispatch clean_room confirmation before promotion");
      assert.equal(run1Clean.cleanRoom, true);
      assert.deepEqual(run1Clean.cacheMounts ?? [], []);
      assert.equal(run1Clean.runtime?.buildCache, undefined);

      // Run 2 (different runId) MUST get a strictly distinct cache volume from Run 1
      const run2 = await rt.server.door.execute("runs.start", { campaignId: cmp.campaignId }, auth);
      await waitFor(
        () =>
          Object.values(rt.server.record.getState().attempts).some(
            (a) => a.runId === run2.runId && a.verdict !== undefined,
          ),
        10_000,
        "run2 epoch 1 judged attempt",
      );
      const run2Warm = dispatched.find(
        (j) =>
          j.runId === run2.runId &&
          j.kind === "experiment" &&
          j.cleanRoom !== true &&
          j.executionRole !== "clean_room",
      );
      assert.ok(run2Warm?.cacheMounts?.[0]?.volumeName);
      assert.notEqual(
        run2Warm.cacheMounts[0].volumeName,
        run1Vol,
        "different runs MUST NOT share a build-cache volume",
      );

      // Pause Run 2, bump judgeEpoch via runs.update_campaign + resume, and verify epoch 2 gets a distinct cache volume!
      await rt.server.door.execute("runs.pause", { runId: run2.runId, reason: "epoch-bump" }, auth);
      const run2EpochBeforeEdit = rt.server.record.getState().runs[run2.runId]?.judgeEpoch ?? 1;
      const beforeEpoch2Count = dispatched.length;
      await rt.server.door.execute(
        "runs.update_campaign",
        {
          runId: run2.runId,
          yaml: [
            "name: goal-a4a-shared",
            "mode: goal",
            `repo: ${repo.bareDir}`,
            "device: cpu",
            "editable_paths: [src/**]",
            'build: "echo build"',
            'goals: [{ id: g_ok, run: "echo ok-v2" }]',
            "git: { onChampion: none }",
          ].join("\n"),
          confirmComparabilityBreak: true,
          resume: true,
        },
        auth,
      );
      const run2EpochAfterEdit = rt.server.record.getState().runs[run2.runId]?.judgeEpoch ?? 0;
      assert.ok(
        run2EpochAfterEdit > run2EpochBeforeEdit,
        `campaign edit must bump judgeEpoch (${run2EpochBeforeEdit} -> ${run2EpochAfterEdit})`,
      );
      await waitFor(
        () => rt.server.record.getState().runs[run2.runId]?.status === "completed",
        10_000,
        "run2 epoch 2 completed",
      );
      const run2Epoch2Warm = dispatched
        .slice(beforeEpoch2Count)
        .find(
          (j) =>
            j.runId === run2.runId &&
            j.kind === "experiment" &&
            j.cleanRoom !== true &&
            j.executionRole !== "clean_room",
        );
      assert.ok(run2Epoch2Warm?.cacheMounts?.[0]?.volumeName);
      assert.equal(
        run2Epoch2Warm.cacheMounts[0].labels?.["thermite.epoch"],
        String(run2EpochAfterEdit),
      );
      assert.notEqual(
        run2Epoch2Warm.cacheMounts[0].volumeName,
        run2Warm.cacheMounts[0].volumeName,
        "different judge epochs of the same run MUST NOT share a build-cache volume",
      );
    } finally {
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("A4b: worker run_experiment requires goalId, defaults check:true, supports fast check:false iteration while gating submit_attempt, and keeps Judge full build+check+goals", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-a4b-preview-"));
    const sql = await createTestPgSql();
    const srv = await createControlServer({ sql, host: "127.0.0.1", port: 0 });
    const worktrees = createWorktreeManager({
      mirrorsDir: path.join(tmp, "mirrors"),
      worktreesDir: path.join(tmp, "worktrees"),
    });
    const snapshotDir = path.join(tmp, "snapshot");
    const scratchRoot = path.join(tmp, "scratch");
    await fs.mkdir(snapshotDir, { recursive: true });
    await fs.mkdir(scratchRoot, { recursive: true });

    try {
      const pluginHost = createPluginHost({
        thermiteVersion: "1.0.0",
        callAction: async () => {
          throw new Error("unused");
        },
      });
      await registerDefaultJudge(pluginHost, { aaBlocks: AA_BLOCKS });

      await srv.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-a4b",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU0", cpuCores: 4 }],
      });
      await srv.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-a4b",
        passed: true,
        proofDigest: "sha256:a4b",
        detail: "ok",
      });
      await srv.record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-a4b",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });

      const repo = await initTempRepo(tmp, "repo-a4b", { "src/app.c": "int x = 1;\n" });
      await worktrees.ensureBareMirror(repo.repoId, repo.bareDir);
      const runId = "run-a4b-preview";
      await srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-a4b",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: { machines: [{ machineId: "m-a4b", deviceIds: ["cpu-0"] }] },
        },
        actor: OWNER_ACTOR,
      });

      const seenJobs: Array<{
        kind: string;
        executionRole?: string;
        cleanRoom?: boolean;
        stepIds: string[];
        stepKinds: string[];
      }> = [];
      let previewToolDesc = "";
      let checkPropDesc = "";

      let checkSkippedSubmitResult: unknown;
      let missingGoalRes: unknown;

      const engine = createCampaignEngine({
        record: srv.record,
        pluginHost,
        harness: makeHarness(async (spec) => {
          const sig = new AbortController().signal;
          const wr = spec.tools.find((t) => t.name === "write_file");
          const runExp = spec.tools.find((t) => t.name === "run_experiment");
          const submitTool = spec.tools.find((t) => t.name === "submit_attempt");
          assert.ok(runExp, "worker must have run_experiment tool");
          assert.ok(submitTool, "worker must have submit_attempt tool");
          previewToolDesc = runExp.description;
          const props = (
            runExp.inputSchema as { properties?: Record<string, { description?: string }> }
          ).properties;
          checkPropDesc = props?.check?.description ?? "";

          await wr?.execute(
            { path: "src/app.c", content: "int x = 2;\n" },
            { callId: "w-1", signal: sig },
          );
          // 1) Missing goalId MUST be rejected cleanly in Goal mode
          missingGoalRes = await runExp.execute({}, { callId: "rx-missing", signal: sig });
          // 2) Explicit goalId + check: false -> skips check for fast inner loop, but submit_attempt rejects with CHECK_NOT_VERIFIED
          await runExp.execute({ goalId: "g_fast", check: false }, { callId: "rx-1", signal: sig });
          checkSkippedSubmitResult = await submitTool.execute(
            { goalId: "g_fast", summary: "fast preview without check" },
            { callId: "sub-skip", signal: sig },
          );
          // 3) Explicit goalId + omitted check -> defaults build: true & check: true
          await runExp.execute({ goalId: "g_fast" }, { callId: "rx-2", signal: sig });
          // 4) Explicit goalId + check: true -> includes check step and unlocks submit_attempt
          await runExp.execute({ goalId: "g_fast", check: true }, { callId: "rx-3", signal: sig });
          await submitTool.execute(
            { goalId: "g_fast", summary: "verified g_fast with build + check" },
            { callId: "sub-ok", signal: sig },
          );
          return "done";
        }),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        onAdvisor: async () => JSON.parse(CLEAN_ADVISOR_JSON),
        runJob: async (job, ctx) => {
          const steps = ctx.steps ?? [];
          seenJobs.push({
            kind: job.kind,
            executionRole: ctx.executionRole,
            cleanRoom: ctx.cleanRoom,
            stepIds: steps.map((s) => s.id),
            stepKinds: steps.map((s) => s.kind),
          });
          return {
            outcome: "ok",
            stepResults: steps.map((s) => ({
              id: s.id,
              kind: s.kind,
              outcome: "ok" as const,
              exitCode: 0,
              durationMs: 5,
            })),
          };
        },
      });

      await engine.runGoalAttempt({
        runId,
        attemptId: "att-a4b-1",
        laneId: "lane-1",
        repoId: repo.repoId,
        editablePaths: ["src/**"],
        machineId: "m-a4b",
        deviceIds: ["cpu-0"],
        snapshotDir,
        build: "make build",
        check: "make full-host-check",
        goals: [
          { id: "g_fast", run: "./bench fast" },
          { id: "g_hidden", run: "./bench secret", hidden: true },
        ],
        enableWorkerPreview: true,
        instructions: "Work",
        prompt: "Work",
      });

      const previews = seenJobs.filter((j) => j.kind === "worker_preview");
      assert.equal(
        (missingGoalRes as { ok?: boolean; reasonCode?: string })?.ok,
        false,
        "omitted goalId in Goal mode must return not-ready",
      );
      assert.equal((missingGoalRes as { reasonCode?: string })?.reasonCode, "TARGET_MISMATCH");
      assert.equal(
        (checkSkippedSubmitResult as { reasonCode?: string })?.reasonCode,
        "CHECK_NOT_VERIFIED",
      );
      assert.equal(previews.length, 3);
      assert.deepEqual(
        previews[0]?.stepIds,
        ["build", "g_fast"],
        "explicit check:false MUST skip check step for fast inner-loop previews",
      );
      assert.deepEqual(
        previews[1]?.stepIds,
        ["build", "check", "g_fast"],
        "explicit goalId with omitted check MUST default check:true",
      );
      assert.deepEqual(
        previews[2]?.stepIds,
        ["build", "check", "g_fast"],
        "explicit check:true with goalId MUST include check step",
      );

      // Official Judge MUST still run full build + check + public goals, and Clean-Room MUST run build + check + public + hidden
      const judgeJob = seenJobs.find((j) => j.kind === "experiment" && j.executionRole === "judge");
      const cleanJob = seenJobs.find(
        (j) => j.kind === "experiment" && j.executionRole === "clean_room",
      );
      assert.ok(judgeJob, "official judge job must run");
      assert.deepEqual(judgeJob.stepIds, ["build", "check", "g_fast"]);
      assert.ok(cleanJob, "clean_room promotion gate must run");
      assert.equal(cleanJob.cleanRoom, true);
      assert.deepEqual(cleanJob.stepIds, ["build", "check", "g_fast", "g_hidden"]);

      // Tool description, schema, and worker prompt document required goalId + check default
      assert.match(previewToolDesc, /goalId|worker/i);
      assert.match(checkPropDesc, /check|default.*true/i);

      const parsed = parseCampaignYaml(
        [
          "name: a4b-prompt",
          "mode: goal",
          "device: cpu",
          "editable_paths: [src/**]",
          'build: "make build"',
          'check: "make check"',
          'goals: [{ id: g_fast, run: "./bench fast" }]',
        ].join("\n"),
      );
      assert.ok(parsed.manifest);
      const runState = srv.record.getState().runs[runId];
      assert.ok(runState);
      const { instructions } = buildWorkerPrompts(
        parsed.manifest,
        runState,
        1,
        srv.record.getState(),
        { enableWorkerPreview: true },
      );
      assert.match(instructions, /run_experiment/);
      assert.match(instructions, /build and check default to true/i);
    } finally {
      await srv.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
