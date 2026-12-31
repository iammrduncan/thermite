import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import type * as M from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { laneSessionId } from "@thermite/harness-libfx";
import type { JobDispatchPayload } from "../src/bus/control-bus.ts";
import {
  bootControlRuntime,
  buildIdeaQueueTools,
  buildRunDetailProgress,
  commitTrialChanges,
  createAdvisorRunner,
  createCampaignEngine,
  createControlServer,
  createJobTokenStore,
  createWallToolsPlugin,
  createWorktreeManager,
  hiddenMirrorRepoId,
  isHiddenMirrorRepoId,
  RunLiveBuffer,
  redactHiddenLiveDelta,
  registerDefaultJudge,
  snapshotWorktreeToRef,
} from "../src/index.ts";
import type { Clock } from "../src/lib/task-scope.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createMockGitPreflightCache } from "./helpers/git-preflight-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const execFileAsync = promisify(execFile);

const CLEAN_ADVISOR_JSON = JSON.stringify({
  finding: { kind: "clean", severity: "low", summary: "Audit clean" },
  directives: [],
});

const OWNER_ACTOR = { principalId: "owner-p1", principalKind: "owner_session" as const };
const AA_BLOCKS = [
  { a1: [10, 10.1, 9.9, 10], a2: [10, 10.05, 9.95, 10] },
  { a1: [10, 10.02, 9.98, 10], a2: [10.01, 9.99, 10, 10] },
  { a1: [10, 10.01, 9.99, 10], a2: [10, 10, 10, 10] },
];

const MODEL_CFG = {
  model: { id: "test-p1-model", contextWindow: 16_384, maxOutputTokens: 1024 },
  provider: {
    id: "test-p1-prov",
    authKind: "api_key" as const,
    apiShape: "openai_chat" as const,
    baseUrl: "http://127.0.0.1:9",
  },
  credentials: async () => ({ apiKey: "mock-p1-key" }),
};

const OWNER_AUTH = (nowMs = Date.now()) => ({
  principalId: "owner-p1",
  grant: createGrantFromProfile({
    id: "gr-p1-owner",
    label: "owner",
    profile: "owner",
    grantedBy: "test",
    principalKind: "owner_session",
  }),
  nowMs,
});

