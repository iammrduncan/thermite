import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import type { HarnessEvent, HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import { bootControlRuntime, createMatmulSampleBareRepo } from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

function ownerAuth() {
  return {
    principalId: "owner:w5-test",
    grant: createGrantFromProfile({
      id: "grant-owner-w5",
      label: "w5-test-owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function createW5Harness(onReviewer?: () => void): HarnessPlugin {
  let n = 0;
  return {
    id: "w5-harness",
    name: "W5 Harness",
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
            if (spec.role === "reviewer") onReviewer?.();
            yield {
              type: "text_delta",
              delta: JSON.stringify({
                finding: { kind: "clean", summary: `Clean ${spec.role}.` },
                directives: [],
              }),
            };
            yield { type: "turn_end", stopReason: "end_turn" };
            return;
          }
          n += 1;
          const write = spec.tools.find((t) => t.name === "write_file");
          await write?.execute(
            { path: `src/w5_${n}.txt`, content: `fix ${n}\n` },
            { callId: `w5-w-${n}`, signal: new AbortController().signal },
          );
          await submitWorkerTools(spec.tools, {
            summary: `W5 candidate ${n}`,
            prompt,
            instructions: spec.instructions,
            callIdPrefix: `w5-sub-${n}`,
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

describe("W5 (REQ-172): Durable Control-Restart Job Re-Attachment", () => {
  test("Control restarts mid-goal_judge: does NOT cancel active runner job, re-attaches on result, runs Reviewer + Clean-Room + promotes cleanly", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w5-judge-"));
    const sql = await createTestPgSql();
    const bus1 = createTestBus();
    const bus2 = createTestBus();
    let rt1: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
    let rt2: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
    const runnerStop1 = new AbortController();
    const runnerStop2 = new AbortController();
    let loop1: Promise<void> | null = null;
    let loop2: Promise<void> | null = null;

    try {
      const auth = ownerAuth();
      rt1 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus1,
        port: 0,
        noAuthLoopback: true,
        harness: createW5Harness(),
        trialPollMs: 15,
        bootGraceMs: 2_000,
        connectRetries: 1,
        retryDelayMs: 10,
      });
      await rt1.server.providerStore?.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });
      const { token } = await rt1.server.door.execute(
        "machines.token_create",
        { label: "w5-node", ttlSeconds: 300 },
        auth,
      );
      const enrolled = await rt1.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "w5-node",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
        },
        auth,
      );
      const mid = enrolled.machineId;
      await rt1.server.record.dispatch({
        type: "machine.wall_checked",
        machineId: mid,
        passed: true,
        proofDigest: "f".repeat(64),
      });
      await rt1.server.record.dispatch({
        type: "machine.heartbeat",
        machineId: mid,
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });

      const port1 = bus1.createRunnerPort(mid);
      let heldJudgeJob: { jobId: string; runId: string; attemptId?: string } | null = null;

      // Runner #1 completes baseline & worker_preview immediately, then HOLDS the first official judge job!
      loop1 = (async () => {
        while (!runnerStop1.signal.aborted) {
          const pulled = await port1.pullJob(25);
          if (!pulled) continue;
          const { job } = pulled;
          if (job.laneId === "epoch-baseline") {
            await port1.publishJobResult({
              jobId: job.jobId,
              runId: job.runId,
              machineId: mid,
              outcome: "ok",
              stepResults: [{ id: "g1", kind: "goal", outcome: "invalid", exitCode: 1 }],
              artifactsDigest: `sha256:base-${job.jobId}`,
              exitCode: 0,
            });
            await pulled.ack();
          } else if (job.kind === "worker_preview" || job.executionRole === "worker_preview") {
            await port1.publishJobResult({
              jobId: job.jobId,
              runId: job.runId,
              machineId: mid,
              outcome: "ok",
              stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
              artifactsDigest: `sha256:prev-${job.jobId}`,
              exitCode: 0,
            });
            await pulled.ack();
          } else {
            // Hold official incremental Judge job running across Control restart!
            heldJudgeJob = { jobId: job.jobId, runId: job.runId, attemptId: job.attemptId };
            await pulled.ack();
          }
        }
      })();

      const extRepoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w5-repo-"));
      const { bareRepoPath: repoPath } = await createMatmulSampleBareRepo(
        extRepoRoot,
        "matmul-cpu",
      );
      const yaml = [
        "name: w5-restart-goal",
        "mode: goal",
        `repo: "${repoPath}"`,
        "editable_paths: ['src/**']",
        "device: cpu",
        "judge:",
        "  hidden:",
        "    hidden_feedback: category",
        "    mounts:",
        "      - artifact: hidden-fixture-set",
        "        target: /data/hidden-fixtures",
        "goals:",
        '  - { id: g1, run: "true", review: true }',
        '  - { id: h1, run: "true", hidden: true }',
        "git: { onChampion: none }",
      ].join("\n");
      const cmp = await rt1.server.door.execute(
        "campaigns.create",
        { name: "w5-goal", yaml },
        auth,
      );
      const started = await rt1.server.door.execute(
        "runs.start",
        { campaignId: cmp.campaignId, live: false },
        auth,
      );
      const runId = started.runId;

      await waitFor(() => heldJudgeJob !== null);
      const activeJob = heldJudgeJob!;
      assert.ok(activeJob.attemptId, "Judge job must reference submitted attempt");

      // Simulate Control restart while the runner keeps executing activeJob!
      runnerStop1.abort();
      await loop1.catch(() => undefined);
      await rt1.close();
      rt1 = null;

      let reviewerRunsAfterRestart = 0;
      rt2 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus2,
        port: 0,
        noAuthLoopback: true,
        harness: createW5Harness(() => {
          reviewerRunsAfterRestart += 1;
        }),
        trialPollMs: 15,
        bootGraceMs: 2_000,
        connectRetries: 1,
        retryDelayMs: 10,
      });

      // Boot state MUST keep the submitted attempt intact (not aborted!)
      assert.equal(
        rt2.server.record.getState().attempts[activeJob.attemptId!]?.status,
        "submitted",
        "submitted attempt with active reattachable job must NOT be aborted on boot",
      );

      // Runner reconnects on bus2 and sends heartbeat reporting activeJob STILL running + a stale preview:* orphan!
      const port2 = bus2.createRunnerPort(mid);
      let cleanRoomDispatched = false;
      let cleanRoomPayload: Record<string, unknown> | null = null;
      loop2 = (async () => {
        while (!runnerStop2.signal.aborted) {
          const pulled = await port2.pullJob(25);
          if (!pulled) continue;
          const { job } = pulled;
          if (job.cleanRoom === true || job.executionRole === "clean_room") {
            cleanRoomDispatched = true;
            cleanRoomPayload = job as unknown as Record<string, unknown>;
          }
          await port2.publishJobResult({
            jobId: job.jobId,
            runId: job.runId,
            machineId: mid,
            outcome: "ok",
            stepResults: [
              { id: "g1", kind: "goal", outcome: "ok", exitCode: 0 },
              { id: "h1", kind: "goal", outcome: "ok", exitCode: 0 },
            ],
            artifactsDigest: `sha256:cr-${job.jobId}`,
            exitCode: 0,
          });
          await pulled.ack();
        }
      })();

      await port2.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: false }],
        activeJobs: [activeJob.jobId, `preview:${runId}:stale-orphan`],
      });
      await new Promise((r) => setTimeout(r, 150));

      // Control #2 MUST NOT send cancelJob("control_restarted") for activeJob!
      const badCancels = bus2.cancels.filter((c) => c.jobId === activeJob.jobId);
      assert.equal(
        badCancels.length,
        0,
        `Control #2 MUST NOT cancel reattachable active Judge job, got: ${JSON.stringify(badCancels)}`,
      );
      // Stale preview:* job MUST still be cancelled!
      const previewCancels = bus2.cancels.filter(
        (c) => c.jobId === `preview:${runId}:stale-orphan`,
      );
      assert.ok(previewCancels.length >= 1, "orphaned preview:* job must still be cancelled");

      // Runner finishes the pre-restart incremental Judge job and publishes its result!
      await port2.publishJobResult({
        jobId: activeJob.jobId,
        runId,
        machineId: mid,
        outcome: "ok",
        stepResults: [{ id: "g1", kind: "goal", outcome: "ok", exitCode: 0 }],
        artifactsDigest: `sha256:reattach-${activeJob.jobId}`,
        exitCode: 0,
      });
      await port2.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });

      // Control #2 MUST resume continuation -> Reviewer -> Clean-Room -> judgeAndPromote -> completed!
      await waitFor(
        () => rt2!.server.record.getState().runs[runId]?.status === "completed",
        10_000,
      );
      const finalState = rt2.server.record.getState();
      assert.equal(finalState.runs[runId]?.championAttemptId, activeJob.attemptId);
      assert.equal(finalState.attempts[activeJob.attemptId!]?.status, "promoted");
      assert.equal(reviewerRunsAfterRestart, 1, "re-attached goal_judge must run Reviewer");
      assert.equal(cleanRoomDispatched, true, "re-attached goal_judge must run Clean-Room");
      assert.ok(cleanRoomPayload, "re-attached clean-room payload must be captured");
      const crp = cleanRoomPayload as {
        limits?: { memoryMb?: number };
        hiddenMounts?: unknown;
        runtime?: { hiddenArtifactMounts?: Array<{ artifact?: string; target?: string }> };
        resourceLease?: unknown;
        artifactUploadUrl?: string;
      };
      assert.ok((crp.limits?.memoryMb ?? 0) > 0, "re-attached clean-room job must include limits");
      assert.ok(crp.resourceLease, "re-attached clean-room job must include resourceLease");
      assert.ok(crp.artifactUploadUrl, "re-attached clean-room job must include artifactUploadUrl");
      assert.equal(
        crp.hiddenMounts,
        undefined,
        "re-attached clean-room job must NEVER emit raw host bind hiddenMounts (REQ-197 B2)",
      );
      assert.deepEqual(crp.runtime?.hiddenArtifactMounts, [
        { artifact: "hidden-fixture-set", target: "/data/hidden-fixtures" },
      ]);
      await fs.rm(extRepoRoot, { recursive: true, force: true });
    } finally {
      runnerStop1.abort();
      runnerStop2.abort();
      await loop1?.catch(() => undefined);
      await loop2?.catch(() => undefined);
      if (rt1) await rt1.close();
      if (rt2) await rt2.close();
      await bus1.close();
      await bus2.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("Control restarts mid-goal_clean_room AND crashed/absent runner job still cleans up cleanly after boot grace", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w5-cr-"));
    const extRepoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w5-cr-repo-"));
    const sql = await createTestPgSql();
    const bus1 = createTestBus();
    const bus2 = createTestBus();
    let rt1: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
    let rt2: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;

    try {
      const auth = ownerAuth();
      rt1 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus1,
        port: 0,
        noAuthLoopback: true,
        autoResumeRuns: false,
        connectRetries: 1,
        retryDelayMs: 10,
      });
      await rt1.server.providerStore?.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });
      const { token } = await rt1.server.door.execute(
        "machines.token_create",
        { label: "w5-cr-node", ttlSeconds: 300 },
        auth,
      );
      const enrolled = await rt1.server.door.execute(
        "machines.enroll",
        {
          token,
          publicKey: createUser().getPublicKey(),
          name: "w5-cr-node",
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", capabilities: ["cpu"] }],
        },
        auth,
      );
      const mid = enrolled.machineId;
      await rt1.server.record.dispatch({
        type: "machine.wall_checked",
        machineId: mid,
        passed: true,
        proofDigest: "a".repeat(64),
      });
      await rt1.server.record.dispatch({
        type: "machine.heartbeat",
        machineId: mid,
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });

      const { bareRepoPath: repoPath } = await createMatmulSampleBareRepo(
        extRepoRoot,
        "matmul-cpu",
      );
      const yaml = [
        "name: w5-cr-goal",
        "mode: goal",
        `repo: "${repoPath}"`,
        "editable_paths: ['src/**']",
        "device: cpu",
        "goals:",
        '  - { id: g1, run: "true", review: true }',
        '  - { id: h1, run: "true", hidden: true }',
        "git: { onChampion: none }",
      ].join("\n");
      const cmp = await rt1.server.door.execute("campaigns.create", { name: "w5-cr", yaml }, auth);
      const runId = "run-w5-cr-clean";
      await rt1.server.record.dispatch({
        type: "run.created",
        runId,
        campaignId: cmp.campaignId,
        mode: "goal",
        campaignYaml: yaml,
        devicePool: "cpu",
        config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      });

      // Seed 2 in-flight jobs before Control #1 closes:
      // 1. job-cr-alive: goal_clean_room with reviewStatus:"passed" (runner reports active and completes it)
      // 2. job-cr-gone: goal_judge whose runner died / dropped it (absent from runner heartbeat -> must abort cleanly!)
      await rt1.server.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-1",
        attemptId: "att-cr-alive",
        commitRef: "HEAD",
        summary: "clean room candidate",
        judgeEpoch: 1,
      });
      await rt1.server.record.dispatch({
        type: "job.dispatched",
        jobId: "job:cr-alive",
        runId,
        attemptId: "att-cr-alive",
        laneId: "lane-1",
        machineId: mid,
        deviceIds: ["cpu-0"],
        kind: "experiment",
        executionRole: "clean_room",
        cleanRoom: true,
        deadlineAt: Date.now() + 60_000,
        evalContinuation: {
          stage: "goal_clean_room",
          attemptId: "att-cr-alive",
          laneId: "lane-1",
          commitRef: "HEAD",
          judgeEpoch: 1,
          reviewStatus: "passed",
          reviewFindingSummary: "Looks great.",
        },
      });
      await rt1.server.record.dispatch({
        type: "attempt.submitted",
        runId,
        laneId: "lane-2",
        attemptId: "att-cr-gone",
        commitRef: "HEAD",
        summary: "dropped job candidate",
        judgeEpoch: 1,
      });
      await rt1.server.record.dispatch({
        type: "job.dispatched",
        jobId: "job:cr-gone",
        runId,
        attemptId: "att-cr-gone",
        laneId: "lane-2",
        machineId: mid,
        deviceIds: ["cpu-0"],
        kind: "experiment",
        executionRole: "judge",
        deadlineAt: Date.now() + 60_000,
        evalContinuation: {
          stage: "goal_judge",
          attemptId: "att-cr-gone",
          laneId: "lane-2",
          commitRef: "HEAD",
          judgeEpoch: 1,
          selectedGoalIds: ["g1"],
        },
      });

      await rt1.close();
      rt1 = null;

      let reviewerCalled = 0;
      rt2 = await bootControlRuntime({
        dataDir,
        sql,
        bus: bus2,
        port: 0,
        noAuthLoopback: true,
        autoResumeRuns: false,
        harness: createW5Harness(() => {
          reviewerCalled += 1;
        }),
        bootGraceMs: 500,
        connectRetries: 1,
        retryDelayMs: 10,
      });
      await rt2.server.providerStore?.connectProvider({
        kind: "ollama",
        name: "Local Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "llama3.1" },
      });

      const port2 = bus2.createRunnerPort(mid);
      // Runner reports ONLY job:cr-alive active; job:cr-gone is absent!
      await port2.publishHeartbeat({
        devices: [{ id: "cpu-0", drained: false }],
        activeJobs: ["job:cr-alive"],
      });

      // job:cr-gone MUST finish as cancelled & abort att-cr-gone cleanly!
      await waitFor(
        () =>
          rt2!.server.record.getState().jobs["job:cr-gone"]?.status === "finished" &&
          rt2!.server.record.getState().attempts["att-cr-gone"]?.status === "aborted",
      );
      assert.equal(
        bus2.cancels.filter((c) => c.jobId === "job:cr-alive").length,
        0,
        `active goal_clean_room job must NOT be cancelled; cancels=${JSON.stringify(bus2.cancels)} runStatus=${rt2.server.record.getState().runs[runId]?.status} job=${JSON.stringify(rt2.server.record.getState().jobs["job:cr-alive"])}`,
      );

      // Runner completes job:cr-alive!
      await port2.publishJobResult({
        jobId: "job:cr-alive",
        runId,
        machineId: mid,
        outcome: "ok",
        stepResults: [
          { id: "g1", kind: "goal", outcome: "ok", exitCode: 0 },
          { id: "h1", kind: "goal", outcome: "ok", exitCode: 0 },
        ],
        artifactsDigest: "sha256:cr-alive-done",
        exitCode: 0,
      });

      // Control #2 MUST complete judgeAndPromote directly (0 extra Reviewer calls!) and promote att-cr-alive!
      await waitFor(
        () => rt2!.server.record.getState().attempts["att-cr-alive"]?.status === "promoted",
        10_000,
      );
      assert.equal(
        reviewerCalled,
        0,
        "clean_room continuation already passed Reviewer — must not re-run",
      );
      assert.equal(rt2.server.record.getState().runs[runId]?.championAttemptId, "att-cr-alive");
    } finally {
      if (rt1) await rt1.close();
      if (rt2) await rt2.close();
      await bus1.close();
      await bus2.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
      await fs.rm(extRepoRoot, { recursive: true, force: true });
    }
  });
});
