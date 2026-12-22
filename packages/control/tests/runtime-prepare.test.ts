import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import { createThermiteClient } from "@thermite/core/client";
import type { HarnessEvent, HarnessPlugin } from "@thermite/core/plugin";
import {
  bootControlRuntime,
  createControlServer,
  MATMUL_CPU_SAMPLE_YAML,
  parsePrepareRuntimeLine,
} from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const IMG_DIGEST = `sha256:${"c".repeat(64)}`;

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Runtime prepare honesty, failure stage preservation & activeCampaignRevision", () => {
  test("prepare_runtime jobs map stage=ready/cached to stage=verify_wall (status=preparing) and retain artifacts until job exits ok", async () => {
    // 1. Pure parser assertions
    const nonPrepReady = parsePrepareRuntimeLine(
      `[prepare_runtime] stage=ready image=localhost/demo:1 digest=${IMG_DIGEST} cacheHit=false`,
    );
    assert.equal(nonPrepReady?.status, "ready");
    assert.equal(nonPrepReady?.stage, "ready");

    const prepReady = parsePrepareRuntimeLine(
      `[prepare_runtime] stage=ready image=localhost/demo:1 digest=${IMG_DIGEST} cacheHit=false`,
      { isPrepareRuntimeJob: true },
    );
    assert.equal(prepReady?.status, "preparing");
    assert.equal(prepReady?.stage, "verify_wall");
    assert.equal(prepReady?.imageDigest, IMG_DIGEST);

    const prepCached = parsePrepareRuntimeLine(
      `[prepare_runtime] stage=cached image=localhost/demo:1 digest=${IMG_DIGEST}`,
      { isPrepareRuntimeJob: true },
    );
    assert.equal(prepCached?.status, "preparing");
    assert.equal(prepCached?.stage, "verify_wall");
    assert.equal(prepCached?.cacheHit, true);

    // 2. Live Control server integration: both :prep_ jobId AND laneId="prepare-runtime"
    let clockMs = 1_710_000_000_000;
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const ctl = await createControlServer({
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      now: () => clockMs,
    });
    try {
      await ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-prep",
        devices: [{ id: "cpu:0", kind: "cpu", name: "CPU", cpuCores: 4 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-prep",
        passed: true,
        proofDigest: "1".repeat(64),
      });
      await ctl.record.dispatch({
        type: "run.created",
        runId: "run-prep",
        campaignId: "cmp-prep",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: true, gitPolicy: { onChampion: "none" } },
      });
      // Seed pendingArtifactSync to prove premature stage=ready does NOT clear it
      await ctl.record.dispatch({
        type: "run.campaign_updated",
        runId: "run-prep",
        revision: 1,
        judgeEpoch: 2,
        tier: "judge",
        changedFields: ["runtime.mounts"],
        yaml: MATMUL_CPU_SAMPLE_YAML,
        yamlSha256: "2".repeat(64),
        judgeContractDigest: "sha256:new",
        actor: { principalId: "owner:test", principalKind: "owner_session" },
        pendingArtifactSync: {
          judgeEpoch: 2,
          mountsDigest: DIGEST_A,
          delta: [{ artifact: "ml/qwen-7b", kind: "added", provider: "machinelearning-models" }],
        },
      });

      const prepJobId = "job:run-prep:prep_2_m-prep_abc123";
      await bus.publishLive(`t.machine.m-prep.job.${prepJobId}.live`, {
        jobId: prepJobId,
        machineId: "m-prep",
        stream: "stderr",
        data: `[prepare_runtime] stage=prepare_artifacts artifact=ml/qwen-7b provider=machinelearning-models artifactStage=cached storageTarget=container_volume digest=${DIGEST_A}\n`,
      });
      clockMs += 100;
      await bus.publishLive(`t.machine.m-prep.job.${prepJobId}.live`, {
        jobId: prepJobId,
        machineId: "m-prep",
        stream: "stdout",
        data: "[prepare_runtime] stage=pulling image=localhost/demo:1\n",
      });
      const stateAfterPullLine = ctl.record.getState().runs["run-prep"];
      assert.equal(stateAfterPullLine?.runtimePrepare?.status, "preparing");
      assert.equal(stateAfterPullLine?.runtimePrepare?.stage, "prepare_image");
      assert.equal(stateAfterPullLine?.runtimePrepare?.storageTarget, "container_volume");
      assert.equal(stateAfterPullLine?.runtimePrepare?.artifacts?.[0]?.artifact, "ml/qwen-7b");
      clockMs += 100;
      await bus.publishLive(`t.machine.m-prep.job.${prepJobId}.live`, {
        jobId: prepJobId,
        machineId: "m-prep",
        stream: "stdout",
        data: `[prepare_runtime] stage=cached image=localhost/demo:1 digest=${IMG_DIGEST}\n[prepare_runtime] stage=ready image=localhost/demo:1 digest=${IMG_DIGEST} cacheHit=true\n`,
      });

      // Zero premature "ready" events; run stays at stage=verify_wall, status=preparing with artifacts & storageTarget intact
      const stateAfterReadyLine = ctl.record.getState().runs["run-prep"];
      assert.equal(stateAfterReadyLine?.runtimePrepare?.status, "preparing");
      assert.equal(stateAfterReadyLine?.runtimePrepare?.stage, "verify_wall");
      assert.equal(stateAfterReadyLine?.runtimePrepare?.storageTarget, "container_volume");
      assert.equal(stateAfterReadyLine?.runtimePrepare?.artifacts?.length, 1);
      assert.equal(stateAfterReadyLine?.runtimePrepare?.artifacts?.[0]?.artifact, "ml/qwen-7b");
      assert.ok(
        stateAfterReadyLine?.pendingArtifactSync,
        "pendingArtifactSync must remain intact until prepare_runtime job actually succeeds",
      );

      // Even if a subsequent verify_wall progress line arrives >2s later, entry.artifacts was NOT cleared early!
      clockMs += 2_500;
      await bus.publishLive(`t.machine.m-prep.job.${prepJobId}.live`, {
        jobId: prepJobId,
        machineId: "m-prep",
        stream: "stderr",
        data: "[prepare_runtime] stage=verify_wall detail=starting container probe\n",
      });
      const stateAfterVerifyLine = ctl.record.getState().runs["run-prep"];
      assert.equal(stateAfterVerifyLine?.runtimePrepare?.status, "preparing");
      assert.equal(stateAfterVerifyLine?.runtimePrepare?.stage, "verify_wall");
      assert.equal(
        stateAfterVerifyLine?.runtimePrepare?.artifacts?.[0]?.artifact,
        "ml/qwen-7b",
        "entry.artifacts must not be cleared on stage=ready before prepare_runtime exits ok",
      );

      const events = await sql<{ payload: Record<string, unknown> }>`
        SELECT payload FROM thermite_events
        WHERE run_id = 'run-prep' AND type = 'run.runtime_prepare_updated'
        ORDER BY seq ASC
      `;
      assert.equal(
        events.some((r) => r.payload.status === "ready"),
        false,
        "prepare_runtime job must never emit a premature status=ready event from log lines",
      );

      // Once prepare_runtime exits ok, prepareThrottle clears entry.artifacts cleanly
      const runnerPort = bus.createRunnerPort("m-prep");
      await runnerPort.publishJobResult({
        jobId: prepJobId,
        runId: "run-prep",
        machineId: "m-prep",
        outcome: "ok",
      });

      // Also verify laneId="prepare-runtime" (even without :prep_ in jobId) holds ready at verify_wall
      await ctl.record.dispatch({
        type: "job.dispatched",
        jobId: "job:run-prep:custom_lane",
        runId: "run-prep",
        laneId: "prepare-runtime",
        machineId: "m-prep",
        deviceIds: ["cpu:0"],
        kind: "experiment",
        deadlineAt: clockMs + 60_000,
      });
      clockMs += 100;
      await bus.publishLive("t.machine.m-prep.job.job:run-prep:custom_lane.live", {
        jobId: "job:run-prep:custom_lane",
        machineId: "m-prep",
        stream: "stdout",
        data: `[prepare_runtime] stage=ready image=localhost/demo:2 digest=${IMG_DIGEST}\n`,
      });
      const stateAfterLanePrep = ctl.record.getState().runs["run-prep"];
      assert.equal(stateAfterLanePrep?.runtimePrepare?.status, "preparing");
      assert.equal(stateAfterLanePrep?.runtimePrepare?.stage, "verify_wall");
      assert.equal(
        stateAfterLanePrep?.runtimePrepare?.artifacts,
        undefined,
        "previous prepare_runtime artifacts must have been cleared when prior prepare job exited ok",
      );
    } finally {
      await ctl.close();
      await sql.end();
    }
  });

  test("bootControlRuntime: prepare_runtime failure preserves verify_wall / prepare_image / allocate_device across crash_infra, invalid, and timeout with zero premature ready", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-prep-stages-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();

    type PrepScenario = {
      liveLines: readonly string[];
      outcome: "crash_infra" | "invalid" | "timeout";
      error: string;
      runtimeImageDigest?: string;
    };
    let nextPrepScenario: PrepScenario | null = null;

    const bus: typeof rawBus = {
      ...rawBus,
      async dispatchJob(machineId, job) {
        const out = await rawBus.dispatchJob(machineId, job);
        const port = rawBus.createRunnerPort(machineId);
        queueMicrotask(async () => {
          if (job.kind === "self_test") {
            const proof = createHash("sha256").update(job.jobId).digest("hex");
            await port.publishJobResult({
              jobId: job.jobId,
              machineId,
              outcome: "ok",
              artifactsDigest: proof,
              selfTestNonce: job.selfTestNonce,
              runtimeCapabilities: {
                containerEngine: "podman",
                artifactStorage: "container_volume",
                artifactProviders: ["artifact-s3"],
              },
            });
            return;
          }
          if (job.env?.THERMITE_JOB_ROLE === "prepare_runtime" && nextPrepScenario) {
            const sc = nextPrepScenario;
            nextPrepScenario = null;
            for (const line of sc.liveLines) {
              await rawBus.publishLive(`t.machine.${machineId}.job.${job.jobId}.live`, {
                jobId: job.jobId,
                machineId,
                stream: "stderr",
                data: `${line}\n`,
              });
            }
            // Wait a tick for onJobLive to finish dispatching state before job result arrives
            await new Promise((r) => setTimeout(r, 30));
            await port.publishJobResult({
              jobId: job.jobId,
              runId: job.runId,
              machineId,
              outcome: sc.outcome,
              error: sc.error,
              ...(sc.runtimeImageDigest ? { runtimeImageDigest: sc.runtimeImageDigest } : {}),
            });
            return;
          }
          await port.publishJobResult({
            jobId: job.jobId,
            runId: job.runId,
            machineId,
            outcome: "ok",
            metrics: { primary: 1.0, values: [1.0] },
          });
        });
        return out;
      },
    };

    const noopHarness: HarnessPlugin = {
      id: "mock-prep",
      name: "mock-prep",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "live",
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

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness: noopHarness,
      port: 0,
      noAuthLoopback: true,
      hillClimbBlocks: 1,
      trialPollMs: 20,
    });

    try {
      const client = createThermiteClient({ baseUrl: rt.url });
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_prep_stage",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const tok = await client.call("machines.token_create", { label: "m-stage", ttlSeconds: 300 });
      const kp = createUser();
      const enrolled = await client.call("machines.enroll", {
        token: tok.token,
        publicKey: kp.getPublicKey(),
        name: "m-stage",
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (4 cores)", cpuCores: 4 }],
      });
      const port = rawBus.createRunnerPort(enrolled.machineId);
      await port.publishHeartbeat({
        machineId: enrolled.machineId,
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
        runtimeCapabilities: {
          containerEngine: "podman",
          artifactStorage: "container_volume",
          artifactProviders: ["artifact-s3"],
        },
      });
      await waitFor(() =>
        Boolean(rt.server.record.getState().machines[enrolled.machineId]?.wallPassed),
      );

      const makeYaml = (ver: string, digest: string) =>
        [
          "name: matmul-cpu",
          "mode: hill_climb",
          "device: cpu",
          "run: node bench.mjs",
          "score: { metric: time_s, direction: min }",
          "runtime:",
          "  mounts:",
          `    - { artifact: "s3/weights-${ver}", target: "/artifacts/w", provider: "artifact-s3", source: "s3://b/${ver}", digest: "${digest}" }`,
        ].join("\n");

      const cmp = await client.call("campaigns.create", {
        name: "matmul-cpu",
        yaml: makeYaml("v1", DIGEST_A),
      });
      const run = await client.call("runs.start", { campaignId: cmp.campaignId });
      await client.call("runs.pause", { runId: run.runId, reason: "prep_test_setup" });
      await rt.server.record.dispatch({
        type: "attempt.submitted",
        runId: run.runId,
        attemptId: "att-ep1",
        laneId: "lane-1",
        commitRef: "HEAD",
        summary: "seed ep1",
        judgeEpoch: 1,
      });

      // Scenario A: stage=ready received, then container wall verification crashes -> failed stage MUST be verify_wall, ZERO premature ready events!
      nextPrepScenario = {
        liveLines: [
          `[prepare_runtime] stage=prepare_artifacts artifact=s3/weights-v2 artifactStage=cached storageTarget=container_volume digest=${DIGEST_B}`,
          `[prepare_runtime] stage=ready image=localhost/rt:v2 digest=${IMG_DIGEST} cacheHit=true`,
        ],
        outcome: "crash_infra",
        error: "podman OCI runtime failed starting container wall",
        runtimeImageDigest: IMG_DIGEST,
      };
      await client.call("runs.update_campaign", {
        runId: run.runId,
        yaml: makeYaml("v2", DIGEST_B),
        confirmComparabilityBreak: true,
        resume: true,
      });
      await waitFor(
        () =>
          rt.server.record.getState().runs[run.runId]?.runtimePrepare?.status === "failed" &&
          rt.server.record.getState().runs[run.runId]?.status === "paused",
      );
      const afterA = rt.server.record.getState().runs[run.runId];
      assert.equal(afterA?.runtimePrepare?.stage, "verify_wall");
      assert.equal(afterA?.runtimePrepare?.imageDigest, IMG_DIGEST);
      assert.equal(afterA?.runtimePrepare?.artifacts?.[0]?.artifact, "s3/weights-v2");
      assert.ok(afterA?.pendingArtifactSync, "pendingArtifactSync must stay set after failure");
      // MED-08: pre-baseline prepare_runtime job must be tracked in state.jobs via job.dispatched
      const trackedPrepJobs = Object.values(rt.server.record.getState().jobs).filter(
        (j) => j.runId === run.runId && j.laneId === "prepare-runtime",
      );
      assert.ok(
        trackedPrepJobs.length >= 1,
        "pre-baseline prepare_runtime job must be recorded in state.jobs via job.dispatched",
      );

      const prepEventsA = await sql<{ payload: Record<string, unknown> }>`
        SELECT payload FROM thermite_events
        WHERE run_id = ${run.runId}
          AND type = 'run.runtime_prepare_updated'
          AND (payload->>'judgeEpoch')::int = 2
        ORDER BY seq ASC
      `;
      assert.equal(
        prepEventsA.some((r) => r.payload.status === "ready"),
        false,
        "Zero premature ready events may be emitted for Epoch 2 before prepare_runtime succeeds",
      );

      // Resolve blocking need before Scenario B
      const openNeedA = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === run.runId && n.status === "open",
      );
      assert.ok(openNeedA);

      // Scenario B: fails at prepare_image with outcome="invalid" -> preserves stage="prepare_image"
      nextPrepScenario = {
        liveLines: [
          "[prepare_runtime] stage=building image=localhost/rt:broken detail=Dockerfile syntax error",
        ],
        outcome: "invalid",
        error: "Dockerfile build exited 1",
      };
      await client.call("needs.resolve", {
        needId: openNeedA.needId,
        runId: run.runId,
        resolution: "resume",
      });
      await waitFor(
        () =>
          rt.server.record.getState().runs[run.runId]?.runtimePrepare?.status === "failed" &&
          rt.server.record.getState().runs[run.runId]?.runtimePrepare?.stage === "prepare_image" &&
          rt.server.record.getState().runs[run.runId]?.status === "paused",
      );
      assert.equal(
        rt.server.record.getState().runs[run.runId]?.runtimePrepare?.detail,
        "Dockerfile build exited 1",
      );

      // Scenario C: fails at allocate_device with outcome="timeout" -> preserves stage="allocate_device"
      const openNeedB = Object.values(rt.server.record.getState().needs).find(
        (n) => n.runId === run.runId && n.status === "open",
      );
      assert.ok(openNeedB);
      nextPrepScenario = {
        liveLines: ["[prepare_runtime] stage=allocate_device detail=waiting for device"],
        outcome: "timeout",
        error: "Timed out allocating device",
      };
      await client.call("needs.resolve", {
        needId: openNeedB.needId,
        runId: run.runId,
        resolution: "resume",
      });
      await waitFor(
        () =>
          rt.server.record.getState().runs[run.runId]?.runtimePrepare?.status === "failed" &&
          rt.server.record.getState().runs[run.runId]?.runtimePrepare?.stage ===
            "allocate_device" &&
          rt.server.record.getState().runs[run.runId]?.status === "paused",
      );
      assert.equal(
        rt.server.record.getState().runs[run.runId]?.runtimePrepare?.detail,
        "Timed out allocating device",
      );
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("bootControlRuntime: startup epoch-baseline preserves timeout/crash_infra prepare stages while routine mid-run invalid build failures never hijack runtimePrepare", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-cold-prep-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();

    const baselineScenarios: Array<{
      stage: "allocate_device" | "verify_wall";
      outcome: "timeout" | "crash_infra";
      error: string;
    }> = [
      { stage: "allocate_device", outcome: "timeout", error: "device probe timed out" },
      { stage: "verify_wall", outcome: "crash_infra", error: "container wall crashed" },
    ];
    let scenarioIdx = 0;

    const bus: typeof rawBus = {
      ...rawBus,
      async dispatchJob(machineId, job) {
        const out = await rawBus.dispatchJob(machineId, job);
        const port = rawBus.createRunnerPort(machineId);
        queueMicrotask(async () => {
          if (job.kind === "self_test") {
            const proof = createHash("sha256").update(job.jobId).digest("hex");
            await port.publishJobResult({
              jobId: job.jobId,
              machineId,
              outcome: "ok",
              artifactsDigest: proof,
              selfTestNonce: job.selfTestNonce,
            });
            return;
          }
          if (job.laneId === "epoch-baseline") {
            const sc = baselineScenarios[scenarioIdx++];
            if (sc) {
              await rawBus.publishLive(`t.machine.${machineId}.job.${job.jobId}.live`, {
                jobId: job.jobId,
                machineId,
                stream: "stderr",
                data: `[prepare_runtime] stage=${sc.stage} detail=cold-start\n`,
              });
              await new Promise((r) => setTimeout(r, 30));
              await port.publishJobResult({
                jobId: job.jobId,
                runId: job.runId,
                machineId,
                outcome: sc.outcome,
                error: sc.error,
              });
              return;
            }
          }
          // Mid-run worker/judge job emits [prepare_runtime] and fails with routine outcome="invalid"
          await rawBus.publishLive(`t.machine.${machineId}.job.${job.jobId}.live`, {
            jobId: job.jobId,
            machineId,
            stream: "stderr",
            data: "[prepare_runtime] stage=prepare_artifacts detail=mid-run-preview\n",
          });
          await new Promise((r) => setTimeout(r, 30));
          await port.publishJobResult({
            jobId: job.jobId,
            runId: job.runId,
            machineId,
            outcome: "invalid",
            error: "candidate compile error",
          });
        });
        return out;
      },
    };

    const noopHarness: HarnessPlugin = {
      id: "mock-cold",
      name: "mock-cold",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "live",
        durableResume: false,
        interactiveTerminal: false,
        supportsResearch: false,
        compactionControl: "native_only",
      },
      supportsAuth: () => true,
      openSession: async (spec) => ({
        sessionId: spec.sessionId,
        async *runTurn(prompt): AsyncGenerator<HarnessEvent> {
          const wr = spec.tools.find((t) => t.name === "write_file");
          await wr?.execute(
            { path: "src/matmul.mjs", content: `export const v = ${Date.now()};\n` },
            { signal: new AbortController().signal, callId: "w-1" },
          );
          if (spec.role === "worker" && spec.tools.some((t) => t.name === "submit_attempt")) {
            await submitWorkerTools(spec.tools, {
              summary: "cold-prep edit",
              prompt,
              instructions: spec.instructions,
              runPreview: false,
              callIdPrefix: "cold-prep",
            });
          }
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        steer: async () => ({ id: "st", mode: "queued" }),
        cancel: async () => {},
        close: async () => {},
      }),
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness: noopHarness,
      port: 0,
      noAuthLoopback: true,
      hillClimbBlocks: 1,
      trialPollMs: 15,
    });

    try {
      const client = createThermiteClient({ baseUrl: rt.url });
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_cold_prep",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const tok = await client.call("machines.token_create", { label: "m-cold", ttlSeconds: 300 });
      const kp = createUser();
      const enrolled = await client.call("machines.enroll", {
        token: tok.token,
        publicKey: kp.getPublicKey(),
        name: "m-cold",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (4 cores)", cpuCores: 4 }],
      });
      const port = rawBus.createRunnerPort(enrolled.machineId);
      await port.publishHeartbeat({
        machineId: enrolled.machineId,
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      await waitFor(() =>
        Boolean(rt.server.record.getState().machines[enrolled.machineId]?.wallPassed),
      );

      // 1. Deterministic hill_climb runs startup epoch-baseline -> timeout & crash_infra preserve stage
      const detYaml = [
        "name: matmul-cpu",
        "mode: hill_climb",
        "device: cpu",
        "run: node bench.mjs",
        "score: { metric: time_s, direction: min, deterministic: true }",
      ].join("\n");
      const cmpDet = await client.call("campaigns.create", {
        name: "matmul-cpu-det",
        yaml: detYaml,
      });
      for (const expected of baselineScenarios) {
        const run = await client.call("runs.start", {
          campaignId: cmpDet.campaignId,
          configOverrides: { parallelism: { submissionGate: "explicit_only" } },
        });
        await waitFor(
          () => rt.server.record.getState().runs[run.runId]?.runtimePrepare?.status === "failed",
        );
        const prep = rt.server.record.getState().runs[run.runId]?.runtimePrepare;
        assert.equal(prep?.status, "failed");
        assert.equal(
          prep?.stage,
          expected.stage,
          `startup baseline ${expected.outcome} must preserve stage=${expected.stage}`,
        );
        assert.equal(prep?.detail, expected.error);
        await client.call("runs.pause", { runId: run.runId, reason: "done_checking" });
      }

      // 2. Non-deterministic hill_climb with no runtime contract reaches startup=ready;
      //    routine worker/judge outcome="invalid" MUST NOT hijack runtimePrepare to failed/preparing!
      const cmpMid = await client.call("campaigns.create", {
        name: "matmul-cpu",
        yaml: MATMUL_CPU_SAMPLE_YAML,
      });
      const runMid = await client.call("runs.start", {
        campaignId: cmpMid.campaignId,
        configOverrides: { parallelism: { submissionGate: "explicit_only" } },
      });
      await waitFor(() =>
        Object.values(rt.server.record.getState().jobs).some(
          (j) => j.runId === runMid.runId && j.status === "finished" && j.outcome === "invalid",
        ),
      );
      const midRunState = rt.server.record.getState().runs[runMid.runId];
      assert.equal(midRunState?.startup?.stage, "ready");
      assert.equal(
        midRunState?.runtimePrepare,
        undefined,
        "Mid-run routine outcome='invalid' must NOT set runtimePrepare to preparing or failed",
      );
      await client.call("runs.pause", { runId: runMid.runId, reason: "done_checking" });
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("bootControlRuntime: runs.get exposes activeCampaignRevision accurately while worker executes rev 0 then rev 1, and omits when paused", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-active-rev-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();

    const bus: typeof rawBus = {
      ...rawBus,
      async dispatchJob(machineId, job) {
        const out = await rawBus.dispatchJob(machineId, job);
        const port = rawBus.createRunnerPort(machineId);
        queueMicrotask(async () => {
          if (job.kind === "self_test") {
            const proof = createHash("sha256").update(job.jobId).digest("hex");
            await port.publishJobResult({
              jobId: job.jobId,
              machineId,
              outcome: "ok",
              artifactsDigest: proof,
              selfTestNonce: job.selfTestNonce,
            });
          } else {
            await port.publishJobResult({
              jobId: job.jobId,
              runId: job.runId,
              machineId,
              outcome: "ok",
              metrics: { primary: 1.0, values: [1.0] },
            });
          }
        });
        return out;
      },
    };

    let turnCount = 0;
    const gates: Array<{
      entered: Promise<void>;
      markEntered: () => void;
      release: () => void;
      hold: Promise<void>;
    }> = [];
    const makeGate = () => {
      let markEntered!: () => void;
      let release!: () => void;
      const entered = new Promise<void>((r) => {
        markEntered = r;
      });
      const hold = new Promise<void>((r) => {
        release = r;
      });
      const g = { entered, markEntered, release, hold };
      gates.push(g);
      return g;
    };
    const gate1 = makeGate();
    const gate2 = makeGate();

    const gatedHarness: HarnessPlugin = {
      id: "mock-gated-rev",
      name: "mock-gated-rev",
      version: "1.0.0",
      capabilities: {
        tools: "host_fn",
        steering: "live",
        durableResume: false,
        interactiveTerminal: false,
        supportsResearch: false,
        compactionControl: "native_only",
      },
      supportsAuth: () => true,
      openSession: async (spec) => {
        if (spec.role !== "worker") {
          return {
            sessionId: spec.sessionId,
            async *runTurn(): AsyncGenerator<HarnessEvent> {
              yield { type: "text_delta", delta: "advisor-ok" };
              yield { type: "turn_end", stopReason: "end_turn" };
            },
            steer: async () => ({ id: "st", mode: "queued" }),
            cancel: async () => {},
            close: async () => {},
          };
        }
        const idx = turnCount++;
        const gate = gates[idx];
        return {
          sessionId: spec.sessionId,
          async *runTurn(): AsyncGenerator<HarnessEvent> {
            gate?.markEntered();
            if (gate) await gate.hold;
            const wr = spec.tools.find((t) => t.name === "write_file");
            await wr?.execute(
              { path: "src/matmul.mjs", content: `export const iter = ${idx};\n` },
              { signal: new AbortController().signal, callId: `w-${idx}` },
            );
            yield { type: "text_delta", delta: `turn-${idx}` };
            yield { type: "turn_end", stopReason: "end_turn" };
          },
          steer: async () => ({ id: "st", mode: "queued" }),
          cancel: async () => {
            gate?.release();
          },
          close: async () => {},
        };
      },
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness: gatedHarness,
      port: 0,
      noAuthLoopback: true,
      maxAttemptsPerRun: 2,
      hillClimbBlocks: 1,
      trialPollMs: 15,
    });

    try {
      const client = createThermiteClient({ baseUrl: rt.url });
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_active_rev",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const tok = await client.call("machines.token_create", { label: "m-rev", ttlSeconds: 300 });
      const kp = createUser();
      const enrolled = await client.call("machines.enroll", {
        token: tok.token,
        publicKey: kp.getPublicKey(),
        name: "m-rev",
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (4 cores)", cpuCores: 4 }],
      });
      const port = rawBus.createRunnerPort(enrolled.machineId);
      await port.publishHeartbeat({
        machineId: enrolled.machineId,
        devices: [{ id: "cpu-0", drained: true }],
        activeJobs: [],
      });
      await waitFor(() =>
        Boolean(rt.server.record.getState().machines[enrolled.machineId]?.wallPassed),
      );

      const cmp = await client.call("campaigns.create", {
        name: "matmul-cpu",
        yaml: MATMUL_CPU_SAMPLE_YAML,
      });
      const run = await client.call("runs.start", { campaignId: cmp.campaignId });

      // Wait until worker is inside attempt 1 (rev 0)
      await gate1.entered;
      const detailDuringRev0 = await client.call("runs.get", { runId: run.runId });
      assert.equal(detailDuringRev0.campaignRevision, 0);
      assert.equal(detailDuringRev0.activeCampaignRevision, 0);

      // Apply a Tier 2 scope edit with applyMode: "next_attempt" while attempt 1 is still in flight
      await client.call("runs.update_campaign", {
        runId: run.runId,
        patch: { objective: "Focus on cache blocking and vectorization." },
        applyMode: "next_attempt",
      });
      const detailQueued = await client.call("runs.get", { runId: run.runId });
      assert.equal(detailQueued.campaignRevision, 1);
      assert.equal(
        detailQueued.activeCampaignRevision,
        0,
        "While attempt 1 on rev 0 is still executing, activeCampaignRevision must remain 0",
      );

      // Release attempt 1 and wait until attempt 2 starts executing rev 1 (still BEFORE submission!)
      gate1.release();
      await gate2.entered;
      const detailDuringRev1 = await client.call("runs.get", { runId: run.runId });
      assert.equal(detailDuringRev1.campaignRevision, 1);
      assert.equal(
        detailDuringRev1.activeCampaignRevision,
        1,
        "Once attempt 2 starts executing rev 1, activeCampaignRevision must immediately report 1 before submission",
      );

      // Pause the run -> coordinator exits and runs.get omits activeCampaignRevision
      await client.call("runs.pause", { runId: run.runId, reason: "test_pause" });
      gate2.release();
      await waitFor(() => !rt.activeRunIds().includes(run.runId));
      const detailPaused = await client.call("runs.get", { runId: run.runId });
      assert.equal(detailPaused.activeCampaignRevision, undefined);
    } finally {
      gate1.release();
      gate2.release();
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("MED-08: split [prepare_runtime] chunks reassemble cleanly and multi-machine prepareThrottle isolates distinct machines", async () => {
    let clockMs = 1_720_000_000_000;
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const ctl = await createControlServer({
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      now: () => clockMs,
    });
    try {
      for (const mid of ["m-a", "m-b"]) {
        await ctl.record.dispatch({
          type: "machine.enrolled",
          machineId: mid,
          devices: [{ id: "cpu:0", kind: "cpu", name: "CPU", cpuCores: 4 }],
          wallPlugin: "wall-container",
          wallVersion: "1.0.0",
        });
        await ctl.record.dispatch({
          type: "machine.wall_checked",
          machineId: mid,
          passed: true,
          proofDigest: "1".repeat(64),
        });
      }
      await ctl.record.dispatch({
        type: "run.created",
        runId: "run-split",
        campaignId: "cmp-split",
        mode: "hill_climb",
        config: { mode: "hill_climb", live: true, gitPolicy: { onChampion: "none" } },
      });

      const jobA = "job:run-split:prep_1_m-a_111";
      const jobB = "job:run-split:prep_1_m-b_222";
      // Send a single [prepare_runtime] line split mid-token across TWO chunks on m-a!
      await bus.publishLive(`t.machine.m-a.job.${jobA}.live`, {
        jobId: jobA,
        machineId: "m-a",
        stream: "stderr",
        data: "[prepare_runtime] sta",
      });
      await bus.publishLive(`t.machine.m-a.job.${jobA}.live`, {
        jobId: jobA,
        machineId: "m-a",
        stream: "stderr",
        data: `ge=prepare_artifacts artifact=ml/split-model provider=machinelearning-models artifactStage=cached storageTarget=container_volume digest=${DIGEST_A}\n`,
      });
      const stAfterA = ctl.record.getState().runs["run-split"];
      assert.equal(stAfterA?.runtimePrepare?.machineId, "m-a");
      assert.equal(stAfterA?.runtimePrepare?.artifacts?.[0]?.artifact, "ml/split-model");
      assert.equal(stAfterA?.runtimePrepare?.artifacts?.[0]?.digest, DIGEST_A);
      assert.equal(stAfterA?.runtimePrepare?.storageTarget, "container_volume");

      // Interleave m-b without clobbering m-a's throttle entry (distinct runId:machineId keys)
      clockMs += 100;
      await bus.publishLive(`t.machine.m-b.job.${jobB}.live`, {
        jobId: jobB,
        machineId: "m-b",
        stream: "stderr",
        data: `[prepare_runtime] stage=prepare_artifacts artifact=ml/other-model provider=machinelearning-models artifactStage=downloading bytesDone=100 bytesTotal=1000\n`,
      });
      // Immediately follow with m-a stage=pulling -> must still retain m-a's artifact list (NOT m-b's!)
      clockMs += 100;
      await bus.publishLive(`t.machine.m-a.job.${jobA}.live`, {
        jobId: jobA,
        machineId: "m-a",
        stream: "stdout",
        data: "[prepare_runtime] stage=pulling image=localhost/split:1\n",
      });
      const stAfterBoth = ctl.record.getState().runs["run-split"];
      assert.equal(stAfterBoth?.runtimePrepare?.machineId, "m-a");
      assert.equal(stAfterBoth?.runtimePrepare?.stage, "prepare_image");
      assert.deepEqual(
        stAfterBoth?.runtimePrepare?.artifacts?.map((a) => a.artifact),
        ["ml/split-model"],
      );
    } finally {
      await ctl.close();
      await bus.close();
      await sql.end();
    }
  });
});