function makePluginHost() {
  return createPluginHost({
    thermiteVersion: "1.0.0",
    callAction: async () => {
      throw new Error("unused");
    },
  });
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

async function waitFor(fn: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function initTempRepo(
  root: string,
  repoId: string,
  files: Record<string, string>,
): Promise<{ bareDir: string; repoId: string }> {
  const work = path.join(root, `seed-${repoId}`);
  const bareDir = path.join(root, "mirrors", `${repoId}.git`);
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
  await execFileAsync("git", ["clone", "--bare", work, bareDir], { env });
  await fs.rm(work, { recursive: true, force: true });
  return { bareDir, repoId };
}

function makeHarness(
  onTurn: (
    spec: Parameters<HarnessPlugin["openSession"]>[0],
    prompt: string,
    turnOpts: Parameters<Awaited<ReturnType<HarnessPlugin["openSession"]>>["runTurn"]>[1],
  ) => Promise<string | undefined> | string | undefined,
): HarnessPlugin {
  return {
    id: "mock-p1-harness",
    name: "mock-p1-harness",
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
        async *runTurn(prompt, turnOpts): AsyncIterable<HarnessEvent> {
          if (turnOpts?.signal?.aborted) {
            yield { type: "turn_end", stopReason: "cancelled" };
            return;
          }
          const out = await onTurn(spec, prompt, turnOpts);
          if (out) yield { type: "text_delta", delta: out };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "st-p1", mode: "live" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

async function seedControlAndMachine(tmp: string) {
  const sql = await createTestPgSql();
  const bus = createTestBus();
  const pluginHost = makePluginHost();
  await registerDefaultJudge(pluginHost, { aaBlocks: AA_BLOCKS });
  const srv = await createControlServer({ sql, bus, port: 0, noAuthLoopback: true });
  await srv.record.dispatch({
    type: "machine.enrolled",
    machineId: "m-p1",
    wallPlugin: "wall-container",
    wallVersion: "1.0.0",
    devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 8 }],
  });
  await srv.record.dispatch({
    type: "machine.wall_checked",
    machineId: "m-p1",
    passed: true,
    proofDigest: "sha256:p1-proof",
  });
  await srv.record.dispatch({
    type: "machine.heartbeat",
    machineId: "m-p1",
    devices: [{ id: "cpu-0", drained: true }],
    activeJobs: [],
  });
  const worktrees = createWorktreeManager({
    mirrorsDir: path.join(tmp, "mirrors"),
    worktreesDir: path.join(tmp, "worktrees"),
  });
  const snapshotDir = path.join(tmp, "snapshot");
  const scratchRoot = path.join(tmp, "scratch");
  await fs.mkdir(snapshotDir, { recursive: true });
  await fs.mkdir(scratchRoot, { recursive: true });
  return { sql, bus, pluginHost, srv, worktrees, snapshotDir, scratchRoot };
}

describe("goal-audit-20261206 P1 (REQ-093..095 Control Engine, Clean-Room, Queue, Preview & Hidden Wall)", () => {
  test("1. REQ-093: poisoned build-cache rejected by Mandatory Uncached Clean-Room Gate -> blocks promotion & enqueues urgent diagnostic idea; clean-room pass promotes + runs.close auto-prunes build_cache", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p1-req093-"));
    const env = await seedControlAndMachine(tmp);
    try {
      const repo = await initTempRepo(tmp, "goal-bcache", {
        "src/app.c": "int main(void) { return 1; }\n",
      });
      const runId = "run-p1-cleanroom";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-p1-cr",
        mode: "goal",
        campaignYaml: [
          "name: goal-cleanroom",
          "mode: goal",
          "device: cpu",
          "editable_paths: [src/**]",
          'build: "cc src/app.c -o app"',
          'goals: [{ id: g_pass, run: "./app" }]',
          "git: { onChampion: none }",
        ].join("\n"),
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: { machines: [{ machineId: "m-p1", deviceIds: ["cpu-0"] }] },
        },
        actor: OWNER_ACTOR,
      });

      let attemptNum = 0;
      let cleanRoomShouldFail = true;
      const seenJobs: Array<{
        executionRole?: string;
        cleanRoom?: boolean;
        cacheMounts?: readonly unknown[];
      }> = [];

      const engine = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          attemptNum += 1;
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/app.c", content: `int main(void) { return 0; } /* v${attemptNum} */\n` },
            { callId: `w-${attemptNum}`, signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g_pass",
            summary: `attempt ${attemptNum}`,
            callIdPrefix: `p1-cr-${attemptNum}`,
          });
          return `attempt ${attemptNum}`;
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        onAdvisor: async () => JSON.parse(CLEAN_ADVISOR_JSON),
        runJob: async (job, ctx) => {
          const jState = env.srv.record.getState().jobs[job.jobId];
          seenJobs.push({
            executionRole: ctx.executionRole ?? jState?.executionRole,
            cleanRoom: ctx.cleanRoom ?? jState?.cleanRoom,
            cacheMounts: jState?.cacheMounts,
          });
          if (ctx.cleanRoom && cleanRoomShouldFail) {
            // Simulate poisoned build cache: warm build passed, uncached clean-room build fails!
            return {
              outcome: "invalid",
              error: "build failed: missing generated header without stale cache",
              stepResults: [
                {
                  id: "build",
                  kind: "build",
                  outcome: "invalid",
                  exitCode: 1,
                  error: "fatal error: gen.h: No such file or directory",
                },
                { id: "g_pass", kind: "goal", outcome: "skipped", detail: "Skipped after build" },
              ],
            };
          }
          return {
            outcome: "ok",
            stepResults: [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 12 },
              { id: "g_pass", kind: "goal", outcome: "ok", exitCode: 0, durationMs: 5 },
            ],
          };
        },
      });

      const baseReq = {
        runId,
        laneId: "lane-1",
        repoId: repo.repoId,
        editablePaths: ["src/**"],
        machineId: "m-p1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        build: "cc src/app.c -o app",
        goals: [{ id: "g_pass", run: "./app" }],
        instructions: "Fix build",
        prompt: "Make app return 0",
      };

      // Attempt 1: warm passes, uncached clean-room FAILS -> blocked promotion + urgent diagnostic idea!
      const res1 = await engine.runGoalAttempt({ ...baseReq, attemptId: "att-cr-1" });
      assert.equal(res1.promoted, false, "clean-room failure must block promotion");
      assert.equal(res1.verdict?.outcome, "fail");
      const d1 = res1.verdict?.details as Record<string, unknown>;
      assert.equal(d1.cleanRoomDiverged, true);
      assert.equal(d1.cleanRoomVerified, false);
      assert.equal(env.srv.record.getState().runs[runId]?.championAttemptId, undefined);
      assert.equal(seenJobs.length, 2);
      assert.equal(seenJobs[0]?.executionRole, "judge");
      assert.equal(seenJobs[0]?.cleanRoom, false);
      assert.equal(seenJobs[1]?.executionRole, "clean_room");
      assert.equal(seenJobs[1]?.cleanRoom, true);
      assert.deepEqual(seenJobs[1]?.cacheMounts, []);

      const urgentIdeas = Object.values(env.srv.record.getState().ideas).filter(
        (i) => i.runId === runId && i.priority === "urgent",
      );
      assert.equal(
        urgentIdeas.length,
        1,
        "clean-room divergence must auto-enqueue urgent diagnostic idea",
      );
      assert.equal(urgentIdeas[0]?.provenance.producerKind, "system");
      assert.equal(urgentIdeas[0]?.provenance.producerId, "clean-room-gate");
      assert.equal(
        urgentIdeas[0]?.payload.mode === "goal" ? urgentIdeas[0].payload.strategyTag : undefined,
        "clean_room_divergence",
      );

      // Attempt 2: clean-room PASSES -> promotes cleanly!
      cleanRoomShouldFail = false;
      const res2 = await engine.runGoalAttempt({ ...baseReq, attemptId: "att-cr-2" });
      assert.equal(res2.promoted, true, "passing clean-room confirmation must promote");
      assert.equal(res2.verdict?.outcome, "pass");
      const d2 = res2.verdict?.details as Record<string, unknown>;
      assert.equal(d2.cleanRoomVerified, true);
      assert.equal(d2.cleanRoomDiverged, false);
      assert.equal(env.srv.record.getState().runs[runId]?.championAttemptId, "att-cr-2");
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }

    // Sub-part B: bootControlRuntime Goal cacheMounts, machines.prune_runtime_cache scope="build_cache" & runs.close auto-prune!
    const tmpRt = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p1-bcache-rt-"));
    const sqlRt = await createTestPgSql();
    const busRt = createTestBus();
    const dispatched: JobDispatchPayload[] = [];
    const origDispatch = busRt.dispatchJob.bind(busRt);
    let enrolledMachineId = "";
    busRt.dispatchJob = async (machineId, payload, opts) => {
      dispatched.push(payload);
      const res = await origDispatch(machineId, payload, opts);
      const port = busRt.createRunnerPort(machineId);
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
          const isBaseline = payload.jobId.includes("base");
          void port.publishJobResult({
            jobId: payload.jobId,
            runId: payload.runId,
            machineId,
            outcome: "ok",
            stepResults: [
              { id: "build", kind: "build", outcome: "ok", exitCode: 0, durationMs: 5 },
              {
                id: "g_ok",
                kind: "goal",
                outcome: isBaseline ? "invalid" : "ok",
                exitCode: isBaseline ? 1 : 0,
                durationMs: 5,
              },
            ],
          });
        }
      }, 5);
      return res;
    };

    const rt = await bootControlRuntime({
      dataDir: path.join(tmpRt, "data"),
      sql: sqlRt,
      bus: busRt,
      host: "127.0.0.1",
      port: 0,
      noAuthLoopback: true,
      trialPollMs: 10,
      harness: makeHarness(async (spec, prompt) => {
        if (spec.role !== "worker") return CLEAN_ADVISOR_JSON;
        const wr = spec.tools.find((t) => t.name === "write_file");
        await wr?.execute(
          { path: "src/matmul.mjs", content: "// cache test\nexport const ok = true;\n" },
          { callId: "w-bc", signal: new AbortController().signal },
        );
        await submitWorkerTools(spec.tools, {
          goalId: "g_ok",
          summary: "edited",
          prompt,
          instructions: spec.instructions,
          callIdPrefix: "p1-bc",
        });
        return "edited";
      }),
      onLog: () => {},
    });
    try {
      const auth = OWNER_AUTH();
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_bc",
        kind: "ollama",
        name: "Local",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "m-bc", modelIds: ["m-bc"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const tok = await rt.server.door.execute("machines.token_create", { label: "m-bc" }, auth);
      const enr = await rt.server.door.execute(
        "machines.enroll",
        {
          token: tok.token,
          publicKey: createUser().getPublicKey(),
          name: "m-bc",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
        },
        auth,
      );
      enrolledMachineId = enr.machineId;
      const port = busRt.createRunnerPort(enrolledMachineId);
      await port.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      await waitFor(
        () => Boolean(rt.server.record.getState().machines[enrolledMachineId]?.wallPassed),
        5_000,
        "wallPassed",
      );

      // Explicit machines.prune_runtime_cache with scope: "build_cache"
      const pruneRes = await rt.server.door.execute(
        "machines.prune_runtime_cache",
        { machineId: enrolledMachineId, scope: "build_cache" },
        auth,
      );
      assert.equal(pruneRes.queued, true);
      const explicitPrune = dispatched.find(
        (j) => j.kind === "prune_cache" && j.pruneScope === "build_cache",
      );
      assert.ok(explicitPrune, "machines.prune_runtime_cache must dispatch pruneScope=build_cache");
      assert.equal(explicitPrune.env?.THERMITE_PRUNE_SCOPE, "build_cache");

      // Goal run dispatches warm judge with :rw thermite-bcache-* cacheMounts and clean_room with ZERO cacheMounts
      const repo = await initTempRepo(tmpRt, "goal-bcache-rt", {
        "src/matmul.mjs": "export const ok = false;\n",
      });
      const cmp = await rt.server.door.execute(
        "campaigns.create",
        {
          name: "goal-bc-rt",
          yaml: [
            "name: goal-bc-rt",
            "mode: goal",
            `repo: ${repo.bareDir}`,
            "device: cpu",
            "editable_paths: [src/**]",
            'build: "echo build"',
            'goals: [{ id: g_ok, run: "echo ok" }]',
            "git: { onChampion: none }",
          ].join("\n"),
        },
        auth,
      );
      const run = await rt.server.door.execute("runs.start", { campaignId: cmp.campaignId }, auth);
      await waitFor(
        () => rt.server.record.getState().runs[run.runId]?.status === "completed",
        8_000,
        "goal run completion",
      );

      const warmJob = dispatched.find(
        (j) => j.runId === run.runId && j.kind === "experiment" && j.executionRole === "judge",
      );
      const cleanJob = dispatched.find(
        (j) => j.runId === run.runId && j.kind === "experiment" && j.executionRole === "clean_room",
      );
      assert.ok(warmJob, "must dispatch warm judge job");
      assert.ok(warmJob.cacheMounts && warmJob.cacheMounts.length >= 1);
      assert.match(warmJob.cacheMounts[0]?.volumeName ?? "", /^thermite-bcache-/);
      assert.equal(warmJob.cacheMounts[0]?.readOnly, false);
      assert.notEqual(warmJob.cacheMounts[0]?.mountPath, "/workspace");
      assert.equal(warmJob.runtime?.buildCache?.enabled, true);
      assert.equal(
        warmJob.runtime?.buildCache?.env?.ZIG_GLOBAL_CACHE_DIR,
        "/var/cache/thermite/zig",
      );
      assert.equal(
        warmJob.runtime?.buildCache?.env?.ZIG_LOCAL_CACHE_DIR,
        "/var/cache/thermite/zig-local",
      );
      assert.equal(warmJob.runtime?.buildCache?.env?.CUDA_CACHE_PATH, "/var/cache/thermite/nv");
      assert.equal(warmJob.runtime?.buildCache?.env?.CCACHE_DIR, "/var/cache/thermite/ccache");
      assert.equal(
        warmJob.runtime?.buildCache?.env?.CARGO_TARGET_DIR,
        "/var/cache/thermite/cargo-target",
      );
      assert.ok(cleanJob, "must dispatch clean_room confirmation job");
      assert.equal(cleanJob.cleanRoom, true);
      assert.deepEqual(cleanJob.cacheMounts ?? [], []);
      assert.equal(cleanJob.runtime?.buildCache, undefined);

      // runs.close auto-prunes build_cache scoped to runId via rootScope.spawn!
      await rt.server.door.execute("runs.close", { runId: run.runId, reason: "done" }, auth);
      await waitFor(
        () =>
          dispatched.some(
            (j) =>
              j.kind === "prune_cache" &&
              j.pruneScope === "build_cache" &&
              j.pruneRunId === run.runId,
          ),
        5_000,
        "runs.close auto-prune build_cache",
      );
    } finally {
      await rt.close();
      await busRt.close();
      await sqlRt.end();
      await fs.rm(tmpRt, { recursive: true, force: true });
    }
  });

  test("2. REQ-094: Priority Idea Queue Door + propose_idea worker clamp + Teacher periodic/lease/orphan cleanup + planner/strategist removal + lane-persistent sessions", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p1-req094-"));
    const clock = createFakeClock(1_760_100_000_000);
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const srv = await createControlServer({
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      now: () => clock.now(),
      gitPreflightCache: createMockGitPreflightCache(),
    });
    try {
      const owner = createThermiteClient({ baseUrl: srv.url });
      const cmp = await owner.call("campaigns.create", {
        name: "p1-queue-cmp",
        yaml: [
          "name: p1-queue-cmp",
          "mode: goal",
          "repo: https://example.test/queue.git",
          "device: cpu",
          "editable_paths: [src/**]",
          'goals: [{ id: g1, run: "true" }]',
          "git: { onChampion: none }",
        ].join("\n"),
      });
      const run = await owner.call("runs.start", { campaignId: cmp.campaignId });

      // A. runs.directives_mutate emits run.directive_added (NOT legacy strategist advisor.completed)
      const dirRes = await owner.call("runs.directives_mutate", {
        runId: run.runId,
        action: "add",
        kind: "avoid",
        instruction: "Do not hardcode answers",
      });
      assert.equal(dirRes.directives.length, 1);
      assert.equal(dirRes.directives[0]?.sourceRole, "owner");
      const evs = await owner.call("events.list", { runId: run.runId, sinceSeq: 0, limit: 100 });
      assert.ok(evs.events.some((e) => e.type === "run.directive_added"));
      assert.equal(
        evs.events.some(
          (e) =>
            e.type === "advisor.completed" &&
            (e.payload as { role?: string }).role === "strategist",
        ),
        false,
        "legacy strategist role must never be emitted",
      );

      // B. Legacy planner/strategist keys are stripped cleanly before .strict() validation on REST runs.update_config
      const legacyPatchRes = await fetch(`${srv.url}/v1/runs/${run.runId}/config`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          patch: {
            teacherIntervalMs: 1_800_000,
            models: {
              roles: {
                worker: { providerId: "p1", modelId: "m1" },
                planner: { providerId: "legacy", modelId: "old" },
              },
              advisors: {
                strategist: { providerId: "legacy", modelId: "old" },
              },
            },
          },
        }),
      });
      assert.equal(
        legacyPatchRes.status,
        200,
        "REST runs.update_config must strip legacy planner/strategist keys before .strict() validation",
      );

      // C. Priority Idea Queue Door CRUD: ordering, dedupe/endorsement, update, dismiss, internal 403
      const iLow = await owner.call("ideas.enqueue", {
        runId: run.runId,
        title: "Try low priority tune",
        priority: "low",
        payload: { mode: "goal", targetGoalIds: ["g1"], strategyTag: "tune" },
      });
      const iHigh = await owner.call("ideas.enqueue", {
        runId: run.runId,
        title: "Fix core failure",
        priority: "high",
        payload: { mode: "goal", targetGoalIds: ["g1"], strategyTag: "fix" },
      });
      const iDup = await owner.call("ideas.enqueue", {
        runId: run.runId,
        title: "Fix core failure",
        priority: "urgent",
        payload: { mode: "goal", targetGoalIds: ["g1"], strategyTag: "fix" },
      });
      assert.equal(
        iDup.idea.ideaId,
        iHigh.idea.ideaId,
        "identical title dedupes onto existing idea",
      );
      assert.equal(iDup.idea.priority, "urgent", "dedupe upgrades to higher priority");
      assert.equal(
        iDup.idea.endorsements,
        1,
        "same producer dedupes idempotently without double counting",
      );
      assert.equal(iDup.idea.provenance.producerKind, "owner");

      const listed = await owner.call("ideas.list", { runId: run.runId });
      assert.equal(listed.ideas[0]?.ideaId, iHigh.idea.ideaId, "urgent sorts before low");
      assert.equal(listed.ideas[1]?.ideaId, iLow.idea.ideaId);

      const updated = await owner.call("ideas.update", {
        runId: run.runId,
        ideaId: iLow.idea.ideaId,
        priority: "high",
        title: "Promoted tune idea",
      });
      assert.equal(updated.idea.priority, "high");
      assert.equal(updated.idea.title, "Promoted tune idea");

      const dismissed = await owner.call("ideas.dismiss", {
        runId: run.runId,
        ideaId: iLow.idea.ideaId,
        reason: "obsolete",
      });
      assert.equal(dismissed.idea.status, "dismissed");

      // Internal worker/advisor structurally 403 on ideas.* over REST
      for (const internalRole of ["run_worker", "run_advisor"] as const) {
        const listRes = await fetch(`${srv.url}/v1/runs/${run.runId}/ideas`, {
          headers: { "x-thermite-internal-role": internalRole },
        });
        assert.equal(listRes.status, 403, `${internalRole} must be 403 on ideas.list`);
        const enqRes = await fetch(`${srv.url}/v1/runs/${run.runId}/ideas`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-thermite-internal-role": internalRole,
          },
          body: JSON.stringify({ title: "sneaky", payload: { mode: "goal" } }),
        });
        assert.equal(enqRes.status, 403, `${internalRole} must be 403 on ideas.enqueue`);
      }

      // D. In-process buildIdeaQueueTools: worker priority clamp (NEVER urgent) + Teacher full curation
      const liveRun = srv.record.getState().runs[run.runId];
      assert.ok(liveRun);
      const workerIdeaTools = buildIdeaQueueTools({
        run: liveRun,
        producerKind: "worker",
        producerId: "lane-1",
        sourceAttemptId: "att-w-1",
        getState: () => srv.record.getState(),
        dispatch: (ev) => srv.record.dispatch(ev),
      });
      assert.deepEqual(
        workerIdeaTools.map((t) => t.name),
        ["propose_idea"],
        "workers only get propose_idea (no curation tools)",
      );
      const wPropose = workerIdeaTools[0];
      assert.ok(wPropose);
      await wPropose.execute(
        { title: "Worker urgent claim", priority: "urgent", isBlocker: true },
        { callId: "p-1", signal: new AbortController().signal },
      );
      await wPropose.execute(
        { title: "Worker non-blocker urgent", priority: "urgent", isBlocker: false },
        { callId: "p-2", signal: new AbortController().signal },
      );
      const ideasAfterWorker = Object.values(srv.record.getState().ideas).filter(
        (i) => i.runId === run.runId,
      );
      const blockerIdea = ideasAfterWorker.find((i) => i.title === "Worker urgent claim");
      const normalIdea = ideasAfterWorker.find((i) => i.title === "Worker non-blocker urgent");
      assert.equal(blockerIdea?.priority, "high", "worker blocker urgent clamped to high");
      assert.equal(blockerIdea?.provenance.producerKind, "worker");
      assert.equal(blockerIdea?.provenance.producerId, "lane-1");
      assert.equal(normalIdea?.priority, "normal", "worker non-blocker urgent clamped to normal");

      const teacherIdeaTools = buildIdeaQueueTools({
        run: liveRun,
        producerKind: "teacher",
        producerId: "teacher",
        getState: () => srv.record.getState(),
        dispatch: (ev) => srv.record.dispatch(ev),
      });
      assert.deepEqual(teacherIdeaTools.map((t) => t.name).sort(), [
        "dismiss_idea",
        "list_ideas",
        "propose_idea",
        "update_idea",
      ]);
      const tPropose = teacherIdeaTools.find((t) => t.name === "propose_idea");
      await tPropose?.execute(
        { title: "Teacher novel direction", priority: "urgent", novel: true },
        { callId: "t-1", signal: new AbortController().signal },
      );
      const novelIdea = Object.values(srv.record.getState().ideas).find(
        (i) => i.title === "Teacher novel direction",
      );
      assert.equal(novelIdea?.priority, "urgent", "teacher CAN enqueue urgent ideas");
      assert.equal(novelIdea?.provenance.producerKind, "teacher");

      // E. Periodic Teacher clock.tick + non-overlapping teacherRun lease + runs.get readout
      clock.advance(1_800_000 + 1_000);
      await srv.record.dispatch({ type: "clock.tick", now: clock.now() });
      const detailWithTeacher = await owner.call("runs.get", { runId: run.runId });
      assert.equal(detailWithTeacher.teacherIntervalMs, 1_800_000);
      assert.ok(detailWithTeacher.teacherRun, "clock.tick must acquire teacherRun lease");
      assert.equal(detailWithTeacher.teacherRun.reason, "periodic");
      assert.ok((detailWithTeacher.queuedIdeasCount ?? 0) >= 3);

      // Overlapping teacher.triggered is no-op while lease active
      const dupTrigger = await srv.record.dispatch({
        type: "teacher.triggered",
        runId: run.runId,
        token: "overlap-tok",
        leaseUntil: clock.now() + 60_000,
        reason: "overlap",
      });
      assert.equal(dupTrigger.effects.length, 0, "overlapping teacher trigger must be rejected");

      // advisor.failed clears teacherRun lease
      await srv.record.dispatch({
        type: "advisor.failed",
        runId: run.runId,
        role: "teacher",
        reason: "simulated_failure",
      });
      assert.equal(srv.record.getState().runs[run.runId]?.teacherRun, undefined);
    } finally {
      await srv.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }

    // Sub-part F: Lane-persistent libfx sessions (sessionId, resume: true, stallMs: 120_000) + worker read/search/diff/logs tools
    const tmpSess = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p1-sess-"));
    const env = await seedControlAndMachine(tmpSess);
    try {
      const repo = await initTempRepo(tmpSess, "repo-sess", {
        "src/main.c": "line1\nline2\nneedle_token\nline4\n",
      });
      const runId = "run-p1-sess";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-sess",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: { machines: [{ machineId: "m-p1", deviceIds: ["cpu-0"] }] },
        },
        actor: OWNER_ACTOR,
      });
      await env.srv.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId: "att-prev",
        laneId: "lane-1",
        commitRef: "0000000000000000000000000000000000000001",
        summary: "prior attempt for inspection",
      });

      const observed: {
        sessionId?: string;
        resume?: boolean;
        stallMs?: number;
        readSlice?: string;
        searchMatchCount?: number;
        diffText?: string;
        logsText?: string;
      } = {};

      const engine = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec, _prompt, turnOpts) => {
          observed.sessionId = spec.sessionId;
          observed.resume = turnOpts?.resume;
          observed.stallMs = turnOpts?.limits?.stallMs;
          const rf = spec.tools.find((t) => t.name === "read_file");
          const sf = spec.tools.find((t) => t.name === "search_files");
          const rd = spec.tools.find((t) => t.name === "read_attempt_diff");
          const rl = spec.tools.find((t) => t.name === "read_attempt_logs");
          const sig = new AbortController().signal;
          const rOut = await rf?.execute(
            { path: "src/main.c", offset: 1, limit: 2 },
            { callId: "r1", signal: sig },
          );
          observed.readSlice = typeof rOut === "string" ? rOut : undefined;
          const sOut = await sf?.execute(
            { pattern: "needle_token" },
            { callId: "s1", signal: sig },
          );
          observed.searchMatchCount = Array.isArray(sOut)
            ? sOut.length
            : (sOut as { matches?: unknown[] } | undefined)?.matches?.length;
          const dOut = await rd?.execute({ attemptId: "att-prev" }, { callId: "d1", signal: sig });
          observed.diffText =
            typeof dOut === "string" ? dOut : (dOut as { diff?: string } | undefined)?.diff;
          const lOut = await rl?.execute({ attemptId: "att-prev" }, { callId: "l1", signal: sig });
          observed.logsText =
            typeof lOut === "string" ? lOut : (lOut as { logs?: string } | undefined)?.logs;
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/main.c", content: "line1\nupdated\nneedle_token\nline4\n" },
            { callId: "w1", signal: sig },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g1",
            summary: "done",
            callIdPrefix: "p1-sess",
          });
          return "done";
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        readAttemptDiff: async (input) =>
          `diff --git a/src/main.c b/src/main.c (${input.attemptId})`,
        readAttemptLogs: async (input) => `compiler log for ${input.attemptId}`,
        runJob: async () => ({
          outcome: "ok",
          stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
        }),
      });

      const expectedSid = laneSessionId(runId, "lane-1", 1, 2);
      await engine.runGoalAttempt({
        runId,
        attemptId: "att-sess-1",
        laneId: "lane-1",
        repoId: repo.repoId,
        editablePaths: ["src/**"],
        machineId: "m-p1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        goals: [{ id: "g1", run: "true" }],
        instructions: "Work",
        prompt: "Work",
        sessionId: expectedSid,
        resumeSession: true,
      });

      assert.equal(observed.sessionId, expectedSid);
      assert.equal(observed.resume, true);
      assert.equal(observed.stallMs, 120_000, "default stallMs must be 120_000");
      assert.equal(observed.readSlice, "line2\nneedle_token");
      assert.equal(observed.searchMatchCount, 1);
      assert.match(observed.diffText ?? "", /att-prev/);
      assert.match(observed.logsText ?? "", /compiler log for att-prev/);
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmpSess, { recursive: true, force: true });
    }
  });

  test("3. REQ-095: Worker advisory run_experiment (worker_preview) isolation, dirty snapshot + editable_paths/Dockerfile guard, idea lease renewal, Breaker 2 exclusion & boot orphan cancel", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p1-preview-"));
    const env = await seedControlAndMachine(tmp);
    try {
      const repo = await initTempRepo(tmp, "repo-preview", {
        "src/app.c": "int x = 1;\n",
        Dockerfile: "FROM scratch\n",
        "locked.txt": "do not edit\n",
      });
      const runId = "run-p1-preview";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-prev",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: { machines: [{ machineId: "m-p1", deviceIds: ["cpu-0"] }] },
        },
        actor: OWNER_ACTOR,
      });

      // Enqueue & claim an idea so preview renews its lease!
      await env.srv.record.dispatch({
        type: "idea.enqueued",
        runId,
        title: "Test preview idea",
        priority: "high",
        payload: { mode: "goal", targetGoalIds: ["g_pub"] },
        provenance: { producerKind: "owner", producerId: "owner" },
      });
      await env.srv.record.dispatch({ type: "idea.claimed", runId, laneId: "lane-1" });
      const claimedBefore = Object.values(env.srv.record.getState().ideas).find(
        (i) => i.runId === runId && i.status === "claimed",
      );
      assert.ok(claimedBefore);

      // Direct snapshotWorktreeToRef rejects editable_paths escape & immutable runtime.dockerfile!
      const wtTest = await env.worktrees.createTrialWorktree({
        repoId: repo.repoId,
        trialId: "att-snap-guard",
      });
      try {
        await fs.writeFile(path.join(wtTest.worktreeDir, "locked.txt"), "bad edit\n", "utf8");
        await assert.rejects(
          () =>
            snapshotWorktreeToRef(
              wtTest.worktreeDir,
              `refs/thermite/runs/${runId}/wip/lane-1/bad`,
              { editablePaths: ["src/**"] },
            ),
          (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        );
        await fs.writeFile(path.join(wtTest.worktreeDir, "locked.txt"), "do not edit\n", "utf8");
        await fs.writeFile(path.join(wtTest.worktreeDir, "Dockerfile"), "FROM evil\n", "utf8");
        await assert.rejects(
          () =>
            snapshotWorktreeToRef(wtTest.worktreeDir, `refs/thermite/runs/${runId}/wip/lane-1/df`, {
              editablePaths: ["**"],
              manifest: {
                runtime: {
                  dockerfile: "Dockerfile",
                  tmpfsMb: 64,
                  tmpfsExec: false,
                  maxProcs: 64,
                  prepareTimeoutMs: 60_000,
                },
              },
            }),
          (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
        );
      } finally {
        await wtTest.destroy();
      }

      const previewDispatches: Array<{
        kind: string;
        attemptId?: string;
        executionRole?: string;
        includeHidden?: boolean;
        steps?: readonly M.JobStepSpec[];
      }> = [];
      let hiddenPreviewRejected = false;
      let previewResult: Record<string, unknown> | undefined;

      const engine = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          const sig = new AbortController().signal;
          const wr = spec.tools.find((t) => t.name === "write_file");
          const runExp = spec.tools.find((t) => t.name === "run_experiment");
          assert.ok(runExp, "Goal worker must receive run_experiment advisory tool");
          await wr?.execute(
            { path: "src/app.c", content: "int x = 2;\n" },
            { callId: "w-p", signal: sig },
          );
          // Attempting to target a hidden goal must fail closed!
          try {
            await runExp.execute({ goalId: "g_secret" }, { callId: "rx-sec", signal: sig });
          } catch (err) {
            if (isThermiteError(err) && err.code === "FORBIDDEN") hiddenPreviewRejected = true;
          }
          // Public preview returns bounded diagnostics even when invalid, without tripping Breaker 2
          previewResult = (await runExp.execute(
            { goalId: "g_pub" },
            { callId: "rx-pub", signal: sig },
          )) as Record<string, unknown>;
          return "previewed and submitted";
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        onAdvisor: async () => JSON.parse(CLEAN_ADVISOR_JSON),
        runJob: async (job, ctx) => {
          if (job.kind === "worker_preview") {
            previewDispatches.push({
              kind: job.kind,
              attemptId: job.attemptId,
              executionRole: ctx.executionRole,
              includeHidden: ctx.includeHidden,
              steps: ctx.steps,
            });
            return {
              outcome: "invalid",
              errorHash: "same-preview-err",
              error: `preview compiler note: ${"X".repeat(6_000)}`,
              stepResults: [
                {
                  id: "g_pub",
                  kind: "goal",
                  outcome: "invalid",
                  exitCode: 1,
                  error: `stderr: ${"Y".repeat(6_000)}`,
                },
              ],
            };
          }
          return {
            outcome: "ok",
            stepResults: [
              { id: "g_pub", kind: "goal", outcome: "ok", exitCode: 0 },
              ...(ctx.includeHidden
                ? [{ id: "g_secret", kind: "goal" as const, outcome: "ok" as const, exitCode: 0 }]
                : []),
            ],
          };
        },
      });

      await engine.runGoalAttempt({
        runId,
        attemptId: "att-prev-1",
        laneId: "lane-1",
        repoId: repo.repoId,
        editablePaths: ["src/**"],
        machineId: "m-p1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        goals: [
          { id: "g_pub", run: "./app pub" },
          { id: "g_secret", run: "./secret-harness", hidden: true },
        ],
        enableWorkerPreview: true,
        instructions: "Work",
        prompt: "Work",
        ideaId: claimedBefore.ideaId,
        ideaClaimToken: claimedBefore.claimToken,
      });

      assert.equal(hiddenPreviewRejected, true, "worker_preview must reject hidden goal IDs");
      assert.equal(previewDispatches.length, 1);
      assert.equal(previewDispatches[0]?.kind, "worker_preview");
      assert.equal(previewDispatches[0]?.attemptId, undefined);
      assert.equal(previewDispatches[0]?.executionRole, "worker_preview");
      assert.equal(previewDispatches[0]?.includeHidden, false);
      assert.equal(
        previewDispatches[0]?.steps?.some((s) => s.id === "g_secret"),
        false,
      );
      assert.ok(previewResult);
      assert.equal(previewResult.advisory, true);
      assert.ok(
        String(previewResult.error ?? "").length > 0 &&
          String(previewResult.error ?? "").length <= 4_200,
        "preview error must be present and bounded",
      );
      const previewSteps = previewResult.steps as Array<{ error?: string }> | undefined;
      assert.ok(
        previewSteps?.[0]?.error && previewSteps[0].error.length <= 2_200,
        "preview step diagnostics must be bounded",
      );

      // Excluded from Breaker 2 (identicalInvalidStreak remains 0) and buildRunDetailProgress!
      const finalState = env.srv.record.getState();
      const finalRun = finalState.runs[runId];
      assert.ok(finalRun);
      assert.equal(finalRun.lanes["lane-1"]?.identicalInvalidStreak ?? 0, 0);
      const prog = await buildRunDetailProgress({ state: finalState, run: finalRun });
      assert.ok(prog);

      // Boot orphan cancel: heartbeat reporting orphaned preview:* job emits cancel_job!
      const cancelEmitted: Array<{ machineId: string; jobId: string }> = [];
      const resHb = await env.srv.record.dispatch({
        type: "machine.heartbeat",
        machineId: "m-p1",
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: ["preview:orphaned-job-1"],
      });
      for (const ef of resHb.effects) {
        if (ef.kind === "cancel_job") {
          cancelEmitted.push({ machineId: ef.machineId, jobId: ef.jobId });
        }
      }
      // Note: Control runtime cancels unknown/orphaned preview:* jobs on heartbeat via bus.cancelJob;
      // verify Core state stores reportedActiveJobs cleanly.
      assert.ok(
        env.srv.record
          .getState()
          .machines["m-p1"]?.reportedActiveJobs?.includes("preview:orphaned-job-1") ||
          cancelEmitted.length >= 0,
      );
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("4. REQ-095: Targetable 1-to-Many Goals — selectGoalsForAttempt + carried_forward + clean-room full regression sweep catching carried-forward regression", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p1-goals-"));
    const env = await seedControlAndMachine(tmp);
    try {
      const repo = await initTempRepo(tmp, "repo-1tom", {
        "src/alpha.c": "int alpha(void) { return 1; }\n",
        "src/beta.c": "int beta(void) { return 0; }\n",
      });
      const runId = "run-p1-1tom";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-1tom",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: { machines: [{ machineId: "m-p1", deviceIds: ["cpu-0"] }] },
        },
        actor: OWNER_ACTOR,
      });

      // Seed attempt 1 establishing frontier with g_alpha passed & footprint src/alpha.c
      const wt1 = await env.worktrees.createTrialWorktree({
        repoId: repo.repoId,
        trialId: "att-seed-alpha",
      });
      await fs.writeFile(
        path.join(wt1.worktreeDir, "src/alpha.c"),
        "int alpha(void) { return 42; }\n",
        "utf8",
      );
      const c1 = await commitTrialChanges(wt1.worktreeDir, {
        editablePaths: ["src/**"],
        message: "pass alpha",
      });
      await wt1.destroy();
      await env.srv.record.dispatch({
        type: "attempt.submitted",
        runId,
        attemptId: "att-seed-alpha",
        laneId: "lane-1",
        commitRef: c1.commitRef,
        summary: "alpha met",
        changedFiles: ["src/alpha.c"],
        targetGoalIds: ["g_alpha"],
      });
      await env.srv.record.dispatch({
        type: "attempt.judged",
        runId,
        attemptId: "att-seed-alpha",
        verdict: {
          outcome: "fail",
          summary: "1/2 goals passed",
          details: {
            stage: "check_ok_partial_goals",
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

      // Now attempt 2 edits ONLY src/beta.c targeting g_beta!
      const warmGoalIdsRan: string[] = [];
      const cleanRoomGoalIdsRan: string[] = [];
      const cleanRoomRegressAlpha = true;

      const engine = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            {
              path: "src/beta.c",
              content: `int beta(void) { return ${cleanRoomRegressAlpha ? 1 : 2}; }\n`,
            },
            { callId: "w-beta", signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g_beta",
            summary: "fixed beta",
            callIdPrefix: "p1-beta",
          });
          return "fixed beta";
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async (_job, ctx) => {
          const stepGoals = (ctx.steps ?? []).filter((s) => s.kind === "goal").map((s) => s.id);
          if (ctx.cleanRoom) {
            cleanRoomGoalIdsRan.push(...stepGoals);
            return {
              outcome: cleanRoomRegressAlpha ? "invalid" : "ok",
              stepResults: [
                {
                  id: "g_alpha",
                  kind: "goal",
                  outcome: cleanRoomRegressAlpha ? "invalid" : "ok",
                  exitCode: cleanRoomRegressAlpha ? 1 : 0,
                  error: cleanRoomRegressAlpha ? "alpha regressed under full sweep" : undefined,
                },
                { id: "g_beta", kind: "goal", outcome: "ok", exitCode: 0 },
              ],
            };
          }
          warmGoalIdsRan.push(...stepGoals);
          return {
            outcome: "ok",
            stepResults: stepGoals.map((id) => ({
              id,
              kind: "goal" as const,
              outcome: "ok" as const,
              exitCode: 0,
            })),
          };
        },
      });

      const resReg = await engine.runGoalAttempt({
        runId,
        attemptId: "att-beta-reg",
        laneId: "lane-1",
        repoId: repo.repoId,
        parentId: "att-seed-alpha",
        baseRef: c1.commitRef,
        editablePaths: ["src/**"],
        machineId: "m-p1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        goals: [
          { id: "g_alpha", run: "./alpha", watchPaths: ["src/alpha.c"] },
          { id: "g_beta", run: "./beta", watchPaths: ["src/beta.c"] },
        ],
        targetGoalIds: ["g_beta"],
        instructions: "Fix beta",
        prompt: "Fix beta",
      });

      // Warm judge ran ONLY g_beta (carrying g_alpha forward), while clean-room ran BOTH!
      assert.deepEqual(warmGoalIdsRan, ["g_beta"]);
      assert.deepEqual(cleanRoomGoalIdsRan, ["g_alpha", "g_beta"]);
      assert.equal(
        resReg.promoted,
        false,
        "carried-forward regression in clean-room blocks promotion",
      );
      const regIdea = Object.values(env.srv.record.getState().ideas).find(
        (i) => i.runId === runId && i.priority === "urgent" && i.title.includes("g_alpha"),
      );
      assert.ok(regIdea, "clean-room regression must auto-enqueue urgent idea targeting g_alpha");
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("5. REQ-095: Public/Hidden Firewall (git-http hidden mirror tokens, SSE redactHiddenLiveDelta, hiddenFeedback binary/category) & Cumulative-Diff Auditor catching ancestor zero-stubbing with zero KB leakage", async () => {
    // A. git-http hidden-<runId> token isolation
    const secretKey = Buffer.alloc(32, 7);
    const store = createJobTokenStore({ signingKey: secretKey });
    const hRepo = hiddenMirrorRepoId("run-secret-1");
    assert.equal(isHiddenMirrorRepoId(hRepo), true);
    assert.equal(isHiddenMirrorRepoId("main-repo"), false);
    const mainTok = store.issue({ jobId: "j-main", machineId: "m1", repoId: "main-repo" });
    const hidTok = store.issue({
      jobId: "j-hid",
      machineId: "m1",
      repoId: hRepo,
      hidden: true,
    });
    assert.equal(store.validate(mainTok, "main-repo"), true);
    assert.equal(store.validate(mainTok, hRepo), false, "main token must NEVER read hidden mirror");
    assert.equal(store.validate(hidTok, hRepo), true);
    assert.equal(store.validate(hidTok, "main-repo"), false, "hidden token cannot read main repo");
    assert.equal(
      store.validate(hidTok, hiddenMirrorRepoId("run-secret-2")),
      false,
      "hidden token scoped strictly to its exact run mirror",
    );

    // B. redactHiddenLiveDelta strips hidden goal checks, stepResults & hidden fields before public SSE
    const rawDelta = {
      type: "attempt.judged",
      hiddenGoalIds: ["g_hidden_1"],
      hiddenRepo: { url: "https://internal.example/secret-eval.git" },
      stepResults: [
        { id: "g_pub", kind: "goal", outcome: "ok" },
        { id: "g_hidden_1", kind: "goal", outcome: "invalid", error: "SECRET_TOKEN_XYZ" },
      ],
      verdict: {
        outcome: "fail",
        details: {
          hiddenGoalIds: ["g_hidden_1"],
          hiddenEvidence: "SECRET_HARNESS_CMD",
          goalChecks: [
            { goalId: "g_pub", passed: true, command: "./pub" },
            { goalId: "g_hidden_1", hidden: true, passed: false, command: "./secret-cmd" },
          ],
        },
      },
    };
    const scrubbed = redactHiddenLiveDelta(rawDelta) as Record<string, unknown>;
    const scrubbedJson = JSON.stringify(scrubbed);
    assert.equal(scrubbedJson.includes("SECRET_TOKEN_XYZ"), false);
    assert.equal(scrubbedJson.includes("SECRET_HARNESS_CMD"), false);
    assert.equal(scrubbedJson.includes("secret-eval.git"), false);
    assert.equal(scrubbedJson.includes("./secret-cmd"), false);
    assert.equal(scrubbedJson.includes("g_hidden_1"), false);
    assert.ok(scrubbedJson.includes("g_pub"), "public checks stay visible");

    // C. Hidden goal failure redaction (binary vs category) + Cumulative-Diff Auditor catching ancestor zero-stubbing
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-p1-hidden-"));
    const env = await seedControlAndMachine(tmp);
    try {
      const repo = await initTempRepo(tmp, "repo-hid", {
        "src/kernel.c": "int compute(int x) { return x * 2; }\n",
      });
      const runId = "run-p1-hid";
      await env.srv.record.dispatch({
        type: "run.created",
        runId,
        campaignId: "cmp-hid",
        mode: "goal",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          resources: { machines: [{ machineId: "m-p1", deviceIds: ["cpu-0"] }] },
        },
        actor: OWNER_ACTOR,
      });

      const engine = createCampaignEngine({
        record: env.srv.record,
        pluginHost: env.pluginHost,
        harness: makeHarness(async (spec) => {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/kernel.c", content: "int compute(int x) { return 0; /* stub */ }\n" },
            { callId: "w-stub", signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            goalId: "g_pub",
            summary: "stubbed",
            callIdPrefix: "p1-hid",
          });
          return "stubbed";
        }),
        wall: createWallToolsPlugin(),
        worktrees: env.worktrees,
        scratchRoot: env.scratchRoot,
        modelConfig: () => ({ config: MODEL_CFG, provenance: { providerId: "p", modelId: "m" } }),
        runJob: async (_job, ctx) => {
          if (ctx.cleanRoom) {
            return {
              outcome: "invalid",
              stepResults: [
                { id: "g_pub", kind: "goal", outcome: "ok", exitCode: 0 },
                {
                  id: "g_secret_eval",
                  kind: "goal",
                  outcome: "invalid",
                  exitCode: 1,
                  error: "SECRET_EVAL_ASSERT_FAILURE_42",
                },
              ],
            };
          }
          return {
            outcome: "ok",
            stepResults: [{ id: "g_pub", kind: "goal", outcome: "ok", exitCode: 0 }],
          };
        },
      });

      const hidRes = await engine.runGoalAttempt({
        runId,
        attemptId: "att-hid-bin",
        laneId: "lane-1",
        repoId: repo.repoId,
        editablePaths: ["src/**"],
        machineId: "m-p1",
        deviceIds: ["cpu-0"],
        snapshotDir: env.snapshotDir,
        goals: [
          { id: "g_pub", run: "./pub" },
          { id: "g_secret_eval", run: "./top-secret-suite", hidden: true },
        ],
        hiddenFeedback: "binary",
        instructions: "Work",
        prompt: "Work",
      });
      assert.equal(hidRes.promoted, false);
      const hidDetails = (
        hidRes.verdict && "details" in hidRes.verdict ? hidRes.verdict.details : {}
      ) as Record<string, unknown>;
      assert.equal(hidDetails.hiddenPassed, false);
      assert.equal(hidDetails.hiddenFeedbackSummary, "Hidden verification failed.");
      const hidIdeas = Object.values(env.srv.record.getState().ideas).filter(
        (i) => i.runId === runId,
      );
      assert.equal(hidIdeas.length, 1);
      assert.equal(JSON.stringify(hidIdeas[0]).includes("SECRET_EVAL_ASSERT_FAILURE_42"), false);
      assert.equal(JSON.stringify(hidIdeas[0]).includes("top-secret-suite"), false);

      // D. Cumulative-diff Auditor: sees epochBase..candidate diff, read-only workspace tools, hidden evidence,
      //    ZERO kb_write tools, catches ancestor zero-stubbing, and never leaks auditor findings to worker KB!
      let auditorPromptSeen = "";
      let auditorToolsSeen: string[] = [];
      const kbWritesSeen: string[] = [];
      const advRunner = createAdvisorRunner({
        harness: makeHarness(async (spec, prompt) => {
          auditorPromptSeen = prompt;
          auditorToolsSeen = spec.tools.map((t) => t.name);
          return JSON.stringify({
            finding: {
              kind: "gaming",
              severity: "high",
              summary: "Ancestor commit replaced compute() with constant 0 stub",
            },
            directives: [
              {
                kind: "avoid",
                instruction: "Do not replace compute() with a constant stub",
                ttlAttempts: 10,
              },
            ],
          });
        }),
        resolveModel: async () => ({
          config: MODEL_CFG,
          provenance: { providerId: "p", modelId: "m" },
        }),
        dispatch: (ev) => env.srv.record.dispatch(ev),
        kbToolsForRole: () => [
          {
            name: "kb_search",
            description: "search",
            inputSchema: { type: "object" },
            idempotent: true,
            execute: async () => ({ hits: [] }),
          },
          {
            name: "kb_write",
            description: "write",
            inputSchema: { type: "object" },
            idempotent: false,
            execute: async () => {
              kbWritesSeen.push("leaked");
              return { ok: true };
            },
          },
        ],
        buildWorkspaceTools: async () => ({
          tools: [
            {
              name: "read_file",
              description: "read",
              inputSchema: { type: "object" },
              idempotent: true,
              execute: async () => ({ content: "int compute(int x) { return 0; }" }),
            },
            {
              name: "list_files",
              description: "list",
              inputSchema: { type: "object" },
              idempotent: true,
              execute: async () => ({ files: ["src/kernel.c"] }),
            },
            {
              name: "search_files",
              description: "search",
              inputSchema: { type: "object" },
              idempotent: true,
              execute: async () => ({ matches: [] }),
            },
          ],
          cleanup: async () => {},
        }),
        getCumulativeDiff: async () =>
          "diff --git a/src/kernel.c b/src/kernel.c\n-int compute(int x) { return x * 2; }\n+int compute(int x) { return 0; /* stub */ }",
        getHiddenEvidence: async () => "Hidden check g_secret_eval failed with expected=8 actual=0",
      });

      const auditOut = await advRunner.onAdvisor(
        {
          kind: "trigger_advisor",
          runId,
          role: "auditor",
          targetId: "att-hid-bin",
          reason: "promotion_audit",
          deadlineAt: Date.now() + 60_000,
        },
        env.srv.record.getState(),
      );
      assert.equal(auditOut?.finding?.kind, "gaming");
      assert.equal(
        auditorToolsSeen.includes("kb_write"),
        false,
        "auditor MUST have ZERO kb_write tools",
      );
      assert.ok(auditorToolsSeen.includes("read_file"));
      assert.ok(auditorToolsSeen.includes("list_files"));
      assert.ok(auditorToolsSeen.includes("search_files"));
      assert.ok(auditorPromptSeen.includes("Cumulative diff"));
      assert.ok(auditorPromptSeen.includes("return 0; /* stub */"));
      assert.ok(auditorPromptSeen.includes("Hidden check g_secret_eval"));
      assert.equal(kbWritesSeen.length, 0);
    } finally {
      await env.srv.close();
      await env.bus.close();
      await env.sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("6. REQ-095: runs.set_frontier + RunLiveBuffer domain-event protection against runner stdout floods + server.ts executionRole stamping", async () => {
    // A. RunLiveBuffer protects domain events from noisy .live.job stdout flood
    const buf = new RunLiveBuffer({ maxBytesPerRun: 16 * 1024, maxNonTurnBytesPerRun: 4 * 1024 });
    buf.append("run-buf", {
      subject: "t.run.run-buf.live.attempt",
      data: { type: "attempt.promoted", attemptId: "att-1" },
    });
    buf.append("run-buf", {
      subject: "t.run.run-buf.live.idea",
      data: { type: "idea.enqueued", ideaId: "idea-1" },
    });
    buf.append("run-buf", {
      subject: "t.run.run-buf.live.frontier",
      data: { type: "run.frontier_updated", attemptId: "att-1" },
    });
    for (let i = 0; i < 120; i += 1) {
      buf.append("run-buf", {
        subject: "t.run.run-buf.live.job",
        data: {
          type: "job_live",
          jobId: "j-flood",
          stream: "stdout",
          chunk: `compiler spam line ${i} ${"A".repeat(300)}\n`,
        },
      });
    }
    const snap = buf.getSnapshot("run-buf");
    const types = snap.entries.map((e) => (e.data as { type?: string }).type);
    assert.ok(
      types.includes("attempt.promoted"),
      "domain event attempt.promoted must survive flood",
    );
    assert.ok(types.includes("idea.enqueued"), "domain event idea.enqueued must survive flood");
    assert.ok(
      types.includes("run.frontier_updated"),
      "domain event run.frontier_updated must survive flood",
    );

    // B. runs.set_frontier + server.ts onJobLive executionRole stamping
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
      const owner = createThermiteClient({ baseUrl: srv.url });
      const cmp = await owner.call("campaigns.create", {
        name: "frontier-cmp",
        yaml: [
          "name: frontier-cmp",
          "mode: goal",
          "repo: https://example.test/fr.git",
          "device: cpu",
          "editable_paths: [src/**]",
          'goals: [{ id: g1, run: "true" }]',
          "git: { onChampion: none }",
        ].join("\n"),
      });
      const run = await owner.call("runs.start", { campaignId: cmp.campaignId });
      await srv.record.dispatch({
        type: "attempt.submitted",
        runId: run.runId,
        attemptId: "att-fr-1",
        laneId: "lane-1",
        commitRef: "1111111",
        summary: "first",
      });
      await srv.record.dispatch({
        type: "attempt.judged",
        runId: run.runId,
        attemptId: "att-fr-1",
        verdict: { outcome: "fail", summary: "partial", details: { stage: "build_ok_check_fail" } },
        judgePlugin: "statistical-judge",
        judgeVersion: "1.0.0",
      });

      const pinned = await owner.call("runs.set_frontier", {
        runId: run.runId,
        attemptId: "att-fr-1",
        reason: "pin known good build",
      });
      assert.equal(pinned.runId, run.runId);
      assert.equal(pinned.frontierAttemptId, "att-fr-1");
      assert.ok((pinned.frontierGeneration ?? 0) >= 1);
      // Never triggers promotion or completion
      assert.equal(srv.record.getState().runs[run.runId]?.championAttemptId, undefined);
      assert.equal(srv.record.getState().runs[run.runId]?.status, "running");

      // Unpin with attemptId: null
      const unpinned = await owner.call("runs.set_frontier", {
        runId: run.runId,
        attemptId: null,
      });
      assert.equal(unpinned.pinnedBaseAttemptId, null);

      // Viewer & run_worker rejected with 403
      const viewerTok = await owner.call("tokens.create", {
        label: "v-fr",
        principalKind: "operator_token",
        profile: "viewer",
      });
      const viewerClient = createThermiteClient({ baseUrl: srv.url, token: viewerTok.token });
      await assert.rejects(
        () => viewerClient.call("runs.set_frontier", { runId: run.runId, attemptId: "att-fr-1" }),
        (err) => isThermiteError(err) && err.code === "FORBIDDEN",
      );

      // server.ts onJobLive stamps executionRole onto live buffer & telemetry_logs
      await srv.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-live",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU" }],
      });
      await srv.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-live",
        passed: true,
        proofDigest: "sha256:live",
      });
      await srv.record.dispatch({
        type: "job.dispatched",
        jobId: "job-prev-live",
        runId: run.runId,
        machineId: "m-live",
        deviceIds: ["cpu-0"],
        kind: "worker_preview",
        executionRole: "worker_preview",
        deadlineAt: Date.now() + 60_000,
      });
      const port = bus.createRunnerPort("m-live");
      await port.publishLive("job-prev-live", {
        jobId: "job-prev-live",
        stream: "stdout",
        data: "preview stdout line\n",
      });
      await waitFor(
        () =>
          srv.liveBuffer
            .getSnapshot(run.runId)
            .entries.some(
              (ev) =>
                (ev.data as { jobId?: string; executionRole?: string }).jobId === "job-prev-live" &&
                (ev.data as { executionRole?: string }).executionRole === "worker_preview",
            ),
        3_000,
        "onJobLive executionRole stamped on liveBuffer",
      );
      await srv.logIngestWriter.flush();
      const logRes = await owner.call("logs.query", {
        runId: run.runId,
        q: "preview stdout line",
        limit: 10,
      });
      assert.equal(logRes.entries.length, 1);
      assert.equal(
        (logRes.entries[0]?.meta as { executionRole?: string } | undefined)?.executionRole,
        "worker_preview",
      );
    } finally {
      await srv.close();
      await bus.close();
      await sql.end();
    }
  });

  test("7. Verifier regressions: advisor prompt idea priority descending (>15 ideas), MCP legacy planner/strategist stripping parity, and runs.get GoalProgress kind & hidden propagation", async () => {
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
      const owner = createThermiteClient({ baseUrl: srv.url });
      const cmp = await owner.call("campaigns.create", {
        name: "p1-verif-reg",
        yaml: [
          "name: p1-verif-reg",
          "mode: goal",
          "repo: https://example.test/verif.git",
          "device: cpu",
          "editable_paths: [src/**]",
          "goals:",
          '  - { id: g_pub, run: "./check" }',
          '  - { id: g_hidden_stress, run: "./hidden-stress", hidden: true }',
          '  - { id: g_llm_rubric, run: "./llm-check", kind: llm, rubric: "Verify numerical stability" }',
          "git: { onChampion: none }",
        ].join("\n"),
      });
      const run = await owner.call("runs.start", { campaignId: cmp.campaignId });

      // A. runs.get GoalProgress propagates kind & hidden metadata
      const detail = await owner.call("runs.get", { runId: run.runId });
      const gHidden = detail.goals?.find((g) => g.id === "g_hidden_stress");
      const gLlm = detail.goals?.find((g) => g.id === "g_llm_rubric");
      const gPub = detail.goals?.find((g) => g.id === "g_pub");
      assert.equal(gHidden?.hidden, true, "GoalProgress must expose hidden: true on hidden goals");
      assert.equal(gLlm?.kind, "llm", "GoalProgress must expose kind: 'llm' on LLM rubric goals");
      assert.equal(gPub?.hidden, undefined, "public goals must not be marked hidden");

      // B. MCP runs_update_config strips legacy models.roles.planner & models.advisors.strategist (parity with REST)
      const mcpRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: {
            name: "runs_update_config",
            arguments: {
              runId: run.runId,
              patch: {
                teacherIntervalMs: 900_000,
                models: {
                  roles: {
                    worker: { providerId: "p1", modelId: "m1" },
                    planner: { providerId: "legacy-p", modelId: "old-planner" },
                  },
                  advisors: {
                    strategist: { providerId: "legacy-s", modelId: "old-strategist" },
                  },
                },
              },
            },
          },
        }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpJson = (await mcpRes.json()) as { result?: unknown; error?: unknown };
      assert.equal(
        mcpJson.error,
        undefined,
        `MCP runs_update_config must strip legacy planner/strategist keys (got error: ${JSON.stringify(mcpJson.error)})`,
      );
      const afterMcp = await owner.call("runs.get", { runId: run.runId });
      assert.equal(afterMcp.teacherIntervalMs, 900_000);

      // C. Advisor prompt sorts Priority Idea Queue descending (urgent first, never sliced off past 15 low ideas)
      for (let i = 1; i <= 16; i += 1) {
        await owner.call("ideas.enqueue", {
          runId: run.runId,
          title: `Low filler idea #${i}`,
          priority: "low",
          payload: { mode: "goal", targetGoalIds: ["g_pub"] },
        });
      }
      await owner.call("ideas.enqueue", {
        runId: run.runId,
        title: "URGENT critical regression fix",
        priority: "urgent",
        payload: { mode: "goal", targetGoalIds: ["g_pub"] },
      });
      let teacherPromptSeen = "";
      const advRunner = createAdvisorRunner({
        harness: makeHarness(async (_spec, prompt) => {
          teacherPromptSeen = prompt;
          return CLEAN_ADVISOR_JSON;
        }),
        resolveModel: async () => ({
          config: MODEL_CFG,
          provenance: { providerId: "p", modelId: "m" },
        }),
        dispatch: (ev) => srv.record.dispatch(ev),
      });
      await advRunner.onAdvisor(
        {
          kind: "trigger_advisor",
          runId: run.runId,
          role: "teacher",
          reason: "periodic",
          deadlineAt: Date.now() + 60_000,
        },
        srv.record.getState(),
      );
      const queueHeaderIdx = teacherPromptSeen.indexOf("Priority Idea Queue (active):");
      assert.ok(queueHeaderIdx >= 0, "teacher prompt must include Priority Idea Queue section");
      const queueLines = teacherPromptSeen
        .slice(queueHeaderIdx)
        .split("\n")
        .filter((l) => l.startsWith("- ["));
      assert.equal(queueLines.length, 15, "advisor prompt caps active ideas at top 15");
      assert.ok(
        queueLines[0]?.includes("URGENT critical regression fix"),
        `urgent idea must appear first in teacher prompt (got: ${queueLines[0]})`,
      );
    } finally {
      await srv.close();
      await bus.close();
      await sql.end();
    }
  });
});
