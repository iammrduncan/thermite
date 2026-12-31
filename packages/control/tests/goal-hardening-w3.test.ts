import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import {
  createInitialState,
  type DomainEvent,
  type ResourceAllocation,
  reduce,
  WHOLE_GPU_MILLI_SHARE,
} from "@thermite/core/machine";
import { createPluginHost, type HarnessEvent, type HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  createCampaignEngine,
  createControlServer,
  createMatmulSampleBareRepo,
  createWallToolsPlugin,
  createWorktreeManager,
  registerDefaultJudge,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

function ownerAuth() {
  return {
    principalId: "owner:w3-test",
    grant: createGrantFromProfile({
      id: "grant-owner-w3",
      label: "w3-test-owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

function createQuickEditHarness(filePrefix: string): HarnessPlugin {
  let n = 0;
  return {
    id: `w3-harness-${filePrefix}`,
    name: "W3 Harness",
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
        async *runTurn(prompt): AsyncIterable<HarnessEvent> {
          if (spec.role !== "worker") {
            yield {
              type: "text_delta",
              delta: JSON.stringify({ finding: { kind: "clean", summary: "Clean." } }),
            };
            yield { type: "turn_end", stopReason: "end_turn" };
            return;
          }
          n += 1;
          const write = spec.tools.find((t) => t.name === "write_file");
          await write?.execute(
            { path: `src/w3_${filePrefix}_${n}.txt`, content: `attempt ${n}\n` },
            { callId: `w-${n}`, signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            summary: `W3 candidate ${n}`,
            prompt,
            instructions: spec.instructions,
            callIdPrefix: `w3-${n}`,
          });
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "st", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  };
}

describe("W3 (REQ-170): Dynamic Multi-Pool Judge, Patient Queue Wait, Rejudge Pools, Hill-Climb Affinity & Multi-Node Prepare", () => {
  test("scheduleRejudgeJob selects role:'judge' pool and deviceIds (never worker-only machine or mixed worker+judge devices)", () => {
    let s = createInitialState();
    const step = (ev: DomainEvent, now: number) => {
      const r = reduce(s, ev, now);
      s = r.state;
      return r;
    };
    // Enroll a worker-only machine (0 active jobs) and a judge machine with gpu-0 (worker) + gpu-1 (judge)
    step(
      {
        type: "machine.enrolled",
        machineId: "m-a-worker",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        devices: [{ id: "gpu-0", kind: "cuda", name: "GPU W", memoryBytes: 16e9 }],
      },
      1_000,
    );
    step(
      {
        type: "machine.wall_checked",
        machineId: "m-a-worker",
        passed: true,
        proofDigest: "a".repeat(64),
      },
      1_001,
    );
    step(
      {
        type: "machine.enrolled",
        machineId: "m-b-judge",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        devices: [
          { id: "gpu-0", kind: "cuda", name: "GPU W", memoryBytes: 16e9 },
          { id: "gpu-1", kind: "cuda", name: "GPU J", memoryBytes: 16e9 },
        ],
      },
      1_002,
    );
    step(
      {
        type: "machine.wall_checked",
        machineId: "m-b-judge",
        passed: true,
        proofDigest: "b".repeat(64),
      },
      1_003,
    );

    const resources: ResourceAllocation = {
      pools: [
        { poolId: "p-worker-a", role: "worker", machineId: "m-a-worker", deviceIds: ["gpu-0"] },
        { poolId: "p-worker-b", role: "worker", machineId: "m-b-judge", deviceIds: ["gpu-0"] },
        { poolId: "p-judge-b", role: "judge", machineId: "m-b-judge", deviceIds: ["gpu-1"] },
      ],
    };
    step(
      {
        type: "run.created",
        runId: "r-rej",
        campaignId: "cmp-rej",
        mode: "goal",
        devicePool: "cuda",
        config: { mode: "goal", live: false, resources, gitPolicy: { onChampion: "none" } },
      },
      1_100,
    );
    step(
      {
        type: "attempt.submitted",
        runId: "r-rej",
        laneId: "lane-1",
        attemptId: "att-1",
        commitRef: "sha-1",
        summary: "candidate",
      },
      1_200,
    );

    const r = step(
      {
        type: "attempt.rejudge_requested",
        runId: "r-rej",
        attemptId: "att-1",
        reason: "verify",
        actor: { principalId: "owner:1", principalKind: "owner_session" },
      },
      1_300,
    );
    const disp = r.effects.find((ef) => ef.kind === "dispatch_job");
    assert.ok(disp && disp.kind === "dispatch_job", "expected dispatch_job effect");
    assert.equal(
      disp.machineId,
      "m-b-judge",
      "rejudge MUST select judge pool machine, never alphabetically earlier worker-only machine",
    );
    assert.deepEqual(
      disp.job.deviceIds,
      ["gpu-1"],
      "rejudge MUST isolate judge pool deviceIds, never mixing worker gpu-0",
    );
    assert.equal(disp.job.resourceLease?.poolId, "p-judge-b");
  });

  test("2-node judge pools AND single-node 2-GPU judge pools dispatch concurrent Judge jobs across both pools; patient queue wait does NOT abort on timeoutMs", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w3-pools-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const pluginHost = createPluginHost({
      thermiteVersion: "1.0.0",
      callAction: async () => {
        throw new Error("unused");
      },
    });
    await registerDefaultJudge(pluginHost, {
      aaBlocks: [
        { a1: [10, 10.1], a2: [10.05, 9.95] },
        { a1: [10.02, 9.98], a2: [10.01, 9.99] },
        { a1: [9.97, 10.03], a2: [10.0, 10.02] },
      ],
    });
    const reposDir = path.join(tmp, "repos");
    const wtRoot = path.join(tmp, "wt");
    const snapshotDir = path.join(tmp, "snap");
    const scratchRoot = path.join(tmp, "scratch");
    await fs.mkdir(snapshotDir, { recursive: true });
    await fs.mkdir(scratchRoot, { recursive: true });
    const srv = await createControlServer({
      sql,
      bus,
      pluginHost,
      port: 0,
      noAuthLoopback: true,
      reposDir,
    });
    const worktrees = createWorktreeManager({ mirrorsDir: reposDir, worktreesDir: wtRoot });
    const record = srv.record;
    try {
      const bare = await createMatmulSampleBareRepo(path.join(tmp, "origin"), "repo-w3");
      await worktrees.ensureBareMirror("repo-w3", bare.bareRepoPath);
      const headSha = await worktrees.resolveCommitSha("repo-w3", "HEAD");
      assert.ok(headSha);

      // Enroll 2 GPU machines: m-j1 (gpu-0, gpu-1) and m-j2 (gpu-0)
      for (const [mid, devs] of [
        [
          "m-j1",
          [
            { id: "gpu-0", kind: "cuda" as const, name: "GPU 0", memoryBytes: 16e9 },
            { id: "gpu-1", kind: "cuda" as const, name: "GPU 1", memoryBytes: 16e9 },
          ],
        ],
        ["m-j2", [{ id: "gpu-0", kind: "cuda" as const, name: "GPU 0", memoryBytes: 16e9 }]],
      ] as const) {
        await record.dispatch({
          type: "machine.enrolled",
          machineId: mid,
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [...devs],
        });
        await record.dispatch({
          type: "machine.wall_checked",
          machineId: mid,
          passed: true,
          proofDigest: "c".repeat(64),
        });
        await record.dispatch({
          type: "machine.heartbeat",
          machineId: mid,
          devices: devs.map((d) => ({ id: d.id, drained: true })),
          activeJobs: [],
        });
      }

      // Case 1: 2-node judge pools (m-j1:gpu-0 + m-j2:gpu-0, judgeConcurrency: 2)
      const run2Node = "run-w3-2node";
      await record.dispatch({
        type: "run.created",
        runId: run2Node,
        campaignId: "cmp-w3-2node",
        mode: "goal",
        devicePool: "cuda",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          parallelism: { workerLanes: 2, judgeConcurrency: 2 },
          resources: {
            pools: [
              { poolId: "j-a", role: "judge", machineId: "m-j1", deviceIds: ["gpu-0"] },
              { poolId: "j-b", role: "judge", machineId: "m-j2", deviceIds: ["gpu-0"] },
            ],
          },
        },
      });

      const active2Node: Array<{
        jobId: string;
        machineId: string;
        deviceIds: readonly string[];
        poolId?: string;
        release: () => void;
      }> = [];
      let bothDispatchedResolve!: () => void;
      const bothDispatched = new Promise<void>((r) => {
        bothDispatchedResolve = r;
      });

      const engine2Node = createCampaignEngine({
        record,
        pluginHost,
        harness: createQuickEditHarness("2node"),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        resolveJudgeCandidates: () => [
          {
            machineId: "m-j1",
            deviceIds: ["gpu-0"],
            poolId: "j-a",
            resourceLease: {
              poolId: "j-a",
              deviceIds: ["gpu-0"],
              gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
              exclusive: true,
            },
          },
          {
            machineId: "m-j2",
            deviceIds: ["gpu-0"],
            poolId: "j-b",
            resourceLease: {
              poolId: "j-b",
              deviceIds: ["gpu-0"],
              gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
              exclusive: true,
            },
          },
        ],
        runJob: async (job, ctx) => {
          if (ctx.executionRole === "worker_preview") {
            return {
              outcome: "ok",
              passed: true,
              stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
            };
          }
          const mId = record.getState().jobs[job.jobId]?.machineId ?? "unknown";
          await new Promise<void>((resolve) => {
            active2Node.push({
              jobId: job.jobId,
              machineId: mId,
              deviceIds: [...job.deviceIds],
              poolId: job.resourceLease?.poolId,
              release: resolve,
            });
            if (active2Node.length >= 2) bothDispatchedResolve();
          });
          return {
            outcome: "ok",
            passed: true,
            stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
          };
        },
        modelConfig: () => ({
          config: {
            model: { id: "m", contextWindow: 16_384, maxOutputTokens: 512 },
            provider: {
              id: "p",
              authKind: "api_key" as const,
              apiShape: "openai_chat" as const,
              baseUrl: "http://127.0.0.1:9",
            },
            credentials: async () => ({ apiKey: ["mock", "key", "w3"].join("-") }),
          },
          provenance: { providerId: "p", modelId: "m" },
        }),
      });

      // Both lanes pass machineId: "m-j1" as static fallback; dynamic allocator MUST spread to m-j1 + m-j2!
      const pA = engine2Node.runGoalAttempt({
        runId: run2Node,
        attemptId: "att-2n-1",
        laneId: "lane-1",
        repoId: "repo-w3",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-j1",
        deviceIds: ["gpu-0"],
        snapshotDir,
        goals: [
          { id: "g1", run: "true" },
          { id: "g2", run: "false" },
        ],
        targetGoalIds: ["g1"],
        instructions: "work",
        prompt: "work",
      });
      const pB = engine2Node.runGoalAttempt({
        runId: run2Node,
        attemptId: "att-2n-2",
        laneId: "lane-2",
        repoId: "repo-w3",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-j1",
        deviceIds: ["gpu-0"],
        snapshotDir,
        goals: [
          { id: "g1", run: "true" },
          { id: "g2", run: "false" },
        ],
        targetGoalIds: ["g1"],
        instructions: "work",
        prompt: "work",
      });

      await Promise.race([
        bothDispatched,
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error("2-node concurrent dispatch timed out")), 4_000),
        ),
      ]);
      const machinesSeen = new Set(active2Node.map((a) => a.machineId));
      const poolsSeen = new Set(active2Node.map((a) => a.poolId));
      assert.deepEqual(
        [...machinesSeen].sort(),
        ["m-j1", "m-j2"],
        "2 concurrent Judge jobs MUST execute across both judge nodes simultaneously",
      );
      assert.deepEqual([...poolsSeen].sort(), ["j-a", "j-b"]);
      for (const a of active2Node) a.release();
      const [resA, resB] = await Promise.all([pA, pB]);
      assert.equal(resA.verdict?.outcome, "fail");
      assert.equal(resB.verdict?.outcome, "fail");

      // Case 2: Single-node 2-GPU judge pools (m-j1:gpu-0 + m-j1:gpu-1, judgeConcurrency: 2)
      const run2Gpu = "run-w3-2gpu";
      await record.dispatch({
        type: "run.created",
        runId: run2Gpu,
        campaignId: "cmp-w3-2gpu",
        mode: "goal",
        devicePool: "cuda",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          parallelism: { workerLanes: 2, judgeConcurrency: 2 },
          resources: {
            pools: [
              { poolId: "gpu-p0", role: "judge", machineId: "m-j1", deviceIds: ["gpu-0"] },
              { poolId: "gpu-p1", role: "judge", machineId: "m-j1", deviceIds: ["gpu-1"] },
            ],
          },
        },
      });
      const active2Gpu: Array<{
        deviceIds: readonly string[];
        poolId?: string;
        release: () => void;
      }> = [];
      let bothGpuResolve!: () => void;
      const bothGpu = new Promise<void>((r) => {
        bothGpuResolve = r;
      });
      const engine2Gpu = createCampaignEngine({
        record,
        pluginHost,
        harness: createQuickEditHarness("2gpu"),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        resolveJudgeCandidates: () => [
          {
            machineId: "m-j1",
            deviceIds: ["gpu-0"],
            poolId: "gpu-p0",
            resourceLease: {
              poolId: "gpu-p0",
              deviceIds: ["gpu-0"],
              gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
              exclusive: true,
            },
          },
          {
            machineId: "m-j1",
            deviceIds: ["gpu-1"],
            poolId: "gpu-p1",
            resourceLease: {
              poolId: "gpu-p1",
              deviceIds: ["gpu-1"],
              gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
              exclusive: true,
            },
          },
        ],
        runJob: async (job, ctx) => {
          if (ctx.executionRole === "worker_preview") {
            return {
              outcome: "ok",
              passed: true,
              stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
            };
          }
          await new Promise<void>((resolve) => {
            active2Gpu.push({
              deviceIds: [...job.deviceIds],
              poolId: job.resourceLease?.poolId,
              release: resolve,
            });
            if (active2Gpu.length >= 2) bothGpuResolve();
          });
          return {
            outcome: "ok",
            passed: true,
            stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
          };
        },
        modelConfig: () => ({
          config: {
            model: { id: "m", contextWindow: 16_384, maxOutputTokens: 512 },
            provider: {
              id: "p",
              authKind: "api_key" as const,
              apiShape: "openai_chat" as const,
              baseUrl: "http://127.0.0.1:9",
            },
            credentials: async () => ({ apiKey: ["mock", "key", "w3"].join("-") }),
          },
          provenance: { providerId: "p", modelId: "m" },
        }),
      });
      const gA = engine2Gpu.runGoalAttempt({
        runId: run2Gpu,
        attemptId: "att-2g-1",
        laneId: "lane-1",
        repoId: "repo-w3",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-j1",
        deviceIds: ["gpu-0"],
        snapshotDir,
        goals: [
          { id: "g1", run: "true" },
          { id: "g2", run: "false" },
        ],
        targetGoalIds: ["g1"],
        instructions: "work",
        prompt: "work",
      });
      const gB = engine2Gpu.runGoalAttempt({
        runId: run2Gpu,
        attemptId: "att-2g-2",
        laneId: "lane-2",
        repoId: "repo-w3",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-j1",
        deviceIds: ["gpu-0"],
        snapshotDir,
        goals: [
          { id: "g1", run: "true" },
          { id: "g2", run: "false" },
        ],
        targetGoalIds: ["g1"],
        instructions: "work",
        prompt: "work",
      });
      await Promise.race([
        bothGpu,
        new Promise((_, rej) =>
          setTimeout(
            () => rej(new Error("2-GPU single-node concurrent dispatch timed out")),
            4_000,
          ),
        ),
      ]);
      assert.deepEqual(
        active2Gpu.map((a) => a.deviceIds[0]).sort(),
        ["gpu-0", "gpu-1"],
        "single-node 2-GPU judge pools MUST run concurrently on disjoint GPUs",
      );
      for (const a of active2Gpu) a.release();
      await Promise.all([gA, gB]);

      // Case 3: Patient queue waiting > timeoutMs (job 2 waits 350ms > timeoutMs=200ms behind healthy job 1, does NOT abort!)
      const runQueue = "run-w3-queue";
      await record.dispatch({
        type: "run.created",
        runId: runQueue,
        campaignId: "cmp-w3-queue",
        mode: "goal",
        devicePool: "cuda",
        config: {
          mode: "goal",
          live: false,
          gitPolicy: { onChampion: "none" },
          parallelism: { workerLanes: 2, judgeConcurrency: 1 },
        },
      });
      const dispatchTimes: Array<{ jobId: string; dispatchedAt: number; deadlineAt: number }> = [];
      const engineQueue = createCampaignEngine({
        record,
        pluginHost,
        harness: createQuickEditHarness("queue"),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        runJob: async (job, ctx) => {
          if (ctx.executionRole === "worker_preview") {
            return {
              outcome: "ok",
              passed: true,
              stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
            };
          }
          dispatchTimes.push({
            jobId: job.jobId,
            dispatchedAt: Date.now(),
            deadlineAt: job.deadlineAt,
          });
          await new Promise((r) => setTimeout(r, 350));
          return {
            outcome: "ok",
            passed: true,
            stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
          };
        },
        modelConfig: () => ({
          config: {
            model: { id: "m", contextWindow: 16_384, maxOutputTokens: 512 },
            provider: {
              id: "p",
              authKind: "api_key" as const,
              apiShape: "openai_chat" as const,
              baseUrl: "http://127.0.0.1:9",
            },
            credentials: async () => ({ apiKey: ["mock", "key", "w3"].join("-") }),
          },
          provenance: { providerId: "p", modelId: "m" },
        }),
      });
      const q1 = engineQueue.runGoalAttempt({
        runId: runQueue,
        attemptId: "att-q-1",
        laneId: "lane-1",
        repoId: "repo-w3",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-j2",
        deviceIds: ["gpu-0"],
        resourceLease: {
          deviceIds: ["gpu-0"],
          gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
        timeoutMs: 200,
        snapshotDir,
        goals: [
          { id: "g1", run: "true" },
          { id: "g2", run: "false" },
        ],
        targetGoalIds: ["g1"],
        instructions: "work",
        prompt: "work",
      });
      const q2 = engineQueue.runGoalAttempt({
        runId: runQueue,
        attemptId: "att-q-2",
        laneId: "lane-2",
        repoId: "repo-w3",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-j2",
        deviceIds: ["gpu-0"],
        resourceLease: {
          deviceIds: ["gpu-0"],
          gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
          exclusive: true,
        },
        timeoutMs: 200,
        snapshotDir,
        goals: [
          { id: "g1", run: "true" },
          { id: "g2", run: "false" },
        ],
        targetGoalIds: ["g1"],
        instructions: "work",
        prompt: "work",
      });
      const [rq1, rq2] = await Promise.all([q1, q2]);
      assert.equal(rq1.verdict?.outcome, "fail");
      assert.equal(
        rq2.verdict?.outcome,
        "fail",
        "queued Judge waiting > timeoutMs behind a healthy active Judge MUST NOT abort with timeout",
      );
      assert.equal(dispatchTimes.length, 2);
      // Second job's deadlineAt must start AFTER it actually acquired the slot!
      assert.ok(
        dispatchTimes[1]!.deadlineAt >= dispatchTimes[1]!.dispatchedAt + 150,
        "deadlineAt must start when job.dispatched succeeds, not when queue wait started",
      );

      // Case 4: Hill-Climb AB/BA legs MUST stay on ONE machine even when 2 judge machines exist
      const runHc = "run-w3-hc";
      await record.dispatch({
        type: "run.created",
        runId: runHc,
        campaignId: "cmp-w3-hc",
        mode: "hill_climb",
        devicePool: "cuda",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          parallelism: { workerLanes: 1, judgeConcurrency: 2 },
        },
      });
      await record.dispatch({
        type: "idea.enqueued",
        runId: runHc,
        ideaId: "idea-hc-1",
        title: "HC opt",
        priority: "high",
        payload: { mode: "hill_climb", hypothesis: "faster" },
        provenance: { producerKind: "owner", producerId: "owner:1" },
      });
      await record.dispatch({
        type: "idea.claimed",
        runId: runHc,
        laneId: "lane-1",
        ideaId: "idea-hc-1",
      });
      const hcClaimToken = record.getState().ideas["idea-hc-1"]?.claimToken;
      const hcLegMachines: string[] = [];
      let resolveToggle = 0;
      const engineHc = createCampaignEngine({
        record,
        pluginHost,
        harness: createQuickEditHarness("hc"),
        wall: createWallToolsPlugin(),
        worktrees,
        scratchRoot,
        resolveJudgeCandidates: () => {
          // Alternate candidate order on every call to prove measureInterleaved pins ONE machine across all AB/BA legs!
          resolveToggle += 1;
          const a = {
            machineId: "m-j1",
            deviceIds: ["gpu-0"],
            resourceLease: {
              deviceIds: ["gpu-0"],
              gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
              exclusive: true,
            },
          };
          const b = {
            machineId: "m-j2",
            deviceIds: ["gpu-0"],
            resourceLease: {
              deviceIds: ["gpu-0"],
              gpuMilliShare: WHOLE_GPU_MILLI_SHARE,
              exclusive: true,
            },
          };
          return resolveToggle % 2 === 1 ? [a, b] : [b, a];
        },
        runJob: async (job, ctx) => {
          if (ctx.executionRole === "worker_preview") {
            return { outcome: "ok", passed: true, metrics: { primary: 5.0 } };
          }
          const mid = record.getState().jobs[job.jobId]?.machineId ?? "unknown";
          hcLegMachines.push(mid);
          return {
            outcome: "ok",
            passed: true,
            metrics: { primary: ctx.role === "baseline" ? 10.0 : 5.0 },
          };
        },
        modelConfig: () => ({
          config: {
            model: { id: "m", contextWindow: 16_384, maxOutputTokens: 512 },
            provider: {
              id: "p",
              authKind: "api_key" as const,
              apiShape: "openai_chat" as const,
              baseUrl: "http://127.0.0.1:9",
            },
            credentials: async () => ({ apiKey: ["mock", "key", "w3"].join("-") }),
          },
          provenance: { providerId: "p", modelId: "m" },
        }),
      });
      const hcRes = await engineHc.runHillClimbAttempt({
        runId: runHc,
        attemptId: "att-hc-1",
        laneId: "lane-1",
        repoId: "repo-w3",
        baseRef: headSha,
        editablePaths: ["src/**"],
        machineId: "m-j1",
        deviceIds: ["gpu-0"],
        snapshotDir,
        blocks: 2,
        direction: "min",
        ideaId: "idea-hc-1",
        ...(hcClaimToken !== undefined ? { ideaClaimToken: hcClaimToken } : {}),
        instructions: "work",
        prompt: "Assigned Idea [idea-hc-1]: optimize kernel",
      });
      assert.ok(hcRes.verdict, "Hill-Climb attempt must produce verdict");
      assert.equal(hcLegMachines.length, 4, "2 AB/BA blocks = 4 legs");
      assert.equal(
        new Set(hcLegMachines).size,
        1,
        `All AB/BA legs in one Hill-Climb evaluation MUST stay on one machine, got: ${hcLegMachines.join(",")}`,
      );

      // Case 5: rejudgeAttempt with judgeConcurrency: 1 MUST NOT deadlock on its own rejudge:* placeholder!
      await record.dispatch({
        type: "run.config_updated",
        runId: runHc,
        patch: {
          parallelism: { workerLanes: 1, judgeConcurrency: 1 },
        },
        actor: { principalId: "owner:1", principalKind: "owner_session" },
      });
      const rejRes = await engineHc.rejudgeAttempt({
        runId: runHc,
        attemptId: "att-hc-1",
        reason: "verify-no-self-block",
        snapshotDir,
        blocks: 2,
        direction: "min",
        timeoutMs: 300,
      });
      assert.ok(rejRes.verdict, "rejudgeAttempt must complete without self-blocking on rejudge:*");
    } finally {
      await srv.close();
      await bus.close();
      await sql.end();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("multi-node unpinned prepare_runtime prepares ALL eligible machines", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w3-prep-"));
    const extRepoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w3-repo-"));
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      harness: createQuickEditHarness("prep"),
      maxAttemptsPerRun: 1,
      trialPollMs: 15,
      connectRetries: 1,
      retryDelayMs: 10,
    });
    const runnerStop = new AbortController();
    const runnerLoops: Promise<void>[] = [];
    const preparedMachines = new Set<string>();
    try {
      const auth = ownerAuth();
      await rt.server.providerStore?.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });
      const mids: string[] = [];
      for (const label of ["prep-node-1", "prep-node-2"]) {
        const { token } = await rt.server.door.execute(
          "machines.token_create",
          { label, ttlSeconds: 300 },
          auth,
        );
        const enrolled = await rt.server.door.execute(
          "machines.enroll",
          {
            token,
            publicKey: createUser().getPublicKey(),
            name: label,
            wallPlugin: "wall-container",
            wallVersion: "1.0.0",
            devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
          },
          auth,
        );
        mids.push(enrolled.machineId);
        await rt.server.record.dispatch({
          type: "machine.wall_checked",
          machineId: enrolled.machineId,
          passed: true,
          proofDigest: "d".repeat(64),
        });
        await rt.server.record.dispatch({
          type: "machine.heartbeat",
          machineId: enrolled.machineId,
          devices: [{ id: "cpu-0", drained: true }],
          activeJobs: [],
        });
        const port = bus.createRunnerPort(enrolled.machineId);
        runnerLoops.push(
          (async () => {
            while (!runnerStop.signal.aborted) {
              const pulled = await port.pullJob(30);
              if (!pulled) continue;
              const { job } = pulled;
              if (job.env?.THERMITE_JOB_ROLE === "prepare_runtime") {
                preparedMachines.add(enrolled.machineId);
              }
              await port.publishJobResult({
                jobId: job.jobId,
                runId: job.runId,
                machineId: enrolled.machineId,
                outcome: "ok",
                stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
                artifactsDigest: `sha256:art-${job.jobId}`,
                exitCode: 0,
              });
              await pulled.ack();
            }
          })(),
        );
      }

      const { bareRepoPath: repoPath } = await createMatmulSampleBareRepo(
        extRepoRoot,
        "matmul-cpu",
      );
      const yaml = [
        "name: w3-unpinned-prep",
        "mode: goal",
        `repo: "${repoPath}"`,
        "editable_paths: ['src/**']",
        "device: cpu",
        "runtime:",
        '  image: "alpine:3.20"',
        "goals:",
        '  - { id: g1, run: "true" }',
        "git: { onChampion: none }",
      ].join("\n");
      const cmp = await rt.server.door.execute("campaigns.create", { name: "w3-prep", yaml }, auth);
      const started = await rt.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, live: false },
        auth,
      );

      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        if (preparedMachines.size >= 2) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.deepEqual(
        [...preparedMachines].sort(),
        [...mids].sort(),
        "unpinned multi-node prepare_runtime MUST prepare ALL eligible machines",
      );
      await rt.server.door.execute("runs.pause", { runId: started.runId }, auth);
    } finally {
      runnerStop.abort();
      await Promise.all(runnerLoops.map((p) => p.catch(() => undefined)));
      await rt.close();
      await bus.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
      await fs.rm(extRepoRoot, { recursive: true, force: true });
    }
  });
});
