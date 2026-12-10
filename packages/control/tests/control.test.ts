import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createUser } from "@nats-io/nkeys";
import { THERMITE_VERSION } from "@thermite/core";
import type { HarnessEvent, HarnessPlugin } from "@thermite/core/plugin";
import { createGrantFromProfile } from "@thermite/core/policy";
import {
  bootControlRuntime,
  MATMUL_CPU_OPTIMIZED_KERNEL,
  MATMUL_CPU_SAMPLE_YAML,
  PACKAGE,
  revokeBootFinishedJobPrepTokens,
} from "../src/index.ts";
import type { Clock } from "../src/lib/task-scope.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

test("@thermite/control resolves workspace @thermite/core version", () => {
  assert.equal(PACKAGE.name, "@thermite/control");
  assert.equal(PACKAGE.version, THERMITE_VERSION);
});

async function waitFor(fn: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function createFakeClock(startMs = 1_700_000_000_000): Clock & { advance(ms: number): void } {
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
          Math.min(ms, 25),
        );
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

test("MED-07: restart durability of run.startedAt/maxDurationMs, calibrateAA (aaCalibratedEpoch/run.aa_calibrated), and queued steers across epoch restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "thermite-med07-"));
  const sql = await createTestPgSql();
  const auth = {
    principalId: "owner-med07",
    grant: createGrantFromProfile({
      id: "gr-med07",
      label: "owner",
      profile: "owner",
      grantedBy: "test",
    }),
    nowMs: Date.now(),
  };
  const clock = createFakeClock(1_700_000_000_000);

  const makeMockHarness = (
    onTurn: (
      spec: Parameters<HarnessPlugin["openSession"]>[0],
      sig?: AbortSignal,
    ) => Promise<void> | void,
  ): HarnessPlugin => ({
    id: "mock-med07",
    name: "mock-med07",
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
          if (spec.role !== "worker") {
            yield { type: "turn_end", stopReason: "end_turn" };
            return;
          }
          await onTurn(spec, turnOpts?.signal);
          if (turnOpts?.signal?.aborted) {
            yield { type: "turn_end", stopReason: "cancelled" };
            return;
          }
          const wr = spec.tools.find((t) => t.name === "write_file");
          if (wr) {
            await wr.execute(
              {
                path: "src/matmul.mjs",
                content: `${MATMUL_CPU_OPTIMIZED_KERNEL}\n// med07-${Date.now()}\n`,
              },
              { callId: "w-med07", signal: new AbortController().signal },
            );
          }
          await submitWorkerTools(spec.tools, {
            summary: "med07 edit",
            prompt,
            instructions: spec.instructions,
            callIdPrefix: "med07",
          });
          yield { type: "text_delta", delta: "ok" };
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        async steer() {
          return { id: "st-1", mode: "queued" as const };
        },
        async cancel() {},
        async close() {},
      };
    },
  });

  // --- Boot #1: run with maxDurationMs=1000, pause at t0+700ms, apply Tier 3 calibrateAA=true (paused), then restart Control! ---
  const bus1 = createTestBus();
  let rt1Attempts = 0;
  const rt1 = await bootControlRuntime({
    dataDir,
    sql,
    bus: bus1,
    clock,
    harness: makeMockHarness(() => {
      rt1Attempts += 1;
    }),
    port: 0,
    host: "127.0.0.1",
    noAuthLoopback: true,
    autoResumeRuns: false,
    hillClimbBlocks: 1,
    trialPollMs: 20,
  });

  let runDurationId = "";
  let runAAId = "";
  let machineId = "";
  try {
    assert.ok(rt1.server.providerStore);
    const prov = await rt1.server.providerStore.connectProvider({
      id: "prv_med07",
      kind: "ollama",
      name: "Test Ollama",
      authKind: "local_http",
      apiShape: "openai_chat",
      baseUrl: "http://127.0.0.1:11434/v1",
      config: { defaultModel: "test-model", modelIds: ["test-model"] },
      enabled: true,
    });
    await rt1.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

    const tok = await rt1.server.door.execute("machines.token_create", { label: "cpu-m7" }, auth);
    const kp = createUser();
    const enrolled = await rt1.server.door.execute(
      "machines.enroll",
      {
        token: tok.token,
        publicKey: kp.getPublicKey(),
        name: "cpu-m7",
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
    machineId = enrolled.machineId;
    const port1 = bus1.createRunnerPort(machineId);
    const origDispatch1 = bus1.dispatchJob.bind(bus1);
    bus1.dispatchJob = async (mid, payload) => {
      const res = await origDispatch1(mid, payload);
      if (payload.kind === "self_test") {
        const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
        setTimeout(() => {
          void port1.publishJobResult({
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
        void port1.publishJobResult({
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "ok",
          metrics: { primary: 5.0 },
        });
      }, 5);
      return res;
    };
    await port1.publishHeartbeat({
      devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
      activeJobs: [],
    });
    await waitFor(() => rt1.server.record.getState().machines[machineId]?.wallPassed === true);

    const cmp = await rt1.server.door.execute(
      "campaigns.create",
      { name: "matmul-cpu", yaml: MATMUL_CPU_SAMPLE_YAML },
      auth,
    );

    // 1. Run with maxDurationMs: 1_000 started at t0
    const rDur = await rt1.server.door.execute(
      "runs.start",
      {
        campaignId: cmp.campaignId,
        configOverrides: { caps: { maxDurationMs: 1_000, maxAttempts: 20 } },
      },
      auth,
    );
    runDurationId = rDur.runId;
    await waitFor(() => rt1Attempts >= 1);
    await rt1.server.door.execute("runs.pause", { runId: runDurationId, reason: "reboot" }, auth);

    // 2. Run with Tier 3 calibrateAA: true requested BEFORE Control reboots (while paused!)
    const rAA = await rt1.server.door.execute(
      "runs.start",
      { campaignId: cmp.campaignId, configOverrides: { caps: { maxAttempts: 2 } } },
      auth,
    );
    runAAId = rAA.runId;
    await waitFor(() =>
      Object.values(rt1.server.record.getState().attempts).some((a) => a.runId === runAAId),
    );
    await rt1.server.door.execute("runs.pause", { runId: runAAId, reason: "prep_aa_reboot" }, auth);
    await rt1.server.door.execute(
      "runs.update_campaign",
      {
        runId: runAAId,
        expectedRevision: 0,
        patch: { run: "node bench.mjs --size 80" },
        confirmComparabilityBreak: true,
        calibrateAA: true,
      },
      auth,
    );

    // Simulate Control reboot at t0 + 1_100ms (past maxDurationMs=1_000 for runDurationId!)
    clock.advance(1_100);
  } finally {
    await rt1.close();
  }

  // --- Boot #2: fresh Control runtime on same Postgres DB (RAM Maps wiped!) ---
  const bus2 = createTestBus();
  let durTurnsAfterReboot = 0;
  let aaBaselineLegs = 0;
  const steerInstructionsSeen: string[] = [];
  let steerTurn1GateResolve!: () => void;
  const steerTurn1Gate = new Promise<void>((r) => {
    steerTurn1GateResolve = r;
  });
  let steerTurn1StartedResolve!: () => void;
  const steerTurn1Started = new Promise<void>((r) => {
    steerTurn1StartedResolve = r;
  });
  let steerRunId = "";
  let steerTurnIdx = 0;

  const rt2 = await bootControlRuntime({
    dataDir,
    sql,
    bus: bus2,
    clock,
    harness: makeMockHarness(async (spec, sig) => {
      if (runDurationId && spec.sessionId.includes(runDurationId)) {
        durTurnsAfterReboot += 1;
        return;
      }
      if (steerRunId && spec.sessionId.includes(steerRunId)) {
        steerTurnIdx += 1;
        steerInstructionsSeen.push(spec.instructions);
        if (steerTurnIdx === 1) {
          steerTurn1StartedResolve();
          await new Promise<void>((resolve) => {
            if (sig?.aborted) {
              resolve();
              return;
            }
            const timer = setTimeout(resolve, 4_000);
            sig?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          await steerTurn1Gate;
        }
      }
    }),
    port: 0,
    host: "127.0.0.1",
    noAuthLoopback: true,
    autoResumeRuns: false,
    hillClimbBlocks: 1,
    trialPollMs: 20,
  });

  try {
    const port2 = bus2.createRunnerPort(machineId);
    const origDispatch2 = bus2.dispatchJob.bind(bus2);
    bus2.dispatchJob = async (mid, payload) => {
      const res = await origDispatch2(mid, payload);
      if (payload.kind === "self_test") {
        const digest = createHash("sha256").update(`proof:${payload.jobId}`).digest("hex");
        setTimeout(() => {
          void port2.publishJobResult({
            jobId: payload.jobId,
            machineId: mid,
            outcome: "ok",
            artifactsDigest: digest,
            selfTestNonce: payload.selfTestNonce,
          });
        }, 5);
        return res;
      }
      if (
        payload.runId === runAAId &&
        payload.laneId === "epoch-baseline" &&
        payload.env?.THERMITE_JOB_ROLE !== "held_out"
      ) {
        aaBaselineLegs += 1;
      }
      setTimeout(() => {
        void port2.publishJobResult({
          jobId: payload.jobId,
          runId: payload.runId,
          machineId: mid,
          outcome: "ok",
          metrics: { primary: 5.0 + (aaBaselineLegs % 2) * 0.01 },
        });
      }, 5);
      return res;
    };
    await port2.publishHeartbeat({
      devices: [{ id: "cpu-0", memoryUsedBytes: 0, drained: true }],
      activeJobs: [],
    });
    await waitFor(() => rt2.server.record.getState().machines[machineId]?.wallPassed === true);

    // Check 1 (MED-07 startedAt / maxDurationMs): resuming runDurationId at t0+1100ms MUST immediately complete with max_duration_reached!
    await rt2.server.door.execute(
      "runs.resume",
      { runId: runDurationId, reason: "after_reboot" },
      auth,
    );
    await waitFor(() => rt2.server.record.getState().runs[runDurationId]?.status === "completed");
    assert.equal(
      durTurnsAfterReboot,
      0,
      "persisted run.startedAt must enforce maxDurationMs across Control restart without running new turns",
    );

    // Check 2 (MED-07 calibrateAA / aaCalibratedEpoch): resuming runAAId after Control reboot MUST still run 3-block (12-leg) A/A calibration and persist run.aa_calibrated!
    await rt2.server.door.execute(
      "runs.resume",
      { runId: runAAId, reason: "run_aa_after_reboot" },
      auth,
    );
    await waitFor(() => rt2.server.record.getState().runs[runAAId]?.status === "completed");
    assert.equal(
      aaBaselineLegs,
      12,
      "Tier 3 calibrateAA:true must survive Control reboot and execute 3-block (12-leg) A/A calibration",
    );
    assert.equal(
      rt2.server.record.getState().runs[runAAId]?.aaCalibratedEpoch,
      2,
      "run.aa_calibrated must persist aaCalibratedEpoch=2 on RunState",
    );

    // Check 3 (MED-07 queued steers across epoch/apply_now restart): queue a steer on a paused/restarting run & during an aborted turn -> MUST be delivered to Epoch 2 turn!
    const cmp2 = await rt2.server.door.execute(
      "campaigns.create",
      { name: "matmul-steer", yaml: MATMUL_CPU_SAMPLE_YAML },
      auth,
    );
    const rSteer = await rt2.server.door.execute(
      "runs.start",
      { campaignId: cmp2.campaignId, configOverrides: { caps: { maxAttempts: 2 } } },
      auth,
    );
    steerRunId = rSteer.runId;
    // Queue a steer before turn 1 consumes it, then wait for turn 1 to start (consuming it!) and abort turn 1 via Tier 3 apply_now!
    await rt2.server.door.execute(
      "terminal.input",
      { runId: steerRunId, data: "focus on loop unrolling" },
      auth,
    );
    await steerTurn1Started;
    await rt2.server.door.execute(
      "runs.update_campaign",
      {
        runId: steerRunId,
        expectedRevision: 0,
        patch: { run: "node bench.mjs --size 96" },
        confirmComparabilityBreak: true,
        applyMode: "apply_now",
      },
      auth,
    );
    steerTurn1GateResolve();
    await waitFor(() => steerTurnIdx >= 2);
    assert.ok(
      steerInstructionsSeen[1]?.includes("focus on loop unrolling"),
      "queued operator steer consumed by an aborted/restarted turn must be requeued and delivered after restart",
    );
    await rt2.server.door.execute("runs.close", { runId: steerRunId, reason: "done" }, auth);
  } finally {
    await rt2.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("HIGH-08 & HIGH-10: enroll rollback on NATS error, retire cancels jobs & deletes consumers, restart syncs machines + reconciles orphan jobs + keeps thm_git_v2 valid", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "thm-p2-restart-"));
  const sql = await createTestPgSql();
  const bus1 = createTestBus();
  const clock = createFakeClock(1_750_000_000_000);
  const auth = {
    principalId: "owner:p2-test",
    grant: createGrantFromProfile({
      id: "g-owner-p2",
      label: "Owner",
      principalKind: "owner_session",
      profile: "owner",
      grantedBy: "owner",
    }),
    nowMs: clock.now(),
  };
  const noopHarness: HarnessPlugin = {
    id: "mock-p2-restart",
    name: "Mock P2 Restart",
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
      async *runTurn(): AsyncGenerator<HarnessEvent> {
        yield { type: "turn_end", stopReason: "end_turn" };
      },
      steer: async () => ({ id: "st", mode: "queued" }),
      cancel: async () => {},
      close: async () => {},
    }),
  };
  let rt1: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
  let rt2: Awaited<ReturnType<typeof bootControlRuntime>> | null = null;
  try {
    rt1 = await bootControlRuntime({
      dataDir,
      sql,
      bus: bus1,
      clock,
      harness: noopHarness,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
    });

    // 1. HIGH-10 enroll rollback: transient ensureRunnerConsumer failure must unconsume join token so retry succeeds!
    const tok1 = await rt1.server.door.execute(
      "machines.token_create",
      { label: "box-1", ttlSeconds: 300 },
      auth,
    );
    const pub1 = createUser().getPublicKey();
    const origEnsure = bus1.ensureRunnerConsumer.bind(bus1);
    let failOnce = true;
    bus1.ensureRunnerConsumer = async (mid: string) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("NATS transiently unavailable");
      }
      return origEnsure(mid);
    };
    const activeRt1 = rt1;
    await assert.rejects(() =>
      activeRt1.server.door.execute(
        "machines.enroll",
        {
          token: tok1.token,
          publicKey: pub1,
          name: "box-1",
          wallPlugin: "wall-host",
          wallVersion: "1.0.0",
          devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", cpuCores: 2 }],
        },
        auth,
      ),
    );
    // Retry with the SAME single-use join token must succeed!
    const m1 = await rt1.server.door.execute(
      "machines.enroll",
      {
        token: tok1.token,
        publicKey: pub1,
        name: "box-1",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", cpuCores: 2 }],
      },
      auth,
    );
    assert.ok(bus1.consumers.has(`runner-${m1.machineId}`));
    assert.ok(bus1.consumers.has(`runner-${m1.machineId}-ctrl`));

    // Enroll a second machine to test retire cleanup
    const tok2 = await rt1.server.door.execute(
      "machines.token_create",
      { label: "box-retire", ttlSeconds: 300 },
      auth,
    );
    const m2 = await rt1.server.door.execute(
      "machines.enroll",
      {
        token: tok2.token,
        publicKey: createUser().getPublicKey(),
        name: "box-retire",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU 0", cpuCores: 2 }],
      },
      auth,
    );
    await rt1.server.record.dispatch({
      type: "machine.wall_checked",
      machineId: m1.machineId,
      passed: true,
      proofDigest: "1".repeat(64),
    });
    await rt1.server.record.dispatch({
      type: "machine.wall_checked",
      machineId: m2.machineId,
      passed: true,
      proofDigest: "2".repeat(64),
    });
    await rt1.server.record.dispatch({
      type: "run.created",
      runId: "run-p2-ops",
      campaignId: "cmp-p2-ops",
      mode: "hill_climb",
      config: { mode: "hill_climb", live: false, gitPolicy: { onChampion: "none" } },
    });
    // Running job on m2 before retire
    await rt1.server.record.dispatch({
      type: "job.dispatched",
      jobId: "job:run-p2-ops:retire-me",
      runId: "run-p2-ops",
      machineId: m2.machineId,
      deviceIds: ["cpu-0"],
      kind: "measure",
      deadlineAt: Date.now() + 60_000,
    });
    await rt1.server.door.execute("machines.retire", { machineId: m2.machineId }, auth);
    assert.equal(
      bus1.consumers.has(`runner-${m2.machineId}`),
      false,
      "retire must delete consumer",
    );
    assert.equal(
      bus1.consumers.has(`runner-${m2.machineId}-ctrl`),
      false,
      "retire must delete ctrl consumer",
    );
    assert.ok(
      bus1.cancels.some(
        (c) => c.machineId === m2.machineId && c.jobId === "job:run-p2-ops:retire-me",
      ),
      "retire must cancel active jobs on the retired machine",
    );

    // 2. HIGH-08: Create two running jobs on m1 (one will vanish across restart, one stays running on runner),
    // mint a thm_git_v2 token before restart, and deliberately drift thermite_machines.status!
    await rt1.server.record.dispatch({
      type: "job.dispatched",
      jobId: "job:run-p2-ops:orphan-gone",
      runId: "run-p2-ops",
      machineId: m1.machineId,
      deviceIds: ["cpu-0"],
      kind: "measure",
      deadlineAt: Date.now() + 60_000,
    });
    await rt1.server.record.dispatch({
      type: "job.dispatched",
      jobId: "job:run-p2-ops:orphan-still-active",
      runId: "run-p2-ops",
      machineId: m1.machineId,
      deviceIds: ["cpu-0"],
      kind: "measure",
      deadlineAt: Date.now() + 60_000,
    });
    const wireTok = rt1.server.jobTokens.issue({
      jobId: "job:run-p2-ops:orphan-still-active",
      machineId: m1.machineId,
      repoId: "matmul-cpu",
      ttlMs: 300_000,
    });
    assert.ok(wireTok.startsWith("thm_git_v2."), `expected thm_git_v2 token, got ${wireTok}`);

    // Also record a finished job within TTL and an ancient finished job past TTL for HIGH-08 boot prep-token revocation.
    await rt1.server.record.dispatch({
      type: "job.dispatched",
      jobId: "job:run-p2-ops:finished-recent",
      runId: "run-p2-ops",
      machineId: m1.machineId,
      deviceIds: ["cpu-0"],
      kind: "measure",
      deadlineAt: clock.now() + 60_000,
    });
    await rt1.server.record.dispatch({
      type: "job.finished",
      jobId: "job:run-p2-ops:finished-recent",
      runId: "run-p2-ops",
      machineId: m1.machineId,
      outcome: "ok",
    });
    await rt1.server.record.dispatch({
      type: "job.dispatched",
      jobId: "job:run-p2-ops:finished-ancient",
      runId: "run-p2-ops",
      machineId: m1.machineId,
      deviceIds: ["cpu-0"],
      kind: "measure",
      deadlineAt: clock.now() - 5_000_000,
    });
    await rt1.server.record.dispatch({
      type: "job.finished",
      jobId: "job:run-p2-ops:finished-ancient",
      runId: "run-p2-ops",
      machineId: m1.machineId,
      outcome: "ok",
    });

    // Deliberately drift thermite_machines row out of sync with ControlState (wall_passed=false, status='draining')
    await sql`UPDATE thermite_machines SET status = 'draining', wall_passed = FALSE WHERE machine_id = ${m1.machineId}`;

    await rt1.close();
    rt1 = null;

    // Reboot Control against same dataDir (same secret.key) & same DB!
    const bus2 = createTestBus();
    rt2 = await bootControlRuntime({
      dataDir,
      sql,
      bus: bus2,
      clock,
      harness: noopHarness,
      port: 0,
      host: "127.0.0.1",
      noAuthLoopback: true,
      autoResumeRuns: false,
    });

    // (a) Boot sync must have reconciled drifted thermite_machines row from replayed ControlState!
    const [m1Row] = await sql<{ status: string; wall_passed: boolean }>`
      SELECT status, wall_passed FROM thermite_machines WHERE machine_id = ${m1.machineId}
    `;
    assert.equal(m1Row?.status, "online");
    assert.equal(m1Row?.wall_passed, true);

    // (b) Pre-restart thm_git_v2 token validates immediately after restart!
    assert.equal(rt2.server.jobTokens.validate(wireTok, "matmul-cpu"), true);

    // (b2) Boot finished-job prep-token revocation helper revokes recent finished jobs and skips expired ones.
    const revokedPrepJobs: string[] = [];
    const revokedIds = await revokeBootFinishedJobPrepTokens(
      rt2.server.record.getState(),
      {
        revokeArtifactPrepTokensForJob: async (jobId: string) => {
          revokedPrepJobs.push(jobId);
        },
      },
      clock.now(),
    );
    assert.ok(
      revokedPrepJobs.includes("job:run-p2-ops:finished-recent"),
      "recent finished job prep tokens must be revoked on boot",
    );
    assert.equal(
      revokedPrepJobs.includes("job:run-p2-ops:finished-ancient"),
      false,
      "expired finished job past TTL window must be skipped",
    );
    assert.equal(
      revokedIds.includes("job:run-p2-ops:orphan-still-active"),
      false,
      "still-running job must not be revoked on boot",
    );

    // (c) First runner heartbeat reconciles orphan jobs:
    // - orphan-gone (absent from activeJobs) -> finished cleanly
    // - orphan-still-active (present in activeJobs) -> cancelJob emitted with reason "control_restarted"
    const port2 = bus2.createRunnerPort(m1.machineId);
    await port2.publishHeartbeat({
      devices: [{ id: "cpu-0", drained: true }],
      activeJobs: ["job:run-p2-ops:orphan-still-active"],
    });
    const activeRt2 = rt2;
    await waitFor(
      () =>
        activeRt2.server.record.getState().jobs["job:run-p2-ops:orphan-gone"]?.status ===
        "finished",
    );
    const orphanCancels1 = bus2.cancels.filter(
      (c) =>
        c.machineId === m1.machineId &&
        c.jobId === "job:run-p2-ops:orphan-still-active" &&
        c.reason === "control_restarted",
    );
    assert.equal(
      orphanCancels1.length,
      1,
      "active pre-restart orphan job must be cancelled on first heartbeat",
    );

    // If first Core NATS cancel packet was dropped, subsequent heartbeat after >=4s MUST re-emit cancelJob("control_restarted")!
    clock.advance(5_000);
    await port2.publishHeartbeat({
      devices: [{ id: "cpu-0", drained: true }],
      activeJobs: ["job:run-p2-ops:orphan-still-active"],
    });
    await waitFor(
      () =>
        bus2.cancels.filter(
          (c) =>
            c.machineId === m1.machineId &&
            c.jobId === "job:run-p2-ops:orphan-still-active" &&
            c.reason === "control_restarted",
        ).length >= 2,
    );

    // Finishing orphan-still-active immediately revokes wireTok via isJobFinished!
    await rt2.server.record.dispatch({
      type: "job.finished",
      jobId: "job:run-p2-ops:orphan-still-active",
      runId: "run-p2-ops",
      machineId: m1.machineId,
      outcome: "cancelled",
    });
    assert.equal(rt2.server.jobTokens.validate(wireTok, "matmul-cpu"), false);
  } finally {
    if (rt1) await rt1.close();
    if (rt2) await rt2.close();
    await sql.end();
    await rm(dataDir, { recursive: true, force: true });
  }
});
