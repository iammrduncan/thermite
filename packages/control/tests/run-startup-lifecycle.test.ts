import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { createUser } from "@nats-io/nkeys";
import { parseCampaignYaml } from "@thermite/core/campaign";
import { createThermiteClient } from "@thermite/core/client";
import { isThermiteError } from "@thermite/core/errors";
import { createInitialState, type DomainEvent, reduce } from "@thermite/core/machine";
import type { HarnessEvent, HarnessPlugin } from "@thermite/core/plugin";
import { buildRunDetailProgress, summarizeRunForList } from "../src/campaigns/progress.ts";
import { bootControlRuntime, createControlServer, type JobDispatchPayload } from "../src/index.ts";
import { createTestBus } from "./helpers/bus-test.ts";
import { createTestPgSql } from "./helpers/pg-test.ts";
import { submitWorkerTools } from "./helpers/worker-submit.ts";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const IMG_DIGEST = `sha256:${"c".repeat(64)}`;

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Wave 3 Run Startup Lifecycle, Upfront prepare-runtime, Non-Hijacking runtimePrepare, activeWorkerLanes & settings.theme", () => {
  test("progress.ts excludes laneId === 'epoch-baseline' from active candidate goal 'building' status", async () => {
    const t0 = 1_760_000_000_000;
    const yaml = [
      "name: goal-baseline-test",
      "mode: goal",
      "device: cpu",
      "build: make build",
      "goals:",
      "  - id: g_compile",
      "    run: ./test_compile",
      "  - id: g_perf",
      "    run: ./test_perf",
    ].join("\n");
    const parsed = parseCampaignYaml(yaml);
    assert.ok(parsed.valid && parsed.manifest);
    const manifest = parsed.manifest;

    let state = createInitialState();
    const apply = (ev: DomainEvent, now = t0) => {
      state = reduce(state, ev, now).state;
    };
    apply({
      type: "machine.enrolled",
      machineId: "m-1",
      devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (4 cores)", cpuCores: 4 }],
      wallPlugin: "wall-host",
      wallVersion: "1.0.0",
    });
    apply({
      type: "machine.wall_checked",
      machineId: "m-1",
      passed: true,
      proofDigest: "1".repeat(64),
    });
    apply({
      type: "run.created",
      runId: "run-gb",
      campaignId: "cmp-gb",
      mode: "goal",
      config: { mode: "goal", live: false, gitPolicy: { onChampion: "none" } },
      campaignYaml: yaml,
      yamlSha256: "1".repeat(64),
      judgeContractDigest: "sha256:gb",
    });

    // Active epoch-baseline experiment job must NOT mark candidate goals as "building"
    apply({
      type: "job.dispatched",
      jobId: "job:run-gb:eb_1_r0",
      runId: "run-gb",
      laneId: "epoch-baseline",
      machineId: "m-1",
      deviceIds: ["cpu-0"],
      kind: "experiment",
      executionRole: "judge",
      deadlineAt: t0 + 60_000,
    });
    const runDuringBaseline = state.runs["run-gb"];
    assert.ok(runDuringBaseline);
    const progBaseline = await buildRunDetailProgress({
      run: runDuringBaseline,
      state,
      manifest,
    });
    assert.deepEqual(
      progBaseline.goals?.map((g) => g.status),
      ["unmeasured", "unmeasured"],
      "epoch-baseline job must NOT mark candidate goals as 'building'",
    );
    const sumBaseline = summarizeRunForList({ run: runDuringBaseline, state, manifest });
    assert.equal(
      sumBaseline.progressSummary.includes("building"),
      false,
      `epoch-baseline must not report building in progressSummary (got: ${sumBaseline.progressSummary})`,
    );

    // Finish baseline, then dispatch a real candidate lane-1 experiment job -> goals DO show "building"
    apply({
      type: "job.finished",
      jobId: "job:run-gb:eb_1_r0",
      machineId: "m-1",
      outcome: "invalid",
    });
    apply({
      type: "job.dispatched",
      jobId: "job:run-gb:cand_1",
      runId: "run-gb",
      laneId: "lane-1",
      attemptId: "att-1",
      machineId: "m-1",
      deviceIds: ["cpu-0"],
      kind: "experiment",
      executionRole: "judge",
      deadlineAt: t0 + 120_000,
    });
    const runDuringCand = state.runs["run-gb"];
    assert.ok(runDuringCand);
    const progCand = await buildRunDetailProgress({ run: runDuringCand, state, manifest });
    assert.deepEqual(
      progCand.goals?.map((g) => g.status),
      ["building", "building"],
    );
  });

  test("server.ts onJobLive gates [prepare_runtime] strictly to startup/prepare jobs and ignores artifactStage=cached regressions", async () => {
    let clockMs = 1_760_000_000_000;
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
        machineId: "m-gate",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU", cpuCores: 4 }],
        wallPlugin: "wall-container",
        wallVersion: "1.0.0",
      });
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-gate",
        passed: true,
        proofDigest: "1".repeat(64),
      });
      await ctl.record.dispatch({
        type: "run.created",
        runId: "run-gate",
        campaignId: "cmp-gate",
        mode: "goal",
        config: { mode: "goal", live: true, gitPolicy: { onChampion: "none" } },
      });

      // 1. During startup, prepare-runtime completes and marks runtimePrepare = ready
      await ctl.record.dispatch({
        type: "run.startup_updated",
        runId: "run-gate",
        stage: "preparing_runtime",
        epoch: 1,
      });
      await ctl.record.dispatch({
        type: "run.runtime_prepare_updated",
        runId: "run-gate",
        status: "ready",
        stage: "ready",
        machineId: "m-gate",
        imageDigest: IMG_DIGEST,
        cacheHit: true,
        judgeEpoch: 1,
      });

      // 2. While still running_baseline, an epoch-baseline job emitting artifactStage=cached MUST NOT regress runtimePrepare back to "preparing"
      await ctl.record.dispatch({
        type: "run.startup_updated",
        runId: "run-gate",
        stage: "running_baseline",
        epoch: 1,
      });
      await ctl.record.dispatch({
        type: "job.dispatched",
        jobId: "job:run-gate:eb_1_r0",
        runId: "run-gate",
        laneId: "epoch-baseline",
        machineId: "m-gate",
        deviceIds: ["cpu-0"],
        kind: "experiment",
        executionRole: "judge",
        deadlineAt: clockMs + 60_000,
      });
      clockMs += 100;
      await bus.publishLive("t.machine.m-gate.job.job:run-gate:eb_1_r0.live", {
        jobId: "job:run-gate:eb_1_r0",
        machineId: "m-gate",
        stream: "stdout",
        data: `[prepare_runtime] stage=prepare_artifacts artifact=ml/weights provider=machinelearning-models artifactStage=pending\n[prepare_runtime] stage=prepare_artifacts artifact=ml/weights provider=machinelearning-models artifactStage=cached storageTarget=container_volume digest=${DIGEST_A}\n`,
      });
      assert.equal(
        ctl.record.getState().runs["run-gate"]?.runtimePrepare?.status,
        "ready",
        "epoch-baseline prepare_artifacts must not regress runtimePrepare from ready to preparing",
      );

      // 3. Transition startup -> ready; mid-run worker_preview and Judge jobs MUST NEVER hijack runtimePrepare even with 0 attempts!
      await ctl.record.dispatch({
        type: "run.startup_updated",
        runId: "run-gate",
        stage: "ready",
        epoch: 1,
      });
      const midRunJobs = [
        {
          jobId: "job:run-gate:preview_1",
          laneId: "lane-1",
          kind: "worker_preview" as const,
          executionRole: "worker_preview" as const,
        },
        {
          jobId: "job:run-gate:judge_1",
          laneId: "lane-1",
          kind: "experiment" as const,
          executionRole: "judge" as const,
        },
      ];
      for (const j of midRunJobs) {
        await ctl.record.dispatch({
          type: "job.dispatched",
          jobId: j.jobId,
          runId: "run-gate",
          laneId: j.laneId,
          machineId: "m-gate",
          deviceIds: ["cpu-0"],
          kind: j.kind,
          executionRole: j.executionRole,
          deadlineAt: clockMs + 60_000,
        });
        clockMs += 3_000;
        await bus.publishLive(`t.machine.m-gate.job.${j.jobId}.live`, {
          jobId: j.jobId,
          machineId: "m-gate",
          stream: "stderr",
          data: `[prepare_runtime] stage=prepare_artifacts artifact=ml/weights artifactStage=pending\n[prepare_runtime] stage=preparing image=localhost/demo:1\n`,
        });
        assert.equal(
          ctl.record.getState().runs["run-gate"]?.runtimePrepare?.status,
          "ready",
          `Mid-run ${j.kind}/${j.executionRole} job must NEVER hijack runtimePrepare back to preparing`,
        );
      }
    } finally {
      await ctl.close();
      await bus.close();
      await sql.end();
    }
  });

  test("Teacher-Bootstrap-confirmed non-deterministic hill_climb with dockerfileInline + mounts runs upfront prepare-runtime (30m floor) BEFORE spawnLane, exposes activeWorkerLanes >= 1 during first streaming turn, and ignores worker invalid build failure", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w3-bootstrap-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();

    const timeline: string[] = [];
    const dispatchedJobs: Array<{
      machineId: string;
      job: JobDispatchPayload;
      dispatchedAt: number;
    }> = [];

    let workerEntered!: () => void;
    let releaseWorker!: () => void;
    const workerEnteredP = new Promise<void>((r) => {
      workerEntered = r;
    });
    const workerHoldP = new Promise<void>((r) => {
      releaseWorker = r;
    });

    const bus: typeof rawBus = {
      ...rawBus,
      async dispatchJob(machineId, job) {
        dispatchedJobs.push({ machineId, job, dispatchedAt: Date.now() });
        if (job.laneId === "prepare-runtime" || job.env?.THERMITE_JOB_ROLE === "prepare_runtime") {
          timeline.push(`prepare-runtime:${machineId}`);
        } else if (job.kind !== "self_test") {
          timeline.push(`job:${job.kind}:${job.laneId ?? "none"}`);
        }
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
                allowDockerfileBuild: true,
                artifactStorage: "container_volume",
                artifactProviders: ["artifact-s3"],
              },
            });
            return;
          }
          if (
            job.laneId === "prepare-runtime" ||
            job.env?.THERMITE_JOB_ROLE === "prepare_runtime"
          ) {
            await rawBus.publishLive(`t.machine.${machineId}.job.${job.jobId}.live`, {
              jobId: job.jobId,
              machineId,
              stream: "stdout",
              data: `[prepare_runtime] stage=prepare_artifacts artifact=s3/weights-7b provider=artifact-s3 artifactStage=cached storageTarget=container_volume digest=${DIGEST_A}\n[prepare_runtime] stage=ready tag=localhost/thermite-rt:1234 digest=${IMG_DIGEST} cacheHit=false\n`,
            });
            await new Promise((r) => setTimeout(r, 25));
            await port.publishJobResult({
              jobId: job.jobId,
              runId: job.runId,
              machineId,
              outcome: "ok",
              runtimeImageDigest: IMG_DIGEST,
              runtimeCacheHit: false,
            });
            return;
          }
          // Mid-run Judge job emits [prepare_runtime] and fails with routine code/build outcome="invalid"
          await rawBus.publishLive(`t.machine.${machineId}.job.${job.jobId}.live`, {
            jobId: job.jobId,
            machineId,
            stream: "stderr",
            data: "[prepare_runtime] stage=prepare_artifacts artifact=s3/weights-7b artifactStage=pending\n",
          });
          await new Promise((r) => setTimeout(r, 25));
          await port.publishJobResult({
            jobId: job.jobId,
            runId: job.runId,
            machineId,
            outcome: "invalid",
            error: "syntax error in candidate bench.mjs",
          });
        });
        return out;
      },
    };

    const confirmedYaml = [
      "name: matmul-cpu",
      "mode: hill_climb",
      "device: cpu",
      "run: node bench.mjs",
      "score:",
      "  metric: time_s",
      "  direction: min",
      "  deterministic: false",
      "runtime:",
      "  dockerfile_inline: |",
      "    FROM ubuntu:24.04",
      "    RUN echo ready",
      "  mounts:",
      `    - { artifact: "s3/weights-7b", target: "/models/w", provider: "artifact-s3", source: "s3://bucket/w", digest: "${DIGEST_A}" }`,
    ].join("\n");

    let workerTurns = 0;
    const harness: HarnessPlugin = {
      id: "mock-w3-harness",
      name: "mock-w3-harness",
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
          if (spec.role === "worker") {
            workerTurns += 1;
            timeline.push(`worker-turn:${workerTurns}`);
            if (workerTurns === 1) {
              workerEntered();
              await workerHoldP;
              const wr = spec.tools.find((t) => t.name === "write_file");
              await wr?.execute(
                { path: "src/matmul.mjs", content: "export const v = 1;\n" },
                { signal: new AbortController().signal, callId: "w-1" },
              );
              await submitWorkerTools(spec.tools, {
                summary: "candidate 1 with build error",
                prompt,
                instructions: spec.instructions,
                runPreview: false,
                callIdPrefix: "w3-cand",
              });
            }
          }
          yield { type: "turn_end", stopReason: "end_turn" };
        },
        steer: async () => ({ id: "st", mode: "queued" }),
        cancel: async () => {
          releaseWorker();
        },
        close: async () => {},
      }),
    };

    const rt = await bootControlRuntime({
      dataDir,
      sql,
      bus,
      harness,
      port: 0,
      noAuthLoopback: true,
      hillClimbBlocks: 1,
      trialPollMs: 20,
      maxAttemptsPerRun: 1,
      // Deliberately do NOT set jobTimeoutMs so we verify the 30m (1_800_000ms) floor!
    });

    try {
      const client = createThermiteClient({ baseUrl: rt.url });
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_w3_boot",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const tok = await client.call("machines.token_create", { label: "m-w3", ttlSeconds: 300 });
      const kp = createUser();
      const enrolled = await client.call("machines.enroll", {
        token: tok.token,
        publicKey: kp.getPublicKey(),
        name: "m-w3",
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
          allowDockerfileBuild: true,
          artifactStorage: "container_volume",
          artifactProviders: ["artifact-s3"],
        },
      });
      await waitFor(() =>
        Boolean(rt.server.record.getState().machines[enrolled.machineId]?.wallPassed),
      );

      // Create a Teacher-Bootstrap campaign (incomplete hill_climb missing run:)
      const cmp = await client.call("campaigns.create", {
        name: "matmul-cpu",
        yaml: [
          "name: matmul-cpu",
          "mode: hill_climb",
          "device: cpu",
          "objective: Speed up matmul on CPU.",
        ].join("\n"),
      });
      const started = await client.call("runs.start", {
        campaignId: cmp.campaignId,
        configOverrides: { parallelism: { submissionGate: "explicit_only" } },
      });
      assert.equal(started.status, "bootstrapping");

      // Move bootstrap to awaiting_confirmation, then confirm with non-deterministic hill_climb + dockerfileInline + mounts
      await rt.server.record.dispatch({
        type: "run.bootstrap_proposed",
        runId: started.runId,
        proposal: { yaml: confirmedYaml, summary: "Teacher proposed runtime + mounts" },
      });
      await client.call("runs.confirm_bootstrap", {
        runId: started.runId,
        yaml: confirmedYaml,
      });

      // Wait until worker enters its VERY FIRST streaming turn (still BEFORE any lane.wip_updated or attempt.submitted!)
      await workerEnteredP;

      // 1. Verify upfront prepare-runtime ran BEFORE worker-turn:1
      const prepTimelineIdx = timeline.indexOf(`prepare-runtime:${enrolled.machineId}`);
      const workerTimelineIdx = timeline.indexOf("worker-turn:1");
      assert.ok(
        prepTimelineIdx >= 0,
        `Expected upfront prepare-runtime dispatch before worker turn; timeline=${JSON.stringify(timeline)}`,
      );
      assert.ok(
        workerTimelineIdx > prepTimelineIdx,
        `prepare-runtime (${prepTimelineIdx}) must complete strictly BEFORE spawnLane worker turn (${workerTimelineIdx})`,
      );

      // 2. Verify 30m (1_800_000 ms) minimum timeout floor on upfront prepare-runtime job
      const prepDispatch = dispatchedJobs.find(
        (d) =>
          d.job.runId === started.runId &&
          (d.job.laneId === "prepare-runtime" ||
            d.job.env?.THERMITE_JOB_ROLE === "prepare_runtime"),
      );
      assert.ok(prepDispatch, "expected upfront prepare-runtime dispatch payload");
      const prepDeadlineDelta = prepDispatch.job.deadlineAt - prepDispatch.dispatchedAt;
      assert.ok(
        prepDeadlineDelta >= 1_790_000,
        `Expected 30m (1_800_000ms) floor on upfront prepare-runtime deadline, got ${prepDeadlineDelta}ms`,
      );
      assert.ok(
        (prepDispatch.job.runtime?.prepareTimeoutMs ?? 0) >= 1_800_000,
        `Expected runtime.prepareTimeoutMs >= 1_800_000, got ${String(prepDispatch.job.runtime?.prepareTimeoutMs)}`,
      );
      assert.equal(prepDispatch.job.executionRole, "prepare");

      // 3. Verify startup stages were persisted in order leading up to ready
      const startupRows = await sql<{ payload: { stage: string; epoch: number } }>`
        SELECT payload FROM thermite_events
        WHERE run_id = ${started.runId} AND type = 'run.startup_updated'
        ORDER BY seq ASC
      `;
      const startupStages = startupRows.map((r) => r.payload.stage);
      assert.deepEqual(startupStages, [
        "waiting_machine",
        "mirroring_repo",
        "preparing_runtime",
        "ready",
      ]);

      // 4. Verify runs.get & runs.list expose startup.stage === "ready" AND activeWorkerLanes >= 1 during first streaming turn!
      const runDetail = await client.call("runs.get", { runId: started.runId });
      assert.equal(runDetail.startup?.stage, "ready");
      assert.equal(
        runDetail.poolUtilization?.activeWorkerLanes,
        1,
        "activeWorkerLanes must be >= 1 as soon as spawned worker lane is running/streaming (not 0/1 lanes)",
      );
      const runList = await client.call("runs.list", { campaignId: cmp.campaignId });
      assert.equal(runList.runs[0]?.startup?.stage, "ready");

      // 5. Release worker so it submits attempt -> Judge job fails with outcome="invalid" -> runtimePrepare MUST stay "ready"!
      releaseWorker();
      await waitFor(() =>
        Object.values(rt.server.record.getState().jobs).some(
          (j) =>
            j.runId === started.runId &&
            j.laneId !== "prepare-runtime" &&
            j.status === "finished" &&
            j.outcome === "invalid",
        ),
      );
      const finalRun = rt.server.record.getState().runs[started.runId];
      assert.equal(
        finalRun?.runtimePrepare?.status,
        "ready",
        "Routine worker/judge outcome='invalid' MUST NOT turn runtimePrepare into status='failed' or 'preparing'",
      );
      assert.equal(finalRun?.startup?.stage, "ready");
    } finally {
      releaseWorker();
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("upfront prepare-runtime respects higher manifest prepare_timeout_ms (> 30m) and multi-machine pinned allocations on fresh runs.start", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "thermite-w3-multi-"));
    const sql = await createTestPgSql();
    const rawBus = createTestBus();

    const prepDispatches: Array<{ machineId: string; job: JobDispatchPayload; at: number }> = [];
    let workerStarted = false;
    let workerBeforePrep = false;

    const bus: typeof rawBus = {
      ...rawBus,
      async dispatchJob(machineId, job) {
        if (job.laneId === "prepare-runtime" || job.env?.THERMITE_JOB_ROLE === "prepare_runtime") {
          if (workerStarted) workerBeforePrep = true;
          prepDispatches.push({ machineId, job, at: Date.now() });
        }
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
                allowDockerfileBuild: true,
                artifactStorage: "container_volume",
                artifactProviders: ["artifact-s3"],
              },
            });
            return;
          }
          await port.publishJobResult({
            jobId: job.jobId,
            runId: job.runId,
            machineId,
            outcome: "ok",
            runtimeImageDigest: IMG_DIGEST,
            metrics: { primary: 1.0, values: [1.0] },
          });
        });
        return out;
      },
    };

    const harness: HarnessPlugin = {
      id: "mock-multi-prep",
      name: "mock-multi-prep",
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
          if (spec.role === "worker") workerStarted = true;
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
      harness,
      port: 0,
      noAuthLoopback: true,
      trialPollMs: 25,
    });

    try {
      const client = createThermiteClient({ baseUrl: rt.url });
      assert.ok(rt.server.providerStore);
      const prov = await rt.server.providerStore.connectProvider({
        id: "prv_w3_multi",
        kind: "ollama",
        name: "Test Ollama",
        authKind: "local_http",
        apiShape: "openai_chat",
        baseUrl: "http://127.0.0.1:11434/v1",
        config: { defaultModel: "test-model", modelIds: ["test-model"] },
        enabled: true,
      });
      await rt.server.providerStore.setWorkspaceDefaultProviderId(prov.id);

      const mIds: string[] = [];
      for (const label of ["m-multi-a", "m-multi-b"]) {
        const tok = await client.call("machines.token_create", { label, ttlSeconds: 300 });
        const kp = createUser();
        const enrolled = await client.call("machines.enroll", {
          token: tok.token,
          publicKey: kp.getPublicKey(),
          name: label,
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
            allowDockerfileBuild: true,
            artifactStorage: "container_volume",
            artifactProviders: ["artifact-s3"],
          },
        });
        await waitFor(() =>
          Boolean(rt.server.record.getState().machines[enrolled.machineId]?.wallPassed),
        );
        mIds.push(enrolled.machineId);
      }

      const yaml = [
        "name: matmul-cpu",
        "mode: hill_climb",
        "device: cpu",
        "run: node bench.mjs",
        "score: { metric: time_s, direction: min, deterministic: false }",
        "runtime:",
        "  prepare_timeout_ms: 2400000",
        "  mounts:",
        `    - { artifact: "s3/weights-40m", target: "/models/w", provider: "artifact-s3", source: "s3://b/w", digest: "${DIGEST_A}" }`,
      ].join("\n");
      const cmp = await client.call("campaigns.create", { name: "matmul-cpu", yaml });
      const [mA, mB] = mIds;
      assert.ok(mA && mB);
      const run = await client.call("runs.start", {
        campaignId: cmp.campaignId,
        resources: {
          machines: [{ machineId: mA }, { machineId: mB }],
        },
      });

      await waitFor(() => workerStarted);
      assert.equal(workerBeforePrep, false, "worker must not start before upfront prepare-runtime");
      const preparedMachines = prepDispatches
        .filter((d) => d.job.runId === run.runId)
        .map((d) => d.machineId)
        .sort();
      assert.deepEqual(
        preparedMachines,
        [...mIds].sort(),
        "upfront prepare-runtime must stage across ALL assigned target machines",
      );
      for (const d of prepDispatches.filter((x) => x.job.runId === run.runId)) {
        assert.ok(
          (d.job.runtime?.prepareTimeoutMs ?? 0) >= 2_400_000,
          `higher manifest prepare_timeout_ms (2_400_000) must be respected, got ${String(d.job.runtime?.prepareTimeoutMs)}`,
        );
      }
      await client.call("runs.pause", { runId: run.runId, reason: "done" });
    } finally {
      await rt.close();
      await sql.end();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("settings.theme validates & persists optional surface ('cozy'|'glass'|'crisp') and bounded avatar look, rejecting invalid values", async () => {
    const sql = await createTestPgSql();
    const bus = createTestBus();
    const ctl = await createControlServer({
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
    });
    try {
      const client = createThermiteClient({ baseUrl: ctl.url });

      // Valid surface & avatar persist cleanly
      const s1 = await client.call("settings.update", {
        patch: {
          theme: {
            surface: "glass",
            avatar: {
              shape: "flame",
              color: "cobalt",
              mood: "bright",
              head: "headphones",
              face: "none",
              outfit: "hoodie",
              tint: "own",
            },
          },
        },
      });
      assert.deepEqual(s1.settings.theme, {
        surface: "glass",
        avatar: {
          shape: "flame",
          color: "cobalt",
          mood: "bright",
          head: "headphones",
          face: "none",
          outfit: "hoodie",
          tint: "own",
        },
      });

      // Partial update of surface preserves avatar
      const s2 = await client.call("settings.update", {
        patch: { theme: { surface: "crisp" } },
      });
      assert.deepEqual(s2.settings.theme, {
        surface: "crisp",
        avatar: {
          shape: "flame",
          color: "cobalt",
          mood: "bright",
          head: "headphones",
          face: "none",
          outfit: "hoodie",
          tint: "own",
        },
      });

      // Reset avatar with null while keeping surface
      const s3 = await client.call("settings.update", {
        patch: { theme: { surface: "cozy", avatar: null } },
      });
      assert.deepEqual(s3.settings.theme, { surface: "cozy" });

      // Reject invalid surface and avatar values with VALIDATION_ERROR
      const badThemes = [
        { surface: "neon" },
        { surface: 123 },
        { surface: null },
        { avatar: "flame" },
        { avatar: ["flame"] },
        { avatar: { shape: "" } },
        { avatar: { shape: "FLAME!" } },
        { avatar: { shape: "a".repeat(40) } },
        { avatar: { color: 42 } },
        { avatar: { unknownKey: "x" } },
        { avatar: { mood: "<script>" } },
      ];
      for (const bad of badThemes) {
        await assert.rejects(
          () => client.call("settings.update", { patch: { theme: bad } }),
          (err) => isThermiteError(err) && err.code === "VALIDATION_ERROR",
          `Expected VALIDATION_ERROR for theme=${JSON.stringify(bad)}`,
        );
      }

      // Persisted state unchanged after rejected updates
      const reloaded = await client.call("settings.get", { section: "theme" });
      assert.deepEqual(reloaded.settings.theme, { surface: "cozy" });
    } finally {
      await ctl.close();
      await bus.close();
      await sql.end();
    }
  });

  test("handlers.ts poolUtilization.activeWorkerLanes counts spawned live worker lanes immediately even when run.lanes is empty (before first lane.wip_updated)", async () => {
    const sql = await createTestPgSql();
    const bus = createTestBus();
    let liveLaneIds: readonly string[] | undefined;
    const ctl = await createControlServer({
      sql,
      bus,
      port: 0,
      noAuthLoopback: true,
      getActiveWorkerLaneIds: (rid) => (rid === "run-live-lanes" ? liveLaneIds : undefined),
    });
    try {
      const client = createThermiteClient({ baseUrl: ctl.url });
      await ctl.record.dispatch({
        type: "machine.enrolled",
        machineId: "m-lanes",
        devices: [{ id: "cpu-0", kind: "cpu", name: "CPU (4 cores)", cpuCores: 4 }],
        wallPlugin: "wall-host",
        wallVersion: "1.0.0",
      });
      await ctl.record.dispatch({
        type: "machine.wall_checked",
        machineId: "m-lanes",
        passed: true,
        proofDigest: "1".repeat(64),
      });
      await ctl.record.dispatch({
        type: "run.created",
        runId: "run-live-lanes",
        campaignId: "cmp-live-lanes",
        mode: "hill_climb",
        config: {
          mode: "hill_climb",
          live: false,
          gitPolicy: { onChampion: "none" },
          parallelism: { workerLanes: 2 },
        },
      });

      // 1. During startup (queued / preparing_runtime), no spawned lanes yet -> activeWorkerLanes === 0
      const dInit = await client.call("runs.get", { runId: "run-live-lanes" });
      assert.equal(dInit.startup?.stage, "queued");
      assert.equal(dInit.poolUtilization?.activeWorkerLanes, 0);

      // 2. Coordinator transitions startup -> ready and spawns lane-1 in runSlots BEFORE first lane.wip_updated!
      await ctl.record.dispatch({
        type: "run.startup_updated",
        runId: "run-live-lanes",
        stage: "ready",
        epoch: 1,
      });
      liveLaneIds = ["lane-1"];
      assert.equal(
        Object.keys(ctl.record.getState().runs["run-live-lanes"]?.lanes ?? {}).length,
        0,
      );
      const dSpawn1 = await client.call("runs.get", { runId: "run-live-lanes" });
      assert.equal(dSpawn1.poolUtilization?.activeWorkerLanes, 1);

      // 3. Spawning lane-2 increases activeWorkerLanes immediately to 2 (ignoring non-worker/retired IDs)
      liveLaneIds = ["lane-1", "lane-2", "lane-3", "epoch-baseline"];
      const dSpawn2 = await client.call("runs.get", { runId: "run-live-lanes" });
      assert.equal(dSpawn2.poolUtilization?.activeWorkerLanes, 2);

      // 4. Pausing run drops activeWorkerLanes to 0
      await ctl.record.dispatch({
        type: "run.status_changed",
        runId: "run-live-lanes",
        status: "paused",
        reason: "check",
        actor: { principalId: "owner:test", principalKind: "owner_session" },
      });
      const dPaused = await client.call("runs.get", { runId: "run-live-lanes" });
      assert.equal(dPaused.poolUtilization?.activeWorkerLanes, 0);
    } finally {
      await ctl.close();
      await bus.close();
      await sql.end();
    }
  });
});
