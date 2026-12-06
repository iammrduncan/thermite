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
} from "../src/index.ts";
import type { Clock } from "../src/lib/task-scope.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";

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
        async *runTurn(_prompt, turnOpts): AsyncIterable<HarnessEvent> {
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
